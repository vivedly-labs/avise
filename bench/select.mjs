#!/usr/bin/env node
// Freeze bench/subset-v1.json from upstream's published subset.
//
//   npm run bench:select
//   npm run bench:select -- --upstream flash --force
//
// subset-v1 is upstream's selection taken verbatim, not ours. The reasoning is
// in bench/PROTOCOL.md §5: any subset we chose would be a subset chosen by
// people who already know what avise does well, and no explanation answers
// that. This script copies, sorts, counts and hashes. It never selects.
//
// Nothing from the dataset is written into this repository except the pair
// list itself — the dataset is upstream's artifact and is never vendored.

import { closeSync, existsSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  SUBSET_PATH, datasetDir, harnessDir, loadPins, parseArgvFlags,
  refuse, reportRefusal, say, sha256, sha256File, sym,
} from './lib/common.mjs';

const USAGE = `avise bench: freeze the subset

  npm run bench:select [-- options]

Options:
  --upstream <name>   upstream subset to freeze (default: the pinned one)
  --dataset <dir>     prepared CooperBench dataset (default: <harness>/dataset)
  --harness <dir>     CooperBench checkout      (default: ../CooperBench)
  --force             overwrite an existing subset-v1.json
  --help
`;

function findUpstreamSubset(dataset, name) {
  const candidates = [
    join(dataset, 'subsets', `${name}.json`),
    join(dataset, 'subsets', name, 'subset.json'),
    join(dataset, `${name}.json`),
  ];
  const found = candidates.find((path) => existsSync(path));
  if (found) return found;

  const subsetsDir = join(dataset, 'subsets');
  const listing = existsSync(subsetsDir) ? readdirSync(subsetsDir).join(', ') : '(no subsets/ directory)';
  refuse(
    `no upstream subset named "${name}" under ${dataset}`,
    `Looked for:\n       ${candidates.join('\n       ')}\n` +
      `     subsets/ holds: ${listing}\n` +
      `     Prepare the dataset first: cd <harness> && cooperbench prepare`,
  );
}

/**
 * Upstream's entries are {repo, task_id, pairs: [[i, j], ...]}. Accept the
 * file as a bare array or wrapped in a key, because the shape is upstream's to
 * change — but refuse anything we cannot read rather than guessing at it.
 */
function readUpstreamEntries(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const entries = Array.isArray(raw)
    ? raw
    : Array.isArray(raw.tasks) ? raw.tasks
    : Array.isArray(raw.instances) ? raw.instances
    : null;
  if (entries === null) {
    refuse(
      `cannot read ${path}: expected an array of {repo, task_id, pairs}, or one under "tasks"`,
      `Top-level keys were: ${Object.keys(raw).join(', ') || '(none)'}. The upstream shape may have changed; read it before changing this script.`,
    );
  }
  for (const entry of entries) {
    if (typeof entry.repo !== 'string' || entry.task_id === undefined || !Array.isArray(entry.pairs)) {
      refuse(
        `${path} has an entry that is not {repo, task_id, pairs}: ${JSON.stringify(entry).slice(0, 120)}`,
        'This script copies upstream verbatim and will not repair its input.',
      );
    }
  }
  return entries;
}

/** Deterministic order, so two people freezing the same upstream file get the same bytes. */
function normalise(entries) {
  return entries
    .map((entry) => ({
      repo: entry.repo,
      task_id: typeof entry.task_id === 'string' ? Number(entry.task_id) : entry.task_id,
      pairs: entry.pairs
        .map((pair) => [Number(pair[0]), Number(pair[1])].sort((a, b) => a - b))
        .sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    }))
    .sort((a, b) => a.repo.localeCompare(b.repo) || a.task_id - b.task_id);
}

function datasetRevision(dataset) {
  for (const name of ['REVISION', '.revision', '.huggingface_revision']) {
    const path = join(dataset, name);
    if (existsSync(path)) return readFileSync(path, 'utf8').trim();
  }
  return null;
}

/**
 * The write itself, through a file descriptor opened exclusively. The check
 * further up gives the clear refusal; this is what makes "frozen" true rather
 * than likely — an exclusive create cannot be beaten by a file that appears
 * between the check and the write.
 */
function writeSubset(body, force) {
  let fd;
  if (force) {
    fd = openSync(SUBSET_PATH, 'w');
  } else {
    try {
      fd = openSync(SUBSET_PATH, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') {
        refuse(
          `${SUBSET_PATH} appeared while this was running, and a frozen subset is not overwritten`,
          'Something else wrote it. Read that file before replacing it, then pass --force if it really must go.',
        );
      }
      throw err;
    }
  }
  try {
    writeFileSync(fd, body);
  } finally {
    closeSync(fd);
  }
}

function main() {
  const { flags } = parseArgvFlags(process.argv.slice(2), {
    booleans: ['force', 'help'],
    strings: ['upstream', 'dataset', 'harness'],
  });
  if (flags.help) {
    say(USAGE);
    return 0;
  }

  const pins = loadPins();
  const upstreamName = flags.upstream ?? pins.subset.upstream_subset;
  const harness = harnessDir(pins, flags.harness);
  const dataset = datasetDir(pins, harness, flags.dataset);

  if (existsSync(SUBSET_PATH) && flags.force !== true) {
    refuse(
      `${SUBSET_PATH} already exists, and a frozen subset is not re-frozen`,
      'Published results are quoted against this file. If it genuinely must change, that is a subset-v2 — or pass --force and explain why in the commit.',
    );
  }

  const upstreamPath = findUpstreamSubset(dataset, upstreamName);
  const upstreamSha = sha256File(upstreamPath);
  const tasks = normalise(readUpstreamEntries(upstreamPath));
  const pairCount = tasks.reduce((n, task) => n + task.pairs.length, 0);
  const repoCount = new Set(tasks.map((task) => task.repo)).size;

  say(`Upstream subset: ${upstreamName}`);
  say(`  read from:     ${upstreamPath}`);
  say(`  sha256:        ${upstreamSha}`);
  say(`  ${tasks.length} task(s), ${pairCount} pair(s), ${repoCount} repo(s)`);

  // The protocol pins what it expects to find. A short file means a truncated
  // download or a renamed subset, and either way the run that follows would be
  // measuring something other than what PROTOCOL.md says it measures.
  if (upstreamName === pins.subset.upstream_subset) {
    const expected = pins.subset;
    if (tasks.length !== expected.expected_tasks || pairCount !== expected.expected_pairs) {
      refuse(
        `upstream "${upstreamName}" holds ${tasks.length} tasks / ${pairCount} pairs; ` +
          `PROTOCOL.md pins ${expected.expected_tasks} / ${expected.expected_pairs}`,
        'Either the dataset is incomplete (re-run cooperbench prepare) or upstream changed the subset. ' +
          'Do not freeze a subset that disagrees with the protocol: read it, then update the protocol deliberately.',
      );
    }
  }

  const subset = {
    schema: 'avise.bench.subset/1',
    name: pins.subset.name,
    protocol: pins.protocol,
    frozen_at: new Date().toISOString(),
    provenance: {
      upstream_subset: upstreamName,
      upstream_file: `dataset/subsets/${upstreamName}.json`,
      upstream_sha256: upstreamSha,
      dataset_hf_id: pins.dataset.hf_id,
      dataset_revision: datasetRevision(dataset),
      harness_version: pins.harness.version,
      selected_by: 'upstream; copied verbatim by bench/select.mjs. See bench/PROTOCOL.md section 5.',
    },
    counts: { tasks: tasks.length, pairs: pairCount, repos: repoCount },
    tasks,
  };

  const body = `${JSON.stringify(subset, null, 2)}\n`;
  writeSubset(body, flags.force === true);
  say('');
  say(`${sym.ok}wrote ${SUBSET_PATH}`);
  say(`${sym.note}subset sha256: ${sha256(body)}`);
  say(`${sym.note}frozen. Later results are quoted against this file; commit it now.`);
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  process.exit(reportRefusal(err));
}
