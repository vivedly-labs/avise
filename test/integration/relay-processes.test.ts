/**
 * Two agents, two operating-system processes, one relay.
 *
 * `race.test.ts` owns the in-process case and `relay.test.ts` owns the
 * in-process relay case. Both share one `Date.now`, one module registry and
 * one event loop — the clock-skew test has to pin the relay's clock by hand
 * precisely because of that, and a test needing scaffolding to simulate
 * separate machines is not testing separate machines.
 *
 * This starts the real `avise mcp --relay` binary twice, as two children, and
 * speaks MCP to each over its stdin and stdout exactly as an agent's client
 * would. It is the only test that exercises what an operator actually does:
 * start a process, give it a URL and a token, and have it coordinate with
 * someone it shares nothing else with. Startup, argument parsing, stdio
 * discipline and the shutdown path exist only here.
 */
import { openLedger, type Ledger } from '@avise/ledger';
import {
  AviseTools,
  DEFAULT_POLICY,
  establishJoinToken,
  createRequestHandler,
  LocalBackend,
  type AviseContext,
  type Policy,
} from '@avise/server';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

function policy(): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [] };
}

/** The built CLI, which is what an agent's config launches. */
const CLI_BIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'packages',
  'cli',
  'dist',
  'bin.js',
);

// ---------------------------------------------------------------------------
// the relay
// ---------------------------------------------------------------------------

interface Relay {
  base: string;
  joinToken: string;
  ledger: Ledger;
  dispose: () => Promise<void>;
}

/** A relay on an ephemeral port, so this never collides with a real one. */
async function startRelay(): Promise<Relay> {
  const dir = mkdtempSync(join(tmpdir(), 'avise-procs-relay-'));
  const dbPath = join(dir, 'ledger.db');
  const ledger = openLedger(dbPath);
  const backend = new LocalBackend(ledger);
  const ctx: AviseContext = {
    backend,
    tools: new AviseTools(backend, policy()),
    policy: policy(),
    paths: { repoRoot: dir, aviseDir: join(dir, '.avise'), dbPath, dbSource: 'flag' },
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

// ---------------------------------------------------------------------------
// a minimal MCP stdio client, because that is what an agent is
// ---------------------------------------------------------------------------

interface ToolReply {
  text: string;
  result: Record<string, unknown>;
  isError: boolean;
}

/**
 * One child process, spoken to the way its MCP client would.
 *
 * Newline-delimited JSON-RPC over stdin/stdout, which is what the stdio
 * transport is. Deliberately hand-rolled rather than using the SDK's client:
 * a test that drives the transport the same way a third-party client does is
 * the point, and an SDK on both ends could agree with itself about a mistake.
 */
class AgentProcess {
  readonly name: string;
  readonly cwd: string;
  readonly #child: ChildProcessWithoutNullStreams;
  #nextId = 1;
  #stdout = '';
  #stderr = '';
  readonly #pending = new Map<number, (message: Record<string, unknown>) => void>();
  /** Anything on stdout that was not a JSON-RPC message. */
  readonly nonProtocolStdout: string[] = [];

  constructor(name: string, relayUrl: string, token: string) {
    this.name = name;
    this.cwd = mkdtempSync(join(tmpdir(), `avise-agent-${name}-`));
    mkdirSync(join(this.cwd, '.git'), { recursive: true });

    // Nothing that would let the two children coordinate by any route other
    // than the relay: no shared --db, and $AVISE_DB stripped if the developer
    // running the suite happens to have one set.
    const env = { ...process.env };
    delete env['AVISE_DB'];

    this.#child = spawn(
      process.execPath,
      [CLI_BIN, 'mcp', '--relay', relayUrl, '--token', token],
      { cwd: this.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] },
    ) as ChildProcessWithoutNullStreams;

    this.#child.stdout.setEncoding('utf8');
    this.#child.stderr.setEncoding('utf8');
    this.#child.stdout.on('data', (chunk: string) => this.#onStdout(chunk));
    this.#child.stderr.on('data', (chunk: string) => {
      this.#stderr += chunk;
    });
  }

  #onStdout(chunk: string): void {
    this.#stdout += chunk;
    let index = this.#stdout.indexOf('\n');
    while (index !== -1) {
      const line = this.#stdout.slice(0, index).trim();
      this.#stdout = this.#stdout.slice(index + 1);
      if (line !== '') this.#onLine(line);
      index = this.#stdout.indexOf('\n');
    }
  }

  #onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      // stdout belongs to the protocol. A diagnostic printed here would
      // corrupt the stream for a real client, so it is recorded and asserted
      // on rather than ignored.
      this.nonProtocolStdout.push(line);
      return;
    }
    const id = message['id'];
    if (typeof id === 'number') {
      const resolver = this.#pending.get(id);
      if (resolver) {
        this.#pending.delete(id);
        resolver(message);
      }
    }
  }

  stderr(): string {
    return this.#stderr;
  }

  #send(payload: Record<string, unknown>): void {
    this.#child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async #request(method: string, params: unknown): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    const reply = new Promise<Record<string, unknown>>((done, failed) => {
      this.#pending.set(id, done);
      setTimeout(() => {
        if (this.#pending.delete(id)) {
          failed(
            new Error(
              `${this.name}: no reply to ${method} in 15s.\nstderr:\n${this.#stderr}`,
            ),
          );
        }
      }, 15_000).unref();
    });
    this.#send({ jsonrpc: '2.0', id, method, params });
    const message = await reply;
    if (message['error'] !== undefined) {
      throw new Error(`${this.name}: ${method} failed: ${JSON.stringify(message['error'])}`);
    }
    return (message['result'] ?? {}) as Record<string, unknown>;
  }

  /** The MCP handshake, as any client performs it before its first call. */
  async handshake(): Promise<void> {
    await this.#request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: `test-${this.name}`, version: '0.0.0' },
    });
    this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async listTools(): Promise<string[]> {
    const result = await this.#request('tools/list', {});
    const tools = (result['tools'] ?? []) as Array<{ name: string }>;
    return tools.map((t) => t.name);
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolReply> {
    const result = await this.#request('tools/call', { name, arguments: args });
    const content = (result['content'] ?? []) as Array<{ type: string; text?: string }>;
    const structured = (result['structuredContent'] ?? {}) as Record<string, unknown>;
    return {
      text: content[0]?.text ?? '',
      result: (structured['result'] ?? structured) as Record<string, unknown>,
      isError: result['isError'] === true,
    };
  }

  async dispose(): Promise<void> {
    this.#child.stdin.end();
    await new Promise<void>((done) => {
      const timer = setTimeout(() => {
        this.#child.kill('SIGKILL');
        done();
      }, 5_000);
      timer.unref();
      this.#child.on('exit', () => {
        clearTimeout(timer);
        done();
      });
    });
    rmSync(this.cwd, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// the test
// ---------------------------------------------------------------------------

test('two separate processes collide on one symbol through a relay', async () => {
  const relay = await startRelay();
  const a = new AgentProcess('a', relay.base, relay.joinToken);
  const b = new AgentProcess('b', relay.base, relay.joinToken);

  try {
    await a.handshake();
    await b.handshake();

    // Each child is a real MCP server, offering the documented thirteen tools.
    const tools = await a.listTools();
    assert.equal(tools.length, 13, `expected 13 tools, got ${tools.join(', ')}`);
    assert.ok(tools.includes('declare_intent'));
    // The five the agent network added have to reach a client across the wire
    // too, or a teammate on another machine cannot message, be bounded, or ask
    // for help -- they would simply not know the operations exist.
    assert.ok(tools.includes('send_message'));
    assert.ok(tools.includes('declare_boundary'));

    // --- two agents enrol independently, each through its own process
    const registerA = await a.call('register_agent', {
      name: 'agent_a',
      model: 'claude-opus-5',
    });
    const registerB = await b.call('register_agent', {
      name: 'agent_b',
      model: 'claude-opus-5',
    });
    assert.equal(registerA.isError, false, registerA.text);
    assert.equal(registerB.isError, false, registerB.text);

    const agentA = registerA.result['agent_id'] as string;
    const agentB = registerB.result['agent_id'] as string;
    assert.match(agentA, /^[0-9a-f-]{36}$/);
    assert.notEqual(agentA, agentB, 'two processes are two agents');

    // The relay is the only record, and it has both of them.
    assert.equal(relay.ledger.agents().length, 2);

    // --- agent_a declares EXTEND and takes the lease
    const declareA = await a.call('declare_intent', {
      agent_id: agentA,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    assert.equal(declareA.result['verdict'], 'clear', declareA.text);

    const claimA = await a.call('claim_scope', {
      agent_id: agentA,
      intent_id: declareA.result['intent_id'],
      scopes: ['symbol:PaymentService=EXTEND'],
      lease_seconds: 1800,
    });
    assert.deepEqual(claimA.result['claimed'], ['symbol:PaymentService=EXTEND']);

    // The lease is real and visible in the relay's ledger, not just claimed in
    // a response. Ordering is a genuine handshake rather than a sleep: agent_b
    // declares only after this has returned.
    assert.equal(relay.ledger.scopeHolders('symbol:PaymentService').length, 1);

    // --- agent_b declares REPLACE over the same symbol, from the other process
    const declareB = await b.call('declare_intent', {
      agent_id: agentB,
      summary: 'rewrite PaymentService from scratch',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    // 1. Blocked, not warned.
    assert.equal(declareB.result['verdict'], 'blocked', declareB.text);
    const conflicts = declareB.result['conflicts'] as Array<Record<string, unknown>>;
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0]!['rule'], 'mutation-vs-destructive');

    // 2. The holder is named — the name, not an opaque id.
    assert.equal(conflicts[0]!['holder'], 'agent_a');
    assert.match(declareB.text, /agent_a holds: {2}EXTEND/);

    // 3. The holder's own sentence is quoted back, which is the whole reason
    //    declare_intent takes a summary.
    assert.equal(conflicts[0]!['holder_intent'], 'add retry wrapper to payment failures');
    assert.match(
      declareB.text,
      /Their intent: {3}"add retry wrapper to payment failures"/,
      'the block must quote the holder verbatim',
    );
    assert.match(declareB.text, /BLOCKED {2}symbol:PaymentService/);
    assert.match(String(declareB.result['next_step']), /Do NOT write/);

    // And it cannot take the lease either, so a careless write has no cover.
    const claimB = await b.call('claim_scope', {
      agent_id: agentB,
      intent_id: declareB.result['intent_id'],
      scopes: ['symbol:PaymentService=REPLACE'],
    });
    assert.equal((claimB.result['claimed'] as string[]).length, 0);
    assert.equal(
      (claimB.result['denied'] as Array<Record<string, unknown>>)[0]!['holder'],
      'agent_a',
    );

    // --- neither child kept any local state of its own
    for (const agent of [a, b]) {
      assert.equal(
        existsSync(join(agent.cwd, '.avise')),
        false,
        `${agent.name} must not create .avise/`,
      );
      assert.deepEqual(
        readdirSync(agent.cwd).filter((f) => f.endsWith('.db')),
        [],
        `${agent.name} must not create a ledger`,
      );
    }

    // --- stdout carried protocol and nothing else
    //
    // A diagnostic printed to stdout corrupts the stream for a real client,
    // which is a failure mode no in-process test can see.
    for (const agent of [a, b]) {
      assert.deepEqual(
        agent.nonProtocolStdout,
        [],
        `${agent.name} wrote non-protocol output to stdout`,
      );
      assert.match(agent.stderr(), /ready over stdio/, `${agent.name} reports readiness on stderr`);
      assert.ok(
        agent.stderr().includes(relay.base),
        `${agent.name} names the relay it is coordinating through`,
      );
    }
  } finally {
    await a.dispose();
    await b.dispose();
    await relay.dispose();
  }
});

test('a child process refuses to start without a token, and says why', async () => {
  const relay = await startRelay();
  try {
    const child = spawn(process.execPath, [CLI_BIN, 'mcp', '--relay', relay.base], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      stderr += c;
    });

    const code = await new Promise<number | null>((done) => child.on('exit', done));
    assert.notEqual(code, 0, 'starting without a token must not look like success');
    assert.match(stderr, /--token/);
    assert.match(stderr, /join token/, 'the refusal says where to get one');
  } finally {
    await relay.dispose();
  }
});
