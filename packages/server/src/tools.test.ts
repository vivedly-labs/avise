import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import { RemoteBackend } from './backend/remote.js';
import { createRequestHandler, establishJoinToken } from './http.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import type { AviseContext } from './server.js';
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
const REAL_NOW = (): number => Date.now();
const relayClock: { now: () => number } = { now: REAL_NOW };

const TEST_PATHS = {
  repoRoot: '/tmp/avise-test',
  aviseDir: '/tmp/avise-test/.avise',
  dbPath: ':memory:',
  dbSource: 'flag' as const,
};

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
// remote: a real relay on an ephemeral port, driven over a real socket
// ---------------------------------------------------------------------------

interface Relay {
  base: string;
  joinToken: string;
  ledger: Ledger;
  close: () => Promise<void>;
}

/**
 * Starts a relay over an in-memory ledger.
 *
 * A real `node:http` server and a real socket, for the same reason `auth.ts`'s
 * tests use one: a hand-rolled imitation of the routing proves nothing about
 * the server anyone runs, and this is where that distinction decides whether
 * an agent can write.
 */
async function startRelay(): Promise<Relay> {
  const ledger = openLedger(':memory:');
  const backend = new LocalBackend(ledger);
  // The relay's clock, held apart from whatever the client's `Date.now` says.
  backend.now = async () => relayClock.now();
  const ctx: AviseContext = {
    backend,
    tools: new AviseTools(backend, policy()),
    policy: policy(),
    paths: TEST_PATHS,
  };
  const joinToken = await establishJoinToken(ctx);
  const server: Server = createHttpServer(createRequestHandler(ctx));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    joinToken,
    ledger,
    close: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      ledger.close();
    },
  };
}

/**
 * A relay-backed harness.
 *
 * One client per agent, because one `RemoteBackend` holds one agent's
 * credential and the relay refuses a call that names a different agent. That
 * is not a limitation the harness works around — it is the property `auth.ts`
 * exists for, and `relay.test.ts` asserts it directly.
 */
async function remoteHarness(over: Partial<Policy> = {}): Promise<SuiteHarness> {
  const relay = await startRelay();
  const clients = new Map<string, AviseTools>();

  const fresh = (): AviseTools =>
    new AviseTools(
      new RemoteBackend({ url: relay.base, token: relay.joinToken }),
      policy(over),
    );

  const enrol = async (name: string): Promise<string> => {
    const tools = fresh();
    const id = (await tools.registerAgent({ name, model: 'claude-opus-5' })).data.agent_id;
    clients.set(id, tools);
    return id;
  };

  const a = await enrol('agent_a');
  const b = await enrol('agent_b');

  return {
    ledger: relay.ledger,
    a,
    b,
    as: (agentId: string) => {
      const tools = clients.get(agentId);
      assert.ok(tools, `no relay client for agent ${agentId}`);
      return tools;
    },
    fresh,
    dispose: relay.close,
  };
}

// ---------------------------------------------------------------------------
// the suite, twice
// ---------------------------------------------------------------------------

runToolsSuite('local', localHarness);
runToolsSuite('relay', remoteHarness);

// ---------------------------------------------------------------------------
// parity, and the clock
// ---------------------------------------------------------------------------

/** Replaces the parts of a rendered block that legitimately differ per run. */
function normalize(text: string): string {
  return text
    .replace(/\(claimed .+ ago, lease expir\w+ in .+\)/g, '(claimed T ago, expires in T)')
    .replace(/\(claimed .+ ago, lease expired .+ ago\)/g, '(claimed T ago, expired T ago)')
    .replace(/intent [0-9a-f-]{36}/g, 'intent <id>');
}

/**
 * The same ledger state must yield the same words, whichever backend answered.
 *
 * Not just the same `verdict` field: the rendered text is what the agent acts
 * on, and the text is where a second formatter would show up. `RemoteBackend`
 * reproduces the relay's message rather than re-rendering it, and this is the
 * test that holds it to that.
 */
test('a block reads byte-identically through SQLite and through a relay', async () => {
  const texts: string[] = [];
  const payloads: string[] = [];

  for (const harness of [localHarness, remoteHarness]) {
    const h = await harness();
    try {
      await agentAHolds(h.as(h.a), h.a);
      const result = await h.as(h.b).declareIntent({
        agent_id: h.b,
        summary: 'rewrite PaymentService from scratch',
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      texts.push(normalize(result.text));
      const c = result.data.conflicts[0]!;
      payloads.push(
        JSON.stringify({
          verdict: result.data.verdict,
          rule: c.rule,
          scope: c.scope,
          holder: c.holder,
          holder_operation: c.holder_operation,
          your_operation: c.your_operation,
          holder_intent: c.holder_intent,
          lease_expired: c.lease_expired,
          next_step: result.data.next_step,
          message: normalize(c.message),
        }),
      );
    } finally {
      await h.dispose();
    }
  }

  assert.equal(texts[0], texts[1], 'the rendered block must not depend on the backend');
  assert.equal(payloads[0], payloads[1], 'the structured verdict must not depend on the backend');
});

/**
 * A clock-skewed client reaches the same verdict as an unskewed one.
 *
 * The skew is an hour and the lease is thirty minutes, so this is not a
 * cosmetic difference: a client that timed the holder's lease by its own clock
 * would see it as long expired, downgrade the block to a
 * `lease-expired:mutation-vs-destructive` warning, and let the agent write
 * over work that is still in progress. `RemoteBackend` never sends a timestamp
 * and the tools take `now` from the relay, so the verdict does not move.
 *
 * `Date.now` is stubbed rather than injected on purpose: the point is that
 * nothing on the client path reads it at all. Reinstating `now: Date.now()` in
 * `activeScopes`, or a `Date.now()` anywhere in `tools.ts`, fails here.
 */
test('a clock-skewed client gets the same verdict as an unskewed one', async () => {
  const h = await remoteHarness();
  const realNow = Date.now;
  // The relay keeps the true clock while the client's is moved below.
  relayClock.now = () => realNow();
  try {
    await agentAHolds(h.as(h.a), h.a);

    const unskewed = await h.as(h.b).declareIntent({
      agent_id: h.b,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    // An hour ahead of the relay. The holder's 30-minute lease would look
    // long gone to anyone trusting this clock.
    const SKEW_MS = 60 * 60 * 1000;
    Date.now = () => realNow() + SKEW_MS;
    const skewed = await h.as(h.b).declareIntent({
      agent_id: h.b,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    Date.now = realNow;

    assert.equal(skewed.data.verdict, unskewed.data.verdict);
    assert.equal(skewed.data.verdict, 'blocked');

    const a = unskewed.data.conflicts[0]!;
    const b = skewed.data.conflicts[0]!;
    assert.equal(b.rule, a.rule);
    assert.equal(b.rule, 'mutation-vs-destructive', 'not downgraded to lease-expired');
    assert.equal(b.lease_expired, false);
    assert.equal(b.lease_expires_in !== null, true);

    // Timings are rendered from the relay's clock too, so the skew cannot
    // reach them either: an hour-ahead client would read "claimed 1h ago".
    assert.match(a.claimed_ago, /^\d+s$/);
    assert.match(b.claimed_ago, /^\d+s$/, 'the holder was not claimed an hour ago');
    assert.equal(normalize(b.message), normalize(a.message));
  } finally {
    Date.now = realNow;
    relayClock.now = REAL_NOW;
    await h.dispose();
  }
});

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
