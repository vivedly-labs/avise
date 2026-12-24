/**
 * How to launch each agent, and what to trust it with.
 *
 * A recipe is data, not code that runs a process: it says which binary, which
 * argv, which environment and which adapter parses the result. `fleet.ts`
 * does the spawning. That split is what makes "does avise build the right
 * command line for Codex on Windows" a question you can answer with a unit
 * test instead of by launching Codex on Windows.
 *
 * Two rules hold across every recipe, and both are load-bearing:
 *
 *  1. **The prompt travels over stdin, never in argv.** It is attacker-shaped
 *     text — it comes from a human typing, from a file, or from another
 *     agent — and on Windows a `.cmd` shim has to be launched through
 *     `cmd.exe`, whose metacharacters (`&`, `|`, `^`, `%`) would turn a
 *     prompt containing an ampersand into a second command. Over stdin there
 *     is no quoting to get wrong. It also sidesteps the ~32 KiB command-line
 *     limit, which a real prompt with a pasted stack trace reaches easily.
 *  2. **Every other argument is a fixed flag or a validated token.** Session
 *     ids are UUIDs we generated; models and permission modes are matched
 *     against a character class before they are used. Nothing user-shaped
 *     reaches a shell.
 */

import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import { claudeAdapter, codexAdapter, plainAdapter, type Adapter } from './protocol.js';

/**
 * What an agent is allowed to do without asking.
 *
 * This is the only genuinely dangerous setting in the fleet, so it is a named
 * scale with a conservative default rather than a boolean that someone sets
 * to `true` once and forgets. It is also drawn in the fleet pane on every
 * frame: "which of these processes can run commands on my machine" is not a
 * question anybody should have to remember the answer to.
 */
export type Trust = 'read' | 'edits' | 'all';

export const TRUST_LEVELS: readonly Trust[] = Object.freeze(['read', 'edits', 'all']);

export function isTrust(v: string): v is Trust {
  return (TRUST_LEVELS as readonly string[]).includes(v);
}

export function describeTrust(t: Trust): string {
  switch (t) {
    case 'read':
      return 'reads and plans only; refuses to write or run anything';
    case 'edits':
      return 'may edit files; refuses to run shell commands';
    case 'all':
      return 'may edit files AND run shell commands without asking';
  }
}

/**
 * Which credential a launched agent should authenticate with.
 *
 * This exists because of a precedence rule nobody expects. Every agent CLI
 * here can be logged in two ways — an interactive subscription login, or an
 * API key in the environment — and when both are present the environment
 * wins. Claude Code is explicit about it: with `-p`, which is how avise runs
 * it, "this key is used instead of your Claude Pro, Max, Ultra, Team, or
 * Enterprise subscription even if you are logged in", with no prompt.
 *
 * So a stale `ANTHROPIC_API_KEY` left in a shell profile from some other
 * project does not fail loudly. It silently bills the developer's API account
 * for work their subscription already covers, and if the key is expired or
 * belongs to a disabled org, every agent avise launches dies on "Invalid API
 * key" while `claude` in the same terminal works fine. That gap — works by
 * hand, fails under avise — is the thing this setting closes.
 *
 * `inherit` is the default because avise does not get to quietly move
 * somebody's billing or break a deliberate API-key setup. But inheriting
 * silently is just as bad, so `authWarning` exists to say so.
 */
export type Auth = 'inherit' | 'subscription';

export const AUTH_MODES: readonly Auth[] = Object.freeze(['inherit', 'subscription']);

export function isAuth(v: string): v is Auth {
  return (AUTH_MODES as readonly string[]).includes(v);
}

export function describeAuth(a: Auth): string {
  switch (a) {
    case 'inherit':
      return 'use whatever credential the environment already selects';
    case 'subscription':
      return "ignore API keys in the environment and use the agent's own login";
  }
}

/**
 * How to make one agent CLI prefer its own login.
 *
 * `overrides` is ordered by the vendor's documented precedence, highest
 * first, because that order is the only reason the list is longer than one
 * entry: unsetting `ANTHROPIC_API_KEY` alone is not enough when
 * `ANTHROPIC_AUTH_TOKEN` or a cloud-provider switch outranks it, and a
 * half-done job here looks exactly like a bug in the agent.
 *
 * `preserve` is the part that is easy to get wrong in the other direction.
 * `CLAUDE_CODE_OAUTH_TOKEN` reads like a thing to strip and is the opposite:
 * it is a subscription credential, produced by `claude setup-token` for
 * exactly this non-interactive case. Stripping it would break the one setup
 * that already does what this flag is for.
 */
export interface SubscriptionLogin {
  /** Vars that outrank the agent's own login. Unset in `subscription` mode. */
  readonly overrides: readonly string[];
  /** Vars that ARE a subscription credential. Never unset. */
  readonly preserve: readonly string[];
  /** How a human logs this agent in, for when avise has to explain itself. */
  readonly loginHint: string;
  /**
   * A credential source avise cannot reach from the environment.
   *
   * Claude Code's `apiKeyHelper` is a settings-file script, so no amount of
   * env manipulation disables it. Saying so is better than claiming a
   * guarantee this flag cannot make.
   */
  readonly blindSpot: string | null;
}

export interface LaunchPlan {
  /** The executable to spawn. Already resolved to an absolute path. */
  readonly bin: string;
  readonly argv: readonly string[];
  /** Overlaid on `process.env`; a null value unsets. */
  readonly env: Readonly<Record<string, string | null>>;
  /** The prompt, delivered on stdin and closed. */
  readonly stdin: string;
  readonly adapter: Adapter;
}

export interface TurnRequest {
  readonly prompt: string;
  /** The session this turn belongs to. First turn included: we choose it. */
  readonly sessionId: string;
  /** False for the first turn of a session, true for every turn after. */
  readonly resume: boolean;
  readonly trust: Trust;
  /** Which credential the agent should authenticate with. */
  readonly auth: Auth;
  readonly model: string | null;
  readonly cwd: string;
  /** Put in the child's environment so the agent can name itself to avise. */
  readonly agentName: string;
  /** The MCP config file to hand the agent, if avise wrote one. */
  readonly mcpConfig: string | null;
  /**
   * The ledger avise is watching, for recipes that cannot read `mcpConfig`.
   *
   * Codex does not consume Claude's `.mcp.json`, so its server has to be
   * described on the command line — and it was described with the literal
   * `.avise/ledger.db`, whatever `--db` said. A run pointed at a shared
   * ledger therefore launched agents that registered into a private one and
   * coordinated with nobody, while every individual process reported success.
   * Optional so that a caller with nothing to say falls back to the same
   * default as before.
   */
  readonly ledgerDb?: string | null;
}

export interface Recipe {
  readonly id: string;
  readonly label: string;
  /** Binary names to look for on PATH, in order of preference. */
  readonly bins: readonly string[];
  /** Whether a second turn continues the first, or starts cold. */
  readonly resumable: boolean;
  /**
   * Whether this agent announces the end of a turn.
   *
   * It decides what a clean exit means, and getting it wrong is worse in both
   * directions. A structured agent that exits 0 without a result event did
   * *not* finish — it was killed, or printed its usage text, or died on a
   * config error — and calling that "done" misreports the one word a
   * supervisor acts on without looking closer. But an unstructured command
   * has no result event to wait for, so for it the exit *is* the boundary,
   * and demanding one would report every successful run as a failure.
   */
  readonly reportsTurns: boolean;
  /** One line on what avise will and will not get from it. */
  readonly fidelity: string;
  /**
   * Model names worth suggesting, shown as a hint under the launcher's
   * model field.
   *
   * A hint, deliberately, and never a menu of the only allowed values.
   * Model names are the fastest-moving string any agent CLI takes: a list
   * baked in here is wrong within a release, and a picker built from a
   * stale list is worse than a text field, because it hides the name the
   * user actually wanted. So these are stable *aliases* where the vendor
   * publishes them and an empty list where it does not -- and an empty list
   * means "type the name", which is an honest thing for a field to say.
   */
  readonly modelHints: readonly string[];
  /**
   * How to make this agent prefer its own login, or null if avise does not
   * know. Null means `--auth subscription` is refused for this agent rather
   * than silently doing nothing, which is the only honest option: a flag that
   * claims to change the credential and does not is worse than no flag.
   */
  readonly subscriptionLogin: SubscriptionLogin | null;
  plan(bin: string, req: TurnRequest): LaunchPlan;
}

/**
 * The env overlay that forces a recipe's own login.
 *
 * Returns the override vars mapped to null — `session.ts` deletes those keys
 * rather than passing the string "null", which is the whole reason
 * `LaunchPlan.env` admits null at all.
 *
 * In `inherit` mode this is empty, so the plain-text path and every existing
 * launch are byte-identical to before this flag existed.
 */
export function authOverlay(
  login: SubscriptionLogin | null,
  auth: Auth,
): Readonly<Record<string, null>> {
  if (auth !== 'subscription' || login === null) return {};
  const out: Record<string, null> = {};
  for (const key of login.overrides) out[key] = null;
  return out;
}

/**
 * Which credential-overriding vars are actually set right now.
 *
 * Diagnostics only, and deliberately reporting names rather than values: the
 * point is to tell a developer *which* variable is quietly outranking their
 * subscription, and an API key must never reach a log or a terminal.
 */
export function overridingAuthVars(
  recipe: Recipe,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const login = recipe.subscriptionLogin;
  if (login === null) return [];
  return login.overrides.filter((k) => {
    const v = env[k];
    return v !== undefined && v !== '';
  });
}

/**
 * The warning shown when an agent is about to ignore the developer's login.
 *
 * Null when there is nothing to say, so the caller prints nothing rather than
 * an empty reassurance on every launch.
 */
export function authWarning(
  recipe: Recipe,
  auth: Auth,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (auth === 'subscription') return null;
  const set = overridingAuthVars(recipe, env);
  if (set.length === 0) return null;
  const names = set.join(', ');
  const plural = set.length === 1 ? 'is' : 'are';
  return (
    `${names} ${plural} set, so ${recipe.label} will use ${set.length === 1 ? 'it' : 'them'} ` +
    `instead of your subscription login — and will bill it. ` +
    `Pass --auth subscription to ignore ${set.length === 1 ? 'it' : 'them'} for this run.`
  );
}

/**
 * Claude Code's documented authentication precedence, highest first.
 *
 * Taken from the vendor's own ordering rather than inferred, because the
 * order is load-bearing: `ANTHROPIC_AUTH_TOKEN` outranks `ANTHROPIC_API_KEY`,
 * and the cloud-provider switches outrank both, so unsetting only the obvious
 * one leaves the subscription still ignored.
 */
const CLAUDE_SUBSCRIPTION_LOGIN: SubscriptionLogin = Object.freeze({
  overrides: Object.freeze([
    // Rank 1: a provider switch reroutes auth entirely.
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    // Rank 2 and 3.
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
    // Rank 6: a named profile or a federation pair also outranks /login.
    'ANTHROPIC_PROFILE',
    'ANTHROPIC_FEDERATION_RULE_ID',
    'ANTHROPIC_ORGANIZATION_ID',
  ]),
  // Rank 5, and a subscription credential rather than a key: this is what
  // `claude setup-token` mints for non-interactive use, so it is the correct
  // way to do what this flag does, and stripping it would break it.
  preserve: Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN']),
  loginHint: 'run `claude /login`, or `claude setup-token` for a headless credential',
  blindSpot:
    'the apiKeyHelper setting is a script in Claude Code’s own settings file, ' +
    'not an environment variable, so avise cannot disable it from here',
});

const CODEX_SUBSCRIPTION_LOGIN: SubscriptionLogin = Object.freeze({
  overrides: Object.freeze(['OPENAI_API_KEY']),
  preserve: Object.freeze([]),
  loginHint: 'run `codex login`',
  blindSpot: null,
});

/** Characters allowed in a value that will be passed as a bare argument. */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

/**
 * A token safe to place in argv, or null.
 *
 * Refusing is the whole point: a model name with a space or a semicolon in it
 * is either a typo or an attempt, and in both cases dropping the flag and
 * running with the agent's own default is better than quoting it and hoping.
 */
export function safeToken(value: string | null): string | null {
  if (value === null) return null;
  const t = value.trim();
  return t !== '' && SAFE_TOKEN.test(t) ? t : null;
}

/**
 * Claude Code's permission mode per trust level.
 *
 * `read` is **not** plan mode, which is the obvious choice and the wrong one.
 * Plan mode bars every state-changing tool call — and avise's own tools
 * change state, because declaring an intent writes to the ledger. A read-trust
 * agent under plan mode therefore cannot register with the referee at all; it
 * runs, does its reading, and stays invisible to avise, which is the one
 * outcome worse than not running it. (Found by running it: the agent politely
 * explained that plan mode barred `register_agent` and wrote a plan file
 * instead.)
 *
 * `default` is the right mode: reads are allowed, anything that touches the
 * repository needs an approval nobody can give, and the avise tools come
 * through on the explicit allowlist below.
 */
const CLAUDE_PERMISSION: Record<Trust, string> = {
  read: 'default',
  edits: 'acceptEdits',
  all: 'bypassPermissions',
};

/**
 * Tools refused outright, per trust level.
 *
 * Belt and braces, and the braces are the point. Without this, `read` is
 * enforced only by the absence of anybody to approve a write — which is true
 * today and is a property of the harness, not of avise. A level that means
 * "cannot write" should refuse writes because it was told to, so that the
 * roster saying `read` is a guarantee rather than an inference about
 * headless mode.
 */
const CLAUDE_DISALLOWED: Record<Trust, readonly string[]> = {
  read: ['Write', 'Edit', 'NotebookEdit', 'Bash', 'PowerShell'],
  edits: ['Bash', 'PowerShell'],
  all: [],
};

/** The argv Claude Code gets for a trust level. Used by its plan, and shown by a dry run. */
function claudeTrustArgs(trust: Trust): string[] {
  const out = ['--permission-mode', CLAUDE_PERMISSION[trust]];
  const refused = CLAUDE_DISALLOWED[trust];
  // One comma-joined token, not several arguments: the flag is variadic, so
  // separate tokens would work until the day one of them follows a flag
  // that also takes a list.
  if (refused.length > 0) out.push('--disallowedTools', refused.join(','));
  return out;
}

export const CLAUDE_RECIPE: Recipe = {
  id: 'claude',
  label: 'Claude Code',
  bins: ['claude'],
  resumable: true,
  reportsTurns: true,
  fidelity: 'full: tool calls, costs and turn boundaries',
  // Aliases rather than dated ids: an alias keeps meaning the newest model
  // of its tier, and a pinned id stops existing.
  modelHints: Object.freeze(['opus', 'sonnet', 'haiku']),
  subscriptionLogin: CLAUDE_SUBSCRIPTION_LOGIN,
  plan(bin, req) {
    const argv: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];
    // `--verbose` is not optional: without it `stream-json` emits only the
    // final result, and a pane that shows nothing until the agent finishes is
    // the exact failure this view exists to prevent.
    if (req.resume) argv.push('--resume', req.sessionId);
    else argv.push('--session-id', req.sessionId);
    argv.push(...claudeTrustArgs(req.trust));
    const model = safeToken(req.model);
    if (model !== null) argv.push('--model', model);
    if (req.mcpConfig !== null) {
      argv.push('--mcp-config', req.mcpConfig);
      // And avise's own tools are allowed, at every trust level.
      //
      // Not a convenience. In headless mode nobody can answer a permission
      // prompt, so a tool that needs one is refused — and that includes MCP
      // tools under `plan` and `acceptEdits`. Without this line a launched
      // agent cannot call `register_agent`, so it never appears in the
      // ledger, avise cannot correlate it to the process it started, and
      // every feature built on that correlation — the roster, the pets, the
      // reaping — silently has nothing to work with. The symptom is an agent
      // that works fine and is invisible to the referee, which is the worst
      // of both worlds.
      //
      // Safe to allow unconditionally because of what these tools do: they
      // read and write avise's own ledger. None of them touches the
      // repository, runs a command or reaches the network. Declaring an
      // intent is the thing `--trust read` exists to permit.
      argv.push('--allowedTools', 'mcp__avise');
    }
    return {
      bin,
      argv,
      env: {
        AVISE_AGENT_NAME: req.agentName,
        AVISE_MANAGED: '1',
        // Agents paint their own progress animations when they think a human
        // is watching. Nobody is: avise reads this stream.
        CI: '1',
        TERM: 'dumb',
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        ...authOverlay(CLAUDE_SUBSCRIPTION_LOGIN, req.auth),
      },
      stdin: req.prompt,
      adapter: claudeAdapter,
    };
  },
};

const CODEX_SANDBOX: Record<Trust, string> = {
  read: 'read-only',
  edits: 'workspace-write',
  all: 'danger-full-access',
};

/**
 * The argv Codex gets for a trust level. Used by its plan, and shown by a dry run.
 *
 * These are Codex top-level options. Codex also rejects --approve-for-me
 * together with --sandbox, so the trust modes are deliberately mutually
 * exclusive here:
 *   read  -> read-only sandbox
 *   edits -> automatic review (which owns workspace-write)
 *   all   -> explicit dangerous bypass
 */
function codexTrustArgs(trust: Trust): string[] {
  if (trust === 'read') return ['--sandbox', CODEX_SANDBOX.read];
  if (trust === 'edits') return ['--approve-for-me'];
  return ['--dangerously-bypass-approvals-and-sandbox'];
}

export const CODEX_RECIPE: Recipe = {
  id: 'codex',
  label: 'Codex',
  bins: ['codex'],
  reportsTurns: true,
  // Codex resumes by thread id, which it allocates rather than accepting, so
  // the first turn has to report one back before a second can continue it.
  resumable: true,
  fidelity: 'good: shell commands, patches and turn boundaries',
  // Empty on purpose: Codex names its models with dated ids rather than
  // tier aliases, so anything written here would be a guess with a shelf
  // life shorter than a release.
  modelHints: Object.freeze([]),
  subscriptionLogin: CODEX_SUBSCRIPTION_LOGIN,
  plan(bin, req) {
    // The trust options are Codex top-level options. They must precede `exec`:
    // the `exec resume` subcommand does not accept them after the thread id.
    const argv: string[] = codexTrustArgs(req.trust);
    if (req.mcpConfig !== null) {
      // Codex does not consume Claude's .mcp.json format. Its CLI accepts
      // project MCP servers as TOML overrides, so pass the same bundled
      // bridge directly, pointed at the ledger this run is actually using.
      const launcher = process.argv[1] ?? 'avise';
      const db = req.ledgerDb?.trim();
      const serverArgs = [launcher, 'mcp', '--db', db ? db : '.avise/ledger.db'];
      argv.push(
        '-c',
        `mcp_servers.avise.command=${JSON.stringify(process.execPath)}`,
        '-c',
        `mcp_servers.avise.args=${JSON.stringify(serverArgs)}`,
      );
    }
    argv.push('exec', '--json', '--skip-git-repo-check');
    if (req.resume) argv.push('resume', req.sessionId);
    const model = safeToken(req.model);
    if (model !== null) argv.push('--model', model);
    argv.push('-');
    // The trailing `-` is Codex's "read the prompt from stdin". Without it
    // the command waits for a positional prompt that will never arrive and
    // the turn hangs with no output at all.
    return {
      bin,
      argv,
      env: {
        AVISE_AGENT_NAME: req.agentName,
        AVISE_MANAGED: '1',
        CI: '1',
        TERM: 'dumb',
        NO_COLOR: '1',
        ...authOverlay(CODEX_SUBSCRIPTION_LOGIN, req.auth),
      },
      stdin: req.prompt,
      adapter: codexAdapter,
    };
  },
};

/**
 * Any other CLI, named by the user.
 *
 * It gets the prompt on stdin, its output shown verbatim, and no claim that
 * avise understands it. The turn ends when the process exits, which is the
 * only boundary observable from outside.
 */
export function customRecipe(command: string, args: readonly string[] = []): Recipe {
  return {
    id: 'custom',
    label: command,
    bins: [command],
    resumable: false,
    // No result event to wait for, so the exit is the turn boundary.
    reportsTurns: false,
    fidelity: 'plain: output verbatim, one turn per run',
    modelHints: Object.freeze([]),
    // avise does not know what `--cmd my-agent` authenticates with, and
    // guessing would mean unsetting variables that might be the only
    // credential it has. `--auth subscription` is refused for a custom
    // command rather than silently doing nothing to it.
    subscriptionLogin: null,
    plan(bin, req) {
      return {
        bin,
        argv: [...args],
        env: { AVISE_AGENT_NAME: req.agentName, AVISE_MANAGED: '1', CI: '1', NO_COLOR: '1' },
        stdin: req.prompt,
        adapter: plainAdapter,
      };
    },
  };
}

export const RECIPES: readonly Recipe[] = Object.freeze([CLAUDE_RECIPE, CODEX_RECIPE]);

export function recipeById(id: string): Recipe | null {
  return RECIPES.find((r) => r.id === id) ?? null;
}

/**
 * Finds an executable on PATH, the way the OS would.
 *
 * `spawn` without a shell will not do PATHEXT resolution, so on Windows
 * `spawn('claude')` fails with ENOENT even though `claude` runs in every
 * terminal on the machine — the file is `claude.exe` or `claude.cmd`. Doing
 * the lookup here instead of setting `shell: true` is the difference between
 * passing argv as an array and handing a prompt to a command interpreter.
 */
export function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  // An explicit path is used as given, so `--cmd ./scripts/my-agent.mjs`
  // works without being on PATH.
  if (name.includes('/') || name.includes('\\')) {
    return existsSync(name) ? name : null;
  }

  const pathVar = env['PATH'] ?? env['Path'] ?? '';
  const dirs = pathVar.split(delimiter).filter((d) => d !== '');
  const exts =
    platform === 'win32'
      ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((e) => e !== '')
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, name + ext.toLowerCase());
      if (existsSync(candidate)) return candidate;
      if (ext !== '') {
        const upper = join(dir, name + ext);
        if (existsSync(upper)) return upper;
      }
    }
  }

  // On Windows, the Codex VS Code extension ships a real executable but does
  // not add its versioned extension directory to PATH. Treat that install as
  // a normal Codex install so users do not have to edit PATH just to make the
  // launcher see an agent they already installed.
  if (name === 'codex' && platform === 'win32') {
    const profile = env['USERPROFILE'] ?? homedir();
    const extensionRoot = join(profile, '.vscode', 'extensions');
    try {
      const candidates = readdirSync(extensionRoot)
        .filter((entry) => entry.toLowerCase().startsWith('openai.chatgpt-'))
        .sort()
        .reverse();
      for (const entry of candidates) {
        const candidate = join(
          extensionRoot,
          entry,
          'bin',
          'windows-x86_64',
          'codex.exe',
        );
        if (existsSync(candidate)) return candidate;
      }
    } catch {
      // A missing or unreadable extension directory is simply not an install.
    }
  }
  return null;
}

export interface Available {
  readonly recipe: Recipe;
  readonly bin: string;
}

/** The recipes whose binary is actually installed here. */
export function availableRecipes(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Available[] {
  const out: Available[] = [];
  for (const recipe of RECIPES) {
    for (const name of recipe.bins) {
      const bin = findOnPath(name, env, platform);
      if (bin !== null) {
        out.push({ recipe, bin });
        break;
      }
    }
  }
  return out;
}

/**
 * How a resolved binary has to be launched.
 *
 * A `.cmd` or `.bat` file is not an executable image: `CreateProcess` refuses
 * it, so `spawn` fails with EINVAL unless it goes through the command
 * interpreter. npm installs its shims as `.cmd` on Windows, so this is the
 * common case there, not an edge one. Only fixed flags and validated tokens
 * ever reach `cmd.exe` — the prompt is on stdin — so there is nothing here
 * for its metacharacters to act on.
 */
/**
 * Split a `--cmd` string into a binary and its arguments.
 *
 * Tokenisation, not shell lexing, and the difference is the whole point. A
 * shell would interpret `&`, `|`, `;`, `$` and backticks; this splits on
 * whitespace, honours double quotes so a path can contain a space, and then
 * hands the tokens straight to `spawn` as an argv array. Nothing is
 * interpreted, so there is nothing to escape and nothing to escape *from*.
 *
 * It exists because of what people actually type. `--cmd "./my-agent.mjs"`
 * fails on every platform — a script is not an executable image, so
 * `CreateProcess` and `execve` both refuse it — and the error ("could not
 * start ./my-agent.mjs") points at the file rather than at the missing
 * interpreter. `--cmd "node ./my-agent.mjs"` is what works and what everyone
 * writes, so it has to be what avise accepts.
 */
export function splitCommand(command: string): { bin: string; args: string[] } {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  for (const ch of command.trim()) {
    if (ch === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (current !== '') tokens.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return { bin: tokens[0] ?? '', args: tokens.slice(1) };
}

export function spawnShape(
  bin: string,
  argv: readonly string[],
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } {
  const isBatch = platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
  if (!isBatch) return { command: bin, args: [...argv] };
  const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe';
  return { command: comspec, args: ['/d', '/s', '/c', bin, ...argv] };
}

/**
 * The flags a recipe maps a trust level to, as they appear in its argv.
 *
 * The plans above build their argv from the same helpers, so what a dry run
 * prints is what a launch spawns. Empty for a `--cmd` agent: avise does not
 * know how to restrict an arbitrary command, and printing nothing is the
 * honest answer to "which flags enforce this trust level".
 */
export function trustFlags(recipe: Recipe, trust: Trust): readonly string[] {
  if (recipe.id === CLAUDE_RECIPE.id) return claudeTrustArgs(trust);
  if (recipe.id === CODEX_RECIPE.id) return codexTrustArgs(trust);
  return [];
}

export type ResolvedAgent =
  | { readonly ok: true; readonly recipe: Recipe; readonly bin: string }
  | { readonly ok: false; readonly error: string };

/**
 * Which recipe and binary a launch request resolves to, or why it cannot.
 *
 * Shared by the launcher and by `avise run --dry-run`, so the two cannot
 * disagree about what would run: a dry run that resolved differently from
 * the launch it describes would be worse than none.
 */
export function resolveAgent(
  req: {
    readonly recipeId?: string;
    readonly command?: string;
    readonly commandArgs?: readonly string[];
    readonly auth?: Auth;
  },
  available: readonly Available[],
  hint: string | null,
  find: (name: string) => string | null = findOnPath,
): ResolvedAgent {
  let recipe: Recipe;
  let bin: string;
  if (req.command !== undefined && req.command !== '') {
    // Tokenised, so `--cmd "node ./my-agent.mjs"` works. A bare script
    // path cannot be spawned on any platform, and that is what people
    // type first.
    const split = splitCommand(req.command);
    if (split.bin === '') return { ok: false, error: '--cmd needs a command to run.' };
    recipe = customRecipe(split.bin, [...split.args, ...(req.commandArgs ?? [])]);
    const found = find(split.bin);
    if (found === null) {
      return { ok: false, error: `"${split.bin}" is not on PATH, and is not a file that exists.` };
    }
    bin = found;
  } else {
    const chosen =
      req.recipeId === undefined
        ? available[0]
        : available.find((a) => a.recipe.id === req.recipeId);
    if (chosen === undefined) {
      return {
        ok: false,
        error:
          req.recipeId === undefined
            ? (hint ?? 'No agent CLI was found on PATH.')
            : `No "${req.recipeId}" on PATH.`,
      };
    }
    recipe = chosen.recipe;
    bin = chosen.bin;
  }

  // Refused rather than ignored. avise knows which variables outrank
  // claude's and codex's own logins; for an arbitrary --cmd it does not,
  // and unsetting a guess could remove the only credential it has.
  if (req.auth === 'subscription' && recipe.subscriptionLogin === null) {
    return {
      ok: false,
      error:
        `--auth subscription is not supported for ${recipe.label}: avise does not ` +
        'know which environment variables override its login. Unset them yourself.',
    };
  }
  return { ok: true, recipe, bin };
}
