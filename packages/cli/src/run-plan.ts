/**
 * `avise run --dry-run`: what a launch would do, without doing any of it.
 *
 * `avise run` resolves a great deal before it spawns anything — the binary,
 * the flags a trust level maps to, whether the model survived `safeToken`,
 * which credential variables `--auth subscription` clears. This prints all of
 * it, so a flag can be checked before an agent is given what it grants.
 *
 * Nothing here launches, opens a ledger or writes a file. The resolution and
 * the argv come from the same code the launch uses (`resolveAgent` and the
 * recipe's own `plan`), so the plan printed is the plan that would run.
 *
 * Environment variables are reported by **name only**. The rule in
 * `overridingAuthVars` is that an API key must never reach a log or a
 * terminal, and a diagnostic command is exactly where that rule would
 * otherwise get broken.
 */

import {
  describeAuth,
  describeTrust,
  findOnPath,
  overridingAuthVars,
  resolveAgent,
  safeToken,
  spawnShape,
  trustFlags,
  type Auth,
  type Available,
  type Trust,
} from './agents/recipes.js';

export interface RunPlanInput {
  /** The launch `avise run` would make, after flags and any saved setup are merged. */
  readonly launch: {
    readonly recipeId?: string;
    readonly command?: string;
    readonly commandArgs?: readonly string[];
    readonly prompt: string;
    readonly trust: Trust;
    readonly auth?: Auth;
    readonly model?: string | null;
    readonly saveAs?: string;
  };
  /** The name of the saved setup the launch came from, if any. */
  readonly setup?: string;
  readonly available: readonly Available[];
  readonly hint: string | null;
  /** The MCP config a launch writes and hands the agent, and whether one is there now. */
  readonly mcpConfig: { readonly path: string; readonly exists: boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly find?: (name: string) => string | null;
  readonly platform?: string;
}

/** Stand-ins for the two values that only exist once a launch happens. */
const SESSION_PLACEHOLDER = '<new session id>';
const NAME_PLACEHOLDER = '<assigned at launch>';

/** Characters an argument may contain and still be shown unquoted. */
const SHOWN_BARE = /^[A-Za-z0-9._:/\\=,@+%-]+$/;

function showArg(arg: string): string {
  if (arg === SESSION_PLACEHOLDER) return arg;
  return SHOWN_BARE.test(arg) ? arg : JSON.stringify(arg);
}

function row(label: string, value: string): string {
  return `  ${label.padEnd(12)} ${value}`;
}

/** A continuation line under the row above it. */
function more(value: string): string {
  return `  ${''.padEnd(12)} ${value}`;
}

export function describeRun(
  input: RunPlanInput,
): { ok: true; text: string } | { ok: false; error: string } {
  const env = input.env ?? process.env;
  const { launch } = input;
  const auth: Auth = launch.auth ?? 'inherit';
  const resolved = resolveAgent(
    { ...launch, auth },
    input.available,
    input.hint,
    input.find ?? ((name) => findOnPath(name, env)),
  );
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const { recipe, bin } = resolved;
  // The same test `resolveAgent` uses to build a custom recipe.
  const custom = launch.command !== undefined && launch.command !== '';

  const plan = recipe.plan(bin, {
    prompt: launch.prompt,
    sessionId: SESSION_PLACEHOLDER,
    resume: false,
    trust: launch.trust,
    auth,
    model: launch.model ?? null,
    cwd: '',
    agentName: NAME_PLACEHOLDER,
    mcpConfig: input.mcpConfig.path,
  });

  // What the process is really started as. On Windows a `.cmd` shim -- how
  // npm installs claude and codex there -- goes through the command
  // interpreter, so the argv a launch spawns is not the recipe's argv.
  const shape = spawnShape(plan.bin, plan.argv, input.platform ?? process.platform, env);

  const lines: string[] = ['avise run --dry-run: nothing was launched, and nothing was written.', ''];
  lines.push(row('agent', custom ? `${recipe.label} (--cmd)` : `${recipe.label} (${recipe.id})`));
  lines.push(row('binary', shape.command));
  if (shape.command !== plan.bin) {
    lines.push(more(`to run ${plan.bin}, a batch shim the command interpreter has to start`));
  }
  lines.push(row('argv', shape.args.length === 0 ? '(none)' : shape.args.map(showArg).join(' ')));
  lines.push(row('prompt', `(on stdin, never in argv; ${launch.prompt.length} characters)`));

  lines.push(row('trust', `${launch.trust}: ${describeTrust(launch.trust)}`));
  const flags = trustFlags(recipe, launch.trust);
  lines.push(
    row(
      'trust flags',
      flags.length > 0
        ? flags.map(showArg).join(' ')
        : 'none: avise cannot restrict an arbitrary --cmd agent, so it runs with whatever it can do',
    ),
  );

  const asked = launch.model?.trim() ?? '';
  let model: string;
  if (asked === '') model = "(the agent's default)";
  else if (custom) model = `"${asked}" not passed: a --cmd agent takes no model`;
  else if (safeToken(asked) === null) {
    model = `${JSON.stringify(asked)} refused (not a safe token): left out, so the agent uses its own default`;
  } else model = safeToken(asked) as string;
  lines.push(row('model', model));

  lines.push(row('credential', `${auth}: ${describeAuth(auth)}`));
  const login = recipe.subscriptionLogin;
  if (login === null) {
    lines.push(more('avise does not know which variables this command reads a credential from'));
  } else {
    const outranking = overridingAuthVars(recipe, env);
    if (auth === 'subscription') {
      const cleared = Object.entries(plan.env)
        .filter(([, v]) => v === null)
        .map(([k]) => k);
      lines.push(more(`would clear: ${cleared.join(', ')}`));
      lines.push(
        more(
          outranking.length > 0
            ? `set now, so cleared for this run: ${outranking.join(', ')}`
            : 'none of them is set now',
        ),
      );
      if (login.blindSpot !== null) lines.push(more(`not covered: ${login.blindSpot}`));
    } else if (outranking.length > 0) {
      lines.push(
        more(
          `set now, and outranking your subscription login: ${outranking.join(', ')}. ` +
            'Pass --auth subscription to ignore them for this run.',
        ),
      );
    } else {
      lines.push(more('none set that would outrank your subscription login'));
    }
  }

  lines.push(
    row(
      'mcp config',
      `${input.mcpConfig.path} (avise writes it at launch; ` +
        `${input.mcpConfig.exists ? 'one is there now and would be rewritten' : 'not there yet'})`,
    ),
  );
  if (input.setup !== undefined) lines.push(row('from setup', JSON.stringify(input.setup)));
  if (launch.saveAs !== undefined) {
    lines.push(
      row('save as', `${JSON.stringify(launch.saveAs)}: saved at launch; a dry run saves nothing`),
    );
  }
  if (launch.trust === 'all') {
    lines.push(row('warning', 'trust all: this agent may run shell commands without asking'));
  }
  return { ok: true, text: lines.join('\n') };
}
