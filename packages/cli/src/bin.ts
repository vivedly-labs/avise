#!/usr/bin/env node
import { GUARD_EXIT } from '@avise/core';
import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, loadPolicy, resolvePaths } from '@avise/server';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { arbitrate, doctor, missionSet, missionShow, status } from './commands.js';
import { explain, guard } from './guard.js';
import { init, renderInit } from './init.js';
import { blame, replay, resolveSinceWindow } from './replay.js';
import { parseRelayUrl, runMcpLocal, runMcpRelay } from './mcp.js';
import { ui } from './ui/index.js';
import { checkRelay } from './relay-doctor.js';
import { runWatch } from './watch.js';
import { describeAvailable } from './agents/fleet.js';
import {
  AUTH_MODES,
  describeAuth,
  describeTrust,
  isAuth,
  isTrust,
  TRUST_LEVELS,
  type Auth,
  type Trust,
} from './agents/recipes.js';
import { dashBanner, dashJson, openInBrowser, parsePort, untilInterrupted } from './dash.js';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const USAGE = `avise — coordination for parallel AI coding agents

Usage:
  avise init [--strict] [--db <path>]        detect agents, wire up MCP, write AVISE.md
  avise status                               agents, held scopes, open conflicts
  avise watch [--theme <name>] [--for <s>]   the same, live and redrawing
  avise dash [--port <n>] [--open]           the same in a browser, on loopback
  avise run "<prompt>" [--with <agent>]      launch an agent here, and watch it
  avise agents                               which agent CLIs avise can launch
  avise mission show                         print the current mission
  avise mission set <goal> [--constraint X] [--non-goal Y]
  avise guard --agent <id> --file <path>     exit 0 if a held claim covers the file
  avise guard --explain <path> [--agent <id>]  why a write there would be refused
  avise replay [--json]                      what happened, in order, with durations
  avise replay --since <ref>                 scoped to a git ref, or a <a>..<b> range
  avise replay --conflict <id>               one conflict, end to end
  avise blame <path> [--json]                who claimed this scope, under which intent
  avise arbitrate <conflict-id> --allow | --deny [--note <text>]
  avise doctor [--relay <url> --token <tok>] check the install, and say how to fix it
  avise mcp [--db <path>]                    serve MCP over stdio, local ledger
  avise mcp --relay <url> --token <tok>      the same, proxied to a relay

Options:
  --theme <name> aurora, midnight, ember, daylight or clarity. Also $AVISE_THEME.
  --for <secs>  close "avise watch" after this long. For demos and CI.
  --port <n>    the port "avise dash" listens on. Default 7390; 0 picks a free
                one. It binds 127.0.0.1 and refuses any other host.
  --open        have "avise dash" open your browser too.
  --json        have "avise dash" print one line of JSON instead of a banner,
                for a program that starts it. Includes the token.
  --with <id>   which agent "avise run" launches: claude or codex. Default: the
                first one found on PATH. "avise agents" lists them.
  --cmd <cmd>   launch this command instead of a known agent. It gets the prompt
                on stdin and its output is shown verbatim.
  --trust <lvl> what a launched agent may do without asking:
                  read   reads and plans only; refuses to write or run anything
                  edits  may edit files; refuses to run shell commands (default)
                  all    may edit files AND run shell commands without asking
  --auth <mode> which credential a launched agent uses:
                  inherit       whatever the environment already selects (default)
                  subscription  ignore API keys in the environment and use the
                                agent's own login, e.g. your Claude Pro or Max
                                account. An ANTHROPIC_API_KEY left in a shell
                                profile otherwise wins silently, and is billed.
  --model <m>   the model to pass the agent, if it takes one.
  --db <path>   ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --override    allow a write avise would refuse, and record it as an override
  --relay <url> coordinate through an "avise-server --http" relay instead of a
                local ledger file. For "avise mcp" and "avise doctor".
  --token <tok> the relay's join token, printed by the relay on startup.
  -h, --help    show this
  -v, --version show the version

Two agents must share one ledger to see each other. In separate git worktrees
that means passing the same --db to each, since each worktree has its own root.

"guard" is what the two strict-mode hooks consult, and its exit codes are a
contract they read differently on purpose:

  0  allowed    a held claim covers it, or [paths] policy exempts it
  1  refused    a definite "nothing covers this file"
  2  usage      the caller is wrong, not the repository
  3  undecided  the referee could not reach a verdict at all

A WRITE fails closed: anything but 0 refuses it, because the referee must not
approve what it could not check. A COMMIT fails open on 2 and 3: a broken
referee must never stop a person from saving their work. 1 refuses both. The
asymmetry is deliberate and is spelled out in docs/enforcement.md.

Every refusal and every override appends an event and increments a counter.
"avise doctor" reports the override rate: above roughly 20% the matrix is
wrong rather than the agents, and the fix is to widen [paths] in
.avise/policy.toml or to file the refusal as a bug — never to remove the
hooks. "avise guard --explain <path>" says why a write there would be
refused, exits 0 whatever the answer, and records nothing.

Across machines they share a relay instead. "avise mcp" is for agents whose
MCP client cannot speak the HTTP transport: it serves MCP over stdio and
proxies every call to the relay, keeping no ledger and no cache of its own. If
the relay cannot be reached, its tools refuse — they never report "clear",
because a write must not be approved by a referee that was not consulted.

"replay" and "blame" read the ledger and never write to it, so every verdict
avise ever gave can be audited rather than trusted. When the event log has
holes — a crashed agent, a ledger restored from a backup — they say so above
the timeline rather than present a fragment as the whole story. The full
contract, including what the log does NOT contain, is in docs/audit.md.

"avise run" launches an agent as a child of this process, gives it your prompt,
and opens the live view with that agent in it. From there "i" sends it another
prompt and "n" launches a second one, so one terminal supervises the fleet.

Because avise started the processes, it knows when one dies -- and an agent that
dies holding a lease has its claims released within seconds instead of at the
end of a thirty-minute lease. That is the whole reason to launch agents through
avise rather than beside it: nothing else can see both the process table and the
claims at once.

"avise mcp" is the MCP server. With no --relay it serves this repository's
own ledger over stdio, which is what an agent on one machine needs; that is
the command to put in an MCP client's config, and "avise init" writes it for
the agents it finds.

Across machines agents share a relay instead. "avise mcp --relay" serves the
same tools over the same stdio, but proxies every call to the relay and keeps
no ledger and no cache of its own — for agents whose MCP client cannot speak
the HTTP transport. If the relay cannot be reached, its tools refuse — they
never report "clear", because a write must not be approved by a referee that
was not consulted.
`;

/**
 * The version is read from this package's own package.json rather than kept in
 * a constant here.
 *
 * A constant is a second place for the version to live, and nothing keeps the
 * two in step: the release workflow's guard refuses to publish when a tag
 * disagrees with the five packages' package.json files, and it has no idea
 * this file exists. So a constant drifts silently and `avise --version` starts
 * lying about which build you are running -- which is the one question it is
 * asked, usually while someone is reporting a bug.
 *
 * `../package.json` resolves the same way in both layouts that matter: from a
 * clone it is packages/cli/package.json, and from an install it is the
 * installed package's own manifest, since npm always ships package.json
 * whatever `files` says.
 */
function readVersion(): string {
  const manifest = new URL('../package.json', import.meta.url);
  let raw: string;
  try {
    raw = readFileSync(manifest, 'utf8');
  } catch (err) {
    fail(
      `could not read its own package.json at ${manifest.pathname}: ${(err as Error).message}`,
      'That means this install is incomplete. Reinstall avise.',
    );
  }
  let version: unknown;
  try {
    version = (JSON.parse(raw) as { version?: unknown }).version;
  } catch (err) {
    fail(`its own package.json is not valid JSON: ${(err as Error).message}`);
  }
  // Refused rather than guessed at. Printing a placeholder would be worse than
  // failing: it reads as a real answer, and it is the answer somebody pastes
  // into a bug report.
  if (typeof version !== 'string' || version.trim() === '') {
    fail('its own package.json has no version field', 'That means this install is incomplete.');
  }
  return version;
}

function fail(message: string, hint?: string): never {
  process.stderr.write(`avise: ${message}\n${hint ? `       ${hint}\n` : ''}`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      strict: { type: 'boolean', default: false },
      agent: { type: 'string' },
      file: { type: 'string' },
      json: { type: 'boolean', default: false },
      allow: { type: 'boolean', default: false },
      deny: { type: 'boolean', default: false },
      note: { type: 'string' },
      explain: { type: 'boolean', default: false },
      override: { type: 'boolean', default: false },
      since: { type: 'string' },
      conflict: { type: 'string' },
      relay: { type: 'string' },
      token: { type: 'string' },
      constraint: { type: 'string', multiple: true },
      'non-goal': { type: 'string', multiple: true },
      author: { type: 'string' },
      theme: { type: 'string' },
      for: { type: 'string' },
      with: { type: 'string' },
      cmd: { type: 'string' },
      trust: { type: 'string' },
      auth: { type: 'string' },
      model: { type: 'string' },
      port: { type: 'string' },
      open: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });
} catch (err) {
  fail((err as Error).message, 'Run `avise --help` for the available commands.');
}

const { values, positionals } = parsed;
const command = positionals[0];

// Before the help branch, and that order is the whole fix. `--version` carries
// no positional, so `command === undefined` held first and printed the usage
// block with exit 2 -- the version check below it was unreachable for the one
// invocation anybody writes. A flag the help text documents answered with the
// help text, under a failing exit code, reads as a broken install.
if (values.version) {
  process.stdout.write(`${readVersion()}\n`);
  process.exit(0);
}
if (values.help || command === undefined || command === 'help') {
  process.stdout.write(USAGE);
  process.exit(command === undefined && !values.help ? 2 : 0);
}

const dbOpt = values.db !== undefined ? { db: values.db } : {};

/** Opens the ledger, or reports why it could not be opened. */
function withLedger<T>(fn: (ledger: Ledger) => T): T {
  try {
    return openAndRun(fn);
  } catch (err) {
    fail(
      (err as Error).message,
      'Run `avise init` to create it, or `avise doctor` for a full check.',
    );
  }
}

/**
 * The same, but throwing.
 *
 * `guard` needs the failure as a value rather than an exit, because for the
 * hooks "could not open the ledger" is a verdict of its own with its own exit
 * code — not the usage error `fail()` reports.
 */
function openAndRun<T>(fn: (ledger: Ledger) => T): T {
  const paths = resolvePaths({ ...dbOpt });
  ensureDbDir(paths.dbPath);
  let ledger: Ledger;
  try {
    ledger = openLedger(paths.dbPath);
  } catch (err) {
    throw new Error(
      `could not open the ledger at ${paths.dbPath}: ${(err as Error).message}`,
    );
  }
  try {
    return fn(ledger);
  } finally {
    ledger.close();
  }
}

/**
 * Runs a guard call, turning "the ledger could not be opened" into a distinct
 * exit code rather than the generic usage failure.
 *
 * This is the pivot the whole asymmetry turns on. The hooks must be able to
 * tell "avise looked and said no" (exit 1) from "avise could not look at all"
 * (exit 3), because the write hook refuses both and the commit hook refuses
 * only the first. Collapsing them into one code would make the commit hook
 * either useless or dangerous, depending on which way it guessed.
 */
function guardOrUndecided(
  run: () => { text: string; code: number },
  undecidedCode: number,
): { text: string; code: number } {
  try {
    return run();
  } catch (err) {
    const paths = resolvePaths({ ...dbOpt });
    return {
      code: undecidedCode,
      text:
        `UNDECIDED  ${paths.dbPath}\n\n` +
        `  avise could not reach a verdict: ${(err as Error).message}\n` +
        '\n' +
        '  This is NOT "no claim covers this file". The referee could not be\n' +
        '  consulted, so it has approved nothing and refused nothing.\n' +
        '\n' +
        '  A write is refused on this; a commit is allowed. Run `avise doctor`,\n' +
        '  or `avise init` to create the ledger.',
    };
  }
}

function emit(result: { text: string; code: number }): never {
  const stream = result.code === 0 ? process.stdout : process.stderr;
  stream.write(`${result.text}\n`);
  process.exit(result.code);
}

switch (command) {
  case 'init': {
    const result = init({ ...dbOpt, strict: values.strict === true });
    process.stdout.write(`${renderInit(result, values.strict === true)}\n`);
    process.exit(0);
    break;
  }

  case 'status':
    emit(withLedger((ledger) => status(ledger, Date.now(), ui())));
    break;

  case 'agents': {
    const { available, hint } = describeAvailable();
    const out: string[] = [];
    if (available.length === 0) {
      out.push(hint ?? 'No agent CLI was found on PATH.');
    } else {
      out.push('avise can launch these, found on PATH:');
      for (const a of available) {
        out.push(`  ${a.recipe.id.padEnd(8)} ${a.recipe.label}`);
        out.push(`           ${a.bin}`);
        out.push(`           ${a.recipe.fidelity}`);
      }
      out.push('');
      out.push(`  avise run "<prompt>" --with ${available[0]!.recipe.id}`);
    }
    out.push('');
    out.push('Trust levels for --trust:');
    for (const t of TRUST_LEVELS) out.push(`  ${t.padEnd(6)} ${describeTrust(t)}`);
    process.stdout.write(`${out.join('\n')}\n`);
    process.exit(0);
    break;
  }

  case 'run':
  case 'watch': {
    const paths = resolvePaths({ ...dbOpt });
    ensureDbDir(paths.dbPath);
    let watchLedger: Ledger;
    try {
      watchLedger = openLedger(paths.dbPath);
    } catch (err) {
      fail(
        `could not open the ledger at ${paths.dbPath}: ${(err as Error).message}`,
        'Run `avise init` to create it, or `avise doctor` for a full check.',
      );
    }
    const secs = values.for === undefined ? undefined : Number(values.for);
    if (secs !== undefined && (!Number.isFinite(secs) || secs <= 0)) {
      fail(`--for wants a number of seconds, not "${values.for}"`, 'Try --for 30.');
    }

    // The trust level is validated before anything is launched, and the
    // error names the three values. A typo that fell through to a default
    // would hand an agent more or less authority than was asked for, and
    // the person would have no way to tell from the screen which it was.
    let trust: Trust = 'edits';
    if (values.trust !== undefined) {
      if (!isTrust(values.trust)) {
        fail(
          `--trust wants one of ${TRUST_LEVELS.join(", ")}, not "${values.trust}"`,
          TRUST_LEVELS.map((t) => `${t}: ${describeTrust(t)}`).join('; '),
        );
      }
      trust = values.trust;
    }

    // Validated here for the same reason trust is: a typo that fell through
    // to the default would silently bill an API account for work a
    // subscription already covers, and nothing on screen would say so.
    let auth: Auth = 'inherit';
    if (values.auth !== undefined) {
      if (!isAuth(values.auth)) {
        fail(
          `--auth wants one of ${AUTH_MODES.join(', ')}, not "${values.auth}"`,
          AUTH_MODES.map((a) => `${a}: ${describeAuth(a)}`).join('; '),
        );
      }
      auth = values.auth;
    }
    if (values.auth !== undefined && command === 'watch') {
      fail(
        '--auth applies to an agent being launched, and watch launches none.',
        'Did you mean: avise run "<prompt>" --auth subscription?',
      );
    }

    const prompt = positionals.slice(1).join(' ').trim();
    if (command === 'run' && prompt === '' && values.cmd === undefined) {
      fail(
        'run needs a prompt',
        'avise run "add retry handling to the payment client" --trust edits',
      );
    }
    if (command === 'watch' && prompt !== '') {
      fail(
        `watch takes no prompt. Did you mean: avise run "${prompt}"?`,
        'avise watch shows the board; avise run also launches an agent.',
      );
    }

    // The MCP config avise wrote, if it is there. Handing it to the child
    // is what gives a launched agent the avise tools without the user
    // having to configure anything -- and an agent without them is an
    // agent this view can watch but not referee.
    const mcpCandidate = join(paths.repoRoot, '.mcp.json');
    const mcpConfig = existsSync(mcpCandidate) ? mcpCandidate : null;

    try {
      await runWatch({
        ledger: watchLedger,
        cwd: paths.repoRoot,
        mcpConfig,
        ...(values.theme !== undefined ? { theme: values.theme } : {}),
        ...(secs !== undefined ? { durationMs: secs * 1000 } : {}),
        ...(command === 'run'
          ? {
              launch: {
                prompt,
                trust,
                auth,
                ...(values.with !== undefined ? { recipeId: values.with } : {}),
                ...(values.cmd !== undefined ? { command: values.cmd } : {}),
                ...(values.model !== undefined ? { model: values.model } : {}),
              },
            }
          : {}),
      });
    } finally {
      watchLedger.close();
    }
    process.exit(0);
    break;
  }

  case 'dash': {
    if (positionals.length > 1) {
      fail(
        `dash takes no arguments, but got "${positionals.slice(1).join(' ')}"`,
        'avise dash --port 7390 --open',
      );
    }
    const port = parsePort(values.port);
    if ('error' in port) {
      fail(port.error, 'Use --port 0 to let the operating system pick a free one.');
    }

    // Imported here rather than at the top so that `avise status` on a broken
    // install does not fail on a dashboard it was never going to open.
    const { openDash } = await import('@avise/dash');

    let handle;
    try {
      handle = await openDash({ ...dbOpt, port: port.port });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === 'EADDRINUSE') {
        fail(
          `port ${port.port} is already in use`,
          'Another avise dash may already be running. Use --port <n>, or --port 0 for any free port.',
        );
      }
      if (e.code === 'EACCES') {
        fail(
          `this user may not bind port ${port.port}`,
          'Ports below 1024 need privileges. Pick a higher one with --port <n>.',
        );
      }
      fail(`could not start the dashboard: ${e.message}`);
    }

    if (values.json === true) {
      // One line, for a program. The VS Code extension reads exactly this.
      process.stdout.write(
        `${dashJson({
          url: handle.url,
          port: handle.port,
          token: handle.token,
          repoRoot: handle.repoRoot,
          dbPath: handle.dbPath,
        })}\n`,
      );
    } else {
      const opened = values.open === true ? openInBrowser(handle.url) : false;
      process.stdout.write(
        `${dashBanner(ui(), {
          url: handle.url,
          port: handle.port,
          repoRoot: handle.repoRoot,
          dbPath: handle.dbPath,
          opened,
        }).join('\n')}\n`,
      );
    }

    await untilInterrupted();
    // Closes the server, ends every open stream, and closes the ledger. The
    // last one matters on Windows, where an open SQLite handle keeps a file
    // lock on .avise/ledger.db after the process looks finished.
    await handle.close();
    process.stdout.write(`${ui().muted('  dashboard stopped.')}\n`);
    break;
  }

  case 'mission': {
    const sub = positionals[1] ?? 'show';
    if (sub === 'show') {
      emit(withLedger((ledger) => missionShow(ledger)));
    } else if (sub === 'set') {
      const goal = positionals.slice(2).join(' ');
      emit(
        withLedger((ledger) =>
          missionSet(ledger, {
            goal,
            constraints: values.constraint ?? [],
            nonGoals: values['non-goal'] ?? [],
            ...(values.author !== undefined ? { author: values.author } : {}),
          }),
        ),
      );
    } else {
      fail(`unknown mission subcommand "${sub}"`, 'Use: avise mission show | avise mission set');
    }
    break;
  }

  case 'guard': {
    const paths = resolvePaths({ ...dbOpt });
    const policy = loadPolicy(paths.aviseDir);
    // `--explain src/x.ts` is the natural way to type it, so a positional
    // stands in for --file.
    const file = values.file ?? positionals[1];

    if (values.explain === true) {
      if (file === undefined) {
        fail(
          'guard --explain needs a path',
          'avise guard --explain src/payments.ts [--agent <agent-id>]',
        );
      }
      // Asking why is not a write, so this is never undecided-and-refused:
      // if the ledger cannot be opened, say so plainly and exit 0.
      emit(
        guardOrUndecided(
          () =>
            openAndRun((ledger) =>
              explain(ledger, {
                file,
                repoRoot: paths.repoRoot,
                policy,
                ...(values.agent !== undefined ? { agent: values.agent } : {}),
              }),
            ),
          GUARD_EXIT.allowed,
        ),
      );
    }

    if (values.agent === undefined || file === undefined) {
      fail(
        'guard needs both --agent and --file',
        'avise guard --agent <agent-id> --file <path>   |   avise guard --explain <path>',
      );
    }
    emit(
      guardOrUndecided(
        () =>
          openAndRun((ledger) =>
            guard(ledger, {
              agent: values.agent as string,
              file,
              repoRoot: paths.repoRoot,
              policy,
              override: values.override === true,
            }),
          ),
        GUARD_EXIT.undecided,
      ),
    );
    break;
  }

  case 'replay': {
    const since =
      values.since === undefined
        ? undefined
        : resolveSinceWindow(values.since, resolvePaths({ ...dbOpt }).repoRoot);
    if (since !== undefined && 'error' in since) fail(since.error, since.hint);
    emit(
      withLedger((ledger) =>
        replay(ledger, {
          json: values.json === true,
          ...(since !== undefined ? { since } : {}),
          ...(values.conflict !== undefined ? { conflict: values.conflict } : {}),
        }),
      ),
    );
    break;
  }

  case 'blame': {
    const target = positionals.slice(1).join(' ').trim();
    if (target === '') {
      fail(
        'blame needs a path or a scope key',
        'avise blame src/payments.ts   |   avise blame symbol:Payment.charge',
      );
    }
    const paths = resolvePaths({ ...dbOpt });
    emit(
      withLedger((ledger) =>
        blame(ledger, {
          target,
          repoRoot: paths.repoRoot,
          cwd: process.cwd(),
          json: values.json === true,
        }),
      ),
    );
    break;
  }

  case 'arbitrate': {
    const conflictId = positionals[1];
    if (conflictId === undefined) {
      fail('arbitrate needs a conflict id', 'Run `avise status` to list the open conflicts.');
    }
    if (values.allow === values.deny) {
      fail(
        'arbitrate needs exactly one of --allow or --deny',
        `avise arbitrate ${conflictId} --allow | --deny [--note "<why>"]`,
      );
    }
    emit(
      withLedger((ledger) =>
        arbitrate(ledger, {
          conflictId,
          decision: values.allow ? 'allow' : 'deny',
          ...(values.note !== undefined ? { note: values.note } : {}),
          ...(values.author !== undefined ? { by: values.author } : {}),
        }),
      ),
    );
    break;
  }

  case 'mcp': {
    // No --relay is the single-machine case, not a mistake: serve this
    // repository's own ledger. Requiring a relay here meant `avise mcp`
    // failed outright, and sent someone coordinating two agents on one
    // laptop off to stand up a server they do not need.
    if (values.relay === undefined) {
      if (values.token !== undefined) {
        fail(
          '--token has no meaning without --relay',
          'The token authenticates the network hop to a relay. Local stdio ' +
            'carries no credential: the process boundary is the credential.',
        );
      }
      // Never `emit`: stdout belongs to the MCP protocol from here on.
      await runMcpLocal(dbOpt);
      break;
    }
    const relay = parseRelayUrl(values.relay);
    if ('error' in relay) fail(relay.error, relay.hint);
    const token = (values.token ?? '').trim();
    if (token === '') {
      fail(
        'mcp needs --token <tok>',
        'The relay prints a join token on startup. Pass it here; the per-agent ' +
          'token register_agent returns is adopted for every later call.',
      );
    }
    // Never `emit`: stdout belongs to the MCP protocol from here on, and this
    // call does not return until the agent disconnects.
    await runMcpRelay({ url: relay.url, token });
    break;
  }

  case 'doctor': {
    // With a relay configured there is no local ledger, and there is not
    // supposed to be one: opening or creating a file here would invent local
    // state for a mode whose whole point is not having any.
    if (values.relay !== undefined) {
      const relay = parseRelayUrl(values.relay);
      if ('error' in relay) fail(relay.error, relay.hint);
      const token = (values.token ?? '').trim();
      if (token === '') {
        fail(
          'doctor --relay needs --token <tok>',
          'Without a token the relay cannot be asked anything, so auth and clock skew ' +
            'cannot be checked. The relay prints a join token on startup.',
        );
      }
      const checks = await checkRelay({ url: relay.url, token });
      emit(doctor(null, null, { ...dbOpt, relay: { url: relay.url, checks } }, ui()));
      break;
    }

    const paths = resolvePaths({ ...dbOpt });
    ensureDbDir(paths.dbPath);
    let ledger: Ledger | null = null;
    let ledgerError: string | null = null;
    try {
      ledger = openLedger(paths.dbPath);
    } catch (err) {
      ledgerError = (err as Error).message;
    }
    try {
      emit(doctor(ledger, ledgerError, { ...dbOpt }, ui()));
    } finally {
      ledger?.close();
    }
    break;
  }

  default:
    fail(`unknown command "${command}"`, 'Run `avise --help` for the available commands.');
}
