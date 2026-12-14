#!/usr/bin/env node
// The README quickstart, run as a new user runs it.
//
// Everything else in CI tests a tree that is already installed and already
// built. That is the wrong starting point for the one path that decides whether
// anybody ever uses this: clone, install, build, point `init` at a repo, watch
// two agents collide. If `npm install` breaks on the native module, or `init`
// stops detecting agents, or the config it writes is not launchable, every
// existing test still passes and the project is dead on arrival for everyone
// who tries it.
//
// So this deliberately goes through the ARTIFACTS, not the library:
//
//   1. `avise init` into a throwaway git repo, exactly as the README says
//   2. re-run it and check nothing changed, which is the promise init makes
//   3. read the `.mcp.json` init wrote, and spawn the server it names — so a
//      config that points at nothing is a failure here rather than a confusing
//      silence in somebody's agent two weeks from now
//   4. speak MCP over stdio as an agent does: register two agents, declare,
//      claim, then collide
//   5. assert the second agent is BLOCKED, by the documented rule, with the
//      holder named and their intent quoted
//
// test/integration/race.test.ts already covers the referee's logic in-process.
// This covers the install.
//
//   node scripts/quickstart.mjs
//   AVISE_QUICKSTART_BUDGET_MS=180000 node scripts/quickstart.mjs
//
// A quickstart can rot by getting slow as well as by breaking, so there is a
// wall-clock budget. Pass the epoch-millisecond start of the whole run in
// AVISE_QUICKSTART_STARTED_AT to have install and build counted against it; CI
// does, because the two minutes a user will wait starts at `npm install`.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BUDGET_MS = Number(process.env.AVISE_QUICKSTART_BUDGET_MS ?? 120_000);
const STARTED_AT = Number(process.env.AVISE_QUICKSTART_STARTED_AT ?? Date.now());
const IN_CI = process.env.GITHUB_ACTIONS === 'true';

const steps = [];
let failures = 0;

function ok(what, detail) {
  steps.push(`  ok    ${what}${detail ? `  (${detail})` : ''}`);
  console.log(`  ok    ${what}${detail ? `  (${detail})` : ''}`);
}

function bad(what, why) {
  failures += 1;
  steps.push(`  FAIL  ${what}\n        ${why}`);
  console.log(`  FAIL  ${what}`);
  console.log(`        ${why}`);
  if (IN_CI) console.log(`::error::quickstart: ${what}: ${why}`);
}

function check(what, condition, why) {
  if (condition) ok(what);
  else bad(what, why);
  return condition;
}

/** Stops the run dead. Everything after a broken install is noise. */
class Fatal extends Error {}

function fatal(what, why) {
  bad(what, why);
  throw new Fatal(what);
}

// ------------------------------------------------------------ throwaway repo

const scratch = mkdtempSync(join(tmpdir(), 'avise-quickstart-'));
const target = join(scratch, 'someones-repo');

function git(...args) {
  const r = spawnSync('git', args, { cwd: target, encoding: 'utf8' });
  if (r.status !== 0) fatal('git ' + args[0], (r.stderr || r.stdout || '').trim());
}

/**
 * The child must not inherit this machine's avise configuration. AVISE_DB in
 * particular would send the ledger somewhere else entirely and the run would
 * pass while testing nothing.
 */
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.AVISE_DB;
  delete env.AVISE_SKIP;
  return env;
}

function run(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: target,
    encoding: 'utf8',
    env: cleanEnv(),
    timeout: 60_000,
    ...opts,
  });
}

// ------------------------------------------------------------------ MCP over
// stdio. Newline-delimited JSON-RPC, which is what the stdio transport speaks.

class Mcp {
  constructor(command, args, cwd) {
    this.child = spawn(command, args, { cwd, env: cleanEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.stderr = '';
    this.exit = null;

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => this.absorb(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });
    this.child.on('exit', (code, signal) => {
      this.exit = signal ?? code;
      for (const { reject } of this.pending.values()) {
        reject(new Error(`the server exited (${this.exit}) before answering.\n${this.stderr.trim()}`));
      }
      this.pending.clear();
    });
    this.child.on('error', (err) => {
      this.exit = 'spawn-failed';
      for (const { reject } of this.pending.values()) reject(err);
      this.pending.clear();
    });
  }

  absorb(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // not ours; a stray log line must not kill the run
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) continue;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
      else waiter.resolve(message.result);
    }
  }

  send(method, params) {
    const id = this.nextId++;
    const promise = new Promise((resolve_, reject) => {
      this.pending.set(id, { resolve: resolve_, reject });
      setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`${method} did not answer within 20s.\n${this.stderr.trim()}`));
        }
      }, 20_000).unref();
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  }

  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  /** The tool result, as an agent sees it: rendered text plus structured data. */
  async call(name, args) {
    const result = await this.send('tools/call', { name, arguments: args });
    const text = (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    const structured = result.structuredContent ?? {};
    return { text, data: structured.result ?? structured, isError: result.isError === true };
  }

  /** Waits for the process to go away, because on Windows it still holds the ledger file. */
  async close() {
    if (this.exit !== null) return;
    const gone = new Promise((done) => this.child.once('exit', done));
    this.child.stdin.end();
    this.child.kill();
    await Promise.race([gone, new Promise((done) => setTimeout(done, 5000).unref())]);
  }
}

// --------------------------------------------------------------------- the run

console.log(`avise quickstart  ${REPO}`);
console.log(`  throwaway repo: ${target}`);
console.log(`  budget: ${(BUDGET_MS / 1000).toFixed(0)}s wall clock\n`);

let mcp = null;

try {
  // 1. A repo somebody already works in. A bare temp directory would be a
  // weaker test than it looks: with no agent to detect, `init` writes no MCP
  // config, and step 3 would have nothing to launch. CLAUDE.md is the cheapest
  // honest stand-in for "an agent lives here".
  mkdirSync(target, { recursive: true });
  git('init', '--quiet', '-b', 'main');
  writeFileSync(join(target, 'CLAUDE.md'), '# someones-repo\n\nNotes their agent reads.\n');
  writeFileSync(join(target, '.gitignore'), 'node_modules/\n');
  ok('a throwaway git repo with an agent in it');

  // 2. The README's install line, verbatim.
  const aviseBin = join(REPO, 'packages', 'cli', 'bin', 'avise');
  const first = run(process.execPath, [aviseBin, 'init']);
  if (first.status !== 0) {
    fatal('avise init', `exited ${first.status}.\n${(first.stderr || first.stdout).trim()}`);
  }
  ok('avise init', 'exit 0');

  if (!/Detected agents:\n\s+Claude Code/.test(first.stdout)) {
    bad('init detected the agent', `it printed no Claude Code detection:\n${first.stdout.trim()}`);
  } else {
    ok('init detected the agent');
  }

  // 3. What the README says init does, checked one claim at a time.
  const dbPath = join(target, '.avise', 'ledger.db');
  check('a ledger exists', existsSync(dbPath), `${dbPath} was not created`);
  check('AVISE.md was written', existsSync(join(target, 'AVISE.md')), 'AVISE.md is missing');

  const gitignore = readFileSync(join(target, '.gitignore'), 'utf8');
  check('.avise/ is gitignored', /^\s*\.avise\/?\s*$/m.test(gitignore), `.gitignore reads:\n${gitignore}`);
  check(
    'the existing .gitignore line survived',
    gitignore.includes('node_modules/'),
    'init overwrote what was already there',
  );
  check(
    'CLAUDE.md was appended to, not replaced',
    readFileSync(join(target, 'CLAUDE.md'), 'utf8').includes('AVISE.md'),
    'the AVISE.md include line is not in CLAUDE.md',
  );

  // 4. Idempotence. Not a nicety: init edits files a user already owns, and a
  // second run that re-appends or re-writes is a tool nobody runs twice.
  const second = run(process.execPath, [aviseBin, 'init']);
  if (second.status !== 0) {
    bad('avise init is idempotent', `the second run exited ${second.status}`);
  } else {
    check(
      'avise init is idempotent',
      second.stdout.includes('Nothing changed'),
      `a second run reported changes:\n${second.stdout.trim()}`,
    );
  }

  // 5. The config init wrote must actually launch something. This is the step
  // that catches a published-vs-local path mistake, which is invisible until an
  // agent tries to start the server and fails somewhere the user cannot see.
  const mcpConfigPath = join(target, '.mcp.json');
  if (!existsSync(mcpConfigPath)) fatal('init wrote an MCP config', `${mcpConfigPath} is missing`);
  const entry = JSON.parse(readFileSync(mcpConfigPath, 'utf8')).mcpServers?.avise;
  if (!entry?.command || !Array.isArray(entry.args)) {
    fatal('init wrote an MCP config', `no launchable mcpServers.avise in ${mcpConfigPath}`);
  }
  ok('init wrote a launchable MCP config', `${entry.command} ${entry.args.join(' ')}`);
  check(
    'the config points at this repo\'s ledger',
    entry.args.includes(dbPath),
    `its --db is ${entry.args.join(' ')}, not ${dbPath}`,
  );

  // 6. Start it the way the agent would, from the config and nothing else.
  mcp = new Mcp(entry.command, entry.args, target);
  const initialized = await mcp.send('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'avise-quickstart', version: '0' },
  });
  mcp.notify('notifications/initialized', {});
  ok('the MCP server came up', `${initialized.serverInfo?.name} ${initialized.serverInfo?.version}`);

  const tools = (await mcp.send('tools/list', {})).tools ?? [];
  check(
    'it exposes the documented eight tools',
    tools.length === 8,
    `it listed ${tools.length}: ${tools.map((t) => t.name).join(', ')}`,
  );

  // 7. Two agents, one symbol. The README's own example, over the wire.
  const register = async (name) => {
    const r = await mcp.call('register_agent', { name, model: 'claude-opus-5' });
    if (r.isError || !r.data?.agent_id) throw new Fatal(`register_agent(${name}) failed:\n${r.text}`);
    return r.data.agent_id;
  };
  const agentA = await register('agent_a');
  const agentB = await register('agent_b');
  ok('two agents registered');

  const declareA = await mcp.call('declare_intent', {
    agent_id: agentA,
    summary: 'add retry wrapper to payment failures',
    scopes: ['symbol:PaymentService=EXTEND'],
  });
  check(
    'the first declaration is clear',
    declareA.data?.verdict === 'clear',
    `it came back "${declareA.data?.verdict}" with nothing held:\n${declareA.text}`,
  );

  const claimA = await mcp.call('claim_scope', {
    agent_id: agentA,
    intent_id: declareA.data?.intent_id,
    scopes: ['symbol:PaymentService=EXTEND'],
    lease_seconds: 1800,
  });
  check(
    'the first agent holds the scope',
    (claimA.data?.claimed ?? []).includes('symbol:PaymentService=EXTEND'),
    `claim_scope returned:\n${claimA.text}`,
  );

  const declareB = await mcp.call('declare_intent', {
    agent_id: agentB,
    summary: 'rewrite PaymentService from scratch',
    scopes: ['symbol:PaymentService=REPLACE'],
  });

  // 8. The assertion the whole product is. A REPLACE over a held EXTEND is
  // blocked before a byte is written, by a named rule, with the holder named
  // and quoted — because "blocked, somehow" is not an outcome an agent can act
  // on and a verdict nobody can trace is not auditable.
  const blocked = check(
    'the colliding REPLACE is BLOCKED',
    declareB.data?.verdict === 'blocked',
    `it came back "${declareB.data?.verdict}":\n${declareB.text}`,
  );
  if (blocked) {
    const conflict = (declareB.data.conflicts ?? [])[0];
    check(
      'by the documented rule',
      conflict?.rule === 'mutation-vs-destructive',
      `the rule was "${conflict?.rule}", expected mutation-vs-destructive`,
    );
    check(
      'and the refusal names the holder and quotes their intent',
      declareB.text.includes('agent_a') &&
        declareB.text.includes('add retry wrapper to payment failures'),
      `the agent would have read this, which says neither:\n${declareB.text}`,
    );
    console.log(`\n${declareB.text.trim().replace(/^/gm, '  | ')}\n`);
  }

  // 9. And the whole exchange is on the record, since an un-auditable verdict
  // is the one failure mode the README promises cannot happen.
  const replay = run(process.execPath, [aviseBin, 'replay', '--json']);
  if (replay.status !== 0) {
    bad('avise replay reads it back', `exited ${replay.status}: ${(replay.stderr || '').trim()}`);
  } else {
    check(
      'avise replay reads the collision back',
      replay.stdout.includes('PaymentService'),
      'replay --json does not mention the scope two agents just fought over',
    );
  }
} catch (err) {
  if (!(err instanceof Fatal)) bad('quickstart', err?.stack ?? String(err));
} finally {
  await mcp?.close();
  try {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    // A temp directory this could not unlink is litter, not a failed quickstart.
    console.log(`  note  left ${scratch} behind: ${err?.code ?? err}`);
  }
}

// ------------------------------------------------------------------- verdict

const elapsed = Date.now() - STARTED_AT;
const budgetOk = elapsed <= BUDGET_MS;
if (budgetOk) {
  ok('inside the time budget', `${(elapsed / 1000).toFixed(1)}s of ${(BUDGET_MS / 1000).toFixed(0)}s`);
} else {
  bad(
    'inside the time budget',
    `the quickstart took ${(elapsed / 1000).toFixed(1)}s, over the ${(BUDGET_MS / 1000).toFixed(0)}s budget. ` +
      'A quickstart nobody finishes is a quickstart that does not exist, so this is a real failure, not a flake. ' +
      'If the work genuinely grew, move the budget deliberately rather than quietly.',
  );
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const summary = [
    '### README quickstart',
    '',
    '```',
    ...steps,
    '```',
    '',
    failures === 0
      ? `Clean install to blocked collision in ${(elapsed / 1000).toFixed(1)}s.`
      : `${failures} check(s) failed.`,
    '',
  ].join('\n');
  writeFileSync(process.env.GITHUB_STEP_SUMMARY, summary, { flag: 'a' });
}

console.log();
if (failures === 0) {
  console.log(`Quickstart passed: clean install to blocked collision in ${(elapsed / 1000).toFixed(1)}s.`);
  process.exit(0);
}
console.log(`${failures} quickstart check(s) failed.`);
console.log('This is the path a new user takes. It is the one that must never break silently.');
process.exit(1);
