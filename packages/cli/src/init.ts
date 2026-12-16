import { openLedger } from '@avise/ledger';
import { ensureDbDir, resolvePaths } from '@avise/server';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AVISE_MD, INCLUDE_HEADER, INCLUDE_LINE, INCLUDE_PROBE } from './avise-md.js';
import { detectAgents, type DetectedAgent } from './detect.js';
import {
  appendLineIfAbsent,
  fileExists,
  mergeJsonFile,
  readText,
  writeIfChanged,
  type Change,
} from './fsutil.js';
import {
  CLAUDE_HOOK_SETTINGS,
  PRE_COMMIT_HOOK,
  installClaudeHook,
  installPreCommitHook,
  installStrictPolicy,
} from './hooks.js';

export interface InitOptions {
  cwd?: string;
  /** Explicit ledger path, which is how sibling worktrees share one ledger. */
  db?: string;
  /** Also install the blocking PreToolUse and pre-commit hooks. */
  strict?: boolean;
  home?: string;
}

export interface InitResult {
  repoRoot: string;
  dbPath: string;
  detected: DetectedAgent[];
  changes: Change[];
  /** True when nothing on disk changed, which is what a second run must do. */
  noop: boolean;
}

/** The MCP server entry avise writes into each agent's config. */
export function serverEntry(dbPath: string): {
  command: string;
  args: string[];
  env?: Record<string, string>;
} {
  // Prefer the server we were installed alongside, so a clone works with no
  // publish step. Fall back to the published package name.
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
    if (fileExists(candidate)) {
      return { command: 'node', args: [candidate, '--db', dbPath] };
    }
  }
  return { command: 'npx', args: ['-y', 'avise-server', '--db', dbPath] };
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
function configureAgent(repoRoot: string, agent: DetectedAgent, dbPath: string): Change {
  const path = join(repoRoot, agent.configPath);

  if (agent.configFormat === 'toml') {
    // A full TOML merge is more machinery than this earns. Appending a block
    // only when absent is honest and reversible, and never rewrites what is
    // already there.
    const existing = readText(path);
    const block = tomlBlock(dbPath);
    if (existing !== null && /^\s*\[mcp_servers\.avise\]/m.test(existing)) {
      return { kind: 'unchanged', path, detail: 'already has [mcp_servers.avise]' };
    }
    return appendLineIfAbsent(path, block, /^\s*\[mcp_servers\.avise\]/m, '# added by avise init');
  }

  const result = mergeJsonFile(path, (doc) => {
    const key = agent.serversKey;
    const servers =
      doc[key] && typeof doc[key] === 'object' && !Array.isArray(doc[key])
        ? (doc[key] as Record<string, unknown>)
        : {};
    servers['avise'] = serverEntry(dbPath);
    doc[key] = servers;
  });
  return result;
}

/**
 * The lowest-friction path in the product: detect the agents installed here,
 * wire avise into each one, write the instructions agents read, and print
 * exactly what changed. Running it twice changes nothing the second time.
 */
export function init(opts: InitOptions = {}): InitResult {
  const cwd = opts.cwd ?? process.cwd();
  const paths = resolvePaths({ cwd, ...(opts.db !== undefined ? { db: opts.db } : {}) });
  const repoRoot = paths.repoRoot;
  const dbPath = paths.dbPath;
  const changes: Change[] = [];

  // The ledger itself, so `avise status` works immediately after init.
  ensureDbDir(dbPath);
  const ledgerExisted = fileExists(dbPath);
  const ledger = openLedger(dbPath);
  ledger.close();
  changes.push(
    ledgerExisted
      ? { kind: 'unchanged', path: dbPath, detail: 'ledger already present' }
      : { kind: 'created', path: dbPath, detail: 'ledger created' },
  );

  // Agent configs.
  const detected = detectAgents(repoRoot, opts.home);
  for (const agent of detected) {
    const change = configureAgent(repoRoot, agent, dbPath);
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
    // The exemptions go in before the hooks that would enforce against them,
    // so the first write after `--strict` is already judged against the
    // policy rather than blocked by its absence.
    changes.push(installStrictPolicy(paths.aviseDir));
    changes.push(installClaudeHook(repoRoot));
    changes.push(installPreCommitHook(repoRoot));
  }

  const noop = changes.every((c) => c.kind === 'unchanged' || c.kind === 'skipped');
  return { repoRoot, dbPath, detected, changes, noop };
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
    lines.push(
      '  Nothing was wired up. avise looks for .claude/, CLAUDE.md, .cursor/, .codex/,',
    );
    lines.push('  AGENTS.md or ~/.claude.json. Add the MCP server by hand, or re-run after');
    lines.push('  installing an agent.');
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

  if (strict) {
    lines.push('');
    lines.push('  Strict mode is on. The two hooks are deliberately asymmetric:');
    lines.push('    a write avise could not check is REFUSED — the referee must not approve');
    lines.push('      what it could not see.');
    lines.push('    a commit avise could not check is ALLOWED — a broken referee must never');
    lines.push('      stop you saving your work.');
    lines.push('  A write with no claim is refused either way. Ask why, before it bites:');
    lines.push('    avise guard --explain <path>');
    lines.push('  Noisy paths are exempt in .avise/policy.toml. Every refusal and every');
    lines.push('  override is counted; `avise doctor` reports the override rate, and above');
    lines.push('  20% the matrix is wrong rather than your agents.');
  } else {
    lines.push('');
    lines.push('  avise is advisory by default: agents must choose to call it.');
    lines.push('  Run `avise init --strict` to also block writes that no claim covers.');
  }

  lines.push('');
  lines.push('  Next: set the mission so agents know why this work exists —');
  lines.push('    avise mission set "why this work exists" --non-goal "what is out of scope"');

  return lines.join('\n');
}

export { CLAUDE_HOOK_SETTINGS, PRE_COMMIT_HOOK };
