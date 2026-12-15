import {
  CLAUDE_GUARD_SHIM,
  claudeHookEntry,
  PRE_COMMIT_HOOK,
  PREPARE_COMMIT_MSG_HOOK,
} from '@avise/hooks';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { mergeJsonFile, writeIfChanged, type Change } from './fsutil.js';

export { PRE_COMMIT_HOOK, PREPARE_COMMIT_MSG_HOOK };
export const CLAUDE_HOOK_SETTINGS = claudeHookEntry;

const SHIM_REL = '.avise/hooks/claude-pretooluse.mjs';
const GUARD_REL = '.avise/hooks/guard-cli.mjs';

/** Resolve hooks through Git so linked worktrees use the shared git directory. */
function gitHooksDir(repoRoot: string): string | null {
  try {
    const path = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (path === '') return null;
    return isAbsolute(path) ? path : resolve(repoRoot, path);
  } catch {
    return null;
  }
}

/**
 * A tiny launcher the shim shells out to, so the hook does not depend on
 * `avise` being on PATH inside whatever shell the agent spawns.
 */
function guardCli(): string {
  return `#!/usr/bin/env node
// Installed by \`avise init --strict\`. Runs the avise guard in-process.
import('${'file:///'}' + import.meta.dirname.replace(/\\\\/g, '/') + '/../../node_modules/@avise/cli/dist/bin.js')
  .catch(() => import('@avise/cli/dist/bin.js'))
  .catch((err) => {
    process.stderr.write('avise: guard could not load (' + String(err) + ')\\n');
    process.exit(0); // fail open
  });
`;
}

/**
 * Installs the Claude Code PreToolUse hook. Merges into
 * `.claude/settings.json` rather than overwriting it, and backs it up first.
 */
export function installClaudeHook(repoRoot: string): Change {
  const shimPath = join(repoRoot, SHIM_REL);
  writeIfChanged(shimPath, CLAUDE_GUARD_SHIM);
  writeIfChanged(join(repoRoot, GUARD_REL), guardCli());

  const settingsPath = join(repoRoot, '.claude', 'settings.json');
  const command = `node "${shimPath.split('\\').join('/')}"`;

  const result = mergeJsonFile(settingsPath, (doc) => {
    const hooks =
      doc['hooks'] && typeof doc['hooks'] === 'object' && !Array.isArray(doc['hooks'])
        ? (doc['hooks'] as Record<string, unknown>)
        : {};
    const pre = Array.isArray(hooks['PreToolUse']) ? (hooks['PreToolUse'] as unknown[]) : [];

    const entry = CLAUDE_HOOK_SETTINGS(command);
    const already = pre.some(
      (e) =>
        e !== null &&
        typeof e === 'object' &&
        JSON.stringify((e as { hooks?: unknown }).hooks ?? '').includes('claude-pretooluse.mjs'),
    );
    if (!already) pre.push(entry);

    hooks['PreToolUse'] = pre;
    doc['hooks'] = hooks;
  });

  return {
    ...result,
    detail: `Claude Code PreToolUse hook (Write/Edit): ${result.detail}`,
  };
}

/** Installs the git pre-commit hook, backing up any existing one. */
export function installPreCommitHook(repoRoot: string): Change {
  const hooksDir = gitHooksDir(repoRoot);
  if (hooksDir === null) {
    return {
      kind: 'skipped',
      path: join(repoRoot, '.git', 'hooks', 'pre-commit'),
      detail: 'not a git repository, so no pre-commit hook was installed',
    };
  }

  const path = join(hooksDir, 'pre-commit');
  const change = writeIfChanged(path, PRE_COMMIT_HOOK);
  if (change.kind !== 'unchanged') {
    try {
      chmodSync(path, 0o755);
    } catch {
      // Windows has no execute bit; git runs the hook through sh regardless.
    }
  }
  return { ...change, detail: `git pre-commit hook: ${change.detail}` };
}

/**
 * Install the `prepare-commit-msg` hook that writes the `Avise-Intent` trailer.
 *
 * Separate from `installPreCommitHook` because the two do opposite things and
 * fail in opposite directions. The pre-commit hook is a gate: it can refuse a
 * commit. This one only annotates, and must never refuse anything -- so they
 * are installed, reported and removed independently, and losing one does not
 * take the other with it.
 */
export function installPrepareCommitMsgHook(repoRoot: string): Change {
  const hooksDir = gitHooksDir(repoRoot);
  if (hooksDir === null) {
    return {
      kind: 'skipped',
      path: join(repoRoot, '.git', 'hooks', 'prepare-commit-msg'),
      detail: 'not a git repository, so no prepare-commit-msg hook was installed',
    };
  }

  const path = join(hooksDir, 'prepare-commit-msg');
  const change = writeIfChanged(path, PREPARE_COMMIT_MSG_HOOK);
  if (change.kind !== 'unchanged') {
    try {
      chmodSync(path, 0o755);
    } catch {
      // Windows has no execute bit; git runs the hook through sh regardless.
    }
  }
  return { ...change, detail: `git prepare-commit-msg hook: ${change.detail}` };
}
