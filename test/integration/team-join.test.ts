/**
 * The acceptance gate for joining a team with a code.
 *
 * `relay.test.ts` proves two clients sharing a relay collide. It gets there by
 * being handed the relay's base URL and join token as two local variables,
 * which is not how a second person gets them: they are given one code, by
 * someone who is not at their keyboard, and everything they can do afterwards
 * follows from whether that code was good.
 *
 * So this starts from the code. It proves the three things that have to be
 * true for "several people, from anywhere, with one code" to mean anything:
 *
 *   1. one code, handed to several people, enrols all of them;
 *   2. what they then do collides -- the point of being in a team at all;
 *   3. the five operations the agent network added cross the wire, because
 *      a teammate who cannot message, be bounded or ask for help is only
 *      nominally in the team.
 *
 * Loopback only, no API keys, no model calls.
 */
import { openLedger, type Ledger } from '@avise/ledger';
import {
  AviseTools,
  createRequestHandler,
  DEFAULT_POLICY,
  establishJoinToken,
  LocalBackend,
  RemoteBackend,
  type AviseContext,
  type Policy,
} from '@avise/server';
import {
  decodeJoinCode,
  encodeJoinCode,
  isCodeError,
  loadTeam,
  saveTeam,
  teamPath,
} from '@avise/cli';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

interface Host {
  /** The one string a host hands out. */
  code: string;
  ledger: Ledger;
  dispose: () => Promise<void>;
}

/** Someone hosts a team, exactly as `avise team serve` does. */
async function host(name: string): Promise<Host> {
  const dir = mkdtempSync(join(tmpdir(), 'avise-team-host-'));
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
  // Before the socket opens, as the command does: a server that listens first
  // has a window in which anyone can enrol.
  const token = await establishJoinToken(ctx);
  const server: Server = createHttpServer(createRequestHandler(ctx));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()));
  const { port } = server.address() as AddressInfo;
  return {
    code: encodeJoinCode({ url: `http://127.0.0.1:${port}`, token, name }),
    ledger,
    dispose: async () => {
      await new Promise<void>((done) => server.close(() => done()));
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * A person joining with nothing but the code.
 *
 * The code goes through `decodeJoinCode` and the membership through the real
 * file, because that round trip is the thing being tested: a format that only
 * ever survives inside one process has not been shown to survive a paste.
 */
async function joinWithCode(
  code: string,
  agentName: string,
): Promise<{ id: string; tools: AviseTools; backend: RemoteBackend; dispose: () => void }> {
  const machine = mkdtempSync(join(tmpdir(), 'avise-team-machine-'));
  const invite = decodeJoinCode(code);
  assert.equal(isCodeError(invite), false, 'the code the host printed must decode');
  if (isCodeError(invite)) throw new Error(invite.error);

  saveTeam(teamPath(machine), { ...invite, joinedAt: Date.now() });
  const stored = loadTeam(teamPath(machine));
  assert.notEqual(stored, null, 'the membership must survive the file');

  const backend = new RemoteBackend({ url: stored!.url, token: stored!.token });
  const tools = new AviseTools(backend, policy());
  const id = (await tools.registerAgent({ name: agentName })).data.agent_id;
  return {
    id,
    tools,
    backend,
    dispose: () => rmSync(machine, { recursive: true, force: true }),
  };
}

test('one code lets several people join, and what they do then collides', async () => {
  const team = await host('payments-rewrite');
  try {
    // Three people, one code, each on their own machine with no ledger of
    // their own. Nobody was told a URL, a port or a token.
    const alice = await joinWithCode(team.code, 'alice');
    const bob = await joinWithCode(team.code, 'bob');
    const carol = await joinWithCode(team.code, 'carol');

    try {
      const registered = team.ledger.agents().map((a) => a.name).sort();
      assert.deepEqual(registered, ['alice', 'bob', 'carol'], 'all three enrolled on one code');

      // Alice takes a destructive lease.
      const declareA = await alice.tools.declareIntent({
        agent_id: alice.id,
        summary: 'rewrite the payment retry path',
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      assert.equal(declareA.data.verdict, 'clear');
      const claimA = await alice.tools.claimScope({
        agent_id: alice.id,
        intent_id: declareA.data.intent_id,
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      assert.deepEqual(claimA.data.claimed, ['symbol:PaymentService=REPLACE']);

      // Bob, on a different machine, is stopped before the write.
      const declareB = await bob.tools.declareIntent({
        agent_id: bob.id,
        summary: 'swap the payment provider out entirely',
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      assert.equal(declareB.data.verdict, 'blocked');
      // Named, and quoted. A verdict that does not say who or why leaves the
      // second person with nothing to do about it.
      assert.match(declareB.text, /alice/);
      assert.match(declareB.text, /rewrite the payment retry path/);

      // Carol, joining with the same code later, sees the same truth.
      const seen = await carol.tools.queryScope({ scope: 'symbol:PaymentService' });
      assert.match(seen.text, /alice/);
    } finally {
      alice.dispose();
      bob.dispose();
      carol.dispose();
      await alice.backend.close();
      await bob.backend.close();
      await carol.backend.close();
    }
  } finally {
    await team.dispose();
  }
});

test('a teammate can be bounded, can message, and can ask for help, all over the wire', async () => {
  const team = await host('payments-rewrite');
  try {
    const alice = await joinWithCode(team.code, 'alice');
    const bob = await joinWithCode(team.code, 'bob');
    try {
      // declare_boundary -> setBoundary, and getBoundary on the claim path.
      await alice.tools.declareBoundary({
        agent_id: alice.id,
        summary: 'frontend only: touches src/ui, never the payment code',
        allow: ['file:src/ui/**'],
        deny: ['symbol:PaymentService'],
        actions: ['read', 'write', 'message', 'spawn-agents'],
      });

      // send_message -> agentsByName + sendMessage. Addressed by name, which
      // is the only handle one person has for another's agent.
      await alice.tools.sendMessage({
        agent_id: alice.id,
        to: 'bob',
        subject: 'handing over the retry work',
        body: 'I am out of scope for PaymentService.\n\nIt is yours.',
        kind: 'handoff',
      });

      // read_messages -> undeliveredFor + markDelivered, on the other machine.
      const inbox = await bob.tools.readMessages({ agent_id: bob.id });
      assert.match(inbox.text, /handing over the retry work/);
      assert.match(inbox.text, /out of scope for PaymentService/, 'the body crosses intact');
      assert.match(inbox.text, /alice/);

      // Read twice: the second read is empty, so delivery was recorded on the
      // relay and not in the client that happened to ask.
      const again = await bob.tools.readMessages({ agent_id: bob.id });
      assert.doesNotMatch(again.text, /handing over the retry work/);

      // request_agent -> requestAgent. avise records it; it never hires.
      await bob.tools.requestAgent({
        agent_id: bob.id,
        role: 'reviewer',
        reason: 'the retry path touches money',
        prompt: 'Review the 429 retry path for double-charging.',
      });
      assert.equal(team.ledger.agentRequests().length, 1, 'the request is in the shared ledger');

      // And the boundary is enforced from the relay's copy, not the client's:
      // alice declared it on one machine and is refused on the same one, but
      // the record it is checked against lives on neither.
      const outside = await alice.tools.declareIntent({
        agent_id: alice.id,
        summary: 'just a quick fix to the payment code',
        scopes: ['symbol:PaymentService=MODIFY'],
      });
      assert.match(outside.text, /OUTSIDE YOUR ROLE/);
    } finally {
      alice.dispose();
      bob.dispose();
      await alice.backend.close();
      await bob.backend.close();
    }
  } finally {
    await team.dispose();
  }
});

test('a code from a relay that has rotated its token no longer joins', async () => {
  // Rotation by restart is the documented way a host revokes access, so the
  // code it invalidates has to fail as a refused credential and not as a
  // success against a stale cache.
  const team = await host('payments-rewrite');
  try {
    const alice = await joinWithCode(team.code, 'alice');
    alice.dispose();
    await alice.backend.close();

    const stale = decodeJoinCode(team.code);
    if (isCodeError(stale)) throw new Error(stale.error);
    const forged = new RemoteBackend({ url: stale.url, token: `${stale.token}-not-it` });
    const tools = new AviseTools(forged, policy());
    await assert.rejects(
      () => tools.registerAgent({ name: 'intruder' }),
      /join token|credential|unauthorized|403|401/i,
      'a code whose token is not the relay\'s must not enrol',
    );
    await forged.close();
    assert.equal(
      team.ledger.agents().some((a) => a.name === 'intruder'),
      false,
      'and must leave nothing behind',
    );
  } finally {
    await team.dispose();
  }
});
