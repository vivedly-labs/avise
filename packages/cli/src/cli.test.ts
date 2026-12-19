import { openLedger, type Ledger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend, type Policy } from '@avise/server';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { arbitrate, doctor, guard, intent, missionSet, missionShow, status, who } from './commands.js';
import { detectAgents } from './detect.js';
import { installPreCommitHook, installPrepareCommitMsgHook, PRE_COMMIT_HOOK } from './hooks.js';
import { init, renderInit } from './init.js';

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

/** A real git repo in a temp dir, so path resolution behaves as in the wild. */
function repo(opts: { agents?: string[] } = {}): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-cli-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  for (const marker of opts.agents ?? []) {
    if (marker.endsWith('/')) mkdirSync(join(dir, marker), { recursive: true });
    else writeFileSync(join(dir, marker), `# ${marker}\n`, 'utf8');
  }
  return {
    dir,
    dispose: () => {
      try {
        // Windows holds a handle on a just-closed SQLite file for a moment,
        // and git leaves read-only objects behind. A temp dir that outlives
        // the run is harmless, so cleanup must never fail the test.
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // left for the OS to reap
      }
    },
  };
}

function ledgerIn(dir: string): Ledger {
  const path = join(dir, '.avise', 'ledger.db');
  mkdirSync(join(dir, '.avise'), { recursive: true });
  return openLedger(path);
}

// --------------------------------------------------------------------- init

test('strict hooks install from a linked worktree', () => {
  const r = repo();
  try {
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r.dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: r.dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: r.dir, stdio: 'ignore' });
    const linked = join(r.dir, 'linked');
    execFileSync('git', ['worktree', 'add', '--detach', linked, 'HEAD'], { cwd: r.dir, stdio: 'ignore' });

    const pre = installPreCommitHook(linked);
    const prepare = installPrepareCommitMsgHook(linked);
    assert.equal(pre.kind, 'created');
    assert.equal(prepare.kind, 'created');
    assert.match(pre.path, /hooks[\\/]pre-commit$/u);
    assert.match(prepare.path, /hooks[\\/]prepare-commit-msg$/u);
    assert.equal(readFileSync(pre.path, 'utf8'), PRE_COMMIT_HOOK);
  } finally {
    r.dispose();
  }
});

test('init detects Claude Code and writes a merged MCP config', () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    const result = init({ cwd: r.dir, home: r.dir });
    assert.deepEqual(
      result.detected.map((a) => a.id),
      ['claude-code'],
    );

    const config = JSON.parse(readFileSync(join(r.dir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.ok(config.mcpServers['avise'], 'the avise server is registered');
    assert.ok(
      config.mcpServers['avise']!.args.includes('--db'),
      'the ledger path is written explicitly, so sibling worktrees can share one',
    );

    // AVISE.md and the include line.
    const aviseMd = readFileSync(join(r.dir, 'AVISE.md'), 'utf8');
    assert.match(aviseMd, /declare_intent/);
    assert.ok(aviseMd.split('\n').length < 60, 'AVISE.md stays short enough to be read');
    assert.match(readFileSync(join(r.dir, 'CLAUDE.md'), 'utf8'), /AVISE\.md/);
    assert.match(readFileSync(join(r.dir, '.gitignore'), 'utf8'), /^\.avise\/$/m);

    assert.equal(result.noop, false);
  } finally {
    r.dispose();
  }
});

test('init run twice changes nothing the second time', () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    const first = init({ cwd: r.dir, home: r.dir });
    assert.equal(first.noop, false);

    const snapshot = (p: string): string => readFileSync(join(r.dir, p), 'utf8');
    const before = {
      mcp: snapshot('.mcp.json'),
      md: snapshot('AVISE.md'),
      claude: snapshot('CLAUDE.md'),
      gitignore: snapshot('.gitignore'),
    };

    const second = init({ cwd: r.dir, home: r.dir });
    assert.equal(second.noop, true, 'a second init must be a no-op');
    assert.ok(
      second.changes.every((c) => c.kind === 'unchanged' || c.kind === 'skipped'),
      `unexpected writes: ${JSON.stringify(second.changes.filter((c) => c.kind !== 'unchanged' && c.kind !== 'skipped'))}`,
    );

    assert.equal(snapshot('.mcp.json'), before.mcp);
    assert.equal(snapshot('AVISE.md'), before.md);
    assert.equal(snapshot('CLAUDE.md'), before.claude);
    assert.equal(snapshot('.gitignore'), before.gitignore);
    assert.match(renderInit(second, false), /Nothing changed/);
  } finally {
    r.dispose();
  }
});

test('init merges into an existing MCP config and backs it up first', () => {
  const r = repo({ agents: ['.claude/'] });
  try {
    writeFileSync(
      join(r.dir, '.mcp.json'),
      JSON.stringify({ mcpServers: { existing: { command: 'node', args: ['other.js'] } } }, null, 2),
      'utf8',
    );

    const result = init({ cwd: r.dir, home: r.dir });
    const config = JSON.parse(readFileSync(join(r.dir, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(config.mcpServers['existing'], 'the existing server survives');
    assert.ok(config.mcpServers['avise'], 'and avise is added alongside it');

    const backup = result.changes.find((c) => c.path.endsWith('.mcp.json'))!.backup;
    assert.ok(backup, 'the file was backed up before being edited');
    const restored = JSON.parse(readFileSync(backup, 'utf8')) as { mcpServers: Record<string, unknown> };
    assert.equal(restored.mcpServers['avise'], undefined, 'the backup is the original');
  } finally {
    r.dispose();
  }
});

test('init refuses to touch a config that is not valid JSON', () => {
  const r = repo({ agents: ['.claude/'] });
  try {
    writeFileSync(join(r.dir, '.mcp.json'), '{ this is not json', 'utf8');
    const result = init({ cwd: r.dir, home: r.dir });
    const change = result.changes.find((c) => c.path.endsWith('.mcp.json'))!;
    assert.equal(change.kind, 'skipped');
    assert.match(change.detail, /not valid JSON/);
    assert.equal(
      readFileSync(join(r.dir, '.mcp.json'), 'utf8'),
      '{ this is not json',
      'a file avise cannot parse is left strictly alone',
    );
  } finally {
    r.dispose();
  }
});

test('init does not create an instruction file the user never had', () => {
  const r = repo({ agents: ['.claude/'] });
  try {
    const result = init({ cwd: r.dir, home: r.dir });
    const skipped = result.changes.find((c) => c.path.endsWith('CLAUDE.md'))!;
    assert.equal(skipped.kind, 'skipped');
    assert.match(skipped.detail, /not present, so not created/);
  } finally {
    r.dispose();
  }
});

test('init reports plainly when no agent is detected', () => {
  const r = repo();
  try {
    const result = init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.equal(result.detected.length, 0);
    const text = renderInit(result, false);
    assert.match(text, /Detected agents: none/);
    assert.match(text, /Add the MCP server by hand/);
  } finally {
    r.dispose();
  }
});

test('init --strict installs the blocking hooks, and is still idempotent', () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    const first = init({ cwd: r.dir, home: r.dir, strict: true });
    assert.ok(
      first.changes.some((c) => /PreToolUse/.test(c.detail)),
      'the Claude Code hook is installed',
    );
    const settings = readFileSync(join(r.dir, '.claude', 'settings.json'), 'utf8');
    assert.match(settings, /claude-pretooluse/);
    assert.match(settings, /Write\|Edit/);
    const preCommit = readFileSync(join(r.dir, '.git', 'hooks', 'pre-commit'), 'utf8');
    assert.match(preCommit, /avise guard --agent/);
    assert.match(preCommit, /AVISE_SKIP/, 'a human can always get past it');

    const second = init({ cwd: r.dir, home: r.dir, strict: true });
    assert.equal(second.noop, true, '--strict must also be idempotent');
  } finally {
    r.dispose();
  }
});

test('default init stays advisory: no hooks are installed', () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    init({ cwd: r.dir, home: r.dir });
    assert.throws(() => readFileSync(join(r.dir, '.git', 'hooks', 'pre-commit'), 'utf8'));
    const text = renderInit(init({ cwd: r.dir, home: r.dir }), false);
    assert.match(text, /advisory by default/);
  } finally {
    r.dispose();
  }
});

test('detectAgents finds Cursor and Codex by their own markers', () => {
  const r = repo({ agents: ['.cursor/', '.codex/'] });
  try {
    const found = detectAgents(r.dir, join(r.dir, 'no-home'));
    assert.deepEqual(found.map((a) => a.id).sort(), ['codex', 'cursor']);
    assert.equal(found.find((a) => a.id === 'cursor')!.configPath, '.cursor/mcp.json');
    assert.equal(found.find((a) => a.id === 'codex')!.configFormat, 'toml');
  } finally {
    r.dispose();
  }
});

test('init writes a TOML block for Codex without rewriting the rest of the file', () => {
  const r = repo({ agents: ['.codex/'] });
  try {
    writeFileSync(join(r.dir, '.codex', 'config.toml'), 'model = "o3"\n\n[mcp_servers.other]\ncommand = "x"\n', 'utf8');
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const toml = readFileSync(join(r.dir, '.codex', 'config.toml'), 'utf8');
    assert.match(toml, /model = "o3"/, 'existing settings survive');
    assert.match(toml, /\[mcp_servers\.other\]/, 'existing servers survive');
    assert.match(toml, /\[mcp_servers\.avise\]/);

    const second = init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.ok(
      second.changes.filter((c) => c.path.endsWith('config.toml')).every((c) => c.kind === 'unchanged'),
    );
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------- status

test('status shows the mission, held scopes and open conflicts', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());

    await tools.setMission({
      goal: 'Cut payment failure rate below 1% this quarter.',
      constraints: ['must stay backward compatible with the v1 API'],
      non_goals: ['changing the auth system this sprint'],
      author: 'human',
    });

    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const b = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;
    const intentA = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intentA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
      lease_seconds: 1800,
    });
    await tools.declareIntent({
      agent_id: b,
      summary: 'rewrite PaymentService',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    const out = status(ledger);
    assert.equal(out.code, 0);

    // The mission is first: it is what a human most needs to re-read.
    assert.match(out.text, /^MISSION/);
    assert.match(out.text, /Cut payment failure rate below 1% this quarter\./);
    assert.match(out.text, /NOT: {2}changing the auth system this sprint/);

    assert.match(out.text, /AGENTS {2}2/);
    assert.match(out.text, /HELD SCOPES {2}1/);
    assert.match(out.text, /symbol:PaymentService\s+EXTEND\s+agent_a/);
    assert.match(out.text, /OPEN CONFLICTS {2}1/);
    assert.match(out.text, /mutation-vs-destructive/);
    assert.match(out.text, /avise arbitrate [0-9a-f-]{36} --allow \| --deny/);

    ledger.close();
  } finally {
    r.dispose();
  }
});

test('status on an empty ledger says so rather than printing an empty table', () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const out = status(ledger);
    assert.match(out.text, /MISSION {2}none set/);
    assert.match(out.text, /none registered yet/);
    assert.match(out.text, /nothing is claimed; every scope is free/);
    assert.match(out.text, /none outstanding/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// -------------------------------------------------------------------- guard

test('guard exits 0 for a file the agent holds, and 1 for one it does not', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: a,
      summary: 'edit the payment entry point',
      scopes: ['file:src/pay.ts=MODIFY'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/pay.ts=MODIFY'],
    });

    const allowed = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'pay.ts'),
      repoRoot: r.dir,
    });
    assert.equal(allowed.code, 0);
    assert.match(allowed.text, /^ALLOWED {2}src\/pay\.ts/);

    const denied = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'other.ts'),
      repoRoot: r.dir,
    });
    assert.equal(denied.code, 1);
    assert.match(denied.text, /^DENIED {2}src\/other\.ts/);
    assert.match(denied.text, /holds no claim covering this file/);
    assert.match(denied.text, /declare_intent/, 'a denial always says how to get unstuck');
    assert.match(denied.text, /file:src\/other\.ts=MODIFY/);

    ledger.close();
  } finally {
    r.dispose();
  }
});

test('guard names the other agent when someone else holds the file', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const b = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper to payment failures',
      scopes: ['file:src/pay.ts=MODIFY'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/pay.ts=MODIFY'],
    });

    const out = guard(ledger, { agent: b, file: join(r.dir, 'src', 'pay.ts'), repoRoot: r.dir });
    assert.equal(out.code, 1);
    assert.match(out.text, /agent_a holds this file: MODIFY/);
    assert.match(out.text, /"add retry wrapper to payment failures"/);
    assert.match(out.text, /query_scope\("file:src\/pay\.ts"\)/);

    // An unknown agent is refused, not waved through.
    const unknown = guard(ledger, {
      agent: 'not-an-agent',
      file: join(r.dir, 'src', 'pay.ts'),
      repoRoot: r.dir,
    });
    assert.equal(unknown.code, 1);
    assert.match(unknown.text, /No agent is registered/);

    ledger.close();
  } finally {
    r.dispose();
  }
});

test('guard normalizes Windows separators to the scope key form', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: a,
      summary: 'edit nested file',
      scopes: ['file:src/deep/nested.ts=MODIFY'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/deep/nested.ts=MODIFY'],
    });

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'deep', 'nested.ts'),
      repoRoot: r.dir,
    });
    assert.equal(out.code, 0, 'a native path must match a posix scope key');
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ---------------------------------------------------------------------- who

test('who names the holder, its operation, the time left and its intent', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());

    const free = who(ledger, { target: 'src/payments/index.ts', repoRoot: r.dir, cwd: r.dir });
    assert.equal(free.code, 0);
    assert.match(free.text, /^FREE {2}file:src\/payments\/index\.ts\n/);
    assert.match(free.text, /Nobody holds it/);

    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper to payment failures',
      scopes: ['file:src/payments/index.ts=MODIFY'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/payments/index.ts=MODIFY'],
      lease_seconds: 1800,
    });

    // Relative, ./-relative and absolute all name the same scope, as with guard.
    const targets = [
      'src/payments/index.ts',
      './src/payments/index.ts',
      join(r.dir, 'src', 'payments', 'index.ts'),
    ];
    for (const target of targets) {
      const out = who(ledger, { target, repoRoot: r.dir, cwd: r.dir });
      assert.equal(out.code, 0, target);
      assert.match(out.text, /^HELD {2}file:src\/payments\/index\.ts\n/, target);
      assert.match(out.text, /agent_a holds it: MODIFY, \d+m left/, target);
      assert.match(out.text, /Their intent: "add retry wrapper to payment failures"/, target);
    }

    // A relative path is read from where the command runs, not from the repo root.
    const fromSubdir = who(ledger, {
      target: 'index.ts',
      repoRoot: r.dir,
      cwd: join(r.dir, 'src', 'payments'),
    });
    assert.match(fromSubdir.text, /^HELD {2}file:src\/payments\/index\.ts\n/);

    // A prefix that is not a scope kind is part of a file name.
    const odd = who(ledger, { target: 'nope:x', repoRoot: r.dir, cwd: r.dir });
    assert.equal(odd.code, 0);
    assert.match(odd.text, /^FREE {2}file:nope:x\n/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('who takes a kind:key as written, and answers in JSON on request', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const b = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: b,
      summary: 'extend PaymentService with refunds',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await tools.claimScope({
      agent_id: b,
      intent_id: intent.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
      lease_seconds: 600,
    });

    const text = who(ledger, { target: 'symbol:PaymentService', repoRoot: r.dir, cwd: r.dir });
    assert.match(text.text, /^HELD {2}symbol:PaymentService\n/);
    assert.match(text.text, /agent_b holds it: EXTEND/);

    // A whole scope copied from a claim or a guard denial finds the same holder.
    const copied = who(ledger, {
      target: 'symbol:PaymentService=EXTEND',
      repoRoot: r.dir,
      cwd: r.dir,
    });
    assert.match(copied.text, /^HELD {2}symbol:PaymentService\n/);

    const now = Date.now();
    const held = who(ledger, {
      target: 'symbol:PaymentService',
      repoRoot: r.dir,
      cwd: r.dir,
      now,
      json: true,
    });
    assert.equal(held.code, 0);
    const doc = JSON.parse(held.text) as {
      scope: string;
      now: number;
      holders: Array<Record<string, unknown>>;
    };
    assert.equal(doc.scope, 'symbol:PaymentService');
    assert.equal(doc.now, now);
    assert.equal(doc.holders.length, 1);
    const h = doc.holders[0]!;
    assert.deepEqual(Object.keys(h).sort(), [
      'agentId',
      'agentName',
      'expiresAt',
      'grantedAt',
      'intentId',
      'intentSummary',
      'operation',
    ]);
    assert.equal(h['agentName'], 'agent_b');
    assert.equal(h['operation'], 'EXTEND');
    assert.equal(h['intentSummary'], 'extend PaymentService with refunds');
    assert.ok((h['expiresAt'] as number) > now);

    const free = who(ledger, { target: 'route:GET /x', repoRoot: r.dir, cwd: r.dir, json: true });
    assert.deepEqual((JSON.parse(free.text) as { holders: unknown[] }).holders, []);

    // A known kind with nothing after it is a usage error, not a stack trace.
    const empty = who(ledger, { target: 'symbol:', repoRoot: r.dir, cwd: r.dir });
    assert.equal(empty.code, 2);
    assert.match(empty.text, /scope key is empty/);
    assert.equal(who(ledger, { target: '  ', repoRoot: r.dir, cwd: r.dir }).code, 2);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('avise who with no target is a usage error', () => {
  for (const args of [['who'], ['who', ''], ['who', 'a', 'b']]) {
    const res = runCli(args);
    assert.equal(res.status, 2, args.join(' '));
    assert.match(res.stderr, /avise who /, args.join(' '));
  }
});

test('avise who --json, run from a subdirectory, finds the claim on that file', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const intent = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper',
      scopes: ['file:src/payments/index.ts=MODIFY'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/payments/index.ts=MODIFY'],
      lease_seconds: 1800,
    });
    ledger.close();
    const sub = join(r.dir, 'src', 'payments');
    mkdirSync(sub, { recursive: true });

    const res = runCli(['who', 'index.ts', '--json', '--db', join(r.dir, '.avise', 'ledger.db')], {
      cwd: sub,
    });
    assert.equal(res.status, 0, res.stderr);
    const doc = JSON.parse(res.stdout) as { scope: string; holders: Array<{ agentName: string }> };
    assert.equal(doc.scope, 'file:src/payments/index.ts');
    assert.deepEqual(
      doc.holders.map((h) => h.agentName),
      ['agent_a'],
    );
  } finally {
    r.dispose();
  }
});

// ---------------------------------------------------------------- arbitrate

test('arbitrate closes a conflict and is explicit that it does not move the lease', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const b = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;
    const intentA = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper to payment failures',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await tools.claimScope({
      agent_id: a,
      intent_id: intentA.data.intent_id,
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    await tools.declareIntent({
      agent_id: b,
      summary: 'rewrite PaymentService',
      scopes: ['symbol:PaymentService=REPLACE'],
    });

    const conflictId = ledger.openConflicts()[0]!.id;
    const out = arbitrate(ledger, {
      conflictId,
      decision: 'allow',
      note: 'agent_b takes over after agent_a lands',
    });

    assert.equal(out.code, 0);
    assert.match(out.text, /^ALLOWED {2}symbol:PaymentService/);
    assert.match(out.text, /agent_b wanted REPLACE; agent_a holds EXTEND/);
    assert.match(out.text, /does NOT move the lease/);
    assert.equal(ledger.openConflicts().length, 0);
    assert.equal(
      ledger.scopeHolders('symbol:PaymentService').length,
      1,
      'arbitration never takes a lease from a running agent',
    );

    // Resolving twice, and resolving nothing, both fail legibly.
    const again = arbitrate(ledger, { conflictId, decision: 'deny' });
    assert.equal(again.code, 1);
    assert.match(again.text, /already resolved/);

    const missing = arbitrate(ledger, { conflictId: 'nope', decision: 'deny' });
    assert.equal(missing.code, 1);
    assert.match(missing.text, /no conflict with id nope/);
    assert.match(missing.text, /avise status/);

    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------- doctor

test('doctor diagnoses a missing MCP config and says how to fix it', () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    // Agent installed, avise never run: the config is missing.
    const ledger = ledgerIn(r.dir);
    const out = doctor(ledger, null, { cwd: r.dir, home: join(r.dir, 'no-home') });

    assert.equal(out.code, 1, 'a missing config is an error, not a warning');
    assert.match(out.text, /ERROR.*\.mcp\.json is missing/);
    assert.match(out.text, /fix: Run `avise init`/);
    assert.match(out.text, /AVISE\.md is missing/);
    assert.match(out.text, /CLAUDE\.md does not reference AVISE\.md/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('doctor is clean after init, and flags a missing mission as a warning only', async () => {
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    init({ cwd: r.dir, home: r.dir });
    const ledger = ledgerIn(r.dir);

    const out = doctor(ledger, null, { cwd: r.dir, home: r.dir });
    assert.equal(out.code, 0, 'a missing mission must never be an error');
    assert.match(out.text, /warn {2}no mission is set/);
    assert.match(out.text, /fix: avise mission set/);
    assert.match(out.text, /ok {4}Claude Code: configured in \.mcp\.json/);
    assert.match(out.text, /ok {4}AVISE\.md present/);
    assert.match(out.text, /advisory mode/);
    assert.doesNotMatch(out.text, /ERROR/);

    // With a mission set, that warning goes away.
    await new AviseTools(new LocalBackend(ledger), policy()).setMission({
      goal: 'Cut payment failure rate below 1%.',
      non_goals: ['changing auth'],
      author: 'human',
    });
    const after = doctor(ledger, null, { cwd: r.dir, home: r.dir });
    assert.doesNotMatch(after.text, /no mission is set/);
    assert.match(after.text, /ok {4}mission set by human/);
    assert.equal(after.code, 0);

    ledger.close();
  } finally {
    r.dispose();
  }
});

test('doctor reports an unopenable ledger as an error with a recovery step', () => {
  const r = repo();
  try {
    const out = doctor(null, 'file is not a database', { cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.equal(out.code, 1);
    assert.match(out.text, /ERROR.*could not be opened: file is not a database/);
    assert.match(out.text, /Run `avise init` to create it/);
    assert.match(out.text, /safe to lose/);
  } finally {
    r.dispose();
  }
});

test('doctor warns when a config points at a different ledger than this one', () => {
  const r = repo({ agents: ['.claude/'] });
  try {
    init({ cwd: r.dir, home: r.dir, db: join(r.dir, 'elsewhere.db') });
    const ledger = ledgerIn(r.dir);
    const out = doctor(ledger, null, { cwd: r.dir, home: r.dir });
    assert.match(out.text, /points at a different ledger/);
    assert.match(out.text, /Two agents on two ledgers cannot see each other/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('doctor warns that on_block = warn means nothing is ever blocked', () => {
  const r = repo({ agents: ['.claude/'] });
  try {
    init({ cwd: r.dir, home: r.dir });
    writeFileSync(join(r.dir, '.avise', 'policy.toml'), 'on_block = "warn"\n', 'utf8');
    const ledger = ledgerIn(r.dir);
    const out = doctor(ledger, null, { cwd: r.dir, home: r.dir });
    assert.match(out.text, /advisory-soft, so nothing is ever blocked/);
    assert.match(out.text, /Set on_block = "refuse"/);
    assert.equal(out.code, 0, 'a deliberate policy choice is not an error');
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------ mission

test('avise mission set and show round-trip, and supersede keeps history', () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);

    assert.match(missionShow(ledger).text, /MISSION {2}none set/);

    const set = missionSet(ledger, {
      goal: 'Cut payment failure rate below 1% this quarter.',
      constraints: ['must stay backward compatible with the v1 API'],
      nonGoals: ['changing the auth system this sprint'],
    });
    assert.equal(set.code, 0);
    assert.match(set.text, /^MISSION SET/);

    const shown = missionShow(ledger).text;
    assert.match(shown, /Goal: {2}Cut payment failure rate below 1% this quarter\./);
    assert.match(shown, /- must stay backward compatible with the v1 API/);
    assert.match(shown, /- NOT changing the auth system this sprint/);

    const second = missionSet(ledger, {
      goal: 'Ship the new checkout flow.',
      constraints: [],
      nonGoals: [],
    });
    assert.match(second.text, /Supersedes the previous mission/);
    assert.match(second.text, /kept on record, not overwritten/);
    assert.equal(ledger.missionHistory().length, 2);

    assert.equal(missionSet(ledger, { goal: '  ', constraints: [], nonGoals: [] }).code, 1);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------ version

/**
 * These two spawn the real entry point instead of calling a function, because
 * the bug they pin was not in any function: `--version` carries no positional,
 * so `command === undefined` matched the help branch first and printed the
 * usage block with exit 2, leaving the version branch below it unreachable.
 * Nothing short of running the process can catch that -- argument dispatch and
 * the exit code ARE the behaviour here.
 */
function runCli(
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): { status: number | null; stdout: string; stderr: string } {
  const entry = fileURLToPath(new URL('./bin.js', import.meta.url));
  const r = spawnSync(process.execPath, [entry, ...args], {
    encoding: 'utf8',
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** The version the package itself declares -- the only correct answer. */
function declaredVersion(): string {
  const raw = readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8');
  return (JSON.parse(raw) as { version: string }).version;
}

for (const flag of ['--version', '-v']) {
  test(`${flag} prints the version and nothing else, and exits 0`, () => {
    const expected = declaredVersion();
    const r = runCli([flag]);

    assert.equal(r.status, 0, `exit code for ${flag}`);
    // Exactly the version and a newline. Asserting equality rather than a
    // match is the point: the regression printed the whole usage block, and a
    // substring assertion would have passed on it.
    assert.equal(r.stdout, `${expected}\n`);
    assert.equal(r.stderr, '');
    assert.doesNotMatch(r.stdout, /Usage:/);
  });
}

test('the version comes from package.json, not a constant that can drift', () => {
  // The release workflow refuses a tag that disagrees with the packages'
  // package.json files and knows nothing about the CLI's source, so a
  // hardcoded version would drift with nothing watching it.
  const src = readFileSync(fileURLToPath(new URL('../src/bin.ts', import.meta.url)), 'utf8');
  assert.doesNotMatch(src, /const VERSION\s*=\s*['"]/);
  assert.match(src, /package\.json/);
});

test('--help and a bare invocation are unchanged by the version fix', () => {
  const help = runCli(['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^avise — coordination for parallel AI coding agents/);
  assert.match(help.stdout, /-v, --version show the version/);

  // A bare `avise` still prints usage and still exits 2: it is a usage error,
  // not a request for help, and that distinction is what the fix had to leave
  // alone while moving the version check above it.
  const bare = runCli([]);
  assert.equal(bare.status, 2);
  assert.match(bare.stdout, /Usage:/);
});

// -------------------------------------------------------------- the trailer

/**
 * The trailer end to end: a real repository, a real commit, a real hook.
 *
 * Asserting on the template string would prove nothing. The whole feature is
 * that `git log --format=%(trailers:key=Avise-Intent)` finds the id, and only
 * git can say whether the line it wrote counts as a trailer — which is exactly
 * the thing that silently fails when a hook appends the line into the body.
 */
function commitWith(
  dir: string,
  message: string,
  env: Record<string, string> = {},
): void {
  writeFileSync(join(dir, `f-${Math.random().toString(36).slice(2)}.txt`), 'x\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message], {
    cwd: dir,
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
}

function trailerOf(dir: string): string {
  return execFileSync('git', ['log', '-1', '--format=%(trailers:key=Avise-Intent,valueonly)'], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

/**
 * A repo with the trailer hook installed and `avise` resolvable from it.
 *
 * The pre-commit guard is removed rather than bypassed. `AVISE_SKIP=1` would
 * silence it, but that variable is honoured by the trailer hook too -- avise
 * staying out of a commit means out of all of it -- so skipping the guard that
 * way would also skip the thing under test. Deleting it isolates the feature
 * and leaves the skip semantics free to be asserted on their own.
 *
 * The shim is a real constraint of the feature, not a test artifact: the hook
 * shells out to `avise`, exactly as the pre-commit guard does, and both fail
 * open when it is not on PATH.
 */
function trailerRepo(): { dir: string; dispose: () => void; ledger: Ledger; env: Record<string, string> } {
  const r = repo({ agents: ['.claude/'] });
  execFileSync('git', ['config', 'user.email', 'a@example.com'], { cwd: r.dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: r.dir, stdio: 'ignore' });
  init({ cwd: r.dir, home: join(r.dir, 'no-home'), strict: true });
  rmSync(join(r.dir, '.git', 'hooks', 'pre-commit'), { force: true });

  const bin = join(r.dir, 'fakebin');
  mkdirSync(bin, { recursive: true });
  const cli = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
  writeFileSync(
    join(bin, 'avise'),
    `#!/bin/sh\nexec node ${JSON.stringify(cli.split('\\').join('/'))} "$@"\n`,
    'utf8',
  );
  chmodSync(join(bin, 'avise'), 0o755);

  const ledger = openLedger(join(r.dir, '.avise', 'ledger.db'));
  return {
    dir: r.dir,
    dispose: r.dispose,
    ledger,
    env: {
      PATH: `${bin}${process.platform === 'win32' ? ';' : ':'}${process.env['PATH'] ?? ''}`,
    },
  };
}

test('avise intent prints the open intent, and the trailer form on request', async () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;

    // No open intent yet: exit 1, and nothing at all on stdout. The hook
    // substitutes stdout into a commit message, so a diagnostic there would be
    // committed verbatim.
    const none = intent(ledger, { agent: a });
    assert.equal(none.code, 1);
    assert.equal(none.text, '');
    assert.match(none.stderr ?? '', /no open intent/);

    const declared = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper',
      scopes: ['symbol:PaymentService=EXTEND'],
    });
    const id = declared.data.intent_id;

    const bare = intent(ledger, { agent: a });
    assert.equal(bare.code, 0);
    assert.equal(bare.text, id, 'the id alone, with nothing to strip');

    const asTrailer = intent(ledger, { agent: a, trailer: true });
    assert.equal(asTrailer.text, `Avise-Intent: ${id}`);

    // An unknown agent is a failure, not an empty success: a hook that got ''
    // with exit 0 would write a trailer with no value.
    const bogus = intent(ledger, { agent: 'not-an-agent' });
    assert.equal(bogus.code, 1);
    assert.equal(bogus.text, '');

    ledger.close();
  } finally {
    r.dispose();
  }
});

test('the newest open intent wins when an agent has several', async () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;

    await tools.declareIntent({
      agent_id: a,
      summary: 'the older one, never closed',
      scopes: ['file:old.ts=MODIFY'],
    });
    // Same millisecond is possible on a fast machine, so the ordering is only
    // meaningful with a distinct createdAt.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = await tools.declareIntent({
      agent_id: a,
      summary: 'what it is actually doing now',
      scopes: ['file:new.ts=MODIFY'],
    });

    assert.equal(
      intent(ledger, { agent: a }).text,
      newer.data.intent_id,
      'stamping the oldest would attribute a commit to work it started and abandoned',
    );
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('a human commit gets no trailer, and is not warned about', () => {
  const r = trailerRepo();
  try {
    r.ledger.close();
    commitWith(r.dir, 'a person committing', r.env);
    assert.equal(trailerOf(r.dir), '', 'avise coordinates agents; it does not police people');
  } finally {
    r.dispose();
  }
});

test('an agent with no open intent gets no trailer, and the commit still lands', () => {
  const r = trailerRepo();
  try {
    r.ledger.close();
    commitWith(r.dir, 'agent, nothing declared', { ...r.env, AVISE_AGENT_ID: 'unknown-agent' });
    assert.equal(trailerOf(r.dir), '');
  } finally {
    r.dispose();
  }
});

test('an agent commit carries the Avise-Intent trailer, as git sees it', async () => {
  const r = trailerRepo();
  try {
    const tools = new AviseTools(new LocalBackend(r.ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const declared = await tools.declareIntent({
      agent_id: a,
      summary: 'add retry wrapper to payment failures',
      scopes: ['file:src/pay.ts=MODIFY'],
    });
    r.ledger.close();

    commitWith(r.dir, 'wrap the failing call', { ...r.env, AVISE_AGENT_ID: a });

    // git's own parser is the judge. A line appended into the body instead of
    // the trailer block reads fine to a human and is invisible here, which is
    // exactly the failure `git interpret-trailers` exists to prevent.
    assert.equal(trailerOf(r.dir), declared.data.intent_id);

    // And the documented query finds it.
    const found = execFileSync(
      'git',
      ['log', '--grep=Avise-Intent', '--format=%(trailers:key=Avise-Intent,valueonly)'],
      { cwd: r.dir, encoding: 'utf8' },
    ).trim();
    assert.equal(found, declared.data.intent_id);
  } finally {
    r.dispose();
  }
});

test('the trailer is not stacked twice, and Signed-off-by survives beside it', async () => {
  const r = trailerRepo();
  try {
    const tools = new AviseTools(new LocalBackend(r.ledger), policy());
    const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
    const declared = await tools.declareIntent({
      agent_id: a,
      summary: 'second pass',
      scopes: ['file:src/pay.ts=MODIFY'],
    });
    r.ledger.close();

    const env = { ...r.env, AVISE_AGENT_ID: a };

    // A message that already carries the trailer and a sign-off. Neither may be
    // duplicated or dropped.
    writeFileSync(join(r.dir, 'g.txt'), 'x\n', 'utf8');
    execFileSync('git', ['add', '-A'], { cwd: r.dir, stdio: 'ignore' });
    execFileSync(
      'git',
      [
        'commit',
        '-m',
        `already stamped\n\nAvise-Intent: ${declared.data.intent_id}\nSigned-off-by: Test <a@example.com>`,
      ],
      { cwd: r.dir, stdio: 'ignore', env: { ...process.env, ...env } },
    );

    const body = execFileSync('git', ['log', '-1', '--format=%B'], {
      cwd: r.dir,
      encoding: 'utf8',
    });
    const occurrences = body.match(/Avise-Intent:/g) ?? [];
    assert.equal(occurrences.length, 1, 'a rebase or amend must not stack a second copy');
    assert.match(body, /Signed-off-by: Test/, 'other trailers are added into, not replaced');
  } finally {
    r.dispose();
  }
});

test('AVISE_SKIP suppresses the trailer too, not just the guard', () => {
  // One variable means one thing: avise stays out of this commit entirely.
  // Having it silence the gate but still rewrite the message would be the
  // worst of both -- a commit the operator asked avise not to touch, touched.
  const r = trailerRepo();
  try {
    r.ledger.close();
    commitWith(r.dir, 'deliberately unstamped', { ...r.env, AVISE_AGENT_ID: 'x', AVISE_SKIP: '1' });
    assert.equal(trailerOf(r.dir), '');
  } finally {
    r.dispose();
  }
});

// -------------------------------------------------------------- saved setups

/**
 * `--as` is worth running the process for.
 *
 * It fails *before* anything is launched or not at all, and the difference
 * between those two is the whole value: a typo in the name of a setup that
 * supplies the trust level must not fall through to a default and start an
 * agent with authority nobody asked for. Only the exit code proves which
 * happened.
 */
test('--as refuses a setup it cannot find, and never launches on a typo', () => {
  const r = repo();
  try {
    mkdirSync(join(r.dir, '.avise'), { recursive: true });
    writeFileSync(
      join(r.dir, '.avise', 'agents.json'),
      JSON.stringify({
        version: 1,
        profiles: [
          {
            id: 'backend-1',
            name: 'backend refactorer',
            recipeId: 'claude',
            model: 'opus',
            trust: 'read',
            auth: 'subscription',
            note: 'add retry handling',
            createdAt: 1,
            lastUsedAt: 1,
            uses: 2,
          },
          // Unreadable: a trust level avise does not define. Dropped rather
          // than obeyed, and it must not take the list down with it.
          { name: 'bogus', recipeId: 'claude', trust: 'root', auth: 'inherit' },
        ],
      }),
      'utf8',
    );
    init({ cwd: r.dir, home: r.dir });

    const db = ['--db', join(r.dir, '.avise', 'ledger.db')];
    const typo = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./bin.js', import.meta.url)), 'run', 'do a thing', '--as', 'backnd', ...db],
      { encoding: 'utf8', cwd: r.dir },
    );
    assert.equal(typo.status, 2, 'a typo is a usage error, not a launch');
    assert.match(typo.stderr, /no saved setup called "backnd"/);
    // And it says what there is, so the fix does not need a second command.
    assert.match(typo.stderr, /backend refactorer/);
    assert.doesNotMatch(typo.stderr, /bogus/, 'an unreadable row is not offered');

    // `watch` launches nothing, so `--as` there is a mistake worth naming
    // rather than a flag quietly ignored.
    const onWatch = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./bin.js', import.meta.url)), 'watch', '--as', 'backend refactorer', ...db],
      { encoding: 'utf8', cwd: r.dir },
    );
    assert.equal(onWatch.status, 2);
    assert.match(onWatch.stderr, /watch launches none/);

    // `avise agents` lists the readable setup and skips the other.
    const agents = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./bin.js', import.meta.url)), 'agents', ...db],
      { encoding: 'utf8', cwd: r.dir },
    );
    assert.equal(agents.status, 0);
    assert.match(agents.stdout, /backend refactorer/);
    assert.match(agents.stdout, /opus · read · subscription/);
    assert.doesNotMatch(agents.stdout, /bogus/);
  } finally {
    r.dispose();
  }
});
