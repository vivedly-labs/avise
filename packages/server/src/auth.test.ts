import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { checkAuth, hashToken, JOIN_SECRET_NAME, newToken, parseBearer } from './auth.js';
import { LocalBackend } from './backend/local.js';
import { createRequestHandler, establishJoinToken } from './http.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import type { AviseContext } from './server.js';
import { AviseTools } from './tools.js';

/**
 * These tests drive the real request handler over a real socket. Testing a
 * hand-rolled imitation of the routing would prove nothing about the server
 * anyone runs, and auth is exactly the place where that distinction matters.
 */

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

interface Harness {
  ledger: Ledger;
  ctx: AviseContext;
  base: string;
  joinToken: string;
  close: () => Promise<void>;
  /** Everything the server wrote to stderr while this harness was alive. */
  stderr: () => string;
}

async function harness(): Promise<Harness> {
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

  // Capture stderr so the "token never appears in a log line" assertion has
  // something real to inspect.
  let log = '';
  const realWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as { write: unknown }).write = ((chunk: unknown): boolean => {
    log += String(chunk);
    return true;
  }) as typeof process.stderr.write;

  const joinToken = await establishJoinToken(ctx);
  const server: Server = createHttpServer(createRequestHandler(ctx));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const port = (server.address() as AddressInfo).port;

  return {
    ledger,
    ctx,
    base: `http://127.0.0.1:${port}`,
    joinToken,
    stderr: () => log,
    close: async () => {
      (process.stderr as { write: unknown }).write = realWrite;
      await new Promise<void>((done) => server.close(() => done()));
      ledger.close();
    },
  };
}

interface Reply {
  status: number;
  body: unknown;
  text: string;
}

/**
 * One MCP call over HTTP. `connection: close` keeps undici from holding a
 * keep-alive socket open past the end of the test.
 */
async function call(
  h: Harness,
  token: string | null,
  name: string,
  args: Record<string, unknown>,
): Promise<Reply> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    connection: 'close',
  };
  if (token !== null) headers.authorization = `Bearer ${token}`;

  const res = await fetch(`${h.base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    // A successful MCP reply may arrive as SSE; the JSON is the data: line.
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    body = JSON.parse(line !== undefined ? line.slice(6) : text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

/** The `result` payload of a successful tool call. */
function resultOf(reply: Reply): Record<string, unknown> {
  const body = reply.body as
    | { result?: { structuredContent?: { result?: Record<string, unknown> } } }
    | null;
  const inner = body?.result?.structuredContent?.result;
  assert.ok(inner, `expected a tool result, got: ${reply.text.slice(0, 300)}`);
  return inner;
}

/** Registers an agent over HTTP with the join token, returning id and token. */
async function enrol(h: Harness, name: string): Promise<{ id: string; token: string }> {
  const reply = await call(h, h.joinToken, 'register_agent', { name });
  assert.equal(reply.status, 200, `enrolment should succeed: ${reply.text.slice(0, 300)}`);
  const data = resultOf(reply);
  return { id: String(data.agent_id), token: String(data.token) };
}

// ---------------------------------------------------------------------------
// The property the whole feature exists for: an agent may only act as itself.
// ---------------------------------------------------------------------------

test('agent B cannot release a claim held by agent A, and A keeps the claim', async () => {
  const h = await harness();
  try {
    const a = await enrol(h, 'agent_a');
    const b = await enrol(h, 'agent_b');

    // A declares and claims a scope.
    const declared = resultOf(
      await call(h, a.token, 'declare_intent', {
        agent_id: a.id,
        summary: 'rewrite the payment path',
        scopes: ['file:src/pay.ts=MODIFY'],
      }),
    );
    const intentId = String(declared.intent_id);
    const claimed = resultOf(
      await call(h, a.token, 'claim_scope', {
        agent_id: a.id,
        intent_id: intentId,
        scopes: ['file:src/pay.ts=MODIFY'],
      }),
    );
    assert.deepEqual(claimed.claimed, ['file:src/pay.ts=MODIFY']);

    const heldBefore = h.ledger.scopeHolders('file:src/pay.ts');
    assert.equal(heldBefore.length, 1);
    assert.equal(heldBefore[0]?.agentId, a.id);

    // B, authenticated as itself, tries to close A's intent by claiming to be A.
    const impersonation = await call(h, b.token, 'announce_done', {
      agent_id: a.id,
      intent_id: intentId,
      changeset_summary: 'not mine to close',
    });
    assert.equal(impersonation.status, 403, 'acting as another agent must be refused');
    assert.match(
      impersonation.text,
      /may not act as/,
      'the refusal should say plainly what was attempted',
    );

    // B tries again honestly, as itself. tools.ts rejects this on ownership
    // grounds, so the claim survives both routes.
    const honest = await call(h, b.token, 'announce_done', {
      agent_id: b.id,
      intent_id: intentId,
      changeset_summary: 'still not mine',
    });
    assert.equal(honest.status, 200, 'a well-formed call is answered, not refused at the door');
    assert.match(honest.text, /belongs to another agent/);

    // The point of the test: A still holds the lease.
    const heldAfter = h.ledger.scopeHolders('file:src/pay.ts');
    assert.equal(heldAfter.length, 1, "A's claim must survive B's attempt");
    assert.equal(heldAfter[0]?.agentId, a.id);
    assert.equal(heldAfter[0]?.scope.normKey, 'file:src/pay.ts');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Credential handling, status code by status code.
// ---------------------------------------------------------------------------

test('no token is 401; malformed is 403; a valid token for another agent is 403', async () => {
  const h = await harness();
  try {
    const a = await enrol(h, 'agent_a');
    const b = await enrol(h, 'agent_b');
    const args = { agent_id: a.id, scopes: ['file:src/pay.ts=MODIFY'] };

    const none = await call(h, null, 'check_conflicts', args);
    assert.equal(none.status, 401, 'no credential is 401, the one status worth retrying');

    const garbage = await call(h, 'not-a-token', 'check_conflicts', args);
    assert.equal(garbage.status, 403, 'a malformed credential is 403, not 401');

    const wrongShape = await call(h, 'A'.repeat(64), 'check_conflicts', args);
    assert.equal(wrongShape.status, 403, 'uppercase hex is not the token shape');

    const unknown = await call(h, newToken(), 'check_conflicts', args);
    assert.equal(unknown.status, 403, 'a well-formed but unissued token is 403');

    // The binding check: B's real token, A's agent_id.
    const mismatch = await call(h, b.token, 'check_conflicts', args);
    assert.equal(mismatch.status, 403);
    assert.match(mismatch.text, new RegExp(b.id), 'the error should name who the caller really is');

    // And the same call, honestly, works.
    const ok = await call(h, a.token, 'check_conflicts', args);
    assert.equal(ok.status, 200);
    assert.equal(resultOf(ok).verdict, 'clear');
  } finally {
    await h.close();
  }
});

test('an empty Authorization header is treated as absent, not malformed', async () => {
  const h = await harness();
  try {
    const res = await fetch(`${h.base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: '', connection: 'close' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_mission' } }),
    });
    await res.text();
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /Bearer/);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Enrolment.
// ---------------------------------------------------------------------------

test('register_agent over HTTP without the join token is 403', async () => {
  const h = await harness();
  try {
    const none = await call(h, null, 'register_agent', { name: 'intruder' });
    assert.equal(none.status, 401, 'no credential at all is still 401');

    const wrong = await call(h, newToken(), 'register_agent', { name: 'intruder' });
    assert.equal(wrong.status, 403);
    assert.match(wrong.text, /join token/);

    // An enrolled agent's own token must not work as a join token: an agent
    // that can register further agents can manufacture identities.
    const a = await enrol(h, 'agent_a');
    const escalation = await call(h, a.token, 'register_agent', { name: 'agent_a_prime' });
    assert.equal(escalation.status, 403, 'an agent token must not authorise enrolment');

    // Only one agent exists, so nothing was created by the attempts above.
    assert.equal(h.ledger.agents().length, 1);
    assert.equal(h.ledger.agents()[0]?.name, 'agent_a');
  } finally {
    await h.close();
  }
});

test('the health endpoint is the only route served without a credential', async () => {
  const h = await harness();
  try {
    for (const path of ['/health', '/healthz']) {
      const res = await fetch(`${h.base}${path}`, { headers: { connection: 'close' } });
      const body = (await res.json()) as { ok: boolean };
      assert.equal(res.status, 200, `${path} must answer a probe without a token`);
      assert.equal(body.ok, true);
    }
    // An unknown path is authenticated first, so it cannot be used to probe
    // which routes exist.
    const unknown = await fetch(`${h.base}/admin`, { headers: { connection: 'close' } });
    await unknown.text();
    assert.equal(unknown.status, 401, 'auth comes before routing, so 401 and not 404');
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// The secret must not be recoverable from anything the server keeps.
// ---------------------------------------------------------------------------

test('a token never appears in a ledger row, a log line or an event payload', async () => {
  const h = await harness();
  try {
    const a = await enrol(h, 'agent_a');
    const declared = resultOf(
      await call(h, a.token, 'declare_intent', {
        agent_id: a.id,
        summary: 'touch the payment path',
        scopes: ['file:src/pay.ts=MODIFY'],
      }),
    );
    await call(h, a.token, 'claim_scope', {
      agent_id: a.id,
      intent_id: String(declared.intent_id),
      scopes: ['file:src/pay.ts=MODIFY'],
    });
    await call(h, a.token, 'announce_done', {
      agent_id: a.id,
      intent_id: String(declared.intent_id),
      changeset_summary: 'done',
      decisions: [{ title: 'kept the interface', body: 'callers are unchanged' }],
    });
    // Provoke the failure paths too: an error must not echo a credential.
    await call(h, 'z'.repeat(64), 'get_mission', {});
    await call(h, a.token, 'declare_intent', { agent_id: a.id, summary: '', scopes: [] });

    const secrets = [a.token, h.joinToken];

    // 1. Every value in every row of every table.
    const tables = (
      h.ledger.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.ok(tables.includes('agent_tokens'), 'the migration must have applied');

    let cells = 0;
    for (const table of tables) {
      const rows = h.ledger.db.prepare(`SELECT * FROM "${table}"`).all() as Array<
        Record<string, unknown>
      >;
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          cells += 1;
          const text = String(value ?? '');
          for (const secret of secrets) {
            assert.ok(
              !text.includes(secret),
              `${table}.${column} contains a plaintext credential`,
            );
          }
        }
      }
    }
    assert.ok(cells > 20, `expected a populated ledger to scan, saw ${cells} cells`);

    // 2. The whole event log, serialised.
    const events = h.ledger.events();
    const serialised = JSON.stringify(events);
    for (const secret of secrets) {
      assert.ok(!serialised.includes(secret), 'an event payload contains a credential');
    }
    assert.ok(
      events.some((e) => e.type === 'agent.token.issued'),
      'issuing a credential should still be auditable',
    );

    // 3. Everything written to stderr.
    for (const secret of secrets) {
      assert.ok(!h.stderr().includes(secret), 'a log line contains a credential');
    }

    // 4. What IS stored is the hash, and it resolves.
    const stored = h.ledger.db
      .prepare('SELECT token_sha256 FROM agent_tokens WHERE agent_id = ?')
      .get(a.id) as { token_sha256: string } | undefined;
    assert.equal(stored?.token_sha256, hashToken(a.token));
    assert.equal(h.ledger.agentIdForTokenHash(hashToken(a.token)), a.id);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// checkAuth in isolation, for the cases a socket makes awkward to reach.
// ---------------------------------------------------------------------------

const store = (over: Partial<Record<'agent' | 'join', string>> = {}): {
  agentIdForTokenHash: (h: string) => Promise<string | null>;
  serverSecretHash: (n: string) => Promise<string | null>;
} => ({
  agentIdForTokenHash: async (h) =>
    over.agent !== undefined && h === over.agent ? 'agent-1' : null,
  serverSecretHash: async (n) => (n === JOIN_SECRET_NAME ? (over.join ?? null) : null),
});

test('checkAuth allows GET on health only, and authenticates every other method', async () => {
  const s = store();
  assert.equal((await checkAuth({ method: 'GET', path: '/healthz' }, s)).ok, true);
  assert.equal((await checkAuth({ method: 'GET', path: '/health' }, s)).ok, true);
  // A POST to the health path is not a probe; it does not get the exemption.
  const post = await checkAuth({ method: 'POST', path: '/health' }, s);
  assert.equal(post.ok, false);
});

test('checkAuth refuses enrolment when no join token is configured', async () => {
  const outcome = await checkAuth(
    {
      method: 'POST',
      path: '/mcp',
      authorization: `Bearer ${newToken()}`,
      body: { params: { name: 'register_agent', arguments: { name: 'x' } } },
    },
    store(),
  );
  assert.equal(outcome.ok, false);
  if (!outcome.ok) {
    assert.equal(outcome.status, 403);
    assert.match(outcome.error, /no join token configured/);
  }
});

test('a tool that takes no agent_id still needs a valid credential', async () => {
  const token = newToken();
  const s = store({ agent: hashToken(token) });
  const ok = await checkAuth(
    {
      method: 'POST',
      path: '/mcp',
      authorization: `Bearer ${token}`,
      body: { params: { name: 'get_mission', arguments: {} } },
    },
    s,
  );
  assert.deepEqual(ok, { ok: true, agentId: 'agent-1', viaJoinToken: false });

  const bad = await checkAuth(
    {
      method: 'POST',
      path: '/mcp',
      authorization: `Bearer ${newToken()}`,
      body: { params: { name: 'get_mission', arguments: {} } },
    },
    s,
  );
  assert.equal(bad.ok, false);
});

test('a body checkAuth cannot parse never satisfies the binding check', async () => {
  const token = newToken();
  const s = store({ agent: hashToken(token) });
  for (const body of [undefined, null, 'nonsense', 42, [], { params: null }, { params: {} }]) {
    const outcome = await checkAuth(
      { method: 'POST', path: '/mcp', authorization: `Bearer ${token}`, body },
      s,
    );
    // No agent_id is named, so there is nothing to impersonate; the request is
    // authenticated as its real owner and the tools reject it on its merits.
    assert.equal(outcome.ok, true, `body ${JSON.stringify(body)} should authenticate`);
    if (outcome.ok) assert.equal(outcome.agentId, 'agent-1');
  }
});

test('parseBearer separates absent from malformed', () => {
  assert.equal(parseBearer(undefined).kind, 'absent');
  assert.equal(parseBearer('').kind, 'absent');
  assert.equal(parseBearer('   ').kind, 'absent');
  assert.equal(parseBearer('Basic abc').kind, 'malformed');
  assert.equal(parseBearer('Bearer').kind, 'malformed');
  assert.equal(parseBearer('Bearer short').kind, 'malformed');
  assert.equal(parseBearer(`Bearer ${'0'.repeat(63)}`).kind, 'malformed');
  assert.equal(parseBearer(`Bearer ${'0'.repeat(65)}`).kind, 'malformed');
  const good = parseBearer(`Bearer ${'a'.repeat(64)}`);
  assert.equal(good.kind, 'present');
  if (good.kind === 'present') assert.equal(good.token, 'a'.repeat(64));
});

test('a token is 256 bits of randomness, and hashing it is stable', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i += 1) {
    const token = newToken();
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.ok(!seen.has(token), 'newToken must not repeat');
    seen.add(token);
    assert.equal(hashToken(token), hashToken(token));
    assert.notEqual(hashToken(token), token);
  }
});

test('establishJoinToken honours a fixed value and stores only its hash', async () => {
  const ledger = openLedger(':memory:');
  const backend = new LocalBackend(ledger);
  try {
    const ctx = {
      backend,
      tools: new AviseTools(backend, policy()),
      policy: policy(),
      paths: {
        repoRoot: '/tmp/x',
        aviseDir: '/tmp/x/.avise',
        dbPath: ':memory:',
        dbSource: 'flag' as const,
      },
    };
    const fixed = newToken();
    assert.equal(await establishJoinToken(ctx, fixed), fixed);
    assert.equal(ledger.serverSecretHash(JOIN_SECRET_NAME), hashToken(fixed));

    // A restart without --join-token rotates: the old hash is replaced.
    const generated = await establishJoinToken(ctx);
    assert.notEqual(generated, fixed);
    assert.equal(ledger.serverSecretHash(JOIN_SECRET_NAME), hashToken(generated));
  } finally {
    ledger.close();
  }
});
