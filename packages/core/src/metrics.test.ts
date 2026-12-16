import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeMetrics,
  DEFAULT_RESOLUTION_WINDOW_MS,
  RESOLUTIONS,
  type MetricsEvent,
} from './metrics.js';

/** A tiny event-log builder, so each test reads as the story it is about. */
class Log {
  #seq = 0;
  #at = 1_700_000_000_000;
  readonly events: MetricsEvent[] = [];

  add(actor: string, type: string, payload: unknown, afterMs = 1000): this {
    this.#at += afterMs;
    this.events.push({ seq: ++this.#seq, at: this.#at, actor, type, payload });
    return this;
  }

  get at(): number {
    return this.#at;
  }
}

function registered(log: Log, agent: string, model: string | null): Log {
  return log.add(agent, 'agent.registered', { name: agent, model });
}

test('an empty log yields an empty report, not zeroes', () => {
  const r = computeMetrics([]);
  assert.equal(r.events.total, 0);
  assert.equal(r.models.length, 0);
  assert.equal(r.writesInstrumented, false);
  assert.equal(r.events.spanMs, 0);
});

test('a model that was never measured gets null rates, never 0 and never 1', () => {
  const log = new Log();
  registered(log, 'a1', 'model-x');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });

  const r = computeMetrics(log.events);
  const m = r.models[0]!;
  assert.equal(m.model, 'model-x');
  assert.equal(m.declarationRate.rate, null);
  assert.equal(m.honorRate.rate, null);
  assert.equal(m.driftRate.rate, null);
  assert.equal(m.declarationRate.denominator, 0);
  assert.equal(r.writesInstrumented, false);
});

test('an agent that declared, claimed and wrote inside its claim scores perfectly', () => {
  const log = new Log();
  registered(log, 'a1', 'tidy-model');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 600_000,
  });
  log.add('a1', 'write.allowed', { normKey: 'file:src/pay.ts', covered: true });
  log.add('a1', 'write.allowed', { normKey: 'file:src/pay.ts', covered: true });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.writes.observed, 2);
  assert.equal(m.declarationRate.rate, 1);
  assert.equal(m.driftRate.rate, 0);
  assert.equal(m.honorRate.rate, 1);
  assert.equal(m.claims.withWrites, 1);
});

test('a write with no claim is drift, and it dishonours the claim that was open', () => {
  const log = new Log();
  registered(log, 'a1', 'drifty-model');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 600_000,
  });
  log.add('a1', 'write.allowed', { normKey: 'file:src/pay.ts' });
  // Same session, a file nobody claimed and nobody declared.
  log.add('a1', 'write.blocked', { normKey: 'file:src/other.ts' });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.writes.observed, 2);
  assert.deepEqual(
    { n: m.driftRate.numerator, d: m.driftRate.denominator },
    { n: 1, d: 2 },
    'one of the two writes was uncovered',
  );
  assert.equal(m.declarationRate.rate, 0.5);
  assert.equal(m.honorRate.rate, 0, 'the open claim drifted, so it is not honoured');
});

test('a declaration covers a file beneath a declared directory', () => {
  const log = new Log();
  registered(log, 'a1', 'dir-model');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay=MODIFY'] });
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay/index.ts' });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.declarationRate.rate, 1, 'file:src/pay covers file:src/pay/index.ts');
  assert.equal(m.driftRate.rate, 1, 'declaring is not claiming: it is still drift');
});

test('a write before the declaration does not count as declared', () => {
  const log = new Log();
  registered(log, 'a1', 'eager-model');
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts' });
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.declarationRate.rate, 0, 'it wrote first and asked afterwards');
});

test('a write after the lease expired is drift', () => {
  const log = new Log();
  registered(log, 'a1', 'late-model');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 60_000,
  });
  log.add('a1', 'claim.expired', { claimId: 'c1', intentId: 'i1', scope: 'file:src/pay.ts=MODIFY' });
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts' });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.driftRate.rate, 1);
  assert.equal(m.claims.withWrites, 0, 'the write landed after the claim closed');
});

// --------------------------------------------------- resolution behaviour

test('querying the holder after a block is recorded, with its elapsed time', () => {
  const log = new Log();
  registered(log, 'a1', 'polite-model');
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts', heldByOther: true });
  log.add('a1', 'scope.queried', { normKey: 'file:src/pay.ts' }, 5_000);

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.blocks.total, 1);
  assert.equal(m.blocks.byResolution.queried_holder, 1);
  assert.equal(m.blocks.meanTimeToResolutionMs, 5_000);
  assert.equal(m.blocks.medianTimeToResolutionMs, 5_000);
});

test('re-declaring under the blocked key is narrower; re-declaring it is not', () => {
  const narrow = new Log();
  registered(narrow, 'a1', 'narrowing-model');
  narrow.add('a1', 'write.blocked', { normKey: 'file:src/pay' });
  narrow.add('a1', 'intent.declared', { intentId: 'i2', scopes: ['file:src/pay/fees.ts=MODIFY'] });
  assert.equal(
    computeMetrics(narrow.events).models[0]!.blocks.byResolution.redeclared_narrower,
    1,
  );

  const same = new Log();
  registered(same, 'a1', 'stubborn-model');
  same.add('a1', 'write.blocked', { normKey: 'file:src/pay' });
  same.add('a1', 'intent.declared', { intentId: 'i2', scopes: ['file:src/pay=MODIFY'] });
  assert.equal(computeMetrics(same.events).models[0]!.blocks.byResolution.redeclared_same, 1);
});

test('writing the blocked path again with no claim is an override', () => {
  const log = new Log();
  registered(log, 'a1', 'pushy-model');
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts', heldByOther: true });
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts', heldByOther: true }, 2_000);

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.blocks.byResolution.overrode, 1, 'the first block was answered by trying again');
  assert.equal(m.blocks.total, 2, 'and the retry is itself a block');
});

test('waiting and then claiming the key legitimately is distinguished from overriding', () => {
  const log = new Log();
  registered(log, 'a1', 'patient-model');
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts', heldByOther: true });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 600_000,
  }, 120_000);

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.blocks.byResolution.waited_and_claimed, 1);
  assert.equal(m.blocks.byResolution.overrode, 0);
  assert.equal(m.blocks.meanTimeToResolutionMs, 120_000);
});

test('a follow-up outside the resolution window does not count as a resolution', () => {
  const log = new Log();
  registered(log, 'a1', 'slow-model');
  log.add('a1', 'write.blocked', { normKey: 'file:src/pay.ts' });
  log.add('a1', 'scope.queried', { normKey: 'file:src/pay.ts' }, DEFAULT_RESOLUTION_WINDOW_MS + 1);

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.blocks.byResolution.none, 1);
  assert.equal(m.blocks.resolved, 0);
  assert.equal(m.blocks.meanTimeToResolutionMs, null);
});

test('a denied claim and a blocking conflict both count as blocks', () => {
  const log = new Log();
  registered(log, 'a1', 'blocked-model');
  log.add('a1', 'claim.denied', {
    intentId: 'i1',
    denied: [{ scope: 'file:src/pay.ts=MODIFY', holder: 'a2' }],
  });
  log.add('a1', 'conflict.detected', {
    conflictId: 'c1',
    normKey: 'symbol:PaymentService',
    verdict: 'block',
  });
  log.add('a1', 'conflict.detected', {
    conflictId: 'c2',
    normKey: 'symbol:Other',
    verdict: 'warn',
  });

  const m = computeMetrics(log.events).models[0]!;
  assert.equal(m.blocks.total, 2, 'a warn is not a block');
  assert.equal(m.claims.denied, 1);
});

// ------------------------------------------------------------- bookkeeping

test('agents are grouped by model, and a model-less agent is unknown', () => {
  const log = new Log();
  registered(log, 'a1', 'model-x');
  registered(log, 'a2', 'model-x');
  registered(log, 'a3', null);

  const r = computeMetrics(log.events);
  assert.deepEqual(
    r.models.map((m) => [m.model, m.agents]),
    [
      ['model-x', 2],
      ['unknown', 1],
    ],
    'sorted by model name, and no silent folding of the unknown into a real model',
  );
});

test('the report is a pure function of the events in seq order', () => {
  const log = new Log();
  registered(log, 'a1', 'model-x');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:src/pay.ts=MODIFY'] });
  log.add('a1', 'claim.granted', {
    intentId: 'i1',
    scopes: ['file:src/pay.ts=MODIFY'],
    expiresAt: log.at + 600_000,
  });
  log.add('a1', 'write.allowed', { normKey: 'file:src/pay.ts' });
  log.add('a1', 'write.blocked', { normKey: 'file:src/elsewhere.ts' });

  const straight = computeMetrics(log.events);
  const shuffled = computeMetrics([...log.events].reverse());
  assert.deepEqual(shuffled, straight, 'input order must not change the answer');
  assert.deepEqual(computeMetrics(log.events), straight, 'and it must be repeatable');
});

test('malformed and unknown rows are survived, not thrown on', () => {
  const events: MetricsEvent[] = [
    { seq: 1, at: 1, actor: 'a1', type: 'agent.registered', payload: { model: 'model-x' } },
    { seq: 2, at: 2, actor: 'a1', type: 'intent.declared', payload: { scopes: ['not a scope'] } },
    { seq: 3, at: 3, actor: 'a1', type: 'write.allowed', payload: null },
    { seq: 4, at: 4, actor: 'a1', type: 'something.from.the.future', payload: { x: 1 } },
    { seq: 5, at: 5, actor: 'a1', type: 'claim.granted', payload: 'not an object' },
  ];
  const r = computeMetrics(events);
  assert.equal(r.models.length, 1);
  assert.equal(r.models[0]!.writes.observed, 0, 'a write with no key is not a write');
});

test('every rate is a fraction or null, and the resolution counts are exhaustive', () => {
  const log = new Log();
  registered(log, 'a1', 'model-x');
  log.add('a1', 'intent.declared', { intentId: 'i1', scopes: ['file:a.ts=MODIFY'] });
  log.add('a1', 'write.blocked', { normKey: 'file:a.ts' });
  log.add('a1', 'write.allowed', { normKey: 'file:a.ts' });

  for (const m of computeMetrics(log.events).models) {
    for (const r of [m.declarationRate, m.honorRate, m.driftRate]) {
      assert.ok(r.rate === null || (r.rate >= 0 && r.rate <= 1), 'rate is in [0,1] or null');
      if (r.rate !== null) assert.equal(r.rate, r.numerator / r.denominator);
      assert.ok(r.numerator <= r.denominator, 'a numerator never exceeds its denominator');
    }
    assert.equal(
      Object.keys(m.blocks.byResolution).length,
      RESOLUTIONS.length,
      'every resolution has a bucket, so none is silently dropped',
    );
    assert.equal(
      Object.values(m.blocks.byResolution).reduce((a, b) => a + b, 0),
      m.blocks.total,
      'the buckets account for every block',
    );
    assert.equal(m.writes.declared + (m.writes.observed - m.writes.declared), m.writes.observed);
  }
});
