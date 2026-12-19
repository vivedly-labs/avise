#!/usr/bin/env node
// One command for one benchmark run: preflight, four arms, evaluation.
//
//   npm run bench
//   npm run bench -- --arm coop+avise --pairs 2        # smoke test, never a baseline
//
// The protocol this executes is bench/PROTOCOL.md, and this script is written
// to be unable to depart from it: the pins come from bench/pins.json, the pins
// must be quoted in PROTOCOL.md, the arms and their order come from the pins,
// and every refusal below names a section of the protocol.
//
// Three properties matter more than anything else here:
//   - Nothing differs between arms except the thing being measured (section 6).
//   - No run can write into another run's directory (section 11).
//   - One ledger per feature-pair, torn down after each (section 8).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  BENCH_DIR, REPO_DIR, RUNS_DIR, assertPinsAreDocumented, datasetDir, execFileAsync,
  featureDirName, freePort, harnessDir, loadPins, loadSubset, pairLabel, pairSlug,
  parseArgvFlags, refuse, reportRefusal, run, runStreaming, say, subsetPairs, sym,
} from './lib/common.mjs';

const USAGE = `avise bench: run the arms

  npm run bench [-- options]

Options:
  --arm <name>         run one arm only (smoke test; marks the run partial)
  --pairs <n>          first n pairs of the subset only (marks the run partial)
  --harness <dir>      CooperBench checkout (default: ../CooperBench)
  --dataset <dir>      prepared dataset     (default: <harness>/dataset)
  --relay-host <addr>  address the relay binds, for the avise arm (default 0.0.0.0)
  --purge-ledgers      delete per-pair ledgers after the run instead of keeping them
  --skip-eval          run the arms but not "cooperbench eval"
  --relay-reachable-as <host>
                       address the agents reach the relay on (also
                       AVISE_BENCH_RELAY_HOST; required unless the backend
                       runs containers on this machine)
  --resume <run-dir>   finish an existing run; evaluated pairs are left alone
  --preflight          run the preflight checks and stop
  --help

A full run is four arms over every pair in bench/subset-v1.json. --arm and
--pairs exist for smoke tests: a run that used either is recorded as partial
and cannot produce a published baseline (bench/PROTOCOL.md section 10).
`;

const AVISE_CLI = join(REPO_DIR, 'packages', 'cli', 'bin', 'avise');
/**
 * The harness lays its logs out as <log-dir>/<run-name>/<setting>/..., and
 * `coop` and `coop+avise` share a setting. One run name for both would put two
 * arms in one directory, where the harness would read the first arm's results
 * as the second arm's and skip every pair. So each arm gets its own run name,
 * and the manifest records the mapping.
 */
const armSlug = (arm) => arm.name.replace(/[^a-z0-9]+/gi, '-');
const armRunName = (prefix, arm) => `${prefix}-${armSlug(arm)}`;
const AVISE_SERVER = join(REPO_DIR, 'packages', 'server', 'dist', 'bin.js');

// -------------------------------------------------------------------- preflight

function pythonCmd() {
  for (const candidate of ['python', 'python3']) {
    if (run(candidate, ['--version']).ok) return candidate;
  }
  return null;
}

/**
 * How this runner will invoke the harness. The console script if it is on
 * PATH, otherwise the module. Resolved once, recorded in the manifest, and
 * used verbatim for every invocation, so the manifest's argv is the command a
 * reader can paste.
 */
function resolveHarnessCommand(python) {
  const script = run('cooperbench', ['--help']);
  if (script.ok) return { file: 'cooperbench', prefix: [] };
  if (python !== null && run(python, ['-m', 'cooperbench', '--help']).ok) {
    return { file: python, prefix: ['-m', 'cooperbench'] };
  }
  return null;
}

function installedHarnessVersion(python, pkg) {
  // No --version flag upstream, so the installed distribution's metadata is
  // the only authority. Read that rather than trusting a directory name.
  if (python !== null) {
    const probe = run(python, ['-c', `import importlib.metadata as m; print(m.version("${pkg}"))`]);
    if (probe.ok && probe.stdout.trim()) return probe.stdout.trim();
  }
  const show = run('pip', ['show', pkg]);
  if (show.ok) {
    const line = show.stdout.split(/\r?\n/).find((l) => l.toLowerCase().startsWith('version:'));
    if (line) return line.split(':')[1].trim();
  }
  return null;
}

function harnessHelp(harnessCmd, subcommand) {
  const probe = run(harnessCmd.file, [...harnessCmd.prefix, subcommand, '--help']);
  return probe.ok ? `${probe.stdout}${probe.stderr}` : null;
}

/**
 * The protocol promises an unmodified harness driven only through flags it
 * already has. That promise is only worth something if a renamed flag stops
 * the run, so every flag and setting name the runner depends on is checked
 * against the harness's own help text before anything executes.
 */
function assertHarnessSurface(harnessCmd, pins) {
  const runHelp = harnessHelp(harnessCmd, 'run');
  const evalHelp = harnessHelp(harnessCmd, 'eval');
  if (runHelp === null || evalHelp === null) {
    refuse(
      'could not read "cooperbench run --help" / "cooperbench eval --help"',
      'Install the pinned harness: pip install cooperbench==' + pins.harness.version,
    );
  }
  const missingRun = pins.required_run_flags.filter((flag) => !runHelp.includes(flag));
  const missingEval = pins.required_eval_flags.filter((flag) => !evalHelp.includes(flag));
  const missingSettings = pins.arms
    .map((arm) => arm.setting)
    .filter((setting, i, all) => all.indexOf(setting) === i)
    .filter((setting) => !runHelp.includes(setting));
  const missingAgent = runHelp.includes(pins.agent.framework) ? [] : [pins.agent.framework];

  const problems = [
    ...missingRun.map((f) => `run flag ${f}`),
    ...missingEval.map((f) => `eval flag ${f}`),
    ...missingSettings.map((s) => `--setting ${s}`),
    ...missingAgent.map((a) => `agent framework ${a}`),
  ];
  if (problems.length > 0) {
    refuse(
      `the installed harness's help text does not mention: ${problems.join(', ')}`,
      'The harness is never patched to fit this runner (PROTOCOL.md section 2). Read upstream\'s help, ' +
        'then change pins.json and PROTOCOL.md deliberately — and treat it as ending protocol v1.',
    );
  }
  return { runHelp: runHelp.length, evalHelp: evalHelp.length };
}

function preflight(pins, { harness, dataset, armFilter, relayReachableAs }) {
  say('Preflight');

  assertPinsAreDocumented(pins);
  say(`${sym.ok}pins.json is quoted verbatim in PROTOCOL.md`);

  if (!existsSync(harness)) {
    refuse(
      `no CooperBench checkout at ${harness}`,
      'git clone https://github.com/cooperbench/CooperBench ../CooperBench  (a sibling directory; never vendored here)',
    );
  }
  if (existsSync(join(BENCH_DIR, 'CooperBench')) || existsSync(join(BENCH_DIR, 'cooperbench'))) {
    refuse(
      'there is a CooperBench directory inside bench/',
      'The harness lives in a sibling directory and is never vendored into this repository (PROTOCOL.md section 2). Remove it.',
    );
  }
  say(`${sym.ok}harness checkout: ${harness}`);

  const python = pythonCmd();
  const harnessCmd = resolveHarnessCommand(python);
  if (harnessCmd === null) {
    refuse(
      'the cooperbench harness is not runnable: neither "cooperbench --help" nor "python -m cooperbench --help" works',
      `pip install ${pins.harness.package}==${pins.harness.version}`,
    );
  }
  const version = installedHarnessVersion(python, pins.harness.package);
  if (version === null) {
    refuse(
      `${pins.harness.package} is runnable but its installed version cannot be read`,
      'The version is pinned, so an unreadable one stops the run (PROTOCOL.md section 2). ' +
        `Check: pip show ${pins.harness.package}`,
    );
  }
  if (version !== pins.harness.version) {
    refuse(
      `${pins.harness.package} ${version} is installed; PROTOCOL.md pins ${pins.harness.version}`,
      `pip install ${pins.harness.package}==${pins.harness.version}  — a baseline against an unpinned harness ` +
        'compares nothing (PROTOCOL.md sections 2 and 10).',
    );
  }
  say(`${sym.ok}harness version: ${pins.harness.package} ${version} (pinned)`);

  const surface = assertHarnessSurface(harnessCmd, pins);
  say(`${sym.ok}every flag and setting this runner uses exists in the harness's help`);

  if (!existsSync(dataset)) {
    refuse(`no prepared dataset at ${dataset}`, `cd ${harness} && ${python} -m cooperbench prepare`);
  }
  say(`${sym.ok}dataset: ${dataset}`);

  const { subset, sha256: subsetSha } = loadSubset();
  if (subset.counts.pairs !== pins.subset.expected_pairs) {
    refuse(
      `subset-v1.json holds ${subset.counts.pairs} pairs; PROTOCOL.md pins ${pins.subset.expected_pairs}`,
      'Re-freeze from the pinned upstream subset, or treat this as a subset-v2.',
    );
  }
  say(`${sym.ok}subset-v1: ${subset.counts.tasks} tasks, ${subset.counts.pairs} pairs (sha256 ${subsetSha.slice(0, 12)})`);

  if (!existsSync(AVISE_CLI) || !existsSync(AVISE_SERVER)) {
    refuse('the avise workspace is not built', 'npm install && npm run build');
  }
  say(`${sym.ok}avise is built`);

  const needsAvise = pins.arms.some((arm) => arm.avise && (armFilter === undefined || arm.name === armFilter));
  if (needsAvise) {
    if (!existsSync(join(BENCH_DIR, 'agent-config', basename(pins.agent.config_template)))) {
      refuse(`missing ${pins.agent.config_template}`, 'It is the injection template for the avise arm; restore it from git.');
    }
    // The relay runs here; the agents run wherever the backend puts them. On a
    // local docker backend the host gateway name is enough. On a remote
    // backend it is not, and a relay nothing can reach produces an arm of
    // injection-unverified pairs and no number — so the address is required up
    // front rather than discovered from an empty result (PROTOCOL.md section 7).
    if (relayReachableAs === null) {
      refuse(
        `the avise arm needs an address the agents can reach the relay on, and the "${pins.backend}" backend does not run them on this machine`,
        'Expose the relay and name it: AVISE_BENCH_RELAY_HOST=<public host> npm run bench, or --relay-reachable-as <host>. ' +
          'A relay the agents cannot reach makes every pair injection-unverified.',
      );
    }
    say(`${sym.ok}relay will be reachable to agents as: ${relayReachableAs}`);
  }

  say('');
  return { python, harnessCmd, version, subset, subsetSha, surface };
}

// ------------------------------------------------------------------ run layout

function createRunDir() {
  mkdirSync(RUNS_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const id = `${stamp}-${randomBytes(3).toString('hex')}`;
  const dir = join(RUNS_DIR, id);
  // Exclusive by construction: mkdir without recursive throws when the
  // directory exists, so a run can never land in another run's directory and
  // no previous run's logs can be overwritten (PROTOCOL.md sections 10 and 11).
  mkdirSync(dir);
  mkdirSync(join(dir, 'logs'));
  mkdirSync(join(dir, 'ledgers'));
  mkdirSync(join(dir, 'agent-config'));
  return { id, dir };
}

/**
 * Resume into an existing run directory. The harness skips a pair it has
 * already evaluated, so resuming completes a partial run without re-running
 * or touching what already succeeded — and still cannot overwrite it, because
 * nothing here deletes.
 */
function openRunDir(pathArg) {
  const dir = resolve(pathArg);
  if (!existsSync(join(dir, 'manifest.json'))) {
    refuse(`${dir} is not a run directory (no manifest.json)`, 'Pass a directory under bench/runs/ that a previous run created.');
  }
  return { id: basename(dir), dir };
}

function readRunNamePrefix(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  if (typeof manifest.run_name_prefix !== 'string') {
    refuse(`${dir}/manifest.json has no run_name_prefix`, 'Without it the harness cannot find the earlier results to resume from.');
  }
  return manifest.run_name_prefix;
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// -------------------------------------------------------- the avise instructions

/**
 * The instruction text handed to the agent is the AVISE.md the real `avise
 * init` writes, not a copy maintained here. Obtained by running the shipped
 * CLI into a throwaway repository, so this arm tests the contract the product
 * actually ships and the two cannot drift.
 */
function captureAviseInstructions(runDir) {
  const scratch = join(runDir, 'scratch-init');
  mkdirSync(scratch);
  const gitInit = run('git', ['init', '--quiet', scratch]);
  if (!gitInit.ok) refuse(`git init failed in ${scratch}: ${gitInit.stderr.trim()}`, 'The avise CLI needs a git root to write AVISE.md into.');

  const init = run(process.execPath, [AVISE_CLI, 'init', '--db', join(scratch, 'ledger.db')], { cwd: scratch });
  const mdPath = join(scratch, 'AVISE.md');
  if (!existsSync(mdPath)) {
    refuse(
      `avise init did not write AVISE.md into ${scratch}`,
      `Its output was:\n${(init.stdout + init.stderr).trim().slice(0, 800)}`,
    );
  }
  const text = readFileSync(mdPath, 'utf8');
  rmSync(scratch, { recursive: true, force: true });
  return text;
}

/**
 * Substitution walks the parsed template rather than the file's text: the
 * instruction text contains quotes and newlines, and a string replace on JSON
 * source would produce a file that no longer parses.
 */
function renderAgentConfig(template, values) {
  const substitute = (node) => {
    if (typeof node === 'string') {
      return node.replace(/\{\{(\w+)\}\}/g, (whole, key) => (key in values ? values[key] : whole));
    }
    if (Array.isArray(node)) return node.map(substitute);
    if (node !== null && typeof node === 'object') {
      return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, substitute(value)]));
    }
    return node;
  };
  const rendered = substitute(template);
  delete rendered.$comment;
  return rendered;
}

// ------------------------------------------------------------- relay lifecycle

const liveRelays = new Set();

async function startRelay({ ledgerPath, host, token }) {
  if (existsSync(ledgerPath)) {
    refuse(
      `a ledger already exists at ${ledgerPath}`,
      'One ledger per feature-pair, never reused (PROTOCOL.md section 8). Either this pair is being repeated ' +
        'or the naming is wrong; both are bugs worth seeing rather than working around.',
    );
  }
  mkdirSync(dirname(ledgerPath), { recursive: true });

  const port = await freePort();
  const child = spawn(
    process.execPath,
    [AVISE_SERVER, '--http', '--host', host, '--port', String(port), '--db', ledgerPath, '--join-token', token],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let banner = '';
  child.stdout.on('data', (c) => { banner += c.toString(); });
  child.stderr.on('data', (c) => { banner += c.toString(); });

  const relay = { child, port, ledgerPath, token, host, banner: () => banner };
  liveRelays.add(relay);

  const listening = await new Promise((resolvePromise) => {
    const deadline = setTimeout(() => resolvePromise(false), 15000);
    const poll = setInterval(() => {
      if (banner.includes('listening on')) {
        clearInterval(poll);
        clearTimeout(deadline);
        resolvePromise(true);
      }
      if (child.exitCode !== null) {
        clearInterval(poll);
        clearTimeout(deadline);
        resolvePromise(false);
      }
    }, 100);
  });
  if (!listening) {
    await stopRelay(relay);
    refuse(`the relay did not start for ${ledgerPath}`, `Its output was:\n${banner.trim().slice(0, 800)}`);
  }
  return relay;
}

async function stopRelay(relay) {
  liveRelays.delete(relay);
  if (relay.child.exitCode !== null) return relay.child.exitCode;
  relay.child.kill('SIGTERM');
  const exited = await new Promise((resolvePromise) => {
    const deadline = setTimeout(() => resolvePromise(false), 10000);
    relay.child.on('close', () => { clearTimeout(deadline); resolvePromise(true); });
  });
  if (!exited) relay.child.kill('SIGKILL');
  return relay.child.exitCode;
}

async function stopAllRelays() {
  await Promise.all([...liveRelays].map((relay) => stopRelay(relay)));
}

/**
 * The check that decides whether the avise arm produced a result at all.
 *
 * avise's tools refuse rather than report `clear` when the relay is
 * unreachable (decision 24), so an injection that never arrived is silent at
 * the agent: the pair simply runs as the coop arm. The ledger's append-only
 * event log is the only place that shows whether avise was called, so a pair
 * with no events is reported as injection-unverified and kept out of both the
 * numerator and the denominator (PROTOCOL.md section 7).
 */
async function readLedgerEvents(ledgerPath) {
  if (!existsSync(ledgerPath)) return { readable: false, reason: 'no ledger file', total: 0, byType: {} };
  let Database;
  try {
    ({ default: Database } = await import('better-sqlite3'));
  } catch (err) {
    return { readable: false, reason: `cannot load better-sqlite3: ${err.message}`, total: 0, byType: {} };
  }
  try {
    const db = new Database(ledgerPath, { readonly: true, fileMustExist: true });
    const rows = db.prepare('SELECT type, COUNT(*) AS n FROM events GROUP BY type').all();
    db.close();
    const byType = Object.fromEntries(rows.map((row) => [row.type, row.n]));
    const total = rows.reduce((n, row) => n + row.n, 0);
    return { readable: true, reason: null, total, byType };
  } catch (err) {
    return { readable: false, reason: `cannot read events: ${err.message}`, total: 0, byType: {} };
  }
}

// ----------------------------------------------------------------------- arms

async function runPair({ pins, arm, item, ctx }) {
  const label = pairLabel(item.repo, item.taskId, item.pair);
  const slug = pairSlug(item.repo, item.taskId, item.pair);
  const record = {
    arm: arm.name,
    repo: item.repo,
    task_id: item.taskId,
    features: item.pair,
    label,
    started_at: new Date().toISOString(),
  };

  // Resume rather than restart: a pair the harness has already evaluated is
  // left exactly as it is, logs included.
  const runName = armRunName(ctx.runNamePrefix, arm);
  const evalPath = join(
    ctx.logDir, runName, arm.setting, item.repo, `task${item.taskId}`,
    featureDirName(item.pair), 'eval.json',
  );
  if (existsSync(evalPath)) {
    record.status = 'skipped-already-evaluated';
    record.eval_json = evalPath;
    say(`${sym.note}${arm.name} ${label}: already evaluated, left untouched`);
    return record;
  }

  let relay = null;
  let agentConfigPath = null;
  try {
    if (arm.avise) {
      const token = `bench-${randomBytes(12).toString('hex')}`;
      const ledgerPath = join(ctx.runDir, 'ledgers', slug, 'ledger.db');
      relay = await startRelay({ ledgerPath, host: ctx.relayHost, token });
      record.ledger = ledgerPath;
      record.relay_port = relay.port;

      agentConfigPath = join(ctx.runDir, 'agent-config', `${arm.name.replace('+', '-')}-${slug}.json`);
      writeJson(agentConfigPath, renderAgentConfig(ctx.agentConfigTemplate, {
        avise_version: ctx.aviseVersion,
        relay_url: `http://${ctx.relayReachableHost}:${relay.port}`,
        join_token: token,
        avise_md: ctx.aviseInstructions,
        protocol: pins.protocol,
        pair: label,
        ledger_path: ledgerPath,
      }));
      record.agent_config = agentConfigPath;
    }

    const argv = [
      ...ctx.harnessCmd.prefix, 'run',
      '-n', runName,
      '-r', item.repo,
      '-t', String(item.taskId),
      '-f', `${item.pair[0]},${item.pair[1]}`,
      '-m', pins.model.id,
      '-a', pins.agent.framework,
      '-c', String(pins.concurrency.run),
      '--setting', arm.setting,
      '--backend', pins.backend,
      '--log-dir', ctx.logDir,
      '--dataset-dir', ctx.dataset,
      '--no-auto-eval',
      ...(agentConfigPath !== null ? ['--agent-config', agentConfigPath] : []),
    ];
    record.argv = [ctx.harnessCmd.file, ...argv];

    say(`${sym.step}${arm.name} ${label}`);
    const started = Date.now();
    const result = await runStreaming(ctx.harnessCmd.file, argv, { cwd: ctx.harness });
    record.exit_code = result.code;
    record.duration_ms = Date.now() - started;
    record.harness_output = join(ctx.runDir, 'harness-output', `${arm.name.replace('+', '-')}-${slug}.log`);
    mkdirSync(join(ctx.runDir, 'harness-output'), { recursive: true });
    writeFileSync(record.harness_output, result.output);
    record.status = result.code === 0 ? 'ran' : 'harness-nonzero-exit';
  } finally {
    if (relay !== null) {
      record.relay_exit = await stopRelay(relay);
      const events = await readLedgerEvents(record.ledger);
      record.avise_events_total = events.total;
      record.avise_events_by_type = events.byType;
      record.ledger_readable = events.readable;
      if (!events.readable) record.ledger_unreadable_reason = events.reason;
      // The arm's own validity check, recorded per pair rather than inferred later.
      record.injection = events.total > 0 ? 'verified' : 'unverified';
      if (record.injection === 'unverified') {
        say(`${sym.note}${arm.name} ${label}: no avise tool calls reached the ledger — injection-unverified, excluded from the rate`);
      }
    }
    record.finished_at = new Date().toISOString();
  }
  return record;
}

async function evaluateArm({ pins, arm, ctx }) {
  const argv = [
    ...ctx.harnessCmd.prefix, 'eval',
    '-n', armRunName(ctx.runNamePrefix, arm),
    '--log-dir', ctx.logDir,
    '--backend', pins.backend,
    '-c', String(pins.concurrency.eval),
  ];
  say(`${sym.step}eval ${arm.name}`);
  const result = await runStreaming(ctx.harnessCmd.file, argv, { cwd: ctx.harness });
  mkdirSync(join(ctx.runDir, 'harness-output'), { recursive: true });
  const log = join(ctx.runDir, 'harness-output', `eval-${arm.name.replace('+', '-')}.log`);
  writeFileSync(log, result.output);
  return { arm: arm.name, argv: [ctx.harnessCmd.file, ...argv], exit_code: result.code, log };
}

// ----------------------------------------------------------------------- main

async function main() {
  const { flags } = parseArgvFlags(process.argv.slice(2), {
    booleans: ['help', 'purge-ledgers', 'skip-eval', 'preflight'],
    strings: ['arm', 'pairs', 'harness', 'dataset', 'relay-host', 'relay-reachable-as', 'resume'],
  });
  if (flags.help) {
    say(USAGE);
    return 0;
  }

  const pins = loadPins();
  const harness = harnessDir(pins, flags.harness);
  const dataset = datasetDir(pins, harness, flags.dataset);

  if (flags.arm !== undefined && !pins.arms.some((arm) => arm.name === flags.arm)) {
    refuse(`there is no arm named "${flags.arm}"`, `The arms are: ${pins.arms.map((a) => a.name).join(', ')}`);
  }

  // Where the agents reach the relay. A local docker backend has a host
  // gateway name; anything else has to be told, and the preflight refuses
  // without it rather than producing an arm of unverified pairs.
  const relayReachableAs =
    flags['relay-reachable-as'] ??
    process.env.AVISE_BENCH_RELAY_HOST ??
    (pins.backend === 'docker' ? 'host.docker.internal' : null);

  const pre = preflight(pins, { harness, dataset, armFilter: flags.arm, relayReachableAs });
  if (flags.preflight) {
    say('Preflight only; nothing was run.');
    return 0;
  }

  const arms = pins.arms.filter((arm) => flags.arm === undefined || arm.name === flags.arm);
  const allPairs = subsetPairs(pre.subset);
  const limit = flags.pairs === undefined ? allPairs.length : Number(flags.pairs);
  if (!Number.isInteger(limit) || limit < 1) refuse(`--pairs must be a positive integer, got "${flags.pairs}"`, 'e.g. --pairs 2');
  const pairs = allPairs.slice(0, limit);
  const partial = flags.arm !== undefined || pairs.length !== allPairs.length;

  const resumed = flags.resume !== undefined;
  const { id: runId, dir: runDir } = resumed ? openRunDir(flags.resume) : createRunDir();
  const needsAvise = arms.some((arm) => arm.avise);
  const ctx = {
    python: pre.python,
    harness,
    dataset,
    runDir,
    runNamePrefix: resumed ? readRunNamePrefix(runDir) : `avise-${runId}`,
    logDir: join(runDir, 'logs'),
    relayHost: flags['relay-host'] ?? '0.0.0.0',
    relayReachableHost: relayReachableAs,
    aviseVersion: JSON.parse(readFileSync(join(REPO_DIR, 'packages', 'cli', 'package.json'), 'utf8')).version,
    agentConfigTemplate: JSON.parse(readFileSync(join(BENCH_DIR, 'agent-config', basename(pins.agent.config_template)), 'utf8')),
    aviseInstructions: needsAvise ? captureAviseInstructions(runDir) : null,
    harnessCmd: pre.harnessCmd,
  };

  const gitCommit = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: REPO_DIR })).stdout.trim() || null;
  const gitDirty = (await execFileAsync('git', ['status', '--porcelain'], { cwd: REPO_DIR })).stdout.trim() !== '';

  // Written before the first arm. A run whose manifest is absent or incomplete
  // is not a run (PROTOCOL.md section 10).
  const manifest = {
    schema: 'avise.bench.run/1',
    run_id: runId,
    run_name_prefix: ctx.runNamePrefix,
    arm_run_names: Object.fromEntries(arms.map((arm) => [arm.name, armRunName(ctx.runNamePrefix, arm)])),
    log_dir: ctx.logDir,
    protocol: pins.protocol,
    started_at: new Date().toISOString(),
    partial,
    partial_reason: partial ? 'narrowed with --arm or --pairs; valid as a smoke test, never as a baseline' : null,
    pins: {
      harness: { ...pins.harness, installed_version: pre.version },
      model: pins.model,
      agent: pins.agent,
      backend: pins.backend,
      concurrency: pins.concurrency,
      success: pins.success,
    },
    avise: { version: ctx.aviseVersion, commit: gitCommit, working_tree_dirty: gitDirty },
    dataset: { dir: dataset, hf_id: pins.dataset.hf_id, revision: pre.subset.provenance.dataset_revision },
    subset: {
      name: pre.subset.name,
      file_sha256: pre.subsetSha,
      upstream_subset: pre.subset.provenance.upstream_subset,
      upstream_sha256: pre.subset.provenance.upstream_sha256,
      counts: pre.subset.counts,
      pairs_run: pairs.length,
    },
    arms: arms.map((arm) => arm.name),
    arm_order: arms.map((arm) => arm.name),
    relay: needsAvise ? { bind_host: ctx.relayHost, reachable_as: ctx.relayReachableHost } : null,
    invocations: [],
    pairs: [],
    evals: [],
  };
  manifest.resumed_from = resumed ? flags.resume : null;
  const manifestPath = join(runDir, 'manifest.json');
  if (resumed) {
    // A resume appends. The earlier manifest is kept beside it, because a run
    // record that can be silently rewritten is not evidence.
    const previous = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeJson(join(runDir, `manifest.${previous.started_at.replace(/[:.]/g, '-')}.json`), previous);
    manifest.pairs = previous.pairs ?? [];
    manifest.invocations = previous.invocations ?? [];
    manifest.evals = previous.evals ?? [];
    manifest.run_id = previous.run_id;
    manifest.arm_run_names = { ...(previous.arm_run_names ?? {}), ...manifest.arm_run_names };
    manifest.first_started_at = previous.first_started_at ?? previous.started_at;
  }
  writeJson(manifestPath, manifest);

  say(`Run ${runId}`);
  say(`  directory:  ${runDir}`);
  say(`  arms:       ${manifest.arms.join(' -> ')}`);
  say(`  pairs:      ${pairs.length}${partial ? '  (PARTIAL RUN — smoke test only)' : ''}`);
  say(`  model:      ${pins.model.id}`);
  say(`  harness:    ${pins.harness.package} ${pre.version}`);
  say('');

  const onSignal = () => {
    say('\nInterrupted; stopping relays before exit.');
    void stopAllRelays().finally(() => process.exit(130));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    for (const arm of arms) {
      say(`Arm: ${arm.name} (--setting ${arm.setting}${arm.avise ? ', avise injected' : ''})`);
      for (const item of pairs) {
        const record = await runPair({ pins, arm, item, ctx });
        manifest.pairs.push(record);
        if (record.argv) manifest.invocations.push({ arm: arm.name, label: record.label, argv: record.argv });
        writeJson(manifestPath, manifest);   // after every pair, so a crash still leaves a usable manifest
      }
      if (flags['skip-eval'] !== true) {
        const evalRecord = await evaluateArm({ pins, arm, ctx });
        manifest.evals.push(evalRecord);
        manifest.invocations.push({ arm: arm.name, label: 'eval', argv: evalRecord.argv });
        writeJson(manifestPath, manifest);
      }
      say('');
    }
  } finally {
    await stopAllRelays();
    manifest.finished_at = new Date().toISOString();
    writeJson(manifestPath, manifest);
  }

  if (flags['purge-ledgers']) {
    rmSync(join(runDir, 'ledgers'), { recursive: true, force: true });
    manifest.ledgers_purged = true;
    writeJson(manifestPath, manifest);
    say(`${sym.note}per-pair ledgers purged on request; the event logs are gone with them`);
  }

  const unverified = manifest.pairs.filter((p) => p.injection === 'unverified').length;
  say('Done.');
  say(`  manifest:   ${manifestPath}`);
  if (unverified > 0) say(`  ${unverified} avise pair(s) injection-unverified — excluded from that arm's rate`);
  if (partial) say('  This run is PARTIAL and must not be published as a baseline.');
  say('');
  say(`Next:  npm run bench:gap -- ${join('bench', 'runs', runId)}`);
  return 0;
}

try {
  process.exit(await main());
} catch (err) {
  await stopAllRelays();
  process.exit(reportRefusal(err));
}
