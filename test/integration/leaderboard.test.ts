/**
 * The leaderboard pipeline, end to end, through the real binaries.
 *
 * The unit tests prove the reducer and the scrubber in isolation. This proves
 * the thing that actually ends the leaderboard if it is wrong: that a repo
 * full of confidential names can be measured, exported, aggregated and
 * published without any of those names appearing in the output of any step.
 *
 * It runs `avise metrics --export` as a child process, so stdout discipline
 * is covered too — a notice printed to the wrong stream would corrupt every
 * submitted bundle, and no in-process test would notice.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// This file runs from test/integration/dist, so the repo root is three up.
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const CLI_BIN = resolve(ROOT, 'packages', 'cli', 'dist', 'bin.js');
const AGGREGATOR = resolve(ROOT, 'scripts', 'aggregate-bundles.mjs');

/**
 * Strings that must never leave the machine. Every one of them is written
 * into the ledger by the seeding below.
 */
const SECRETS = [
  'project-codename-halberd',
  'src/internal/acquisition/valuation-model.ts',
  'wire the Halberd acquisition valuation into the pricing engine',
  'HALBERD-4417',
  'agent_halberd_lead',
  'halberd',
  'acquisition',
];

function assertNoSecrets(label: string, text: string): void {
  for (const secret of SECRETS) {
    assert.ok(!text.includes(secret), `${label} must not contain ${JSON.stringify(secret)}`);
  }
}

function avise(args: string[], cwd: string): { stdout: string; stderr: string } {
  let stderr = '';
  const stdout = execFileSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, AVISE_DB: join(cwd, '.avise', 'ledger.db') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { stdout, stderr };
}

test('a confidential repo can be measured, exported and aggregated without leaking', async (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'avise-leaderboard-'));
  const repoDir = join(parent, 'project-codename-halberd');
  mkdirSync(join(repoDir, '.avise'), { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: repoDir, stdio: 'ignore' });

  t.after(() => {
    try {
      rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // left for the OS to reap
    }
  });

  // Seed through the library, which is how an MCP client drives it.
  const { openLedger } = await import('@avise/ledger');
  const { AviseTools, DEFAULT_POLICY, LocalBackend } = await import('@avise/server');
  const { guard } = await import('@avise/cli');
  const dbPath = join(repoDir, '.avise', 'ledger.db');
  const ledger = openLedger(dbPath);
  const tools = new AviseTools(new LocalBackend(ledger), {
    ...DEFAULT_POLICY,
    overrides: {},
    warnings: [],
  });

  const lead = await tools.registerAgent({ name: 'agent_halberd_lead', model: 'model-alpha-1' });
  const second = await tools.registerAgent({ name: 'agent_two', model: 'model-beta-2' });
  const a = lead.data.agent_id;
  const b = second.data.agent_id;
  const file = 'src/internal/acquisition/valuation-model.ts';

  const intent = await tools.declareIntent({
    agent_id: a,
    task: 'HALBERD-4417',
    summary: 'wire the Halberd acquisition valuation into the pricing engine',
    scopes: [`file:${file}=MODIFY`],
  });
  await tools.claimScope({
    agent_id: a,
    intent_id: intent.data.intent_id,
    scopes: [`file:${file}=MODIFY`],
  });
  guard(ledger, { agent: a, file: join(repoDir, file), repoRoot: repoDir });
  guard(ledger, { agent: b, file: join(repoDir, file), repoRoot: repoDir });
  await tools.queryScope({ scope: `file:${file}`, agent_id: b });
  ledger.close();

  // The local report may be detailed — it never leaves the machine — but the
  // export must not be.
  const local = avise(['metrics'], repoDir);
  assert.match(local.stdout, /COORDINATION METRICS/);
  assert.match(local.stdout, /model-alpha-1/);

  const exported = avise(['metrics', '--export'], repoDir);
  assertNoSecrets('the export bundle', exported.stdout);
  const bundle = JSON.parse(exported.stdout) as {
    tool: string;
    models: Array<{ model: string; writes: { observed: number } }>;
  };
  assert.equal(bundle.tool, 'avise', 'stdout is exactly the bundle, with no notice mixed in');
  assert.deepEqual(
    bundle.models.map((m) => m.model).sort(),
    ['model-alpha-1', 'model-beta-2'],
  );

  // Two bundles over the sample floor, plus one tampered to carry a path.
  const bundleDir = join(parent, 'bundles');
  mkdirSync(bundleDir, { recursive: true });
  for (const [name, writes] of [
    ['repo-one.json', 80],
    ['repo-two.json', 120],
  ] as const) {
    const copy = JSON.parse(exported.stdout) as {
      models: Array<{
        writes: { observed: number; declared: number };
        declaration_rate: { numerator: number; denominator: number; rate: number };
      }>;
    };
    for (const m of copy.models) {
      m.writes.observed = writes;
      m.writes.declared = writes;
      m.declaration_rate = { numerator: writes, denominator: writes, rate: 1 };
    }
    writeFileSync(join(bundleDir, name), JSON.stringify(copy, null, 2), 'utf8');
  }
  const tampered = JSON.parse(exported.stdout) as Record<string, unknown>;
  tampered['repo_path'] = `project-codename-halberd/${file}`;
  writeFileSync(join(bundleDir, 'tampered.json'), JSON.stringify(tampered, null, 2), 'utf8');

  const table = execFileSync(process.execPath, [AGGREGATOR, bundleDir, '--min-writes', '50'], {
    encoding: 'utf8',
  });
  assert.match(table, /AVISE COORDINATION LEADERBOARD {3}2 bundles accepted/);
  assert.match(table, /REJECTED {2}1 bundle\(s\)/);
  assert.match(table, /unexpected field "repo_path"/);
  assertNoSecrets('the aggregated table', table);

  const asJson = execFileSync(
    process.execPath,
    [AGGREGATOR, bundleDir, '--min-writes', '50', '--json'],
    { encoding: 'utf8' },
  );
  assertNoSecrets('the aggregated json', asJson);
  const aggregate = JSON.parse(asJson) as {
    bundles_accepted: number;
    bundles_rejected: Array<{ file: string }>;
    ranked: Array<{ model: string; writes: { observed: number } }>;
  };
  assert.equal(aggregate.bundles_accepted, 2);
  assert.deepEqual(
    aggregate.bundles_rejected.map((r) => r.file),
    ['tampered.json'],
    'a bundle with an unexpected field is rejected whole, never partly aggregated',
  );
  assert.equal(aggregate.ranked.length, 2);

  // The schema the aggregator validates against is the one we publish.
  const schema = JSON.parse(
    readFileSync(resolve(ROOT, 'docs', 'leaderboard-bundle.schema.json'), 'utf8'),
  ) as { additionalProperties: boolean };
  assert.equal(schema.additionalProperties, false, 'the published schema must fail closed');
});

test('--strict makes a rejected bundle a non-zero exit, for use in CI', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-leaderboard-strict-'));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      // left for the OS to reap
    }
  });
  writeFileSync(join(dir, 'broken.json'), '{ not json', 'utf8');

  let code = 0;
  try {
    execFileSync(process.execPath, [AGGREGATOR, dir, '--strict'], { encoding: 'utf8' });
  } catch (err) {
    code = (err as { status?: number }).status ?? 0;
  }
  assert.equal(code, 1, 'a rejected bundle fails the run under --strict');
});
