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
import { CLAUDE_HOOK_SETTINGS, PRE_COMMIT_HOOK, installClaudeHook, installPreCommitHook } from './hooks.js';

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

/**
 * The lowest-friction path in the product: create the ledger, write the
 * instructions agents read, and print exactly what changed. Running it twice
 * changes nothing the second time.
 *
 * It used to wire avise into each detected agent's MCP config, which was most
 * of what it did. With MCP gone there is nothing to wire: the ledger, AVISE.md
 * and the hooks are what a repository needs to be ready, and the transport
 * that reaches them is no longer this command's business.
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

  // Which agents are installed here. Detection used to exist so that avise
  // could write an MCP server entry into each one's config; nothing is written
  // to an agent's config now. It is still worth knowing, because it decides
  // which instruction file gets the include line below, and `avise run` needs
  // to know what it can launch.
  const detected = detectAgents(repoRoot, opts.home);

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
      '  avise looks for .claude/, CLAUDE.md, .cursor/, .codex/, AGENTS.md or',
    );
    lines.push('  ~/.claude.json. The ledger and AVISE.md are written either way; detection');
    lines.push('  only decides which instruction file gets the include line.');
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
    lines.push('  AVISE.md tells an agent how to coordinate. Nothing was written to your');
    lines.push('  agent'+String.fromCharCode(39)+'s own config, so there is nothing to restart.');
  }

  if (!strict) {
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
