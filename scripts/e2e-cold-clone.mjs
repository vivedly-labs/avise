#!/usr/bin/env node
/**
 * The cold-clone check: the path a new user walks, walked by CI.
 *
 * Every other test in this repo starts from a built workspace and reaches into
 * the packages as modules. None of them does what the README tells a stranger
 * to do — clone, install, build, `init` into a repo that is not this one, and
 * get a block out of it. So the quickstart could break (a renamed flag, a moved
 * binary, a changed default) with the whole suite green and the first five
 * minutes of the product broken for everyone who arrives.
 *
 * This runs the real binaries as child processes and speaks the real protocol.
 * Nothing here imports from `packages/`: an import would share a module
 * registry with the thing under test and could agree with it about a mistake.
 *
 * Nine steps, each announced, each failing loudly with what it expected.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = join(ROOT, 'packages', 'cli', 'bin', 'avise');
const SERVER_BIN = join(ROOT, 'packages', 'server', 'dist', 'bin.js');

let step = 0;
const started = Date.now();

function heading(what) {
  step += 1;
  process.stdout.write(`\n[${step}] ${what}\n`);
}

function note(what) {
  process.stdout.write(`      ${what}\n`);
}

/** Asserts, and says which step failed and what it wanted. */
function check(condition, what) {
  try {
    assert.ok(condition, what);
  } catch {
    throw new Error(`step ${step} failed: ${what}`);
  }
  note(`ok: ${what}`);
}

/** Runs a command to completion, capturing both streams. */
function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    // The CLI's bin is a Node script with a shebang, so on Windows it has to
    // be launched through node, not as an executable.
    ...opts,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
  if (result.error) throw result.error;
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function avise(args, opts = {}) {
  return run(process.execPath, [CLI_BIN, ...args], opts);
}

/** Removes a temp tree without ever failing the run over it. */
function cleanup(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Windows holds handles on just-closed SQLite files for a moment. A temp
    // directory the OS will reap is not a test failure.
  }
}

// ---------------------------------------------------------------------------
// a minimal MCP stdio client, because that is what an agent is
// ---------------------------------------------------------------------------

/**
 * One `avise-server` process, spoken to the way an agent's client speaks to it:
 * newline-delimited JSON-RPC over stdin and stdout. Hand-rolled on purpose —
 * using the SDK on both ends would let it agree with itself about a mistake.
 */
class Agent {
  #child;
  #nextId = 1;
  #buffer = '';
  #stderr = '';
  #pending = new Map();
  /** Anything on stdout that was not a protocol message. */
  offProtocol = [];

  constructor(name, dbPath, cwd) {
    this.name = name;
    const env = { ...process.env };
    // Nothing that would let the two children coordinate by any route other
    // than the one ledger file they were both given.
    delete env.AVISE_DB;
    this.#child = spawn(process.execPath, [SERVER_BIN, '--db', dbPath], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child.stdout.setEncoding('utf8');
    this.#child.stderr.setEncoding('utf8');
    this.#child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    this.#child.stderr.on('data', (chunk) => {
      this.#stderr += chunk;
    });
  }

  #onStdout(chunk) {
    this.#buffer += chunk;
    let index = this.#buffer.indexOf('\n');
    while (index !== -1) {
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line !== '') this.#onLine(line);
      index = this.#buffer.indexOf('\n');
    }
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // stdout belongs to the protocol. A diagnostic printed here would
      // corrupt the stream for a real client, so it is recorded and asserted
      // on rather than ignored.
      this.offProtocol.push(line);
      return;
    }
    const resolver = this.#pending.get(message.id);
    if (resolver) {
      this.#pending.delete(message.id);
      resolver(message);
    }
  }

  async #request(method, params) {
    const id = this.#nextId++;
    const reply = new Promise((done, failed) => {
      this.#pending.set(id, done);
      setTimeout(() => {
        if (this.#pending.delete(id)) {
          failed(
            new Error(`${this.name}: no reply to ${method} in 20s\nstderr:\n${this.#stderr}`),
          );
        }
      }, 20_000).unref();
    });
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const message = await reply;
    if (message.error !== undefined) {
      throw new Error(`${this.name}: ${method} failed: ${JSON.stringify(message.error)}`);
    }
    return message.result ?? {};
  }

  /** The handshake every MCP client performs before its first call. */
  async handshake() {
    await this.#request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: `e2e-${this.name}`, version: '0.0.0' },
    });
    this.#child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );
  }

  async call(name, args) {
    const result = await this.#request('tools/call', { name, arguments: args });
    const structured = result.structuredContent ?? {};
    return {
      text: result.content?.[0]?.text ?? '',
      data: structured.result ?? structured,
      isError: result.isError === true,
    };
  }

  async dispose() {
    this.#child.stdin.end();
    await new Promise((done) => {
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
  }
}

// ---------------------------------------------------------------------------
// the steps
// ---------------------------------------------------------------------------

async function main() {
  process.stdout.write('avise cold-clone end-to-end check\n');
  process.stdout.write(`  repo:  ${ROOT}\n`);
  process.stdout.write(`  node:  ${process.version}\n`);

  // -- 1. the build a cold clone does not have yet
  heading('the workspace is built');
  if (!existsSync(SERVER_BIN) || !existsSync(join(ROOT, 'packages', 'cli', 'dist', 'bin.js'))) {
    note('not built yet; running `npm run build` as a cold clone would');
    const build = run('npm', ['run', 'build'], { cwd: ROOT, shell: process.platform === 'win32' });
    if (build.code !== 0) {
      throw new Error(`step ${step} failed: npm run build exited ${build.code}\n${build.stderr}`);
    }
  }
  check(existsSync(SERVER_BIN), `the server binary exists at ${SERVER_BIN}`);
  check(existsSync(CLI_BIN), 'the avise CLI bin exists');

  // -- 2. a repo that is not this one
  heading('a throwaway repo, with an agent and an MCP config already in it');
  const work = mkdtempSync(join(tmpdir(), 'avise-e2e-'));
  const repo = join(work, 'their-repo');
  mkdirSync(repo, { recursive: true });
  const git = run('git', ['init', '--quiet'], { cwd: repo });
  check(git.code === 0, 'git init succeeded');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  writeFileSync(join(repo, 'CLAUDE.md'), '# Their instructions\n\nBe careful.\n', 'utf8');
  // A server that was already there. Preserving it is the contract.
  writeFileSync(
    join(repo, '.mcp.json'),
    `${JSON.stringify(
      { mcpServers: { 'their-own-server': { command: 'node', args: ['theirs.js'] } } },
      null,
      2,
    )}\n`,
    'utf8',
  );
  const dbPath = join(repo, '.avise', 'ledger.db');
  note(`repo: ${repo}`);

  try {
    // -- 3. init
    heading('avise init, as the quickstart says to run it');
    const first = avise(['init', '--db', dbPath], { cwd: repo });
    if (first.code !== 0) {
      throw new Error(
        `step ${step} failed: init exited ${first.code}\n${first.stdout}\n${first.stderr}`,
      );
    }
    check(/Claude Code/.test(first.stdout), 'init detected Claude Code and said so');
    check(/Changes:/.test(first.stdout), 'init printed what it changed');

    // -- 4. what init must have done
    heading('the init contract: merged, preserved, backed up, explained');
    const config = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8'));
    check(config.mcpServers.avise !== undefined, 'the avise MCP server was merged in');
    check(
      config.mcpServers['their-own-server'] !== undefined,
      'the server that was already there survived',
    );
    check(
      Array.isArray(config.mcpServers.avise.args) &&
        config.mcpServers.avise.args.includes('--db'),
      'the ledger path is written explicitly, so sibling worktrees can share one',
    );
    check(
      existsSync(join(repo, '.mcp.json.avise-backup')),
      'the config was backed up before being edited',
    );
    check(existsSync(join(repo, 'AVISE.md')), 'AVISE.md was written');
    check(
      /declare_intent/.test(readFileSync(join(repo, 'AVISE.md'), 'utf8')),
      'AVISE.md tells the agent to call declare_intent',
    );
    check(
      /AVISE\.md/.test(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')),
      'CLAUDE.md now points at AVISE.md',
    );
    check(
      /^\.avise\/?$/m.test(readFileSync(join(repo, '.gitignore'), 'utf8')),
      '.avise/ was added to .gitignore',
    );
    check(existsSync(dbPath), 'the ledger was created');

    // -- 5. idempotence
    heading('avise init again, which must change nothing');
    const second = avise(['init', '--db', dbPath], { cwd: repo });
    check(second.code === 0, 'the second init exited 0');
    check(
      /Nothing changed/.test(second.stdout),
      'the second init reported that nothing changed',
    );
    check(
      !/ {2}(created|updated) {2}/.test(second.stdout),
      'the second init reported no created or updated file',
    );

    // -- 6. doctor
    heading('avise doctor on the repo init just set up');
    const doctor = avise(['doctor', '--db', dbPath], { cwd: repo });
    check(doctor.code === 0, `doctor found no errors (exit ${doctor.code})`);
    check(/AVISE\.md present/.test(doctor.stdout), 'doctor sees AVISE.md');

    // -- 7. the demo, which is what a stranger runs first
    heading('avise demo: a block, with no agent and no setup');
    const demo = avise(['demo'], { cwd: work });
    if (demo.code !== 0) {
      throw new Error(
        `step ${step} failed: demo exited ${demo.code}\n${demo.stdout}\n${demo.stderr}`,
      );
    }
    check(/BLOCKED {2}symbol:PaymentService/.test(demo.stdout), 'demo printed the block');
    check(/agent_a holds: {2}EXTEND/.test(demo.stdout), 'the block names the holder');
    check(
      /Rule: +mutation-vs-destructive/.test(demo.stdout),
      'the block names the rule that fired',
    );
    check(
      /"add retry wrapper to payment failures"/.test(demo.stdout),
      "the block quotes the holder's own words",
    );

    // -- 8. the real thing: two server processes, one ledger, one collision
    heading('two agent processes on one ledger collide over MCP');
    const a = new Agent('a', dbPath, repo);
    const b = new Agent('b', dbPath, repo);
    try {
      await a.handshake();
      await b.handshake();
      note('both servers completed the MCP handshake');

      const regA = await a.call('register_agent', { name: 'e2e_a' });
      const regB = await b.call('register_agent', { name: 'e2e_b' });
      check(typeof regA.data.agent_id === 'string', 'agent a registered');
      check(typeof regB.data.agent_id === 'string', 'agent b registered');

      const declareA = await a.call('declare_intent', {
        agent_id: regA.data.agent_id,
        summary: 'add retry wrapper to payment failures',
        scopes: ['symbol:PaymentService=EXTEND'],
      });
      check(declareA.data.verdict === 'clear', 'a declared clear: nothing was held yet');

      const claimA = await a.call('claim_scope', {
        agent_id: regA.data.agent_id,
        intent_id: declareA.data.intent_id,
        scopes: ['symbol:PaymentService=EXTEND'],
      });
      check(
        Array.isArray(claimA.data.claimed) && claimA.data.claimed.length === 1,
        'a took the lease',
      );

      const declareB = await b.call('declare_intent', {
        agent_id: regB.data.agent_id,
        summary: 'rewrite PaymentService from scratch',
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      check(
        declareB.data.verdict === 'blocked',
        `b was blocked pre-write (got "${declareB.data.verdict}")`,
      );
      check(
        declareB.data.conflicts?.[0]?.holder === 'e2e_a',
        'b was told which agent holds the symbol',
      );
      check(
        /BLOCKED {2}symbol:PaymentService/.test(declareB.text),
        'b received the block as rendered text, not just a code',
      );

      // A diagnostic on stdout would corrupt the stream for a real client.
      check(a.offProtocol.length === 0, 'agent a wrote nothing but protocol to stdout');
      check(b.offProtocol.length === 0, 'agent b wrote nothing but protocol to stdout');
    } finally {
      await a.dispose();
      await b.dispose();
    }

    // -- 9. the README cannot drift from the CLI
    heading('every avise command in a README code fence exists');
    // Normalised first: the working copy is CRLF on Windows (core.autocrlf),
    // and a regex that assumed \n would find no fences at all and then pass
    // vacuously — a check that silently tests nothing is worse than no check.
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
    const help = avise(['--help']);
    check(help.code === 0, 'avise --help exited 0');

    // The commands the CLI admits to having, from its own usage text.
    const known = new Set(
      [...help.stdout.matchAll(/^ {2}avise ([a-z-]+)/gm)].map((m) => m[1]),
    );
    check(known.size > 0, `--help lists commands (found ${[...known].sort().join(', ')})`);

    const fences = [...readme.matchAll(/```[a-z]*\n([\s\S]*?)```/g)].map((m) => m[1]);
    // Matches a bare `avise <cmd>` and the `node path/to/bin/avise <cmd>` form
    // the quickstart uses before anything is on PATH. Two subtleties, both
    // load-bearing: the separator is `[ \t]+` rather than `\s+`, so `cd avise`
    // at the end of a line does not swallow the next line's first word and
    // report it as a command; and the prefix must end in a literal `avise`, so
    // `avise-server --http` is not mistaken for a subcommand of `avise`.
    const cited = new Set();
    for (const fence of fences) {
      for (const match of fence.matchAll(/(?:^|\s)[\w./\\-]*avise[ \t]+([a-z][a-z-]*)/g)) {
        cited.add(match[1]);
      }
    }
    check(cited.size > 0, `the README cites avise commands (${[...cited].sort().join(', ')})`);
    const unknown = [...cited].filter((c) => !known.has(c)).sort();
    check(
      unknown.length === 0,
      unknown.length === 0
        ? 'every command the README shows is a command the CLI has'
        : `the README shows commands the CLI does not have: ${unknown.join(', ')}. ` +
            'Either the README is stale or a command was renamed.',
    );

    // The quickstart's own promise: demo is what a stranger runs first.
    check(
      /avise demo/.test(readme),
      'the README tells a stranger to run `avise demo`',
    );
  } finally {
    cleanup(work);
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  process.stdout.write(`\nAll ${step} steps passed in ${seconds}s.\n`);
}

main().catch((err) => {
  process.stderr.write(`\n${err.message}\n`);
  if (err.stack) process.stderr.write(`\n${err.stack}\n`);
  process.exit(1);
});
