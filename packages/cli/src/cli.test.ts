import { openLedger, type Ledger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend, type Policy } from '@avise/server';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { arbitrate, doctor, guard, missionSet, missionShow, status, who } from './commands.js';
import {
  EXPORT_NOTICE,
  metrics,
  scrubModel,
  UNRECOGNIZED_MODEL,
  type Bundle,
} from './metrics.js';
import { detectAgents } from './detect.js';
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


// ------------------------------------------------------------------ metrics

/**
 * A ledger whose every string is deliberately recognisable. If any of these
 * reaches an export bundle, the no-leak test below fails loudly — which is
 * the only way to keep a promise this cheap to break.
 */
const SECRETS = {
  repoDir: 'project-codename-halberd',
  filePath: 'src/internal/acquisition/valuation-model.ts',
  otherPath: 'src/internal/acquisition/term-sheet.ts',
  intent: 'wire the Halberd acquisition valuation into the pricing engine',
  task: 'HALBERD-4417',
  agentName: 'agent_halberd_lead',
  decision: 'Halberd pricing stays behind the unreleased flag',
  mission: 'ship the Halberd acquisition flow before the board meeting',
};

/** Seeds a repo and ledger that exercise every metric, using those secrets. */
async function seedMetrics(): Promise<{
  dir: string;
  ledger: Ledger;
  dispose: () => void;
}> {
  const r = repo();
  const dir = join(r.dir, SECRETS.repoDir);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  const ledger = ledgerIn(dir);
  const tools = new AviseTools(new LocalBackend(ledger), policy());

  const lead = await tools.registerAgent({ name: SECRETS.agentName, model: 'model-alpha-1' });
  const other = await tools.registerAgent({ name: 'agent_b', model: 'model-beta-2' });
  const a = lead.data.agent_id;
  const b = other.data.agent_id;

  ledger.setMission({ goal: SECRETS.mission, author: 'human' });
  ledger.addDecision({ title: SECRETS.decision, body: SECRETS.decision, scopeKeys: [] });

  // The lead declares, claims, and writes inside its claim: compliant.
  const i1 = await tools.declareIntent({
    agent_id: a,
    task: SECRETS.task,
    summary: SECRETS.intent,
    scopes: [`file:${SECRETS.filePath}=MODIFY`],
  });
  await tools.claimScope({
    agent_id: a,
    intent_id: i1.data.intent_id,
    scopes: [`file:${SECRETS.filePath}=MODIFY`],
  });
  guard(ledger, { agent: a, file: join(dir, SECRETS.filePath), repoRoot: dir });

  // ... and then drifts into a file it never declared.
  guard(ledger, { agent: a, file: join(dir, SECRETS.otherPath), repoRoot: dir });

  // The other agent is blocked on the lead's file, and investigates.
  guard(ledger, { agent: b, file: join(dir, SECRETS.filePath), repoRoot: dir });
  await tools.queryScope({ scope: `file:${SECRETS.filePath}`, agent_id: b });

  return {
    dir,
    ledger,
    dispose: () => {
      try {
        ledger.close();
      } catch {
        // already closed
      }
      r.dispose();
    },
  };
}

test('guard records every write it checks, so compliance has a denominator', async () => {
  const s = await seedMetrics();
  try {
    const types = s.ledger.events(0).map((e) => e.type);
    assert.equal(types.filter((t) => t === 'write.allowed').length, 1);
    assert.equal(types.filter((t) => t === 'write.blocked').length, 2);
    assert.equal(types.filter((t) => t === 'scope.queried').length, 1);
  } finally {
    s.dispose();
  }
});

test('guard still returns its verdict when the event cannot be recorded', async () => {
  const s = await seedMetrics();
  try {
    const before = s.ledger.events(0).length;
    const out = guard(s.ledger, {
      agent: 'not-an-agent',
      file: join(s.dir, SECRETS.filePath),
      repoRoot: s.dir,
      record: false,
    });
    assert.equal(out.code, 1, 'the verdict is unchanged');
    assert.equal(s.ledger.events(0).length, before, 'and nothing was appended');
  } finally {
    s.dispose();
  }
});

test('metrics reports per-model rates from the event log', async () => {
  const s = await seedMetrics();
  try {
    const out = metrics(s.ledger);
    assert.equal(out.code, 0);
    assert.match(out.text, /COORDINATION METRICS/);
    assert.match(out.text, /model-alpha-1/);
    assert.match(out.text, /model-beta-2/);
    assert.match(out.text, /queried the holder {5}1/);
    assert.doesNotMatch(out.text, /NOT MEASURED/, 'writes were observed here');
  } finally {
    s.dispose();
  }
});

test('metrics --json reports the arithmetic behind every rate', async () => {
  const s = await seedMetrics();
  try {
    const out = metrics(s.ledger, { json: true });
    const report = JSON.parse(out.text) as {
      writesInstrumented: boolean;
      models: Array<{
        model: string;
        declarationRate: { numerator: number; denominator: number; rate: number | null };
        driftRate: { rate: number | null };
        blocks: { total: number; byResolution: Record<string, number> };
      }>;
    };
    assert.equal(report.writesInstrumented, true);
    const alpha = report.models.find((m) => m.model === 'model-alpha-1')!;
    assert.deepEqual(
      { n: alpha.declarationRate.numerator, d: alpha.declarationRate.denominator },
      { n: 1, d: 2 },
      'one of its two writes was declared first',
    );
    assert.equal(alpha.driftRate.rate, 0.5);
    const beta = report.models.find((m) => m.model === 'model-beta-2')!;
    assert.equal(beta.blocks.total, 1);
    assert.equal(beta.blocks.byResolution.queried_holder, 1);
  } finally {
    s.dispose();
  }
});

test('metrics says plainly when no write was ever observed', async () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    await tools.registerAgent({ name: 'agent_a', model: 'model-alpha-1' });
    const out = metrics(ledger);
    assert.match(out.text, /NOT MEASURED/);
    assert.match(out.text, /avise init --strict/);
    assert.match(out.text, /never "compliant"/, 'n\\/a must never read as a pass');
    assert.match(out.text, /n\/a/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('metrics on an empty ledger is not an error', async () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const out = metrics(ledger);
    assert.equal(out.code, 0);
    assert.match(out.text, /nothing to measure/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------- the privacy contract

test('the export bundle contains none of the repo, path, intent or scope text', async () => {
  const s = await seedMetrics();
  try {
    const out = metrics(s.ledger, { export: true, now: 1_765_000_000_000 });
    const text = out.text;

    // Every secret, and every fragment of one that could identify it. The
    // assertion is about the BYTES, not about which fields we remembered to
    // leave out: a field added later cannot sneak a path through.
    const forbidden = [
      SECRETS.repoDir,
      SECRETS.filePath,
      SECRETS.otherPath,
      SECRETS.intent,
      SECRETS.task,
      SECRETS.agentName,
      SECRETS.decision,
      SECRETS.mission,
      'valuation-model',
      'term-sheet',
      'acquisition',
      'halberd',
      'Halberd',
      'HALBERD',
      'file:',
      'src/',
      s.dir,
      'agent_b',
    ];
    for (const secret of forbidden) {
      assert.ok(
        !text.includes(secret),
        `the bundle must not contain ${JSON.stringify(secret)}:\n${text}`,
      );
    }

    // Nor any uuid, which is an agent, intent, claim or conflict id.
    assert.doesNotMatch(
      text,
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      'no identifier of any kind leaves the machine',
    );
    // Nor a Windows or POSIX absolute path.
    assert.doesNotMatch(text, /[A-Za-z]:\\/, 'no absolute path');
    assert.doesNotMatch(text, /(^|[^:])\/[A-Za-z]/m, 'no POSIX path');

    // And what it DOES carry is exactly the allow-list, nothing beside.
    const bundle = JSON.parse(text) as Bundle;
    assert.deepEqual(Object.keys(bundle).sort(), [
      'bundle_version',
      'events_considered',
      'generated_on',
      'metrics_schema_version',
      'models',
      'resolution_window_ms',
      'tool',
      'tool_version',
      'window_hours',
      'writes_instrumented',
    ]);
    assert.deepEqual(Object.keys(bundle.models[0]!).sort(), [
      'agents',
      'blocks',
      'claims',
      'declaration_rate',
      'drift_rate',
      'honor_rate',
      'model',
      'writes',
    ]);
    assert.deepEqual(
      bundle.models.map((m) => m.model),
      ['model-alpha-1', 'model-beta-2'],
      'the model is the only free text, and it survives intact when it is safe',
    );
    assert.equal(bundle.generated_on, '2025-12-06', 'day precision, not a millisecond');
  } finally {
    s.dispose();
  }
});

test('a model string that could carry a path is replaced, not emitted', () => {
  assert.equal(scrubModel('claude-opus-5'), 'claude-opus-5');
  assert.equal(scrubModel('us.anthropic.claude_v2+beta'), 'us.anthropic.claude_v2+beta');
  for (const hostile of [
    'src/internal/acquisition/valuation-model.ts',
    'C:\\repos\\halberd\\model',
    'model for project halberd',
    'file:src/pay.ts=MODIFY',
    'a'.repeat(65),
    '',
  ]) {
    assert.equal(scrubModel(hostile), UNRECOGNIZED_MODEL, `rejected: ${hostile}`);
  }
});

test('two unsafe model strings merge into one row rather than two anonymous ones', async () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const tools = new AviseTools(new LocalBackend(ledger), policy());
    await tools.registerAgent({ name: 'agent_a', model: 'secret/path/one' });
    await tools.registerAgent({ name: 'agent_b', model: 'secret/path/two' });
    const bundle = JSON.parse(metrics(ledger, { export: true }).text) as Bundle;
    assert.deepEqual(
      bundle.models.map((m) => [m.model, m.agents]),
      [[UNRECOGNIZED_MODEL, 2]],
    );
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('the export notice says, in the user\'s words, that nothing was sent', () => {
  assert.match(EXPORT_NOTICE, /sent it NOWHERE/);
  assert.match(EXPORT_NOTICE, /no uploader/);
  assert.match(EXPORT_NOTICE, /docs\/leaderboard\.md/);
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
