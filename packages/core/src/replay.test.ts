import assert from 'node:assert/strict';
import test from 'node:test';
import {
  blameFor,
  buildTimeline,
  conflictDetail,
  findGaps,
  strictlyInside,
  type ReplayEvent,
} from './replay.js';

/** A tiny event-log builder, so each test reads as the story it is about. */
class Log {
  #seq = 0;
  #at = 1_700_000_000_000;
  readonly events: ReplayEvent[] = [];

  add(actor: string, type: string, payload: unknown, afterMs = 1000): this {
    this.#at += afterMs;
    this.events.push({ seq: ++this.#seq, at: this.#at, actor, type, payload });
    return this;
  }

  /** Appends with an explicit sequence, to model a log with rows missing. */
  addAt(seq: number, actor: string, type: string, payload: unknown, afterMs = 1000): this {
    this.#at += afterMs;
    this.#seq = seq;
    this.events.push({ seq, at: this.#at, actor, type, payload });
    return this;
  }

  get at(): number {
    return this.#at;
  }
}

function registered(log: Log, agent: string, name: string, model = 'model-x'): Log {
  return log.add(agent, 'agent.registered', { name, model });
}

/** Alice declares, claims, writes and releases one file. The happy path. */
function tidySession(): Log {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.declared', {
    intentId: 'i1',
    summary: 'refactor payments',
    scopes: ['file:src/pay.ts=MODIFY'],
  });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    leaseSeconds: 1800,
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 1_800_000,
  });
  log.add('a1', 'write.allowed', { normKey: 'file:src/pay.ts', operation: 'MODIFY' }, 60_000);
  log.add('a1', 'claim.released', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] }, 600_000);
  log.add('a1', 'intent.done', {
    intentId: 'i1',
    changesetSummary: 'new gateway wired up',
    released: ['file:src/pay.ts=MODIFY'],
  });
  return log;
}

// ------------------------------------------------------------------ timeline

test('an empty log replays as an empty timeline, not as a complaint', () => {
  const t = buildTimeline([]);
  assert.equal(t.entries.length, 0);
  assert.equal(t.gaps.length, 0);
  assert.equal(t.events.total, 0);
  assert.equal(t.events.spanMs, 0);
  assert.equal(t.writesInstrumented, false);
});

test('the timeline is ordered by sequence, never by timestamp', () => {
  // Two events whose clocks disagree with their order. Ordering must follow
  // seq: `at` is a wall clock and a laptop that slept has a dishonest one.
  const events: ReplayEvent[] = [
    { seq: 2, at: 1_000, actor: 'a1', type: 'claim.granted', payload: { scopes: ['file:a=MODIFY'] } },
    { seq: 1, at: 9_000, actor: 'a1', type: 'agent.registered', payload: { name: 'alice' } },
  ];
  const t = buildTimeline(events);
  assert.deepEqual(
    t.entries.map((e) => e.seq),
    [1, 2],
  );
  // And the clock regression is reported rather than smoothed away.
  assert.ok(t.gaps.some((g) => g.kind === 'clock-went-backwards'));
});

test('actor names come from the registration, so the timeline reads in names', () => {
  const t = buildTimeline(tidySession().events);
  assert.ok(t.entries.every((e) => e.actorName === 'alice'));
  assert.match(t.entries[0]!.headline, /registered as alice, model model-x/);
});

test('an unregistered actor is named as such and is never guessed at', () => {
  const log = new Log();
  log.add('ghost', 'claim.released', { intentId: 'i9', scopes: ['file:a.ts=MODIFY'] });
  const t = buildTimeline(log.events);
  assert.equal(t.entries[0]!.actorName, '(unregistered)');
});

test('human and system actors are left alone, not reported as unregistered agents', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('human', 'mission.set', { goal: 'ship the gateway' });
  const t = buildTimeline(log.events);
  assert.equal(t.entries[1]!.actorName, 'human');
  assert.equal(t.gaps.filter((g) => g.kind === 'actor-never-registered').length, 0);
});

test('a release reports how long the lease was actually held', () => {
  const t = buildTimeline(tidySession().events);
  const released = t.entries.find((e) => e.type === 'claim.released')!;
  const granted = t.entries.find((e) => e.type === 'claim.granted')!;
  assert.equal(released.opensSeq, granted.seq);
  assert.equal(released.durationMs, released.at - granted.at);
  assert.equal(released.durationMs, 660_000);
});

test('an intent done reports the time from its declaration', () => {
  const t = buildTimeline(tidySession().events);
  const done = t.entries.find((e) => e.type === 'intent.done')!;
  const declared = t.entries.find((e) => e.type === 'intent.declared')!;
  assert.equal(done.opensSeq, declared.seq);
  assert.equal(done.durationMs, done.at - declared.at);
});

test('a conflict resolved reports the time from detection', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'conflict.detected', { conflictId: 'c1', normKey: 'file:a.ts', verdict: 'block' });
  log.add('human', 'conflict.resolved', { conflictId: 'c1', resolution: 'allow' }, 300_000);
  const t = buildTimeline(log.events);
  const resolved = t.entries.find((e) => e.type === 'conflict.resolved')!;
  assert.equal(resolved.durationMs, 300_000);
});

test('a close pairs with the most recent open grant, never with a later one', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'claim.released', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] }, 10_000);
  log.add('a1', 'claim.granted', { intentId: 'i2', scopes: ['file:a.ts=MODIFY'] }, 10_000);
  log.add('a1', 'claim.released', { intentId: 'i2', scopes: ['file:a.ts=MODIFY'] }, 5_000);
  const t = buildTimeline(log.events);
  const [firstRelease, secondRelease] = t.entries.filter((e) => e.type === 'claim.released');
  assert.equal(firstRelease!.durationMs, 10_000);
  assert.equal(secondRelease!.durationMs, 5_000);
});

test('an intent.status does not consume the declaration, so a second one still pairs', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.declared', { intentId: 'i1', summary: 's', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'intent.status', { intentId: 'i1', status: 'blocked' }, 5_000);
  log.add('a1', 'intent.status', { intentId: 'i1', status: 'open' }, 5_000);
  const t = buildTimeline(log.events);
  const statuses = t.entries.filter((e) => e.type === 'intent.status');
  assert.deepEqual(
    statuses.map((e) => e.durationMs),
    [5_000, 10_000],
  );
  // And neither is mistaken for a record whose opening is missing.
  assert.equal(t.gaps.filter((g) => g.kind === 'close-without-open').length, 0);
});

test('an event type this version does not know about is still shown', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'contract.declared', { shape: 'whatever' });
  const t = buildTimeline(log.events);
  assert.equal(t.entries.length, 2);
  assert.match(t.entries[1]!.headline, /contract\.declared/);
});

test('an unparseable payload is skipped, never thrown on', () => {
  const events: ReplayEvent[] = [
    { seq: 1, at: 1, actor: 'a1', type: 'intent.declared', payload: 'not an object' },
    { seq: 2, at: 2, actor: 'a1', type: 'claim.granted', payload: { scopes: ['???nonsense'] } },
    { seq: 3, at: 3, actor: 'a1', type: 'write.allowed', payload: null },
  ];
  const t = buildTimeline(events);
  assert.equal(t.entries.length, 3);
});

test('the same events always produce the same bytes', () => {
  const events = tidySession().events;
  assert.equal(JSON.stringify(buildTimeline(events)), JSON.stringify(buildTimeline(events)));
  const shuffled = [...events].reverse();
  assert.equal(JSON.stringify(buildTimeline(shuffled)), JSON.stringify(buildTimeline(events)));
});

test('writesInstrumented is false when no write was ever checked', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.declared', { intentId: 'i1', summary: 's', scopes: ['file:a.ts=MODIFY'] });
  assert.equal(buildTimeline(log.events).writesInstrumented, false);
  assert.equal(buildTimeline(tidySession().events).writesInstrumented, true);
});

// -------------------------------------------------------------------- window

test('a window hides entries outside it and counts what it hid', () => {
  const log = tidySession();
  const all = log.events;
  const cut = all[3]!.at;
  const t = buildTimeline(all, { window: { fromAt: cut } });
  assert.equal(t.window.scoped, true);
  assert.equal(t.window.hiddenBefore, 3);
  assert.equal(t.window.hiddenAfter, 0);
  assert.equal(t.entries.length, all.length - 3);
  assert.equal(t.events.total, all.length);
  assert.equal(t.events.shown, all.length - 3);
});

test('a scoped window still reports the true duration of a lease opened before it', () => {
  // The grant is outside the window; the release inside it. The duration has
  // to span the window edge, or a scoped read would understate every lease.
  const log = tidySession();
  const releaseAt = log.events.find((e) => e.type === 'claim.released')!.at;
  const t = buildTimeline(log.events, { window: { fromAt: releaseAt } });
  const released = t.entries.find((e) => e.type === 'claim.released')!;
  assert.equal(released.durationMs, 660_000);
});

test('a scoped window never reports its own edge as a gap', () => {
  const log = tidySession();
  const t = buildTimeline(log.events, { window: { fromAt: log.events[4]!.at } });
  assert.deepEqual(t.gaps, []);
});

test('a window that selects nothing yields no entries and says what it hid', () => {
  const log = tidySession();
  const t = buildTimeline(log.events, { window: { fromAt: log.at + 1_000_000 } });
  assert.equal(t.entries.length, 0);
  assert.equal(t.window.hiddenBefore, log.events.length);
  assert.equal(t.events.firstSeq, null);
});

// ---------------------------------------------------------------------- gaps

test('a hole in the sequence is reported, with how many rows are gone', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.addAt(7, 'a1', 'claim.granted', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  const gaps = findGaps(log.events);
  const missing = gaps.find((g) => g.kind === 'events-missing')!;
  assert.equal(missing.missing, 5);
  assert.equal(missing.atSeq, 7);
  assert.match(missing.what, /append-only/);
});

test('a log that does not start at sequence 1 says everything before is unknown', () => {
  const events: ReplayEvent[] = [
    { seq: 42, at: 1_000, actor: 'a1', type: 'agent.registered', payload: { name: 'alice' } },
  ];
  const gap = findGaps(events).find((g) => g.kind === 'log-starts-mid-stream')!;
  assert.equal(gap.missing, 41);
});

test('a complete log reports no gaps at all', () => {
  assert.deepEqual(findGaps(tidySession().events), []);
});

test('an agent that acted without ever registering is reported once', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('ghost', 'claim.granted', { intentId: 'i2', scopes: ['file:b.ts=MODIFY'] });
  log.add('ghost', 'claim.released', { intentId: 'i2', scopes: ['file:b.ts=MODIFY'] });
  const found = findGaps(log.events).filter((g) => g.kind === 'actor-never-registered');
  assert.equal(found.length, 1);
  assert.match(found[0]!.what, /ghost/);
});

test('a lease released with no grant in the log is reported as a missing open', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.released', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });
  const gap = findGaps(log.events).find((g) => g.kind === 'close-without-open')!;
  assert.match(gap.what, /claim\.granted row is missing/);
});

test('a conflict arbitrated with no detection in the log is reported', () => {
  const log = new Log();
  log.add('human', 'conflict.resolved', { conflictId: 'c9', resolution: 'allow' });
  const gap = findGaps(log.events).find((g) => g.kind === 'close-without-open')!;
  assert.match(gap.what, /conflict\.detected/);
});

test('an intent finished with no declaration in the log is reported', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.done', { intentId: 'i7', changesetSummary: 'done', released: [] });
  const gap = findGaps(log.events).find((g) => g.kind === 'close-without-open')!;
  assert.match(gap.what, /never declared/);
});

test('findGaps sorts its findings by sequence, so the output is stable', () => {
  const log = new Log();
  log.add('ghost', 'claim.released', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.addAt(9, 'ghost', 'intent.done', { intentId: 'i1', released: [] });
  const gaps = findGaps(log.events);
  const seqs = gaps.map((g) => g.atSeq);
  assert.deepEqual([...seqs].sort((a, b) => a - b), seqs);
});

// ----------------------------------------------------------------- conflicts

function conflictLog(): Log {
  const log = new Log();
  registered(log, 'a1', 'alice');
  registered(log, 'a2', 'bob');
  log.add('a1', 'intent.declared', {
    intentId: 'i1',
    summary: 'refactor payments to the new gateway',
    scopes: ['file:src/pay.ts=MODIFY'],
  });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    leaseSeconds: 1800,
    scopes: ['file:src/pay.ts=MODIFY'],
  });
  log.add('a2', 'intent.declared', {
    intentId: 'i2',
    summary: 'remove the legacy payment path',
    scopes: ['file:src/pay.ts=DELETE'],
  });
  log.add('a2', 'conflict.detected', {
    conflictId: 'c1',
    normKey: 'file:src/pay.ts',
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    incoming: 'file:src/pay.ts=DELETE',
    holderAgentId: 'a1',
    holderScope: 'file:src/pay.ts=MODIFY',
    intentId: 'i2',
  });
  return log;
}

test('a conflict reconstructs both sides out of the log, with their own words', () => {
  const d = conflictDetail(conflictLog().events, 'c1')!;
  assert.equal(d.normKey, 'file:src/pay.ts');
  assert.equal(d.verdict, 'block');
  assert.equal(d.rule, 'mutation-vs-destructive');

  assert.equal(d.incoming.agentName, 'bob');
  assert.equal(d.incoming.scope, 'file:src/pay.ts=DELETE');
  assert.equal(d.incoming.operation, 'DELETE');
  assert.equal(d.incoming.intentSummary, 'remove the legacy payment path');
  assert.equal(d.incoming.intentId, 'i2');
  assert.ok(d.incoming.declaredAt !== null && d.incoming.declaredAt < d.detectedAt);

  assert.equal(d.holder.agentName, 'alice');
  assert.equal(d.holder.scope, 'file:src/pay.ts=MODIFY');
  assert.equal(d.holder.operation, 'MODIFY');
  assert.equal(d.holder.intentSummary, 'refactor payments to the new gateway');
});

test('an unresolved conflict says so rather than inventing a verdict', () => {
  const d = conflictDetail(conflictLog().events, 'c1')!;
  assert.equal(d.resolution, null);
});

test('a resolved conflict carries the ruling, who made it and how long it took', () => {
  const log = conflictLog();
  log.add('human', 'conflict.resolved', {
    conflictId: 'c1',
    resolution: 'allow: alice confirmed her change landed',
  }, 360_000);
  const d = conflictDetail(log.events, 'c1')!;
  assert.equal(d.resolution!.by, 'human');
  assert.equal(d.resolution!.afterMs, 360_000);
  assert.match(d.resolution!.resolution, /alice confirmed/);
});

test('the aftermath shows what the blocked agent did next on that scope', () => {
  const log = conflictLog();
  log.add('a2', 'scope.queried', { normKey: 'file:src/pay.ts' }, 40_000);
  log.add('a1', 'claim.released', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] }, 1_000);
  log.add('a2', 'intent.declared', {
    intentId: 'i3',
    summary: 'narrowed',
    scopes: ['file:src/legacy.ts=DELETE'],
  });
  const d = conflictDetail(log.events, 'c1')!;
  // Only bob, and only on the contested scope: alice's release is hers, and
  // bob's declaration elsewhere is not a response to this block.
  assert.deepEqual(
    d.aftermath.map((e) => e.type),
    ['scope.queried'],
  );
});

test('the aftermath stops at the ruling', () => {
  const log = conflictLog();
  log.add('a2', 'scope.queried', { normKey: 'file:src/pay.ts' }, 10_000);
  log.add('human', 'conflict.resolved', { conflictId: 'c1', resolution: 'deny' }, 10_000);
  log.add('a2', 'scope.queried', { normKey: 'file:src/pay.ts' }, 10_000);
  const d = conflictDetail(log.events, 'c1')!;
  assert.equal(d.aftermath.length, 1);
});

test('an unknown conflict id is null, not an empty conflict', () => {
  assert.equal(conflictDetail(conflictLog().events, 'nope'), null);
});

test('a side whose declaration is not in the log says so, rather than guessing', () => {
  const log = new Log();
  registered(log, 'a2', 'bob');
  log.add('a2', 'conflict.detected', {
    conflictId: 'c1',
    normKey: 'file:src/pay.ts',
    verdict: 'block',
    rule: 'some-rule',
    incoming: 'file:src/pay.ts=DELETE',
    holderAgentId: 'a1',
    holderScope: 'file:src/pay.ts=MODIFY',
  });
  const d = conflictDetail(log.events, 'c1')!;
  assert.equal(d.holder.declaredAt, null);
  assert.equal(d.holder.intentSummary, null);
  assert.equal(d.holder.agentName, '(unregistered)');
});

// --------------------------------------------------------------------- blame

test('blame names the agent, the intent and the scope exactly as declared', () => {
  const r = blameFor(tidySession().events, 'file:src/pay.ts');
  assert.equal(r.claims.length, 1);
  const c = r.claims[0]!;
  assert.equal(c.match, 'exact');
  assert.equal(c.agentName, 'alice');
  assert.equal(c.scope, 'file:src/pay.ts=MODIFY');
  assert.equal(c.operation, 'MODIFY');
  assert.equal(c.intentSummary, 'refactor payments');
  assert.equal(c.intentId, 'i1');
  assert.equal(c.ending, 'released');
  assert.equal(c.heldMs, 660_000);
});

test('blame lists claims newest first', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'claim.released', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'claim.granted', { intentId: 'i2', scopes: ['file:a.ts=MODIFY'] });
  const r = blameFor(log.events, 'file:a.ts');
  assert.deepEqual(
    r.claims.map((c) => c.intentId),
    ['i2', 'i1'],
  );
});

test('a claim still open at the end of the log is open, not zero-length', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  const c = blameFor(log.events, 'file:a.ts').claims[0]!;
  assert.equal(c.ending, 'open');
  assert.equal(c.heldMs, null);
  assert.equal(c.endedAt, null);
});

test('an expired lease is reported as expired, not as released', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'claim.expired', { claimId: 'x', intentId: 'i1', scope: 'file:a.ts=MODIFY' });
  assert.equal(blameFor(log.events, 'file:a.ts').claims[0]!.ending, 'expired');
});

test('a claim on an ancestor scope is found, and is marked ancestor', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.declared', {
    intentId: 'i1',
    summary: 'rewrite the whole directory',
    scopes: ['file:src=MODIFY'],
  });
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:src=MODIFY'] });
  const r = blameFor(log.events, 'file:src/pay.ts');
  assert.equal(r.claims.length, 1);
  assert.equal(r.claims[0]!.match, 'ancestor');
  assert.equal(r.claims[0]!.claimedKey, 'file:src');
  // The scope reported is the one the agent actually wrote, never the key
  // asked about: blame must not put words in an agent's mouth.
  assert.equal(r.claims[0]!.scope, 'file:src=MODIFY');
});

test('a sibling scope is not an ancestor, and never appears in blame', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['file:src/payments.ts=MODIFY'] });
  assert.equal(blameFor(log.events, 'file:src/pay.ts').claims.length, 0);
  assert.equal(strictlyInside('file:src/pay.ts', 'file:src/payments.ts'), false);
});

test('a declaration that never became a claim is reported separately', () => {
  const log = new Log();
  registered(log, 'a2', 'bob');
  log.add('a2', 'intent.declared', {
    intentId: 'i2',
    summary: 'remove the legacy payment path',
    scopes: ['file:src/pay.ts=DELETE'],
  });
  log.add('a2', 'claim.denied', {
    intentId: 'i2',
    denied: [{ scope: 'file:src/pay.ts=DELETE', holder: 'alice' }],
  });
  const r = blameFor(log.events, 'file:src/pay.ts');
  assert.equal(r.claims.length, 0);
  assert.equal(r.declarationsWithoutClaims.length, 1);
  assert.equal(r.declarationsWithoutClaims[0]!.scope, 'file:src/pay.ts=DELETE');
  assert.equal(r.declarationsWithoutClaims[0]!.intentSummary, 'remove the legacy payment path');
});

test('a declaration that was claimed is not also listed as unclaimed', () => {
  const r = blameFor(tidySession().events, 'file:src/pay.ts');
  assert.deepEqual(r.declarationsWithoutClaims, []);
});

test('blame reports the writes avise observed on the key, newest first', () => {
  const log = tidySession();
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts', reason: 'no-claim' }, 5_000);
  const r = blameFor(log.events, 'file:src/pay.ts');
  assert.equal(r.writes.length, 2);
  assert.equal(r.writes[0]!.allowed, false);
  assert.equal(r.writes[0]!.reason, 'no-claim');
  assert.equal(r.writes[1]!.allowed, true);
  assert.equal(r.writesInstrumented, true);
});

test('a key nobody ever touched yields an empty report, and says writes were unmeasured', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  const r = blameFor(log.events, 'file:src/untouched.ts');
  assert.deepEqual(r.claims, []);
  assert.deepEqual(r.declarationsWithoutClaims, []);
  assert.deepEqual(r.writes, []);
  assert.equal(r.writesInstrumented, false);
});

test('blame works for the scope kinds that are not files', () => {
  const log = new Log();
  registered(log, 'a1', 'alice');
  log.add('a1', 'intent.declared', {
    intentId: 'i1',
    summary: 'change the charge signature',
    scopes: ['symbol:Payment.charge=REPLACE'],
  });
  log.add('a1', 'claim.granted', { intentId: 'i1', scopes: ['symbol:Payment.charge=REPLACE'] });
  const r = blameFor(log.events, 'symbol:Payment.charge');
  assert.equal(r.claims.length, 1);
  assert.equal(r.claims[0]!.operation, 'REPLACE');
});

// --------------------------------------------------------------- containment

test('strictlyInside is conservative: equality and prefix-without-boundary are not containment', () => {
  assert.equal(strictlyInside('file:src/pay.ts', 'file:src'), true);
  assert.equal(strictlyInside('symbol:Payment.charge', 'symbol:Payment'), true);
  assert.equal(strictlyInside('file:src/pay.ts', 'file:src/pay.ts'), false);
  assert.equal(strictlyInside('file:srcx/pay.ts', 'file:src'), false);
  assert.equal(strictlyInside('file:src/pay.ts', 'symbol:src'), false);
});
