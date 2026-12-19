import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import {
  RelayError,
  RelayMethodUnavailableError,
  RelayUnreachableError,
  RemoteBackend,
} from './backend/remote.js';
import { WIRE_METHODS } from './backend/wire.js';
import { createRequestHandler, establishJoinToken } from './http.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import { callTool, type AviseContext } from './server.js';
import { AviseTools } from './tools.js';
import { textOf } from './tools.shared.js';

/**
 * The relay, from both ends.
 *
 * `tools.test.ts` proves that a relay-backed client reaches the same verdicts
 * as a local one. This file covers what only exists because there is a
 * network: what must never go over it, what happens when it is not there, and
 * what one agent must not be able to do to another through it.
 */

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

interface Harness {
  base: string;
  joinToken: string;
  ledger: Ledger;
  close: () => Promise<void>;
}

async function startRelay(): Promise<Harness> {
  const ledger = openLedger(':memory:');
  const backend = new LocalBackend(ledger);
  const ctx: AviseContext = {
    backend,
    tools: new AviseTools(backend, policy()),
    policy: policy(),
    paths: {
      repoRoot: '/tmp/avise-test',
      aviseDir: '/tmp/avise-test/.avise',
      dbPath: ':memory:',
      dbSource: 'flag',
    },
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

/** One raw relay RPC call, so a test can send what a client never would. */
async function rpc(
  base: string,
  method: string,
  token: string,
  args: unknown[],
): Promise<{ status: number; body: { result?: unknown; error?: string; hint?: string } }> {
  const response = await fetch(`${base}/backend/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ args }),
  });
  return { status: response.status, body: (await response.json()) as { result?: unknown } };
}

/** Enrols an agent the way the proxy does, and returns its own token. */
async function enrol(
  h: Harness,
  name: string,
): Promise<{ agentId: string; token: string; tools: AviseTools }> {
  const backend = new RemoteBackend({ url: h.base, token: h.joinToken });
  const tools = new AviseTools(backend, policy());
  const result = await tools.registerAgent({ name });
  return { agentId: result.data.agent_id, token: result.data.token, tools };
}

// ---------------------------------------------------------------------------
// what must never cross the wire
// ---------------------------------------------------------------------------

test('RemoteBackend never sends a timestamp, even when the tools pass one', async () => {
  const sent: Array<{ url: string; body: string }> = [];
  const STAMP = 1234567890123;

  const fakeFetch: typeof globalThis.fetch = async (input, init) => {
    sent.push({ url: String(input), body: String(init?.body ?? '') });
    return new Response(JSON.stringify({ result: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const backend = new RemoteBackend({
    url: 'http://relay.invalid',
    token: 'x'.repeat(64),
    fetch: fakeFetch,
  });

  await backend.activeScopes({ excludeAgentId: 'agent-1', now: STAMP });
  await backend.scopeHolders('symbol:PaymentService', STAMP);

  assert.equal(sent.length, 2);
  for (const call of sent) {
    assert.doesNotMatch(call.body, /1234567890123/, `a timestamp reached the wire: ${call.body}`);
    assert.doesNotMatch(call.body, /"now"/, `a now field reached the wire: ${call.body}`);
  }
  // The filter it *does* forward, so the test is not passing by sending nothing.
  assert.match(sent[0]!.body, /agent-1/);
});

test('the relay refuses every credential method, whoever asks', async () => {
  const h = await startRelay();
  try {
    const agent = await enrol(h, 'agent_a');

    const neverExposed = Object.entries(WIRE_METHODS)
      .filter(([, spec]) => spec.exposure === 'never')
      .map(([name]) => name);
    assert.ok(neverExposed.includes('setAgentTokenHash'));
    assert.ok(neverExposed.includes('agentIdForTokenHash'));
    assert.ok(neverExposed.includes('serverSecretHash'));

    for (const method of neverExposed) {
      for (const token of [agent.token, h.joinToken]) {
        const { status, body } = await rpc(h.base, method, token, ['x', 'y']);
        assert.equal(status, 403, `${method} must not be served`);
        assert.match(body.error ?? '', /does not expose/);
      }
    }

    // And the client refuses to even try, rather than inventing a wire call.
    const backend = new RemoteBackend({ url: h.base, token: h.joinToken });
    await assert.rejects(
      () => backend.setAgentTokenHash('agent-1', 'f'.repeat(64)),
      (err: unknown) =>
        err instanceof RelayMethodUnavailableError && /not available over a relay/.test(err.message),
    );
    await assert.rejects(() => backend.serverSecretHash('join'), RelayMethodUnavailableError);
  } finally {
    await h.close();
  }
});

test('a credential hash is never an argument on any exposed method', () => {
  // Restated as a property of the catalogue rather than of one call: the only
  // verb that wrote a token hash is gone from the tools' path entirely, and
  // issuance crosses the seam as a plaintext the relay generates.
  for (const [name, spec] of Object.entries(WIRE_METHODS)) {
    if (spec.exposure === 'never') continue;
    assert.doesNotMatch(name, /TokenHash|SecretHash/, `${name} must not be exposed`);
  }
});

// ---------------------------------------------------------------------------
// one agent may not act as another
// ---------------------------------------------------------------------------

test('an enrolled agent cannot declare an intent in another agent’s name', async () => {
  const h = await startRelay();
  try {
    const a = await enrol(h, 'agent_a');
    const b = await enrol(h, 'agent_b');

    // agent_b's credential, agent_a's identity in the arguments.
    const forged = await rpc(h.base, 'createIntent', b.token, [
      { agentId: a.agentId, summary: 'I am agent_a and I approve this', scopes: [] },
    ]);
    assert.equal(forged.status, 403);
    assert.match(forged.body.error ?? '', /may not act as/);
    assert.match(forged.body.hint ?? '', /only ever act as itself/);

    // Nothing was written, so no other agent can read the forged plan.
    assert.equal(h.ledger.openIntents().length, 0);

    // The same, through every other verb that names an agent directly.
    const touch = await rpc(h.base, 'touchAgent', b.token, [a.agentId]);
    assert.equal(touch.status, 403);
    const event = await rpc(h.base, 'appendEvent', b.token, [a.agentId, 'intent.done', {}]);
    assert.equal(event.status, 403);
    assert.equal(
      h.ledger.events().some((e) => e.type === 'intent.done'),
      false,
      'no event was written in another agent’s name',
    );
  } finally {
    await h.close();
  }
});

test('an enrolled agent cannot touch an intent it does not own', async () => {
  const h = await startRelay();
  try {
    const a = await enrol(h, 'agent_a');
    const b = await enrol(h, 'agent_b');

    const declared = await a.tools.declareIntent({
      agent_id: a.agentId,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await a.tools.claimScope({
      agent_id: a.agentId,
      intent_id: declared.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    assert.equal(h.ledger.scopeHolders('symbol:PaymentService').length, 1);

    const stolen = await rpc(h.base, 'releaseClaims', b.token, [declared.data.intent_id]);
    assert.equal(stolen.status, 403);
    assert.match(stolen.body.error ?? '', /belongs to another agent/);

    const restatus = await rpc(h.base, 'setIntentStatus', b.token, [
      declared.data.intent_id,
      'done',
    ]);
    assert.equal(restatus.status, 403);

    // agent_a still holds it, which is the point.
    assert.equal(h.ledger.scopeHolders('symbol:PaymentService').length, 1);
    assert.equal(h.ledger.getIntent(declared.data.intent_id)!.status, 'open');
  } finally {
    await h.close();
  }
});

test('enrolment needs the join token, and a credential is issued once', async () => {
  const h = await startRelay();
  try {
    const a = await enrol(h, 'agent_a');

    // An enrolled agent cannot mint another identity with its own token.
    const minted = await rpc(h.base, 'registerAgent', a.token, [{ name: 'agent_impostor' }]);
    assert.equal(minted.status, 403);
    assert.match(minted.body.error ?? '', /requires the server join token/);

    // Nor re-issue a credential for an agent that already has one, which is
    // what would let the join token rebind an established identity.
    const reissued = await rpc(h.base, 'issueAgentToken', h.joinToken, [a.agentId]);
    assert.notEqual(reissued.status, 200);
    assert.match(reissued.body.error ?? '', /already has a credential/);

    // The original token still resolves to the original agent.
    const mission = await rpc(h.base, 'getMission', a.token, []);
    assert.equal(mission.status, 200);
  } finally {
    await h.close();
  }
});

test('the clock takes either credential, and still refuses an unknown one', async () => {
  const h = await startRelay();
  try {
    const agent = await enrol(h, 'agent_a');

    // `now` is the one method marked `any`: the relay's clock is not secret,
    // and `avise doctor` has to measure skew holding nothing but the join
    // token. Both real credentials work.
    for (const token of [agent.token, h.joinToken]) {
      const { status, body } = await rpc(h.base, 'now', token, []);
      assert.equal(status, 200);
      assert.equal(typeof body.result, 'number');
    }

    // A token that is neither is refused, and told so in those terms — not
    // sent looking for the join token, which it would not help it to find.
    const bogus = await rpc(h.base, 'now', 'c'.repeat(64), []);
    assert.equal(bogus.status, 403);
    assert.match(bogus.body.error ?? '', /unknown token/);
    assert.match(bogus.body.hint ?? '', /either the server join token or an agent/);
    assert.match(bogus.body.hint ?? '', /rotates/);

    // `any` applies to the clock alone. An agent action still needs an agent.
    const mission = await rpc(h.base, 'getMission', h.joinToken, []);
    assert.equal(mission.status, 403);
    assert.match(mission.body.error ?? '', /unknown token/);
  } finally {
    await h.close();
  }
});

test('a relay RPC call with no credential is 401, and GET is refused', async () => {
  const h = await startRelay();
  try {
    const bare = await fetch(`${h.base}/backend/now`, { method: 'POST' });
    assert.equal(bare.status, 401);
    assert.equal(bare.headers.get('www-authenticate'), 'Bearer realm="avise"');

    const agent = await enrol(h, 'agent_a');
    const read = await fetch(`${h.base}/backend/now`, {
      method: 'GET',
      headers: { authorization: `Bearer ${agent.token}` },
    });
    assert.equal(read.status, 405);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// when the relay is not there
// ---------------------------------------------------------------------------

/** A URL nothing is listening on: bound, read, then released. */
async function deadUrl(): Promise<string> {
  const server = createHttpServer(() => {});
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((done) => server.close(() => done()));
  return `http://127.0.0.1:${port}`;
}

test('an unreachable relay is a refusal that names it, and never a clear verdict', async () => {
  const url = await deadUrl();
  const tools = new AviseTools(new RemoteBackend({ url, token: 'a'.repeat(64) }), policy());

  for (const [name, args] of [
    ['declare_intent', { agent_id: 'agent-1', summary: 'x', scopes: ['file:a.ts=MODIFY'] }],
    ['check_conflicts', { agent_id: 'agent-1', scopes: ['file:a.ts=MODIFY'] }],
    ['query_scope', { scope: 'symbol:PaymentService' }],
  ] as const) {
    const result = await callTool(tools, name, args as Record<string, unknown>);
    const text = textOf(result);

    assert.equal(result.isError, true, `${name} must be an error`);
    assert.match(text, /UNAVAILABLE/, `${name} must say coordination is unavailable`);
    assert.ok(text.includes(url), `${name} must name the relay: ${text}`);
    assert.match(text, /not a clear verdict/);
    assert.match(text, /Do NOT write/);

    // The one thing it must never read as.
    assert.doesNotMatch(text, /\bCLEAR\b/, `${name} must never report CLEAR`);
    const structured = result.structuredContent as Record<string, unknown>;
    assert.equal(structured['coordination'], 'unavailable');
    assert.equal(structured['relay_url'], url);
    assert.equal('verdict' in structured, false, 'no verdict field at all');
  }
});

test('a dead relay surfaces as RelayUnreachableError, not as an empty result', async () => {
  const url = await deadUrl();
  const backend = new RemoteBackend({ url, token: 'a'.repeat(64) });
  await assert.rejects(
    () => backend.activeScopes({}),
    (err: unknown) =>
      err instanceof RelayUnreachableError &&
      err.url === url &&
      /coordination is UNAVAILABLE/i.test(err.hint),
  );
});

// ---------------------------------------------------------------------------
// one retry, and no more
// ---------------------------------------------------------------------------

function failingFetch(code: string): { fetch: typeof globalThis.fetch; calls: () => number } {
  let calls = 0;
  const f: typeof globalThis.fetch = async () => {
    calls += 1;
    throw Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code }),
    });
  };
  return { fetch: f, calls: () => calls };
}

test('a connection error is retried exactly once', async () => {
  const refused = failingFetch('ECONNREFUSED');
  const backend = new RemoteBackend({
    url: 'http://relay.invalid',
    token: 'a'.repeat(64),
    fetch: refused.fetch,
  });
  await assert.rejects(() => backend.getAgent('agent-1'), RelayUnreachableError);
  assert.equal(refused.calls(), 2, 'one attempt, then one retry, and no more');
});

test('a write is not retried when the request may have arrived', async () => {
  // ECONNREFUSED cannot have reached the relay, so even a write is safe to
  // retry. A reset may have arrived, and a retried createIntent would record
  // the intent twice — so that one is not retried.
  const refused = failingFetch('ECONNREFUSED');
  const safe = new RemoteBackend({
    url: 'http://relay.invalid',
    token: 'a'.repeat(64),
    fetch: refused.fetch,
  });
  await assert.rejects(
    () => safe.createIntent({ agentId: 'a', summary: 's', scopes: [] }),
    RelayUnreachableError,
  );
  assert.equal(refused.calls(), 2, 'a refused connection never reached the relay');

  const reset = failingFetch('ECONNRESET');
  const unsafe = new RemoteBackend({
    url: 'http://relay.invalid',
    token: 'a'.repeat(64),
    fetch: reset.fetch,
  });
  await assert.rejects(
    () => unsafe.createIntent({ agentId: 'a', summary: 's', scopes: [] }),
    RelayUnreachableError,
  );
  assert.equal(reset.calls(), 1, 'a write whose fate is unknown is not sent twice');

  // The same reset on a read is retried: re-reading costs nothing.
  const resetRead = failingFetch('ECONNRESET');
  const read = new RemoteBackend({
    url: 'http://relay.invalid',
    token: 'a'.repeat(64),
    fetch: resetRead.fetch,
  });
  await assert.rejects(() => read.activeScopes({}), RelayUnreachableError);
  assert.equal(resetRead.calls(), 2);
});

// ---------------------------------------------------------------------------
// the relay's own words
// ---------------------------------------------------------------------------

test('a relay refusal reaches the agent in the relay’s own words', async () => {
  const h = await startRelay();
  try {
    // A token that resolves to nobody: the relay has a specific message for
    // this, and the agent must read that rather than a generic failure.
    const backend = new RemoteBackend({ url: h.base, token: 'b'.repeat(64) });
    await assert.rejects(
      () => backend.getAgent('agent-1'),
      (err: unknown) =>
        err instanceof RelayError &&
        err.status === 403 &&
        /unknown token/.test(err.message) &&
        /register_agent/.test(err.hint),
    );

    const tools = new AviseTools(backend, policy());
    const result = await callTool(tools, 'query_scope', { scope: 'symbol:PaymentService' });
    assert.equal(result.isError, true);
    const text = textOf(result);
    assert.match(text, /unknown token/, 'the relay’s message, not a paraphrase');
    assert.doesNotMatch(text, /\bCLEAR\b/);
    assert.doesNotMatch(text, /avise bug/, 'a refusal is not reported as a bug');
  } finally {
    await h.close();
  }
});

test('the relay RPC surface adds no MCP tool', async () => {
  // The documented surface is 16 tools -- the original 8, the five the agent
  // network added, and the three of the work ledger. The relay protocol is
  // transport under AviseTools, not a sibling of it, and this is the check
  // that keeps someone from quietly promoting a wire method into a tool:
  // `sendMessage` the backend method and `send_message` the tool are
  // deliberately different names for that reason, and so are `postPlan` and
  // `post_plan`.
  const { TOOL_SPECS } = await import('./descriptions.js');
  assert.equal(TOOL_SPECS.length, 16);
  const toolNames = new Set(TOOL_SPECS.map((t) => t.name));
  for (const method of Object.keys(WIRE_METHODS)) {
    assert.equal(toolNames.has(method), false, `${method} must not be an MCP tool`);
  }
});
