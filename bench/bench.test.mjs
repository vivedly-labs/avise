// Tests for the bench harness itself. They run without CooperBench installed,
// because every one of them is about a property of this repository: that the
// protocol and the pins agree, that the four arms are declared, that a results
// file cannot appear without a run, and that the refusals refuse.
//
//   node --test bench/*.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { assertPinsAreDocumented, loadPins } from './lib/common.mjs';

const BENCH = import.meta.dirname;
const REPO = join(BENCH, '..');
const pins = loadPins();

function node(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, args, {
      encoding: 'utf8',
      cwd: REPO,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out: stdout };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'avise-bench-'));
  return dir;
}

// ----------------------------------------------------- the protocol is the authority

test('every pin is quoted verbatim in PROTOCOL.md', () => {
  assertPinsAreDocumented(pins);
});

test('a pin missing from PROTOCOL.md is a refusal, not a warning', () => {
  assert.throws(
    () => assertPinsAreDocumented(pins, '# a protocol that states nothing'),
    (err) => err.name === 'Refusal' && /drifted/.test(err.message),
  );
});

test('PROTOCOL.md exists and was committed as prose, not generated from a run', () => {
  const protocol = readFileSync(join(BENCH, 'PROTOCOL.md'), 'utf8');
  assert.match(protocol, /committed before any run happens/);
  assert.match(protocol, /both_passed/);          // the harness's criterion, quoted
  assert.match(protocol, /One ledger per feature-pair/);
});

// ------------------------------------------------------------------- the arms

test('four arms are declared, in a fixed order, with team among them', () => {
  assert.deepEqual(pins.arms.map((arm) => arm.name), ['solo', 'coop', 'team', 'coop+avise']);
  assert.ok(pins.arms.some((arm) => arm.name === 'team' && arm.setting === 'team'));
});

test('coop+avise is paired with coop: same setting, avise the only difference', () => {
  const coop = pins.arms.find((arm) => arm.name === 'coop');
  const withAvise = pins.arms.find((arm) => arm.name === 'coop+avise');
  assert.equal(withAvise.setting, coop.setting);
  assert.equal(coop.avise, false);
  assert.equal(withAvise.avise, true);
  assert.equal(pins.arms.filter((arm) => arm.avise).length, 1);
});

// --------------------------------------------------- no results without a run

test('no results file is committed to the repository', () => {
  // They are written by bench:gap from a real run, and until then their
  // absence is the honest state.
  for (const name of ['baseline-v1.md', 'failure-taxonomy-v1.md']) {
    assert.equal(existsSync(join(BENCH, name)), false, `${name} must not be committed before a run produced it`);
  }
});

test('gap refuses a directory that is not a run, and writes nothing', () => {
  const dir = scratch();
  try {
    const out = join(dir, 'baseline.md');
    const result = node([join(BENCH, 'gap.mjs'), dir, '--out', out]);
    assert.equal(result.code, 1);
    assert.match(result.out, /not a run directory/);
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gap refuses a run with no eval output, and writes nothing', () => {
  const dir = scratch();
  try {
    const { runDir, subsetPath } = fixtureRun(dir, { evals: false });
    const out = join(dir, 'baseline.md');
    const result = node([join(BENCH, 'gap.mjs'), runDir, '--out', out], { AVISE_BENCH_SUBSET: subsetPath });
    assert.equal(result.code, 1);
    assert.match(result.out, /no eval\.json files/);
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- the gap table

/**
 * A run directory shaped the way the harness and the runner write one. The
 * verdicts are fixtures, so the arithmetic in the table can be checked against
 * numbers chosen here rather than against a run.
 */
function fixtureRun(dir, { evals = true } = {}) {
  const subset = {
    schema: 'avise.bench.subset/1',
    name: 'subset-v1',
    protocol: pins.protocol,
    frozen_at: '2026-01-01T00:00:00.000Z',
    provenance: {
      upstream_subset: pins.subset.upstream_subset,
      upstream_sha256: 'f'.repeat(64),
      dataset_revision: null,
    },
    counts: { tasks: 1, pairs: 2, repos: 1 },
    tasks: [{ repo: 'fixture_task', task_id: 1, pairs: [[1, 2], [3, 4]] }],
  };
  const subsetBody = `${JSON.stringify(subset, null, 2)}\n`;
  const subsetPath = join(dir, 'subset-fixture.json');
  writeFileSync(subsetPath, subsetBody);

  const runDir = join(dir, 'run-fixture');
  const logs = join(runDir, 'logs');
  mkdirSync(runDir, { recursive: true });

  const armRunNames = {};
  for (const arm of pins.arms) armRunNames[arm.name] = `fixture-${arm.name.replace('+', '-')}`;

  // solo: 1 of 2 pass. coop: 0 of 2. team: 1 of 2. coop+avise: one pair passes,
  // the other never saw an avise call and is excluded from both sides.
  const verdicts = {
    solo: [true, false],
    coop: [false, false],
    team: [true, false],
    'coop+avise': [true, false],
  };
  const pairs = [];
  if (evals) {
    for (const arm of pins.arms) {
      for (const [i, pair] of subset.tasks[0].pairs.entries()) {
        const passed = verdicts[arm.name][i];
        const dirPath = join(logs, armRunNames[arm.name], arm.setting, 'fixture_task', 'task1', `f${pair[0]}_f${pair[1]}`);
        mkdirSync(dirPath, { recursive: true });
        writeFileSync(join(dirPath, 'eval.json'), JSON.stringify({
          repo: 'fixture_task',
          task_id: 1,
          features: pair,
          setting: arm.setting,
          feature1: { feature_id: pair[0], passed },
          feature2: { feature_id: pair[1], passed },
          both_passed: passed,
          merge: arm.setting === 'solo' ? null : { status: passed ? 'clean' : 'conflicts', strategy: 'naive' },
          apply_status: arm.setting === 'solo' ? undefined : { agent1: 'applied', agent2: 'applied' },
          error: null,
        }, null, 2));

        const record = { arm: arm.name, repo: 'fixture_task', task_id: 1, features: pair, label: `fixture_task/task1/f${pair[0]}_f${pair[1]}`, status: 'ran', exit_code: 0 };
        if (arm.avise) {
          const verified = i === 0;
          record.injection = verified ? 'verified' : 'unverified';
          record.avise_events_total = verified ? 5 : 0;
        }
        pairs.push(record);
      }
    }
  }

  writeFileSync(join(runDir, 'manifest.json'), `${JSON.stringify({
    schema: 'avise.bench.run/1',
    run_id: 'run-fixture',
    run_name_prefix: 'fixture',
    arm_run_names: armRunNames,
    log_dir: logs,
    protocol: pins.protocol,
    started_at: '2026-01-01T00:00:00.000Z',
    partial: false,
    pins: {
      harness: { ...pins.harness, installed_version: pins.harness.version },
      model: pins.model,
      agent: pins.agent,
      backend: pins.backend,
      success: pins.success,
    },
    avise: { version: '0.0.0', commit: '0'.repeat(40), working_tree_dirty: false },
    subset: {
      name: 'subset-v1',
      file_sha256: createHash('sha256').update(subsetBody).digest('hex'),
      upstream_subset: pins.subset.upstream_subset,
      counts: subset.counts,
      pairs_run: 2,
    },
    arms: pins.arms.map((arm) => arm.name),
    pairs,
    invocations: [],
    evals: [],
  }, null, 2)}\n`);

  return { runDir, subsetPath };
}

test('the table has one row per arm, and the rates are passed over scored', () => {
  const dir = scratch();
  try {
    const { runDir, subsetPath } = fixtureRun(dir);
    const out = join(dir, 'baseline.md');
    const result = node([join(BENCH, 'gap.mjs'), runDir, '--out', out, '--taxonomy'], { AVISE_BENCH_SUBSET: subsetPath });
    assert.equal(result.code, 0, result.out);
    const table = readFileSync(out, 'utf8');

    assert.match(table, /\| `solo` \| 2 \| 1 \| 50\.0% \|/);
    assert.match(table, /\| `coop` \| 2 \| 0 \| 0\.0% \|/);
    assert.match(table, /\| `team` \| 2 \| 1 \| 50\.0% \|/);
    // The unverified pair is out of the numerator and the denominator.
    assert.match(table, /\| `coop\+avise` \| 1 \| 1 \| 100\.0% \|/);
    assert.match(table, /injection-unverified/);

    // The taxonomy lands beside the table, not in bench/.
    assert.ok(existsSync(join(dir, 'failure-taxonomy-v1.md')));
    assert.equal(existsSync(join(BENCH, 'failure-taxonomy-v1.md')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an arm with no eval output is shown as absent, never dropped', () => {
  const dir = scratch();
  try {
    const { runDir, subsetPath } = fixtureRun(dir);
    // Remove the team arm's results, as a run that died part way through would.
    const manifestPath = join(runDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    rmSync(join(manifest.log_dir, manifest.arm_run_names.team), { recursive: true, force: true });

    const out = join(dir, 'baseline.md');
    const result = node([join(BENCH, 'gap.mjs'), runDir, '--out', out], { AVISE_BENCH_SUBSET: subsetPath });
    assert.equal(result.code, 0, result.out);
    const table = readFileSync(out, 'utf8');
    assert.match(table, /\| `team` \| — \| — \| no data in this run \|/);
    assert.match(table, /produced no eval output at all/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gap refuses when the subset changed under a finished run', () => {
  const dir = scratch();
  try {
    const { runDir, subsetPath } = fixtureRun(dir);
    const subset = JSON.parse(readFileSync(subsetPath, 'utf8'));
    subset.tasks[0].pairs.push([5, 6]);
    writeFileSync(subsetPath, `${JSON.stringify(subset, null, 2)}\n`);

    const out = join(dir, 'baseline.md');
    const result = node([join(BENCH, 'gap.mjs'), runDir, '--out', out], { AVISE_BENCH_SUBSET: subsetPath });
    assert.equal(result.code, 1);
    assert.match(result.out, /frozen subset changed/);
    assert.equal(existsSync(out), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------- the refusals

test('select refuses to overwrite a frozen subset', () => {
  const dir = scratch();
  try {
    const subsetPath = join(dir, 'subset-frozen.json');
    writeFileSync(subsetPath, '{"schema":"avise.bench.subset/1"}\n');
    const result = node([join(BENCH, 'select.mjs')], { AVISE_BENCH_SUBSET: subsetPath });
    assert.equal(result.code, 1);
    assert.match(result.out, /already exists, and a frozen subset is not re-frozen/);
    assert.equal(readFileSync(subsetPath, 'utf8'), '{"schema":"avise.bench.subset/1"}\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the runner refuses an arm that is not in the protocol', () => {
  const result = node([join(BENCH, 'run.mjs'), '--arm', 'coop+something']);
  assert.equal(result.code, 1);
  assert.match(result.out, /there is no arm named/);
});

test('the runner refuses an unknown flag rather than ignoring it', () => {
  const result = node([join(BENCH, 'run.mjs'), '--settng', 'coop']);
  assert.equal(result.code, 1);
  assert.match(result.out, /unknown flag/);
});

test('the runner refuses to start without the pinned harness', () => {
  // No CooperBench here: the preflight must say so and stop, rather than
  // starting a run that is invalid on arrival.
  const result = node([join(BENCH, 'run.mjs'), '--preflight', '--harness', join(scratch(), 'absent')]);
  assert.equal(result.code, 1);
  assert.match(result.out, /no CooperBench checkout|cooperbench/i);
});

test('nothing under bench/ imports from packages/', () => {
  for (const file of ['run.mjs', 'gap.mjs', 'select.mjs', 'lib/common.mjs', 'bench.test.mjs']) {
    const source = readFileSync(join(BENCH, file), 'utf8');
    assert.doesNotMatch(
      source,
      /from\s+['"][^'"]*packages\//,
      `${file} imports from packages/: the thing measuring avise must not share a module registry with it`,
    );
  }
});
