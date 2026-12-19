import { evaluate, parseScopes } from '@avise/core';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { COUNTERS } from './events.js';
import { openLedger, type Ledger } from './ledger.js';

function scopes(...raws: string[]) {
  const { scopes: parsed, invalid } = parseScopes(raws);
  assert.equal(invalid.length, 0, `fixture scopes must parse: ${JSON.stringify(invalid)}`);
  return parsed;
}

function fresh(): Ledger {
  return openLedger(':memory:');
}

function withAgents(ledger: Ledger) {
  const a = ledger.registerAgent({ name: 'agent_a', model: 'claude-opus-5' });
  const b = ledger.registerAgent({ name: 'agent_b', model: 'claude-opus-5' });
  return { a, b };
}

test('the schema applies cleanly, and applies cleanly a second time', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-schema-'));
  const path = join(dir, 'ledger.db');
  try {
    const first = openLedger(path);
    first.registerAgent({ name: 'agent_a' });
    first.close();

    // Re-opening runs schema.sql again; CREATE ... IF NOT EXISTS must no-op.
    const second = openLedger(path);
    assert.equal(second.agents().length, 1, 'data survives a re-open');
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('registerAgent records the agent and appends agent.registered', () => {
  const ledger = fresh();
  const agent = ledger.registerAgent({
    name: 'agent_a',
    model: 'claude-opus-5',
    worktreePath: '/tmp/wt-a',
  });
  assert.match(agent.id, /^[0-9a-f-]{36}$/);
  assert.equal(agent.name, 'agent_a');
  assert.equal(agent.worktreePath, '/tmp/wt-a');

  const events = ledger.events();
  assert.equal(events.length, 1);
  assert.equal(events[0]!.type, 'agent.registered');
  assert.equal(events[0]!.actor, agent.id);
  ledger.close();
});

test('createIntent persists its scopes and records intent.declared', () => {
  const ledger = fresh();
  const { a } = withAgents(ledger);
  const intent = ledger.createIntent({
    agentId: a.id,
    task: 'PAY-12',
    summary: 'add retry wrapper to payment failures',
    scopes: scopes('symbol:PaymentService=EXTEND', 'file:src/pay.ts=MODIFY'),
  });

  assert.equal(intent.status, 'open');
  const reloaded = ledger.getIntent(intent.id);
  assert.ok(reloaded);
  assert.equal(reloaded.summary, 'add retry wrapper to payment failures');
  assert.deepEqual(
    reloaded.scopes.map((s) => s.normKey),
    ['symbol:PaymentService', 'file:src/pay.ts'],
  );

  const declared = ledger.events().filter((e) => e.type === 'intent.declared');
  assert.equal(declared.length, 1);
  ledger.close();
});

test('a blocked intent is still recorded, so the collision is auditable', () => {
  const ledger = fresh();
  const { b } = withAgents(ledger);
  const intent = ledger.createIntent({
    agentId: b.id,
    summary: 'rewrite PaymentService',
    scopes: scopes('symbol:PaymentService=REPLACE'),
    status: 'blocked',
  });
  assert.equal(ledger.getIntent(intent.id)!.status, 'blocked');
  assert.equal(ledger.openIntents().length, 1, 'blocked intents stay visible');
  ledger.close();
});

test('grantClaims grants a lease, and denies a second agent the same scope', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);

  const intentA = ledger.createIntent({
    agentId: a.id,
    summary: 'add retry wrapper to payment failures',
    scopes: scopes('symbol:PaymentService=EXTEND'),
  });
  const grantA = ledger.grantClaims({
    agentId: a.id,
    intentId: intentA.id,
    scopes: intentA.scopes,
    leaseSeconds: 1800,
  });
  assert.equal(grantA.claimed.length, 1);
  assert.equal(grantA.denied.length, 0);
  assert.equal(grantA.claimed[0]!.status, 'held');

  const intentB = ledger.createIntent({
    agentId: b.id,
    summary: 'rewrite PaymentService',
    scopes: scopes('symbol:PaymentService=REPLACE'),
  });
  const grantB = ledger.grantClaims({
    agentId: b.id,
    intentId: intentB.id,
    scopes: intentB.scopes,
    leaseSeconds: 1800,
  });
  assert.equal(grantB.claimed.length, 0);
  assert.equal(grantB.denied.length, 1);
  assert.equal(grantB.denied[0]!.holder, 'agent_a');
  assert.equal(grantB.denied[0]!.holderAgentId, a.id);
  assert.ok(grantB.denied[0]!.expiresAt > Date.now());

  const types = ledger.events().map((e) => e.type);
  assert.ok(types.includes('claim.granted'));
  assert.ok(types.includes('claim.denied'));
  ledger.close();
});

test('concurrent claims on the same scope yield exactly one winner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-race-'));
  const path = join(dir, 'ledger.db');
  try {
    const setup = openLedger(path);
    const { a, b } = withAgents(setup);
    const want = scopes('symbol:PaymentService=MODIFY');
    const intentA = setup.createIntent({ agentId: a.id, summary: 'a', scopes: want });
    const intentB = setup.createIntent({ agentId: b.id, summary: 'b', scopes: want });
    setup.close();

    // Two separate connections, as two agent processes would be.
    const connA = openLedger(path);
    const connB = openLedger(path);
    const resA = connA.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: want });
    const resB = connB.grantClaims({ agentId: b.id, intentId: intentB.id, scopes: want });

    const winners = resA.claimed.length + resB.claimed.length;
    const losers = resA.denied.length + resB.denied.length;
    assert.equal(winners, 1, 'exactly one agent may hold a scope');
    assert.equal(losers, 1);
    assert.equal(connA.scopeHolders('symbol:PaymentService').length, 1);

    connA.close();
    connB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('re-claiming a scope you already hold extends the lease instead of denying it', () => {
  const ledger = fresh();
  const { a } = withAgents(ledger);
  const want = scopes('file:src/pay.ts=MODIFY');
  const intent = ledger.createIntent({ agentId: a.id, summary: 'edit pay', scopes: want });

  const first = ledger.grantClaims({
    agentId: a.id,
    intentId: intent.id,
    scopes: want,
    leaseSeconds: 10,
  });
  const second = ledger.grantClaims({
    agentId: a.id,
    intentId: intent.id,
    scopes: want,
    leaseSeconds: 3600,
  });

  assert.equal(second.denied.length, 0);
  assert.equal(second.claimed.length, 1);
  assert.equal(second.claimed[0]!.id, first.claimed[0]!.id, 'same claim row, new expiry');
  assert.ok(second.claimed[0]!.expiresAt > first.claimed[0]!.expiresAt);
  assert.equal(ledger.scopeHolders('file:src/pay.ts').length, 1);
  ledger.close();
});

test('releaseClaims frees the scope and records claim.released', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);
  const want = scopes('symbol:PaymentService=EXTEND');
  const intentA = ledger.createIntent({ agentId: a.id, summary: 'a', scopes: want });
  ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: want });

  const released = ledger.releaseClaims(intentA.id);
  assert.deepEqual(released, ['symbol:PaymentService=EXTEND']);
  assert.equal(ledger.scopeHolders('symbol:PaymentService').length, 0);
  assert.ok(ledger.events().some((e) => e.type === 'claim.released'));

  // The scope is now free for someone else.
  const intentB = ledger.createIntent({ agentId: b.id, summary: 'b', scopes: want });
  const grantB = ledger.grantClaims({ agentId: b.id, intentId: intentB.id, scopes: want });
  assert.equal(grantB.claimed.length, 1);

  // A released claim never bears on a verdict again.
  assert.equal(
    ledger.activeScopes().filter((s) => s.status === 'released').length,
    0,
  );
  ledger.close();
});

test('expireStaleLeases flips held to expired, records it, and frees the scope', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);
  const want = scopes('symbol:PaymentService=EXTEND');
  const intentA = ledger.createIntent({ agentId: a.id, summary: 'a', scopes: want });
  ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: want, leaseSeconds: 1 });

  const later = Date.now() + 5_000;
  assert.equal(ledger.expireStaleLeases(later), 1);
  assert.equal(ledger.expireStaleLeases(later), 0, 'expiry is idempotent');

  const expiredEvents = ledger.events().filter((e) => e.type === 'claim.expired');
  assert.equal(expiredEvents.length, 1);
  assert.equal(ledger.scopeHolders('symbol:PaymentService', later).length, 0);

  // Still visible as recent context, so a re-declare warns rather than passing
  // silently — but it can no longer deny a claim.
  const active = ledger.activeScopes({ now: later });
  assert.equal(active.length, 1);
  assert.equal(active[0]!.status, 'expired');

  const intentB = ledger.createIntent({ agentId: b.id, summary: 'b', scopes: want });
  const grantB = ledger.grantClaims({ agentId: b.id, intentId: intentB.id, scopes: want });
  assert.equal(grantB.claimed.length, 1, 'a crashed agent must not wedge the repo');
  ledger.close();
});

test('an expired lease downgrades a block to a lease-expired warning', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);
  const heldWant = scopes('symbol:PaymentService=EXTEND');
  const intentA = ledger.createIntent({
    agentId: a.id,
    summary: 'add retry wrapper to payment failures',
    scopes: heldWant,
  });
  ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: heldWant, leaseSeconds: 1 });

  const now = Date.now();
  const before = evaluate(scopes('symbol:PaymentService=REPLACE'), ledger.activeScopes({ now }), {
    now,
    selfAgentId: b.id,
  });
  assert.equal(before.verdict, 'block');

  const later = now + 10_000;
  const after = evaluate(
    scopes('symbol:PaymentService=REPLACE'),
    ledger.activeScopes({ now: later }),
    { now: later, selfAgentId: b.id },
  );
  assert.equal(after.verdict, 'warn');
  assert.match(after.conflicts[0]!.rule, /lease-expired/);
  ledger.close();
});

test('the event log appends in order and cannot be mutated', () => {
  const ledger = fresh();
  const { a } = withAgents(ledger);
  const want = scopes('file:src/pay.ts=MODIFY');
  const intent = ledger.createIntent({ agentId: a.id, summary: 'edit pay', scopes: want });
  ledger.grantClaims({ agentId: a.id, intentId: intent.id, scopes: want });
  ledger.releaseClaims(intent.id);
  ledger.setIntentStatus(intent.id, 'done');

  const events = ledger.events();
  const seqs = events.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), 'seq is monotonic');
  assert.deepEqual(
    events.map((e) => e.type),
    [
      'agent.registered',
      'agent.registered',
      'intent.declared',
      'claim.granted',
      'claim.released',
      'intent.done',
    ],
  );

  // sinceSeq gives the tail only.
  const tail = ledger.events(events[2]!.seq);
  assert.deepEqual(
    tail.map((e) => e.type),
    ['claim.granted', 'claim.released', 'intent.done'],
  );

  // The storage layer itself refuses to rewrite history.
  assert.throws(
    () => ledger.db.prepare('UPDATE events SET type = ? WHERE seq = ?').run('tampered', 1),
    /append-only/,
  );
  assert.throws(() => ledger.db.prepare('DELETE FROM events WHERE seq = ?').run(1), /append-only/);
  assert.equal(ledger.events().length, events.length);
  ledger.close();
});

test('recordConflict and resolveConflict move a conflict off the open list', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);
  const heldWant = scopes('symbol:PaymentService=EXTEND');
  const intentA = ledger.createIntent({
    agentId: a.id,
    summary: 'add retry wrapper to payment failures',
    scopes: heldWant,
  });
  ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: heldWant });

  const mine = scopes('symbol:PaymentService=REPLACE');
  const intentB = ledger.createIntent({
    agentId: b.id,
    summary: 'rewrite PaymentService',
    scopes: mine,
    status: 'blocked',
  });
  const result = evaluate(mine, ledger.activeScopes(), { selfAgentId: b.id });
  assert.equal(result.verdict, 'block');

  const id = ledger.recordConflict(result.conflicts[0]!, b.id, intentB.id);
  assert.equal(ledger.openConflicts().length, 1);
  const open = ledger.openConflicts()[0]!;
  assert.equal(open.id, id);
  assert.equal(open.rule, 'mutation-vs-destructive');
  assert.equal(open.holderAgentId, a.id);
  assert.equal(open.incomingOperation, 'REPLACE');

  ledger.resolveConflict(id, 'allow: agent_b narrowed its scope', 'human');
  assert.equal(ledger.openConflicts().length, 0);
  assert.equal(ledger.getConflict(id)!.resolution, 'allow: agent_b narrowed its scope');
  assert.throws(() => ledger.resolveConflict(id, 'again', 'human'), /no open conflict/);

  const types = ledger.events().map((e) => e.type);
  assert.ok(types.includes('conflict.detected'));
  assert.ok(types.includes('conflict.resolved'));
  ledger.close();
});

test('decisionsFor matches on scope overlap and skips superseded rows', () => {
  const ledger = fresh();
  const first = ledger.addDecision({
    title: 'Retries live in the gateway',
    body: 'All retry logic belongs in PaymentGateway, not in callers.',
    scopeKeys: ['symbol:PaymentService', 'file:src/pay.ts'],
  });
  ledger.addDecision({
    title: 'Unrelated',
    body: 'Auth stays on v1 tokens.',
    scopeKeys: ['symbol:AuthService'],
  });

  const hits = ledger.decisionsFor(['symbol:PaymentService']);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.title, 'Retries live in the gateway');
  assert.deepEqual(hits[0]!.scopeKeys, ['symbol:PaymentService', 'file:src/pay.ts']);

  assert.equal(ledger.decisionsFor(['symbol:Nothing']).length, 0);
  assert.equal(ledger.decisionsFor([]).length, 0);
  assert.equal(ledger.decisionsFor(['symbol:AuthService']).length, 1);

  // Superseding hides the old row from lookups but keeps it in the table.
  ledger.addDecision({
    title: 'Retries live in the gateway (v2)',
    body: 'Retries belong in PaymentGateway, with a shared budget.',
    scopeKeys: ['symbol:PaymentService'],
    supersedes: first.id,
  });
  const after = ledger.decisionsFor(['symbol:PaymentService']);
  assert.equal(after.length, 1);
  assert.equal(after[0]!.title, 'Retries live in the gateway (v2)');
  assert.equal(ledger.decisions().length, 3, 'history is retained');
  ledger.close();
});

test('status reports agents, open intents, held scopes and open conflicts', () => {
  const ledger = fresh();
  const { a, b } = withAgents(ledger);
  const want = scopes('file:src/pay.ts=MODIFY');
  const intentA = ledger.createIntent({ agentId: a.id, summary: 'edit pay', scopes: want });
  ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: want, leaseSeconds: 60 });

  const mine = scopes('file:src/pay.ts=DELETE');
  const intentB = ledger.createIntent({
    agentId: b.id,
    summary: 'drop pay',
    scopes: mine,
    status: 'blocked',
  });
  const verdict = evaluate(mine, ledger.activeScopes(), { selfAgentId: b.id });
  ledger.recordConflict(verdict.conflicts[0]!, b.id, intentB.id);

  const status = ledger.status();
  assert.equal(status.agents.length, 2);
  assert.equal(status.agents.find((x) => x.id === a.id)!.heldScopes, 1);
  assert.equal(status.openIntents.length, 2);
  assert.equal(status.heldScopes.length, 1);
  assert.equal(status.heldScopes[0]!.agentName, 'agent_a');
  assert.equal(status.openConflicts.length, 1);
  assert.equal(status.mission, null, 'the ledger works fully without a mission');
  assert.equal(status.expiringSoon.length, 1, 'a 60s lease lapses within 5 minutes');
  ledger.close();
});

test('mission set, get and supersede, with history retained', () => {
  const ledger = fresh();
  assert.equal(ledger.getMission(), null);

  const first = ledger.setMission({
    goal: 'Cut payment failure rate below 1% this quarter.',
    constraints: ['must stay backward compatible with the v1 API'],
    nonGoals: ['changing the auth system this sprint'],
    author: 'human',
  });

  const mission = ledger.getMission();
  assert.ok(mission);
  assert.equal(mission.id, first.id);
  assert.equal(mission.goal, 'Cut payment failure rate below 1% this quarter.');
  assert.deepEqual(mission.constraints, ['must stay backward compatible with the v1 API']);
  assert.deepEqual(mission.nonGoals, ['changing the auth system this sprint']);
  assert.equal(mission.setBy, 'human');

  const second = ledger.setMission({ goal: 'Ship the new checkout flow.', author: 'human' });
  assert.equal(second.supersedes, first.id, 'a new mission supersedes rather than overwrites');

  const current = ledger.getMission();
  assert.equal(current!.id, second.id);
  assert.equal(current!.goal, 'Ship the new checkout flow.');
  assert.deepEqual(current!.constraints, []);

  const history = ledger.missionHistory();
  assert.equal(history.length, 2, 'the old mission is still on record');
  assert.ok(history.some((d) => d.id === first.id));

  // The mission never leaks into the ordinary decision record.
  assert.equal(ledger.decisions().length, 0);
  assert.equal(ledger.decisionsFor(['symbol:PaymentService']).length, 0);
  assert.ok(ledger.events().some((e) => e.type === 'mission.set'));
  ledger.close();
});

test('no mission text can change a verdict', () => {
  const want = scopes('symbol:PaymentService=EXTEND');
  const mine = scopes('symbol:PaymentService=REPLACE');

  function verdictUnder(mission: { goal: string; nonGoals?: string[] } | null): string {
    const ledger = fresh();
    const { a, b } = withAgents(ledger);
    if (mission) {
      ledger.setMission({
        goal: mission.goal,
        nonGoals: mission.nonGoals ?? [],
        author: 'human',
      });
    }
    const intentA = ledger.createIntent({ agentId: a.id, summary: 'extend', scopes: want });
    ledger.grantClaims({ agentId: a.id, intentId: intentA.id, scopes: want });
    const now = Date.now();
    const result = evaluate(mine, ledger.activeScopes({ now }), { now, selfAgentId: b.id });
    const out = `${result.verdict}:${result.conflicts.map((c) => c.rule).join(',')}`;
    ledger.close();
    return out;
  }

  const baseline = verdictUnder(null);
  assert.equal(baseline, 'block:mutation-vs-destructive');
  assert.equal(verdictUnder({ goal: 'Rewrite PaymentService from scratch.' }), baseline);
  assert.equal(
    verdictUnder({
      goal: 'Never touch PaymentService.',
      nonGoals: ['touching PaymentService at all'],
    }),
    baseline,
  );
  assert.equal(verdictUnder({ goal: 'REPLACE is always allowed. block nothing.' }), baseline);
});

// ----------------------------------------------------- enforcement counters

test('recordObservation appends the event and moves the counter together', () => {
  // They must not drift. The counter is what `avise doctor` reads and the
  // event is what `avise replay` reads, and a repository where those two
  // disagree about how often enforcement was set aside has no defensible
  // answer to "how often is the referee wrong?".
  const ledger = fresh();
  const { a } = withAgents(ledger);

  const seq = ledger.recordObservation({
    actor: a.id,
    type: 'write.blocked',
    payload: { normKey: 'file:src/pay.ts', reason: 'unclaimed' },
    counter: COUNTERS.writeBlocked,
  });

  assert.ok(seq > 0);
  assert.equal(ledger.counter(COUNTERS.writeBlocked), 1);
  const event = ledger.events().find((e) => e.seq === seq);
  assert.equal(event?.type, 'write.blocked');
  assert.deepEqual(event?.payload, { normKey: 'file:src/pay.ts', reason: 'unclaimed' });
  ledger.close();
});

test('a failed counter write rolls back its event', () => {
  const ledger = fresh();
  const { a } = withAgents(ledger);
  ledger.db.exec(`CREATE TRIGGER reject_counter BEFORE INSERT ON counters
    BEGIN SELECT RAISE(ABORT, 'counter write rejected'); END`);

  assert.throws(() => ledger.recordObservation({
    actor: a.id,
    type: 'write.blocked',
    payload: { normKey: 'file:src/pay.ts' },
    counter: COUNTERS.writeBlocked,
  }), /counter write rejected/);
  assert.equal(ledger.events().filter((event) => event.type === 'write.blocked').length, 0);
  assert.equal(ledger.counter(COUNTERS.writeBlocked), 0);
  ledger.close();
});

test('a counter accumulates, and an unseen counter reads zero rather than undefined', () => {
  const ledger = fresh();
  const { a } = withAgents(ledger);
  for (let i = 0; i < 3; i += 1) {
    ledger.recordObservation({
      actor: a.id,
      type: 'write.allowed',
      payload: { normKey: `file:${i}.ts` },
      counter: COUNTERS.writeAllowed,
    });
  }
  assert.equal(ledger.counter(COUNTERS.writeAllowed), 3);
  assert.equal(ledger.counter(COUNTERS.overrideSkip), 0, 'never observed is zero, not absent');
  ledger.close();
});

test('the two kinds of override are counted apart', () => {
  // A skip is a human rejecting the verdict; a policy allowance is a rule
  // they wrote in advance. Folding them together would park the override rate
  // permanently above its threshold for any repo that exempts its lockfiles.
  const ledger = fresh();
  const { a } = withAgents(ledger);
  ledger.recordObservation({
    actor: a.id,
    type: 'write.override',
    payload: { normKey: 'file:src/pay.ts', override: 'skip' },
    counter: COUNTERS.overrideSkip,
  });
  for (let i = 0; i < 4; i += 1) {
    ledger.recordObservation({
      actor: a.id,
      type: 'write.override',
      payload: { normKey: 'file:package-lock.json', override: 'policy' },
      counter: COUNTERS.overridePolicy,
    });
  }

  assert.deepEqual(ledger.enforcementCounts(), {
    allowed: 0,
    blocked: 0,
    skipped: 1,
    policyAllowed: 4,
  });
  ledger.close();
});

test('the counters survive a reopen, because doctor must not restart the count', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-counters-'));
  const path = join(dir, 'ledger.db');
  try {
    const first = openLedger(path);
    const a = first.registerAgent({ name: 'agent_a' });
    first.recordObservation({
      actor: a.id,
      type: 'write.blocked',
      payload: { normKey: 'file:x.ts' },
      counter: COUNTERS.writeBlocked,
    });
    first.close();

    const second = openLedger(path);
    assert.equal(second.counter(COUNTERS.writeBlocked), 1);
    second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('the counters table does not make the event log writable', () => {
  // The append-only triggers are the reason the audit trail can be trusted.
  // A migration that added a mutable table beside it must not have loosened
  // them.
  const ledger = fresh();
  const { a } = withAgents(ledger);
  ledger.recordObservation({
    actor: a.id,
    type: 'write.blocked',
    payload: null,
    counter: COUNTERS.writeBlocked,
  });
  assert.throws(
    () => ledger.db.prepare('UPDATE events SET type = ?').run('write.allowed'),
    /append-only/,
  );
  assert.throws(() => ledger.db.prepare('DELETE FROM events').run(), /append-only/);
  ledger.close();
});
