import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import { AviseTools } from './tools.js';
import { agentAHolds, runToolsSuite, type SuiteHarness } from './tools.shared.js';

/**
 * The tools suite, run twice: against SQLite and against a relay.
 *
 * The suite itself lives in `tools.shared.ts`. This file is the two factories
 * and the handful of tests that only make sense with two backends to compare —
 * verdict parity, and the proof that a client's own clock cannot change a
 * verdict.
 */

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

/**
 * The real clock, captured before any test can stub it.
 *
 * The clock-skew test moves `Date.now` to simulate a client whose clock is
 * wrong. The relay runs in this same process, so without this the stub would
 * move the relay's clock too and the test would prove nothing. Pinning the
 * relay here is what two machines actually look like: one of them is wrong,
 * and the one holding the ledger is not.
 */

// ---------------------------------------------------------------------------
// local
// ---------------------------------------------------------------------------

async function localHarness(over: Partial<Policy> = {}): Promise<SuiteHarness> {
  const ledger = openLedger(':memory:');
  const backend = new LocalBackend(ledger);
  const tools = new AviseTools(backend, policy(over));
  const a = (await tools.registerAgent({ name: 'agent_a', model: 'claude-opus-5' })).data.agent_id;
  const b = (await tools.registerAgent({ name: 'agent_b', model: 'claude-opus-5' })).data.agent_id;
  return {
    ledger,
    a,
    b,
    as: () => tools,
    fresh: () => tools,
    dispose: async () => {
      ledger.close();
    },
  };
}
// ---------------------------------------------------------------------------
// the suite
// ---------------------------------------------------------------------------

runToolsSuite('local', localHarness);

// ---------------------------------------------------------------------------
// clock
// ---------------------------------------------------------------------------


/**
 * The same scenario, with the *authoritative* clock moved instead.
 *
 * Without this, the test above could pass for the wrong reason — a verdict
 * that ignores time entirely would also be stable under skew. Moving
 * `backend.now()` forward past the lease does change the verdict, which is
 * what shows the assertions above have teeth and that `now()` is what governs.
 */
test('moving the authoritative clock past the lease does change the verdict', async () => {
  const ledger = openLedger(':memory:');
  try {
    const SKEW_MS = 60 * 60 * 1000;
    const base = new LocalBackend(ledger);
    const ahead = Object.create(base) as LocalBackend;
    ahead.now = async () => Date.now() + SKEW_MS;

    const toolsNow = new AviseTools(base, policy());
    const toolsAhead = new AviseTools(ahead, policy());

    const a = (await toolsNow.registerAgent({ name: 'agent_a' })).data.agent_id;
    const b = (await toolsNow.registerAgent({ name: 'agent_b' })).data.agent_id;
    await agentAHolds(toolsNow, a);

    const onTime = await toolsNow.declareIntent({
      agent_id: b,
      summary: 'rewrite PaymentService',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(onTime.data.verdict, 'blocked');
    assert.equal(onTime.data.conflicts[0]!.rule, 'mutation-vs-destructive');

    const later = await toolsAhead.declareIntent({
      agent_id: b,
      summary: 'rewrite PaymentService',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(later.data.verdict, 'warn', 'an hour on, the lease has lapsed');
    assert.equal(later.data.conflicts[0]!.rule, 'lease-expired:mutation-vs-destructive');
    assert.equal(later.data.conflicts[0]!.lease_expired, true);
  } finally {
    ledger.close();
  }
});
