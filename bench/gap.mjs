#!/usr/bin/env node
// Turn one run's eval output into bench/baseline-v1.md.
//
//   npm run bench:gap -- bench/runs/<run-id>
//   npm run bench:gap -- bench/runs/<run-id> --taxonomy --out bench/baseline-v1.md
//
// Two rules govern this script, and both are about what it must NOT do.
//
// It does not define success. The pass criterion belongs to the harness, and
// the harness already has one: a pair is resolved when `both_passed` is true
// in its eval.json. This script reads that field. It does not parse test
// output, re-run anything, apply a threshold of its own, or count a pair as
// partly passed — each of those is a way to make a number come out better.
//
// It cannot produce a number without a run. Pointed at a directory with no
// eval output it writes nothing and says why. A results file in this
// repository is a claim about what happened on real hardware.

import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  BENCH_DIR, REPO_DIR, loadPins, loadSubset, parseArgvFlags, refuse, reportRefusal, say, sym,
} from './lib/common.mjs';

const USAGE = `avise bench: read a run, write the baseline table

  npm run bench:gap -- <run-dir> [options]

Options:
  --out <path>     where to write the table (default: bench/baseline-v1.md)
  --taxonomy       also write bench/failure-taxonomy-v1.md
  --stdout         print the table instead of writing a file
  --help
`;

// --------------------------------------------------------------- eval reading

function walkEvalFiles(dir) {
  const found = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name === 'eval.json') found.push(path);
    }
  };
  if (existsSync(dir) && statSync(dir).isDirectory()) visit(dir);
  return found.sort();
}

/**
 * The harness's own fields, read and not reinterpreted. `both_passed` is the
 * pair verdict. Anything else — a missing field, an error recorded by the
 * harness — is counted as its own category rather than folded into "failed",
 * because a pair the harness could not evaluate is not a pair that failed.
 */
function classify(evalJson, pins) {
  const passField = pins.success.pair_field;
  if (typeof evalJson[passField] === 'boolean') {
    return { verdict: evalJson[passField] ? 'passed' : 'failed' };
  }
  if (evalJson.error) return { verdict: 'error' };
  return { verdict: 'unreadable' };
}

function failureCategory(evalJson) {
  // Straight off the harness's own fields: an observation, not a theory about
  // why coordination failed.
  if (evalJson.error) return 'harness error';
  const apply = evalJson.apply_status ?? {};
  const failedApply = Object.entries(apply).filter(([, status]) => status !== 'applied');
  const merge = evalJson.merge ?? null;
  const f1 = evalJson.feature1?.passed === true;
  const f2 = evalJson.feature2?.passed === true;

  if (failedApply.length > 0) return `patch did not apply (${failedApply.map(([who, st]) => `${who}: ${st}`).join(', ')})`;
  if (merge && merge.status === 'conflicts') return 'merge conflicted';
  if (merge && merge.status === 'missing_input') return 'a patch was missing';
  if (merge && merge.status === 'error') return 'merge errored';
  // There is no merge in the solo setting \u2014 one agent writes both features \u2014
  // so the wording must not imply one happened.
  const merged = merge !== null && merge.status !== undefined ? 'merged cleanly, ' : '';
  if (f1 !== f2) return `${merged}one feature\u2019s tests failed`;
  if (!f1 && !f2) return `${merged}both features\u2019 tests failed`;
  return 'uncategorised';
}

// ---------------------------------------------------------------- aggregation

/** repo/taskN/fA_fB — the one key that identifies a pair in both the manifest and the eval files. */
function pairKey(repo, taskId, features) {
  return `${repo}/task${taskId}/f${features[0]}_f${features[1]}`;
}

function keyFromEval(evalJson, path, armLogDir) {
  if (evalJson.repo && evalJson.task_id !== undefined && Array.isArray(evalJson.features)) {
    return pairKey(evalJson.repo, evalJson.task_id, evalJson.features);
  }
  // Fall back to the harness's own layout: <setting>/<repo>/task<id>/<f1_f2>/eval.json
  const parts = relative(armLogDir, path).split(/[\/]/);
  return parts.slice(-4, -1).join('/');
}

function collect(runDir, manifest, pins) {
  const logDir = manifest.log_dir && existsSync(manifest.log_dir) ? manifest.log_dir : join(runDir, 'logs');

  // Pairs whose injection was never verified, taken from the manifest the
  // runner wrote while the pair was running. They are out of the numerator and
  // out of the denominator (PROTOCOL.md section 7).
  const unverified = new Map();   // arm -> Set of pair keys
  for (const record of manifest.pairs ?? []) {
    if (record.injection !== 'unverified') continue;
    if (!unverified.has(record.arm)) unverified.set(record.arm, new Set());
    unverified.get(record.arm).add(pairKey(record.repo, record.task_id, record.features));
  }

  const rows = [];
  for (const arm of pins.arms) {
    const runName = manifest.arm_run_names?.[arm.name];
    const armLogDir = runName ? join(logDir, runName) : null;
    const files = armLogDir ? walkEvalFiles(armLogDir) : [];
    const armUnverified = unverified.get(arm.name) ?? new Set();

    const row = {
      arm: arm.name,
      setting: arm.setting,
      run_name: runName ?? null,
      files: files.length,
      passed: 0,
      failed: 0,
      errors: 0,
      unreadable: 0,
      excluded_unverified: 0,
      unverified_pairs: [...armUnverified].sort(),
      failures: [],
      present: files.length > 0,
    };

    for (const file of files) {
      let evalJson;
      try {
        evalJson = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        row.unreadable += 1;
        continue;
      }
      const key = keyFromEval(evalJson, file, armLogDir);
      if (armUnverified.has(key)) {
        row.excluded_unverified += 1;
        continue;
      }

      const { verdict } = classify(evalJson, pins);
      if (verdict === 'passed') {
        row.passed += 1;
      } else if (verdict === 'failed') {
        row.failed += 1;
        row.failures.push({ label: key, category: failureCategory(evalJson) });
      } else if (verdict === 'error') {
        row.errors += 1;
        row.failures.push({ label: key, category: failureCategory(evalJson) });
      } else {
        row.unreadable += 1;
      }
    }

    // A pair the runner flagged but that produced no eval file at all still
    // has to be reported, or the exclusion disappears from the table.
    const unseen = [...armUnverified].length - row.excluded_unverified;
    row.excluded_unverified += Math.max(0, unseen);

    row.scored = row.passed + row.failed;
    row.rate = row.scored > 0 ? row.passed / row.scored : null;
    rows.push(row);
  }
  return { rows, logDir };
}

// ------------------------------------------------------------------ rendering

const pct = (rate) => (rate === null ? '—' : `${(rate * 100).toFixed(1)}%`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** A path inside the repository is shown relative to it; one outside it is shown whole. */
const showPath = (path) => {
  const rel = relative(REPO_DIR, path).split(sep).join('/');
  return rel.startsWith('..') ? path.split(sep).join('/') : rel;
};

function renderBaseline({ rows, manifest, pins, subset, subsetSha, runDir }) {
  const lines = [];
  lines.push('# baseline-v1');
  lines.push('');
  lines.push('Generated by `bench/gap.mjs` from one run\u2019s `eval.json` files. The');
  lines.push('protocol this run followed is [`PROTOCOL.md`](PROTOCOL.md); the pass');
  lines.push(`criterion is the harness\u2019s own \`${pins.success.pair_field}\` field and nothing else.`);
  lines.push('');
  if (manifest.partial) {
    lines.push('> **This run was partial.** It was narrowed with `--arm` or `--pairs`, which');
    lines.push('> makes it a smoke test and not a baseline (PROTOCOL.md section 10). The');
    lines.push('> numbers below describe what ran; they are not a result.');
    lines.push('');
  }

  lines.push('| what | value |');
  lines.push('| --- | --- |');
  lines.push(`| run id | \`${manifest.run_id}\` |`);
  lines.push(`| run started | ${manifest.first_started_at ?? manifest.started_at} |`);
  lines.push(`| harness | \`${pins.harness.package}\` ${manifest.pins?.harness?.installed_version ?? '?'} (pinned ${pins.harness.version}) |`);
  lines.push(`| model | \`${manifest.pins?.model?.id ?? pins.model.id}\` |`);
  lines.push(`| agent framework | \`${manifest.pins?.agent?.framework ?? pins.agent.framework}\` |`);
  lines.push(`| backend | \`${manifest.pins?.backend ?? pins.backend}\` |`);
  lines.push(`| avise | ${manifest.avise?.version ?? '?'} @ \`${(manifest.avise?.commit ?? '?').slice(0, 12)}\`${manifest.avise?.working_tree_dirty ? ' (dirty tree)' : ''} |`);
  lines.push(`| subset | ${subset.name}: ${plural(subset.counts.tasks, 'task')}, ${plural(subset.counts.pairs, 'pair')} (upstream \`${subset.provenance.upstream_subset}\`) |`);
  lines.push(`| subset sha256 | \`${subsetSha}\` |`);
  lines.push(`| pairs attempted per arm | ${manifest.subset?.pairs_run ?? '?'} |`);
  lines.push('');

  lines.push('## Arms');
  lines.push('');
  lines.push('| arm | pairs | passed | success rate |');
  lines.push('| --- | --- | --- | --- |');
  for (const row of rows) {
    if (!row.present) {
      lines.push(`| \`${row.arm}\` | — | — | no data in this run |`);
      continue;
    }
    lines.push(`| \`${row.arm}\` | ${row.scored} | ${row.passed} | ${pct(row.rate)} |`);
  }
  lines.push('');
  lines.push('`pairs` is the number of pairs **scored**: pairs with an `eval.json` the');
  lines.push('harness could read, minus any excluded below. The rate is `passed / pairs`,');
  lines.push('so the arithmetic in every row is checkable by eye.');
  lines.push('');

  const attempted = manifest.subset?.pairs_run ?? subset.counts.pairs;
  const short = rows.filter((row) => row.present && row.scored < attempted);
  const missing = rows.filter((row) => !row.present);
  const excluded = rows.filter((row) => row.excluded_unverified > 0);
  const errored = rows.filter((row) => row.errors > 0 || row.unreadable > 0);

  if (short.length || missing.length || excluded.length || errored.length) {
    lines.push('## What is not in those numbers');
    lines.push('');
    for (const row of missing) {
      lines.push(`- **\`${row.arm}\` produced no eval output at all.** The arm is shown as absent`);
      lines.push('  rather than dropped, so a partial run cannot read as a complete comparison.');
    }
    for (const row of short) {
      lines.push(`- \`${row.arm}\`: ${row.scored} of ${attempted} attempted pairs were scored. An arm that`);
      lines.push('  got through part of the subset does not present a rate as though it finished.');
    }
    for (const row of excluded) {
      lines.push(`- \`${row.arm}\`: ${plural(row.excluded_unverified, 'pair')} **injection-unverified** — no avise tool call`);
      lines.push('  reached that pair\u2019s ledger, so avise was not exercised and the pair is out of');
      lines.push('  both the numerator and the denominator (PROTOCOL.md section 7).');
    }
    for (const row of errored) {
      lines.push(`- \`${row.arm}\`: ${plural(row.errors, 'harness error')}, ${plural(row.unreadable, 'unreadable eval file')}. Not counted`);
      lines.push('  as failures: a pair the harness could not evaluate is not a pair that failed.');
    }
    lines.push('');
  }

  lines.push('## Reading this honestly');
  lines.push('');
  lines.push('One subset, one model, one harness version, one run. The arms are compared');
  lines.push('with each other and with nothing else: these figures are **not** comparable');
  lines.push('to published CooperBench numbers on another model or another subset.');
  lines.push('');
  lines.push(`\`coop+avise\` is paired with \`coop\`, which differs from it in exactly one`);
  lines.push('thing. `team` is CooperBench\u2019s own coordination layer and is the arm that');
  lines.push('separates *coordination helps* from *avise helps*.');
  lines.push('');
  lines.push(`Source: \`${showPath(runDir)}\` — manifest.json carries the exact argv of every`);
  lines.push('harness invocation behind these counts.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function renderTaxonomy({ rows, manifest, runDir }) {
  const lines = [];
  lines.push('# failure-taxonomy-v1');
  lines.push('');
  lines.push('Every failed pair in one run, classified by fields the harness itself');
  lines.push('recorded: whether each patch applied, what the merge did, and which');
  lines.push('feature\u2019s tests failed. These are observations. Nothing here is a theory');
  lines.push('about why coordination failed — that needs the trajectories and the');
  lines.push('per-pair ledgers, both of which are in the run directory.');
  lines.push('');
  lines.push(`Run: \`${manifest.run_id}\``);
  lines.push('');
  for (const row of rows) {
    lines.push(`## ${row.arm}`);
    lines.push('');
    if (!row.present) {
      lines.push('No eval output in this run.');
      lines.push('');
      continue;
    }
    if (row.failures.length === 0) {
      lines.push(`No failed pairs among the ${row.scored} scored.`);
      lines.push('');
      continue;
    }
    const counts = new Map();
    for (const failure of row.failures) counts.set(failure.category, (counts.get(failure.category) ?? 0) + 1);
    lines.push('| category | pairs |');
    lines.push('| --- | --- |');
    for (const [category, n] of [...counts].sort((a, b) => b[1] - a[1])) {
      lines.push(`| ${category} | ${n} |`);
    }
    lines.push('');
    lines.push('<details><summary>pairs</summary>');
    lines.push('');
    for (const failure of row.failures) lines.push(`- \`${failure.label}\` — ${failure.category}`);
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
  lines.push(`Source: \`${showPath(runDir)}\``);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

// ----------------------------------------------------------------------- main

function main() {
  const { flags, positionals } = parseArgvFlags(process.argv.slice(2), {
    booleans: ['help', 'taxonomy', 'stdout'],
    strings: ['out'],
  });
  if (flags.help) {
    say(USAGE);
    return 0;
  }
  if (positionals.length !== 1) {
    refuse('this takes exactly one run directory', 'npm run bench:gap -- bench/runs/<run-id>');
  }

  const runDir = resolve(positionals[0]);
  const manifestPath = join(runDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    refuse(
      `${runDir} is not a run directory (no manifest.json)`,
      'Only a real run produces one. Run the benchmark first: npm run bench',
    );
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const pins = loadPins();
  const { subset, sha256: subsetSha } = loadSubset();

  // The run has to be measuring the subset this repository currently holds,
  // or the table would quote one file's numbers against another file's pairs.
  if (manifest.subset?.file_sha256 && manifest.subset.file_sha256 !== subsetSha) {
    refuse(
      `this run measured subset-v1.json with sha256 ${manifest.subset.file_sha256.slice(0, 12)}, ` +
        `but the file in the repository now hashes to ${subsetSha.slice(0, 12)}`,
      'A frozen subset changed under a finished run. Restore the subset the run used, or re-run against the new one ' +
        '(PROTOCOL.md section 10).',
    );
  }

  const { rows } = collect(runDir, manifest, pins);
  const withData = rows.filter((row) => row.present);
  if (withData.length === 0) {
    refuse(
      `${runDir} holds no eval.json files, so there is nothing to tabulate`,
      'Run the arms and the evaluation first: npm run bench  (or finish a partial run with --resume). ' +
        'No results file is written from a run that produced none.',
    );
  }

  const body = renderBaseline({ rows, manifest, pins, subset, subsetSha, runDir });
  const out = flags.out !== undefined ? resolve(flags.out) : join(BENCH_DIR, 'baseline-v1.md');
  if (flags.stdout) {
    say(body);
  } else {
    writeFileSync(out, body);
    say(`${sym.ok}wrote ${out}`);
  }

  for (const row of rows) {
    const shape = row.present
      ? `${row.passed}/${row.scored} passed${row.excluded_unverified ? `, ${row.excluded_unverified} injection-unverified` : ''}`
      : 'no data';
    say(`${sym.note}${row.arm.padEnd(12)} ${shape}`);
  }

  if (flags.taxonomy) {
    // Beside the baseline, wherever --out put it: a --out to a scratch
    // directory must not leave a second file behind in bench/.
    const path = join(dirname(out), 'failure-taxonomy-v1.md');
    writeFileSync(path, renderTaxonomy({ rows, manifest, runDir }));
    say(`${sym.ok}wrote ${path}`);
  }
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  process.exit(reportRefusal(err));
}
