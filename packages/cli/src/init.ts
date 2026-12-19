import { openLedger } from '@avise/ledger';
import { ensureDbDir, resolvePaths } from '@avise/server';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AVISE_MD, INCLUDE_HEADER, INCLUDE_LINE, INCLUDE_PROBE } from './avise-md.js';
import { configFileFor, detectAgents, type DetectedAgent } from './detect.js';
import {
  appendLineIfAbsent,
  fileExists,
  mergeJsonFile,
  readText,
  writeIfChanged,
  type Change,
} from './fsutil.js';
import { CLAUDE_HOOK_SETTINGS, PRE_COMMIT_HOOK, installClaudeHook, installPreCommitHook } from './hooks.js';

export interface InitOptions {
  cwd?: string;
  /** Explicit ledger path, which is how sibling worktrees share one ledger. */
  db?: string;
  /** Also install the blocking PreToolUse and pre-commit hooks. */
  strict?: boolean;
  /**
   * Permission to edit a config outside the repository, for an agent that
   * reads only a global one. Off by default: a command run inside a repo
   * should not reach into the home directory unasked.
   */
  global?: boolean;
  /** Set the mission in the same breath, so it is not a second command. */
  mission?: string;
  constraints?: readonly string[];
  nonGoals?: readonly string[];
  home?: string;
}

export interface InitResult {
  repoRoot: string;
  dbPath: string;
  detected: DetectedAgent[];
  changes: Change[];
  /**
   * Problems that do not stop `init` but will stop avise working, each with
   * its fix. Printed last, where they are read.
   */
  warnings: Array<{ what: string; fix: string }>;
  /** True when nothing on disk changed, which is what a second run must do. */
  noop: boolean;
}

/**
 * The built server binary, or null when the workspace has not been built.
 *
 * Returning null rather than quietly falling back matters: a config that names
 * a server which cannot start looks correct in every way until an agent tries
 * to use it, and then fails somewhere the user cannot see. `init` turns a null
 * into a warning that names `npm run build`.
 */
export function resolveServerBin(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..', '..', 'server', 'dist', 'bin.js'),
    resolve(here, '..', 'node_modules', '@avise', 'server', 'dist', 'bin.js'),
  ];
  try {
    const require = createRequire(import.meta.url);
    candidates.unshift(require.resolve('@avise/server/dist/bin.js'));
  } catch {
    // not resolvable from here; the path candidates still apply
  }
  for (const candidate of candidates) {
    if (fileExists(candidate)) return candidate;
  }
  return null;
}

/** The MCP server entry avise writes into each agent's config. */
export function serverEntry(dbPath: string): {
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  // Prefer the server we were installed alongside, so a clone works with no
  // publish step.
  const bin = resolveServerBin();
  if (bin !== null) return { command: 'node', args: [bin, '--db', dbPath] };

  // Fall back to the published package. `--package` is load-bearing: the bin
  // is named `avise-server` but the package is `@avise/server`, and `npx -y
  // avise-server` would go looking for a package by that name — which is not
  // ours.
  return {
    command: 'npx',
    args: ['-y', '--package=@avise/server', 'avise-server', '--db', dbPath],
  };
}

function tomlBlock(dbPath: string): string {
  const entry = serverEntry(dbPath);
  const args = entry.args.map((a) => JSON.stringify(a)).join(', ');
  return [
    '[mcp_servers.avise]',
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${args}]`,
  ].join('\n');
}

/** Merges the avise entry into one agent's config, leaving the rest intact. */
function configureAgent(configPath: string, agent: DetectedAgent, dbPath: string): Change {
  if (agent.configFormat === 'toml') {
    // A full TOML merge is more machinery than this earns. Appending a block
    // only when absent is honest and reversible, and never rewrites what is
    // already there.
    const existing = readText(configPath);
    const block = tomlBlock(dbPath);
    if (existing !== null && /^\s*\[mcp_servers\.avise\]/m.test(existing)) {
      return { kind: 'unchanged', path: configPath, detail: 'already has [mcp_servers.avise]' };
    }
    return appendLineIfAbsent(
      configPath,
      block,
      /^\s*\[mcp_servers\.avise\]/m,
      '# added by avise init',
    );
  }

  return mergeJsonFile(configPath, (doc) => {
    const key = agent.serversKey;
    const servers =
      doc[key] && typeof doc[key] === 'object' && !Array.isArray(doc[key])
        ? (doc[key] as Record<string, unknown>)
        : {};
    servers['avise'] = serverEntry(dbPath);
    doc[key] = servers;
  });
}

/**
 * The lowest-friction path in the product: detect the agents installed here,
 * wire avise into each one, write the instructions agents read, and print
 * exactly what changed. Running it twice changes nothing the second time.
 */
export function init(opts: InitOptions = {}): InitResult {
  const cwd = opts.cwd ?? process.cwd();
  const home = opts.home ?? homedir();
  const paths = resolvePaths({ cwd, ...(opts.db !== undefined ? { db: opts.db } : {}) });
  const repoRoot = paths.repoRoot;
  const dbPath = paths.dbPath;
  const changes: Change[] = [];
  const warnings: InitResult['warnings'] = [];

  // Say so before anything is written. A config naming a server that does not
  // exist is the single most expensive failure here, because it looks fine.
  if (resolveServerBin() === null) {
    warnings.push({
      what:
        'the avise server is not built, so the config below points at the published ' +
        'package over npx instead of your checkout',
      fix: 'Run `npm run build` in the avise checkout, then `avise init` again.',
    });
  }

  // The ledger itself, so `avise status` works immediately after init.
  ensureDbDir(dbPath);
  const ledgerExisted = fileExists(dbPath);
  const ledger = openLedger(dbPath);
  try {
    changes.push(
      ledgerExisted
        ? { kind: 'unchanged', path: dbPath, detail: 'ledger already present' }
        : { kind: 'created', path: dbPath, detail: 'ledger created' },
    );

    // The mission, when given. Setting it here rather than in a second command
    // is the difference between one step and two on the path that matters.
    const mission = (opts.mission ?? '').trim();
    if (mission !== '') {
      const previous = ledger.getMission();
      if (previous !== null && previous.goal === mission) {
        changes.push({
          kind: 'unchanged',
          path: `${dbPath} (mission)`,
          detail: 'mission already set to this goal',
        });
      } else {
        ledger.setMission({
          goal: mission,
          constraints: [...(opts.constraints ?? [])],
          nonGoals: [...(opts.nonGoals ?? [])],
          author: 'human',
        });
        changes.push({
          kind: previous === null ? 'created' : 'updated',
          path: `${dbPath} (mission)`,
          detail:
            previous === null
              ? `mission set: ${mission}`
              : `mission superseded; the previous one is kept on record: ${mission}`,
        });
      }
    }
  } finally {
    ledger.close();
  }

  // Agent configs.
  const detected = detectAgents(repoRoot, home);
  for (const agent of detected) {
    const configPath = configFileFor(agent, repoRoot, home);

    // An agent that reads only a global config means editing a file outside
    // the repository. That is not something a command run inside a repo should
    // do unasked, so without --global it is reported with the exact block to
    // paste. Writing the repo-local file instead would be worse than doing
    // nothing: the agent never reads it, so avise would look installed and be
    // absent.
    if (agent.configBase === 'home' && opts.global !== true) {
      changes.push({
        kind: 'skipped',
        path: configPath,
        detail:
          `${agent.label}: reads only this global config, which is outside the repo. ` +
          'Re-run with --global to have avise merge into it, or paste the block below.',
      });
      warnings.push({
        what: `${agent.label} was detected but not configured: its config lives outside the repo`,
        fix:
          `Run \`avise init --global\`, or add this to ${configPath} yourself:\n` +
          tomlBlock(dbPath)
            .split('\n')
            .map((l) => `              ${l}`)
            .join('\n')
            .trimStart(),
      });
      continue;
    }

    const change = configureAgent(configPath, agent, dbPath);
    changes.push({ ...change, detail: `${agent.label}: ${change.detail}` });
  }

  // The instructions agents actually read.
  changes.push(writeIfChanged(join(repoRoot, 'AVISE.md'), AVISE_MD));

  // Append the include line only to an instruction file that already exists:
  // creating a CLAUDE.md where the user had none is not ours to do.
  const instructionFiles = new Set(
    detected.map((a) => a.instructionFile).filter((f): f is string => f !== undefined),
  );
  for (const file of [...instructionFiles].sort()) {
    const path = join(repoRoot, file);
    if (!fileExists(path)) {
      changes.push({
        kind: 'skipped',
        path,
        detail: 'not present, so not created — add "Read @AVISE.md" yourself if you want it',
      });
      continue;
    }
    changes.push(appendLineIfAbsent(path, INCLUDE_LINE, INCLUDE_PROBE, INCLUDE_HEADER));
  }

  // The ledger is local state, never committed.
  changes.push(
    appendLineIfAbsent(join(repoRoot, '.gitignore'), '.avise/', /^\s*\.avise\/?\s*$/m),
  );

  if (opts.strict === true) {
    changes.push(installClaudeHook(repoRoot));
    changes.push(installPreCommitHook(repoRoot));
  }

  const noop = changes.every((c) => c.kind === 'unchanged' || c.kind === 'skipped');
  return { repoRoot, dbPath, detected, changes, warnings, noop };
}

const SYMBOL: Record<Change['kind'], string> = {
  created: '  created  ',
  updated: '  updated  ',
  unchanged: '  no change',
  skipped: '  skipped  ',
};

export function renderInit(result: InitResult, strict: boolean): string {
  const lines: string[] = [];
  lines.push(`avise init  ${result.repoRoot}`);
  lines.push('');

  if (result.detected.length === 0) {
    lines.push('  Detected agents: none.');
    lines.push('  Nothing was wired up. Add the MCP server by hand, or re-run after');
    lines.push('  installing an agent. avise looks for .claude/, CLAUDE.md, .cursor/,');
    lines.push('  .codex/, AGENTS.md, ~/.claude.json, ~/.cursor/ or ~/.codex/.');
  } else {
    lines.push('  Detected agents:');
    for (const agent of result.detected) {
      lines.push(`    ${agent.label}  (found ${agent.evidence.join(', ')})`);
    }
  }
  lines.push('');

  lines.push('  Changes:');
  for (const change of result.changes) {
    lines.push(`  ${SYMBOL[change.kind]} ${change.path}`);
    lines.push(`               ${change.detail}`);
    if (change.backup) lines.push(`               backup: ${change.backup}`);
  }
  lines.push('');

  if (result.noop) {
    lines.push('  Nothing changed — avise was already set up here.');
  } else {
    lines.push(`  Ledger: ${result.dbPath}`);
    lines.push('  Restart your agent so it picks up the new MCP server.');
  }

  if (result.warnings.length > 0) {
    lines.push('');
    for (const warning of result.warnings) {
      lines.push(`  warn  ${warning.what}`);
      lines.push(`        fix: ${warning.fix}`);
    }
  }

  if (!strict) {
    lines.push('');
    lines.push('  avise is advisory by default: agents must choose to call it.');
    lines.push('  Run `avise init --strict` to also block writes that no claim covers.');
  }

  lines.push('');
  lines.push('  Next:');
  lines.push('    avise demo      see a real block, in one command, with no agent');
  lines.push('    avise doctor    check this install and how to fix what is wrong');
  lines.push('    avise mission set "why this work exists" --non-goal "what is out of scope"');

  return lines.join('\n');
}

export { CLAUDE_HOOK_SETTINGS, PRE_COMMIT_HOOK };
