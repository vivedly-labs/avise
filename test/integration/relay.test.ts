/**
 * The acceptance gate for team mode.
 *
 * `race.test.ts` proves two agents on one machine cannot overwrite each other.
 * This proves the same thing when they are not on one machine: two relay
 * clients, each holding no ledger and no cache, colliding through a relay that
 * is the only record — and then the part that matters more, which is what
 * happens when the relay is not there at all.
 *
 * Still no network beyond loopback, no API keys and no model calls: the referee
 * is a lookup table, and moving it behind HTTP does not change that.
 */
import { openLedger, type Ledger } from '@avise/ledger';
import {
  AviseTools,
  callTool,
  createRequestHandler,
  DEFAULT_POLICY,
  establishJoinToken,
  LocalBackend,
  RemoteBackend,
  type AviseContext,
  type Policy,
} from '@avise/server';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

interface Relay {
  base: string;
  joinToken: string;
  ledger: Ledger;
  dispose: () => Promise<void>;
}

/** A relay over a temp ledger on disk, as a team would actually run it. */
async function relay(): Promise<Relay> {
  const dir = mkdtempSync(join(tmpdir(), 'avise-relay-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  const backend = new LocalBackend(ledger);
  const ctx: AviseContext = {
    backend,
    tools: new AviseTools(backend, policy()),
    policy: policy(),
    paths: {
      repoRoot: dir,
      aviseDir: join(dir, '.avise'),
      dbPath: join(dir, 'ledger.db'),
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
    dispose: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One agent's proxy: its own client, its own credential, no ledger. */
async function client(
  r: Relay,
  name: string,
): Promise<{ id: string; tools: AviseTools; backend: RemoteBackend }> {
  const backend = new RemoteBackend({ url: r.base, token: r.joinToken });
  const tools = new AviseTools(backend, policy());
  const id = (await tools.registerAgent({ name, model: 'claude-opus-5' })).data.agent_id;
  return { id, tools, backend };
}

test('two agents on two clients, sharing only a relay, still collide', async () => {
  const r = await relay();
  try {
    const a = await client(r, 'agent_a');
    const b = await client(r, 'agent_b');

    // agent_a declares an EXTEND and takes the lease.
    const declareA = await a.tools.declareIntent({
      agent_id: a.id,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    assert.equal(declareA.data.verdict, 'clear', 'nothing is held yet');
    const claimA = await a.tools.claimScope({
      agent_id: a.id,
      intent_id: declareA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
      lease_seconds: 1800,
    });
    assert.deepEqual(claimA.data.claimed, ['symbol:PaymentService=EXTEND']);

    // agent_b, on a different client that shares nothing but the relay, is
    // stopped before it can write — and told by whom, in whose words.
    const declareB = await b.tools.declareIntent({
      agent_id: b.id,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(declareB.data.verdict, 'blocked');
    assert.equal(declareB.data.conflicts[0]!.rule, 'mutation-vs-destructive');
    assert.equal(declareB.data.conflicts[0]!.holder, 'agent_a');
    assert.match(declareB.text, /BLOCKED {2}symbol:PaymentService/);
    assert.match(declareB.text, /"add retry wrapper to payment failures"/);
    assert.match(declareB.data.next_step, /Do NOT write/);

    // And it cannot take the lease either, so a careless write has no cover.
    const claimB = await b.tools.claimScope({
      agent_id: b.id,
      intent_id: declareB.data.intent_id,
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(claimB.data.claimed.length, 0);
    assert.equal(claimB.data.denied[0]!.holder, 'agent_a');

    // The relay is the only record, and it has the whole exchange.
    assert.equal(r.ledger.openConflicts().length, 1);
    assert.equal(r.ledger.getIntent(declareB.data.intent_id)!.status, 'blocked');
    const types = r.ledger.events().map((e) => e.type);
    for (const expected of ['intent.declared', 'claim.granted', 'conflict.detected']) {
      assert.ok(types.includes(expected), `${expected} is missing from the relay's event log`);
    }

    // agent_b can see agent_a's plan without asking agent_a.
    const query = await b.tools.queryScope({ scope: 'symbol:PaymentService' });
    assert.equal(query.data.holders[0]!.agent, 'agent_a');
    assert.equal(query.data.holders[0]!.intent, 'add retry wrapper to payment failures');

    // agent_a finishes, and agent_b is named as someone who should re-read.
    const done = await a.tools.announceDone({
      agent_id: a.id,
      intent_id: declareA.data.intent_id,
      changeset_summary: 'wrapped PaymentService.charge in a retry with backoff',
    });
    assert.deepEqual(done.data.released, ['symbol:PaymentService=EXTEND']);
    assert.deepEqual(done.data.notify, ['agent_b']);

    // No deadlock: with the lease released, agent_b proceeds.
    const after = await b.tools.declareIntent({
      agent_id: b.id,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(after.data.verdict, 'clear');
  } finally {
    await r.dispose();
  }
});

test('a relay client holds no ledger and no cache, so every verdict is current', async () => {
  const r = await relay();
  try {
    const a = await client(r, 'agent_a');
    const b = await client(r, 'agent_b');

    // agent_b asks first and is told the scope is free.
    const before = await b.tools.checkConflicts({
      agent_id: b.id,
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(before.data.verdict, 'clear');

    // agent_a takes it, through a client agent_b knows nothing about.
    const declareA = await a.tools.declareIntent({
      agent_id: a.id,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await a.tools.claimScope({
      agent_id: a.id,
      intent_id: declareA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
    });

    // agent_b asks again and gets the new answer immediately. A cache here
    // would have returned the old one, which is a licence to overwrite.
    const after = await b.tools.checkConflicts({
      agent_id: b.id,
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal(after.data.verdict, 'blocked');
    assert.equal(after.data.conflicts[0]!.holder, 'agent_a');
  } finally {
    await r.dispose();
  }
});

test('when the relay goes away, the agent is refused and never told it is clear', async () => {
  const r = await relay();
  const b = await client(r, 'agent_b');
  const url = r.base;

  // The relay stops. Nothing about the client changes; it simply cannot ask.
  await r.dispose();

  const result = await callTool(b.tools, 'declare_intent', {
    agent_id: b.id,
    summary: 'rewrite PaymentService from scratch',
    scopes: ['symbol:PaymentService=REPLACE'],
  });
  const text = (result.content[0] as { text: string }).text;

  assert.equal(result.isError, true);
  assert.match(text, /UNAVAILABLE/);
  assert.ok(text.includes(url), 'the refusal names the relay so a human can fix it');
  assert.match(text, /not a clear verdict/);
  assert.match(text, /Do NOT write/);

  // The whole point. An agent that reads "clear" writes; an agent that reads
  // this does not, and the referee was never consulted either way.
  assert.doesNotMatch(text, /\bCLEAR\b/);
  const structured = result.structuredContent as Record<string, unknown>;
  assert.equal(structured['coordination'], 'unavailable');
  assert.equal('verdict' in structured, false);
});
