/**
 * The launch-time probe, against real stdio servers.
 *
 * Mocked the way most of this repository's unit tests are mocked, these would
 * prove nothing: the thing being tested is "can avise talk to a child process
 * over a pipe and notice when it cannot", and a mocked pipe answers whatever
 * the mock was told to. So the servers here are real node scripts — one that
 * speaks MCP correctly, one that speaks it without offering `register_agent`,
 * one that exits immediately, and one that starts and then says nothing,
 * which is the hang this exists to catch.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  isMcpConfigError,
  probeMcpServer,
  readMcpServerCommand,
  wiringFindings,
  type McpServerCommand,
} from './preflight.js';

function scratch(): { dir: string; file: (name: string, body: string) => string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-preflight-'));
  return {
    dir,
    file: (name, body) => {
      const path = join(dir, name);
      writeFileSync(path, body, 'utf8');
      return path;
    },
    // Retried and then forgiven. On Windows the probe's child is killed
    // asynchronously and still holds the script file for a moment after the
    // assertions have passed, so a strict rmSync here fails the test for the
    // one reason that is not about the code under test.
    done: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // A leftover temp directory is the operating system's problem, not a
        // failed assertion.
      }
    },
  };
}

/** A well-behaved stdio MCP server, in as few lines as the handshake allows. */
const GOOD_SERVER = (tools: string[], banner: string | null): string => `
process.stderr.write(${JSON.stringify(banner === null ? '' : `avise: ready over stdio (ledger: ${banner})\n`)});
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'avise', version: 'test' } } }) + '\\n');
    } else if (msg.method === 'tools/list') {
      const tools = ${JSON.stringify(tools)}.map((name) => ({ name, description: '', inputSchema: { type: 'object' } }));
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }) + '\\n');
    }
  }
});
setInterval(() => {}, 1000);
`;

/** Dies on startup, the way a server with a missing module does. */
const DEAD_SERVER = `
process.stderr.write('Error: Cannot find module \\'@avise/ledger\\'\\n');
process.exit(1);
`;

/** Starts and never answers. The failure a probe without a timeout hangs on. */
const MUTE_SERVER = `
setInterval(() => {}, 1000);
`;

test('a working server is reported as working, with the tools it offers', async () => {
  const s = scratch();
  try {
    const script = s.file(
      'good.mjs',
      GOOD_SERVER(['register_agent', 'declare_intent', 'claim_scope'], '/repo/.avise/ledger.db'),
    );
    const probe = await probeMcpServer({
      command: process.execPath,
      args: [script],
      cwd: s.dir,
      timeoutMs: 10_000,
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.error, null);
    assert.deepEqual([...probe.tools], ['register_agent', 'declare_intent', 'claim_scope']);
    // The banner is how the split-ledger check gets a path to compare.
    assert.equal(probe.ledgerPath, '/repo/.avise/ledger.db');
  } finally {
    s.done();
  }
});

test('a server without register_agent is a failure, and names what it does have', async () => {
  const s = scratch();
  try {
    const script = s.file('partial.mjs', GOOD_SERVER(['get_mission'], null));
    const probe = await probeMcpServer({
      command: process.execPath,
      args: [script],
      cwd: s.dir,
      timeoutMs: 10_000,
    });
    assert.equal(probe.ok, false);
    assert.match(probe.error ?? '', /register_agent/);
    assert.match(probe.error ?? '', /get_mission/);
    // No banner is not a wrong path: a relay proxy has no local ledger.
    assert.equal(probe.ledgerPath, null);
  } finally {
    s.done();
  }
});

test("a server that dies keeps its own stderr, because that is where the reason is", async () => {
  const s = scratch();
  try {
    const script = s.file('dead.mjs', DEAD_SERVER);
    const probe = await probeMcpServer({
      command: process.execPath,
      args: [script],
      cwd: s.dir,
      timeoutMs: 10_000,
    });
    assert.equal(probe.ok, false);
    assert.match(probe.stderr, /Cannot find module/);
  } finally {
    s.done();
  }
});

test('a server that never answers times out rather than hanging the launch', async () => {
  const s = scratch();
  try {
    const script = s.file('mute.mjs', MUTE_SERVER);
    const started = Date.now();
    const probe = await probeMcpServer({
      command: process.execPath,
      args: [script],
      cwd: s.dir,
      timeoutMs: 600,
    });
    assert.equal(probe.ok, false);
    assert.match(probe.error ?? '', /did not answer/);
    assert.ok(Date.now() - started < 10_000, 'the timeout has to be the thing that ends it');
  } finally {
    s.done();
  }
});

test('a command that does not exist is reported, not thrown', async () => {
  const s = scratch();
  try {
    const probe = await probeMcpServer({
      command: join(s.dir, 'no-such-binary'),
      args: [],
      cwd: s.dir,
      timeoutMs: 2000,
    });
    assert.equal(probe.ok, false);
    assert.notEqual(probe.error, null);
  } finally {
    s.done();
  }
});

test('each way the config can be unusable gets its own message', () => {
  const s = scratch();
  try {
    const missing = readMcpServerCommand(join(s.dir, 'nope.json'));
    assert.ok(isMcpConfigError(missing));
    assert.match(missing.error, /does not exist/);

    const broken = readMcpServerCommand(s.file('broken.json', '{ not json'));
    assert.ok(isMcpConfigError(broken));
    assert.match(broken.error, /not valid JSON/);

    const wrongServer = readMcpServerCommand(
      s.file('other.json', JSON.stringify({ mcpServers: { other: { command: 'x' } } })),
    );
    assert.ok(isMcpConfigError(wrongServer));
    assert.match(wrongServer.error, /no "avise" server entry/);

    const noCommand = readMcpServerCommand(
      s.file('nocmd.json', JSON.stringify({ mcpServers: { avise: { args: ['mcp'] } } })),
    );
    assert.ok(isMcpConfigError(noCommand));
    assert.match(noCommand.error, /no command/);

    const good = readMcpServerCommand(
      s.file(
        'good.json',
        JSON.stringify({ mcpServers: { avise: { command: 'node', args: ['bin.js', 'mcp'] } } }),
      ),
    );
    assert.ok(!isMcpConfigError(good));
    assert.equal(good.command, 'node');
    assert.deepEqual([...good.args], ['bin.js', 'mcp']);
  } finally {
    s.done();
  }
});

const entry: McpServerCommand = Object.freeze({ command: 'node', args: ['bin.js', 'mcp'] });

test('a server on a different ledger is an error, because every process looks fine', () => {
  // The expensive, invisible failure. The agent registers successfully, gets
  // `clear` for everything it declares, and coordinates with nobody; avise
  // shows it as "has not registered" and cannot say why. This check found a
  // live instance of it in this repository, where `avise doctor` had been
  // reporting "All good".
  const findings = wiringFindings(
    '/repo/.avise/mcp.json',
    entry,
    {
      ok: true,
      tools: ['register_agent'],
      ledgerPath: '/tmp/demo/ledger.db',
      error: null,
      stderr: '',
    },
    '/repo/.avise/ledger.db',
  );
  const bad = findings.find((f) => f.level === 'error');
  assert.ok(bad !== undefined, 'a split ledger must not be reported as ok');
  assert.match(bad.what, /\/tmp\/demo\/ledger\.db/);
  assert.match(bad.what, /\/repo\/\.avise\/ledger\.db/);
});

test('the same ledger spelled two ways is not a split ledger', () => {
  // Windows hands the same file to two processes as `C:\\...` and `c:\\...`
  // in one session, because `process.cwd()` and `process.execPath` disagree
  // about the drive letter's case. Reporting that as a split ledger would be
  // a false alarm on the platform where the real check matters most.
  const findings = wiringFindings(
    '/repo/.avise/mcp.json',
    entry,
    {
      ok: true,
      tools: ['register_agent'],
      ledgerPath: 'C:\\Repo\\.avise\\ledger.db',
      error: null,
      stderr: '',
    },
    'c:/Repo/.avise/ledger.db',
  );
  if (process.platform === 'win32') {
    assert.equal(
      findings.filter((f) => f.level === 'error').length,
      0,
      'separator and drive-letter case are not a disagreement',
    );
  }
});

test('a server with no local ledger to name is not reported as misconfigured', () => {
  // `avise mcp --relay` is a proxy: it opens nothing locally and prints no
  // ledger banner. Reading that silence as "wrong path" would fail the one
  // setup that is correct by design.
  const findings = wiringFindings(
    '/repo/.avise/mcp.json',
    entry,
    { ok: true, tools: ['register_agent'], ledgerPath: null, error: null, stderr: '' },
    '/repo/.avise/ledger.db',
  );
  assert.equal(findings.filter((f) => f.level === 'error').length, 0);
});

test('a broken server carries its own words into the fix line', () => {
  const findings = wiringFindings(
    '/repo/.avise/mcp.json',
    entry,
    {
      ok: false,
      tools: [],
      ledgerPath: null,
      error: 'the avise MCP server exited 1 during the handshake',
      stderr: "Error: Cannot find module '@avise/ledger'\n    at ...",
    },
    '/repo/.avise/ledger.db',
  );
  const bad = findings.find((f) => f.level === 'error');
  assert.ok(bad !== undefined);
  assert.match(bad.fix ?? '', /Cannot find module/);
  // One line of it, not a stack trace in a terminal two lines tall.
  assert.ok(!(bad.fix ?? '').includes('at ...'));
});
