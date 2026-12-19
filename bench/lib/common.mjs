// Shared plumbing for the bench scripts. Node standard library only, and
// nothing imported from packages/ (see docs/decisions.md, the benchmark
// protocol decision): the thing measuring avise must not share a module
// registry with avise, because an import can agree with it about a mistake.

import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BENCH_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO_DIR = resolve(BENCH_DIR, '..');
export const RUNS_DIR = join(BENCH_DIR, 'runs');
export const PINS_PATH = join(BENCH_DIR, 'pins.json');
export const PROTOCOL_PATH = join(BENCH_DIR, 'PROTOCOL.md');
// Overridable so the bench tests can point at a fixture instead of the frozen
// file, which is absent from the repository until a dataset has been prepared.
export const SUBSET_PATH = process.env.AVISE_BENCH_SUBSET !== undefined
  ? resolve(process.env.AVISE_BENCH_SUBSET)
  : join(BENCH_DIR, 'subset-v1.json');

// ------------------------------------------------------------------ reporting

export const sym = { ok: '  ok  ', bad: ' FAIL ', note: ' note ', step: '  ->  ' };

export function say(line = '') {
  process.stdout.write(`${line}\n`);
}

/**
 * Every refusal in these scripts names what was expected and how to fix it.
 * A benchmark harness that exits 1 with a stack trace costs an afternoon;
 * the fix line is the whole difference.
 */
export class Refusal extends Error {
  constructor(what, fix) {
    super(what);
    this.name = 'Refusal';
    this.fix = fix;
  }
}

export function refuse(what, fix) {
  throw new Refusal(what, fix);
}

export function reportRefusal(err) {
  if (err instanceof Refusal) {
    process.stderr.write(`\nbench: ${err.message}\n`);
    if (err.fix) process.stderr.write(`  fix: ${err.fix}\n`);
    return 1;
  }
  process.stderr.write(`\nbench: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  return 1;
}

// ----------------------------------------------------------------------- pins

export function loadPins() {
  if (!existsSync(PINS_PATH)) {
    refuse(`${PINS_PATH} is missing`, 'The pins are part of the protocol; restore them from git.');
  }
  return JSON.parse(readFileSync(PINS_PATH, 'utf8'));
}

/**
 * pins.json and PROTOCOL.md are two copies of the same decisions, and two
 * copies drift. Protocol v1 says the document is the authority, so every pin
 * the runner acts on has to be quoted verbatim in it. Checked before a run
 * rather than at review time, because the pin that drifts is the one nobody
 * re-reads.
 */
export function assertPinsAreDocumented(pins, protocolText) {
  const protocol = protocolText ?? readFileSync(PROTOCOL_PATH, 'utf8');
  const required = [
    ['harness version', `${pins.harness.version}`],
    ['harness package', pins.harness.package],
    ['model id', pins.model.id],
    ['agent framework', pins.agent.framework],
    ['backend', pins.backend],
    ['upstream subset', pins.subset.upstream_subset],
    ['pair count', String(pins.subset.expected_pairs)],
    ['task count', String(pins.subset.expected_tasks)],
    ['pass field', pins.success.pair_field],
  ];
  const missing = required.filter(([, value]) => !protocol.includes(value));
  if (missing.length > 0) {
    refuse(
      `pins.json and PROTOCOL.md have drifted; PROTOCOL.md does not state: ${missing
        .map(([label, value]) => `${label} (${value})`)
        .join(', ')}`,
      'Protocol v1 makes PROTOCOL.md the authority. Say it there, or change the pin.',
    );
  }
  for (const arm of pins.arms) {
    if (!protocol.includes(arm.name)) {
      refuse(`PROTOCOL.md does not name the "${arm.name}" arm`, 'Every arm is declared before the run, in writing.');
    }
  }
}

// --------------------------------------------------------------------- hashes

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(path) {
  return sha256(readFileSync(path));
}

// -------------------------------------------------------------------- process

/** Synchronous, captured, never throws on a non-zero exit. */
export function run(file, args, opts = {}) {
  try {
    const stdout = execFileSync(file, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    });
    return { ok: true, code: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : String(err.message ?? err),
    };
  }
}

/** Asynchronous, streamed to a log file, resolved with the exit code. */
export function runStreaming(file, args, { cwd, env, onLine } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const take = (chunk) => {
      const text = chunk.toString();
      out += text;
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => resolvePromise({ code: 127, output: `${out}\nspawn failed: ${err.message}` }));
    child.on('close', (code, signal) => resolvePromise({ code: code ?? 1, signal, output: out }));
  });
}

export function execFileAsync(file, args, opts = {}) {
  return new Promise((resolvePromise) => {
    execFile(file, args, { encoding: 'utf8', ...opts }, (err, stdout, stderr) => {
      resolvePromise({ ok: !err, stdout: stdout ?? '', stderr: stderr ?? String(err?.message ?? '') });
    });
  });
}

// ----------------------------------------------------------------------- misc

/** A port the OS says is free right now. Ports are per-pair; nothing is reused. */
export function freePort() {
  return new Promise((resolvePromise, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolvePromise(port));
    });
  });
}

export function pairLabel(repo, taskId, pair) {
  return `${repo}/task${taskId}/f${pair[0]}_f${pair[1]}`;
}

export function pairSlug(repo, taskId, pair) {
  return `${repo}-task${taskId}-f${pair[0]}_f${pair[1]}`.replace(/[^A-Za-z0-9._-]/g, '-');
}

/** The feature-pair directory name the harness itself uses. */
export function featureDirName(pair) {
  return `f${pair[0]}_f${pair[1]}`;
}

export function loadSubset() {
  if (!existsSync(SUBSET_PATH)) {
    refuse(
      `${SUBSET_PATH} does not exist, so there is nothing frozen to measure`,
      'npm run bench:select   (needs a prepared CooperBench dataset; see bench/PROTOCOL.md §5)',
    );
  }
  const subset = JSON.parse(readFileSync(SUBSET_PATH, 'utf8'));
  if (subset.schema !== 'avise.bench.subset/1') {
    refuse(`${SUBSET_PATH} has schema "${subset.schema}", expected avise.bench.subset/1`, 'Re-freeze it with npm run bench:select -- --force.');
  }
  return { subset, sha256: sha256File(SUBSET_PATH) };
}

/** Flat list of pairs, in the frozen file's order. That order is the run order. */
export function subsetPairs(subset) {
  return subset.tasks.flatMap((task) =>
    task.pairs.map((pair) => ({ repo: task.repo, taskId: task.task_id, pair })),
  );
}

export function parseArgvFlags(argv, { booleans = [], strings = [] } = {}) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split('=');
    if (booleans.includes(name)) {
      flags[name] = inline === undefined ? true : inline !== 'false';
    } else if (strings.includes(name)) {
      flags[name] = inline !== undefined ? inline : argv[++i];
      if (flags[name] === undefined) refuse(`--${name} needs a value`, `e.g. --${name} <value>`);
    } else {
      refuse(`unknown flag --${name}`, 'Run with --help to see what this script takes.');
    }
  }
  return { flags, positionals };
}

export function harnessDir(pins, flagValue) {
  const dir = resolve(
    flagValue ?? process.env.AVISE_BENCH_HARNESS ?? join(REPO_DIR, '..', 'CooperBench'),
  );
  return dir;
}

export function datasetDir(pins, harness, flagValue) {
  return resolve(flagValue ?? process.env.AVISE_BENCH_DATASET ?? join(harness, 'dataset'));
}
