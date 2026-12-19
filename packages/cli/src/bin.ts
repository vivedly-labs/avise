#!/usr/bin/env node
import { GUARD_EXIT } from '@avise/core';
import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, loadPolicy, resolvePaths } from '@avise/server';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { arbitrate, doctor, missionSet, missionShow, status, who } from './commands.js';
import { explain, guard } from './guard.js';
import { init, renderInit } from './init.js';
import { blame, replay, resolveSinceWindow } from './replay.js';
import { parseRelayUrl, runMcpLocal, runMcpRelay } from './mcp.js';
import { ui } from './ui/index.js';
import { loadScene, SCENE_EXT } from './scene.js';
import { checkRelay } from './relay-doctor.js';
import { teamCode, teamJoin, teamLeave, teamServe, teamStatus } from './teamcmd.js';
import { loadTeam, teamPath } from './team.js';
import { runWatch } from './watch.js';
import { describeAvailable } from './agents/fleet.js';
import { BUILT_IN_AGENT_ROLES } from './agents/catalog.js';
import { BUILT_IN_SKILLS } from './agents/skills.js';
import {
  AUTH_MODES,
  describeAuth,
  describeTrust,
  isAuth,
  isTrust,
  recipeById,
  TRUST_LEVELS,
  type Auth,
  type Trust,
} from './agents/recipes.js';
import {
  describeProfile,
  findProfile,
  loadProfiles,
  profilesPath,
  saveProfiles,
} from './agents/profiles.js';
import { setups } from './setups.js';
import { dashBanner, dashJson, openInBrowser, parsePort, untilInterrupted } from './dash.js';
import { join, relative } from 'node:path';

const USAGE = `avise — coordination for parallel AI coding agents

Usage:
  avise init [--strict] [--db <path>]        detect agents, wire up MCP, write AVISE.md
  avise status                               agents, held scopes, open conflicts
  avise watch [--theme <name>] [--for <s>]   the same, live and redrawing
  avise dash [--port <n>] [--open]           the same in a browser, on loopback
  avise run "<prompt>" [--with <agent>]      launch an agent here, and watch it
  avise open <file.psf>                      reopen a saved project, agents and all
  avise agents                               agent CLIs on PATH, and your saved setups
  avise skills                               list built-in skills and trust requirements
  avise setups [list]                        list, inspect, rename or remove saved setups
  avise mission show                         print the current mission
  avise mission set <goal> [--constraint X] [--non-goal Y]
  avise guard --agent <id> --file <path>     exit 0 if a held claim covers the file
  avise guard --explain <path> [--agent <id>]  why a write there would be refused
  avise replay [--json]                      what happened, in order, with durations
  avise replay --since <ref>                 scoped to a git ref, or a <a>..<b> range
  avise replay --conflict <id>               one conflict, end to end
  avise blame <path> [--json]                who claimed this scope, under which intent

  avise who <path|kind:key> [--json]         who holds this file or scope right now
  avise arbitrate <conflict-id> --allow | --deny [--note <text>]
  avise doctor [--relay <url> --token <tok>] check the install, and say how to fix it
  avise team serve [--port <n>] [--host <a>] host a team, and print a join code
  avise team join <code>                     join a team somebody is hosting
  avise team status                          the team this machine is in
  avise team code                            print the join code again (host only)
  avise team leave                           forget the team this machine joined
  avise mcp [--db <path>]                    serve MCP over stdio, local ledger
  avise mcp --relay <url> --token <tok>      the same, proxied to a relay

Options:
  --theme <name> aurora, midnight, ember, daylight or clarity. Also $AVISE_THEME.
  --for <secs>  close "avise watch" after this long. For demos and CI.
  --port <n>    the port "avise dash" listens on. Default 7390; 0 picks a free
                one. It binds 127.0.0.1 and refuses any other host.
  --open        have "avise dash" open your browser too.
  --json        have "avise dash" print one line of JSON instead of a banner,
                for a program that starts it. Includes the token. On
                "avise agents" it prints the installed agents, their model
                hints and your saved setups, for another tool to read. On
                "avise who" it prints the holders, times in epoch milliseconds.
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
  --project-name <name>  label this watch tab and its project state.
  --project-page          open directly into the new-project brief screen.
  --scene <file.psf>      reopen a project saved from the live view with ctrl+s.
  --save-as <n> remember this launch as a reusable setup called <n>: the agent,
                the model, the trust level and the credential, but never the
                prompt. "avise agents" lists them; --as launches one.
  --as <name>   launch one of the setups saved in .avise/agents.json, which the
                live view's launcher writes when you name one. It supplies the
                agent, model, trust and credential; the prompt is still yours.
                Anything you also pass explicitly wins over the setup.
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
      as: { type: 'string' },
      'save-as': { type: 'string' },
      trust: { type: 'string' },
      auth: { type: 'string' },
      model: { type: 'string' },
      'project-name': { type: 'string' },
      'project-page': { type: 'boolean', default: false },
      scene: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      http: { type: 'boolean', default: false },
      'public-url': { type: 'string' },
      'join-token': { type: 'string' },
      name: { type: 'string' },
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
    const savedForAgents = loadProfiles(
      profilesPath(join(resolvePaths({ ...dbOpt }).repoRoot, '.avise')),
    );

    // One machine-readable listing, so another surface -- the VS Code
    // extension's launch picker -- can ask the same five questions without
    // growing its own copy of the recipe table and its own parser for
    // agents.json. A second parser for one file is a second answer waiting
    // to disagree with the first.
    if (values.json === true) {
      process.stdout.write(
        `${JSON.stringify(
          {
            builtInRoles: BUILT_IN_AGENT_ROLES.map((role) => ({
              id: role.id,
              label: role.label,
              kind: role.kind,
              description: role.description,
              skills: role.skills,
              spawn: role.spawn,
              defaultTrust: role.defaultTrust,
              canWrite: role.canWrite,
            })),
            installed: available.map((a) => ({
              id: a.recipe.id,
              label: a.recipe.label,
              bin: a.bin,
              fidelity: a.recipe.fidelity,
              modelHints: a.recipe.modelHints,
              canUseSubscription: a.recipe.subscriptionLogin !== null,
            })),
            saved: savedForAgents.map((profile) => ({
              name: profile.name,
              detail: describeProfile(profile, (id) => recipeById(id)?.label ?? null),
              note: profile.note,
              trust: profile.trust,
              uses: profile.uses,
            })),
            trust: TRUST_LEVELS.map((t) => ({ id: t, describe: describeTrust(t) })),
            auth: AUTH_MODES.map((a) => ({ id: a, describe: describeAuth(a) })),
          },
          null,
          2,
        )}\n`,
      );
      process.exit(0);
    }

    const out: string[] = [];
    out.push('avise built-in agent roles:');
    for (const role of BUILT_IN_AGENT_ROLES) {
      const mode = role.spawn === 'user' ? 'add from menu' : `auto · ${role.spawn}`;
      out.push(`  ${role.id.padEnd(20)} ${role.label} · ${mode}`);
      out.push(`                       ${role.description}`);
    }
    out.push('');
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

    // The setups come second, because they are a shortcut for the thing
    // above and meaningless without it.
    const saved = savedForAgents;
    if (saved.length > 0) {
      out.push('');
      out.push('Setups you have saved here:');
      for (const profile of saved) {
        out.push(`  ${profile.name}`);
        out.push(`    ${describeProfile(profile, (id) => recipeById(id)?.label ?? null)}`);
        if (profile.note !== null) out.push(`    "${profile.note}"`);
      }
      out.push('');
      out.push(`  avise run "<prompt>" --as "${saved[0]!.name}"`);
    }
    out.push('');
    out.push('Trust levels for --trust:');
    for (const t of TRUST_LEVELS) out.push(`  ${t.padEnd(6)} ${describeTrust(t)}`);
    process.stdout.write(`${out.join('\n')}\n`);
    process.exit(0);
    break;
  }

  case 'skills': {
    if (values.json === true) {
      process.stdout.write(`${JSON.stringify(BUILT_IN_SKILLS, null, 2)}\n`);
      process.exit(0);
    }
    const out = ['avise built-in skills:'];
    for (const skill of BUILT_IN_SKILLS) {
      out.push(`  ${skill.id.padEnd(24)} ${skill.label} · requires ${skill.requiredTrust}`);
      out.push(`                           ${skill.description}`);
    }
    process.stdout.write(`${out.join('\n')}\n`);
    process.exit(0);
    break;
  }

  case 'setups': {
    const paths = resolvePaths({ ...dbOpt });
    const result = setups(positionals.slice(1), {
      repoRoot: paths.repoRoot,
      json: values.json === true,
      now: Date.now(),
    }, ui());
    if (result.next !== undefined) {
      const path = profilesPath(join(paths.repoRoot, '.avise'));
      const saveError = saveProfiles(path, result.next);
      if (saveError !== null) emit({ code: 1, text: `ERROR  ${saveError}` });
    }
    emit(result);
    break;
  }

  case 'open':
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

    // `avise open <file>` and `avise watch --scene <file>` are the same
    // thing, because `open` is the word people reach for and `--scene` is
    // the one that composes with the other watch flags. One resolves to the
    // other here rather than growing a second path through the view.
    const scenePath =
      command === 'open' ? positionals[1] : (values.scene as string | undefined);
    if (command === 'open' && scenePath === undefined) {
      fail(
        'open needs the scene file to reopen',
        `Try: avise open ./.avise/scenes/my-project${SCENE_EXT}  (a scene is written from the live view with ctrl+s)`,
      );
    }
    if (scenePath !== undefined) {
      // Checked here rather than inside the view, where the message would
      // flash past a full-screen redraw. A mistyped path is the common
      // failure and it deserves the shell's full attention.
      const check = loadScene(scenePath);
      if (!check.ok) fail(check.error, 'A scene file is written from the live view with ctrl+s.');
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

    // A saved setup, if one was named. Resolved before the flags are read
    // so an explicit flag can override it: "the setup, but with sonnet" is
    // the normal way a saved thing gets used, and a setup that could not be
    // overridden would be a worse version of typing the flags out.
    const savedPath = profilesPath(join(paths.repoRoot, '.avise'));
    let fromSetup = null;
    if (values['save-as'] !== undefined) {
      if (command === 'watch') {
        fail(
          '--save-as remembers an agent being launched, and watch launches none.',
          'Did you mean: avise run "<prompt>" --save-as "<name>"?',
        );
      }
      if (values['save-as'].trim() === '') {
        fail('--save-as needs a name', 'avise run "..." --save-as "backend refactorer"');
      }
    }
    if (values.as !== undefined) {
      if (command === 'watch') {
        fail(
          '--as names an agent setup to launch, and watch launches none.',
          'Did you mean: avise run "<prompt>" --as "<name>"?',
        );
      }
      const all = loadProfiles(savedPath);
      fromSetup = findProfile(all, values.as);
      if (fromSetup === null) {
        fail(
          all.length === 0
            ? `no agent setups are saved in ${savedPath}`
            : `no saved setup called "${values.as}"`,
          all.length === 0
            ? 'Save one by naming it in the launcher: avise watch, then n.'
            : `Saved here: ${all.map((x) => x.name).join(', ')}`,
        );
      }
      // The setup only fills in what was not asked for explicitly.
      if (values.trust === undefined) trust = fromSetup.trust;
      if (values.auth === undefined) auth = fromSetup.auth;
    }

    // `open`'s positional is the scene file, already consumed above, so it
    // is not a prompt. Without this, `avise open x.psf` would read the path
    // as something to say to an agent.
    const prompt = command === 'open' ? '' : positionals.slice(1).join(' ').trim();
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

    // Generate a private, absolute config for this installation. It is
    // deliberately kept under .avise rather than trusting a hand-edited
    // project .mcp.json: the latter may point at an old package, a different
    // machine, or a path mangled by a shell/editor encoding conversion.
    const mcpConfig = ensureLocalMcpConfig(paths);

    try {
      await runWatch({
        ledger: watchLedger,
        cwd: paths.repoRoot,
        mcpConfig,
        ...(paths.dbPath === ':memory:' ? {} : { projectRosterPath: `${paths.dbPath}.agents.json` }),
        ...(values.theme !== undefined ? { theme: values.theme } : {}),
        ...(values['project-name'] !== undefined ? { projectName: values['project-name'] } : {}),
        ...(values['project-page'] === true ? { projectPage: true } : {}),
        ...(scenePath !== undefined ? { scenePath } : {}),
        ...(secs !== undefined ? { durationMs: secs * 1000 } : {}),
        ...(command === 'run'
          ? {
              launch: {
                prompt,
                trust,
                auth,
                ...(values.with !== undefined
                  ? { recipeId: values.with }
                  : fromSetup?.recipeId != null
                    ? { recipeId: fromSetup.recipeId }
                    : {}),
                ...(values.cmd !== undefined
                  ? { command: values.cmd }
                  : fromSetup?.command != null
                    ? { command: fromSetup.command }
                    : {}),
                ...(values.model !== undefined
                  ? { model: values.model }
                  : fromSetup?.model != null
                    ? { model: fromSetup.model }
                    : {}),
                ...(values['save-as'] !== undefined
                  ? { saveAs: values['save-as'] }
                  : {}),
                ...(fromSetup !== null ? { fromSetupId: fromSetup.id } : {}),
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

  case 'who': {
    const target = positionals[1];
    if (target === undefined || target.trim() === '' || positionals.length > 2) {
      fail('who takes one path or kind:key', 'avise who src/payments/index.ts');
    }
    const paths = resolvePaths({ ...dbOpt });
    emit(
      withLedger((ledger) =>
        who(ledger, {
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
      // A machine that has joined a team coordinates through it. Requiring
      // --relay here as well would mean every agent config on every machine
      // carried the relay address and its token, which is the hand-passing
      // "avise team join" exists to end -- and the first time one of them was
      // missed, that agent would coordinate with nobody and be told its scopes
      // were free.
      const joined = loadTeam(teamPath(resolvePaths({ ...dbOpt }).aviseDir));
      if (joined !== null) {
        await runMcpRelay({ url: joined.url, token: joined.token });
        break;
      }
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

  case 'team': {
    const sub = positionals[1] ?? 'status';
    switch (sub) {
      case 'serve': {
        const port = values.port === undefined ? 7391 : Number(values.port);
        if (!Number.isInteger(port) || port <= 0 || port > 65535) {
          fail(`invalid --port "${values.port}"`, 'Give a port between 1 and 65535.');
        }
        // Never returns: it holds the socket until interrupted.
        await teamServe({
          port,
          ...(values.host !== undefined ? { host: values.host } : {}),
          ...(values.db !== undefined ? { db: values.db } : {}),
          ...(values.name !== undefined ? { name: values.name } : {}),
          ...(values['join-token'] !== undefined ? { joinToken: values['join-token'] } : {}),
          ...(values['public-url'] !== undefined ? { publicUrl: values['public-url'] } : {}),
        });
        break;
      }
      case 'join': {
        const code = positionals[2];
        if (code === undefined || code.trim() === '') {
          fail(
            'avise team join needs the code',
            'Paste the code the host printed, which starts with "avise1_".',
          );
        }
        emit(await teamJoin(code, dbOpt));
        break;
      }
      case 'status':
        emit(await teamStatus(dbOpt));
        break;
      case 'code':
        emit(teamCode(dbOpt));
        break;
      case 'leave':
        emit(teamLeave(dbOpt));
        break;
      default:
        fail(
          `unknown "avise team" subcommand "${sub}"`,
          'It takes: serve, join, status, code, leave.',
        );
    }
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

function ensureLocalMcpConfig(paths: ReturnType<typeof resolvePaths>): string {
  ensureDbDir(paths.dbPath);
  const configPath = join(paths.aviseDir, 'mcp.json');
  const dbArgument = relative(paths.repoRoot, paths.dbPath) || paths.dbPath;
  const config = {
    mcpServers: {
      avise: {
        // Invoke Node directly instead of an npm .cmd shim. MCP clients use
        // CreateProcess-style spawning, where a .cmd file is not executable.
        // The installed package's argv[1] is under npm's global directory;
        // the ledger remains relative so non-ASCII repository paths are safe.
        command: process.execPath,
        args: [process.argv[1] ?? 'avise', 'mcp', '--db', dbArgument],
      },
    },
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return configPath;
}
