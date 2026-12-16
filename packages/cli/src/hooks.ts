import { CLAUDE_GUARD_SHIM, claudeHookEntry, PRE_COMMIT_HOOK, preCommitHook } from '@avise/hooks';
import { chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { mergeJsonFile, writeIfChanged, type Change } from './fsutil.js';
import { guardLauncher } from './guard-launcher.js';

export { PRE_COMMIT_HOOK };
export const CLAUDE_HOOK_SETTINGS = claudeHookEntry;

const SHIM_REL = '.avise/hooks/claude-pretooluse.mjs';
const GUARD_REL = '.avise/hooks/guard-cli.mjs';

/**
 * The policy `--strict` seeds, if there is no policy file yet.
 *
 * These are the paths that make strict mode all-or-nothing if they are not
 * exempt. A lockfile is rewritten by `npm install`, not by a plan; `dist/` is
 * generated; `vendor/` is somebody else's code. A generated file has no
 * author to coordinate with, so a claim over it coordinates nothing. The
 * first time an agent is blocked from a lockfile it never meant to edit, the
 * rational human response is to turn strict mode off for the whole
 * repository — and one noisy path should not cost the repository its
 * enforcement.
 *
 * Shipped commented and narrow rather than broad. Every one of these is a
 * hole in enforcement, and a hole should have to be opened on purpose.
 */
export const STRICT_POLICY_TOML = `# avise policy. Written by \`avise init --strict\`; edit freely.
#
# [paths] exempts a path from needing a claim. The first pattern that matches
# decides. \`allow\` means a write here needs no claim; \`claim\` (the default
# for everything not listed) means it does.
#
# Every exemption is a hole in enforcement, so keep them narrow. Each allowed
# write is recorded, and \`avise doctor\` reports how many there were: if a
# pattern here is firing on files your agents genuinely coordinate over, it is
# too broad.
#
# Not the same thing as [overrides], which caps the verdict the referee
# reaches about a scope two agents both declared. See docs/governance.md.

[paths]
# Lockfiles: written by the package manager, never by a plan.
"package-lock.json"  = "allow"
"npm-shrinkwrap.json" = "allow"
"yarn.lock"          = "allow"
"pnpm-lock.yaml"     = "allow"
"Cargo.lock"         = "allow"
"poetry.lock"        = "allow"
"go.sum"             = "allow"

# Generated output: not source, and regenerable.
"dist/**"            = "allow"
"build/**"           = "allow"
"**/*.generated.*"   = "allow"

# Vendored code: somebody else's, and not ours to coordinate over.
"vendor/**"          = "allow"
"third_party/**"     = "allow"
`;

/**
 * Installs the Claude Code PreToolUse hook. Merges into
 * `.claude/settings.json` rather than overwriting it, and backs it up first.
 */
export function installClaudeHook(repoRoot: string): Change {
  const shimPath = join(repoRoot, SHIM_REL);
  writeIfChanged(shimPath, CLAUDE_GUARD_SHIM);
  writeIfChanged(join(repoRoot, GUARD_REL), guardLauncher());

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

/**
 * Writes the seed policy, and only if there is none.
 *
 * Never overwrites: a policy file is a human's statement about what this
 * repository enforces, and `--strict` is not entitled to edit it. A second
 * run of `avise init --strict` therefore reports no change, which is what
 * idempotence has to mean here.
 */
export function installStrictPolicy(aviseDir: string): Change {
  const path = join(aviseDir, 'policy.toml');
  if (existsSync(path) || existsSync(join(aviseDir, 'policy.json'))) {
    return {
      kind: 'unchanged',
      path,
      detail: 'policy already present, so it was left alone',
    };
  }
  const change = writeIfChanged(path, STRICT_POLICY_TOML);
  return {
    ...change,
    detail: `path exemptions for lockfiles, generated and vendored code: ${change.detail}`,
  };
}

/** Installs the git pre-commit hook, backing up any existing one. */
export function installPreCommitHook(repoRoot: string): Change {
  const gitDir = join(repoRoot, '.git');
  if (!existsSync(gitDir)) {
    return {
      kind: 'skipped',
      path: join(repoRoot, '.git', 'hooks', 'pre-commit'),
      detail: 'not a git repository, so no pre-commit hook was installed',
    };
  }

  // The launcher the write hook already uses, so the commit hook does not
  // depend on `avise` being on PATH inside whatever shell git spawns. Without
  // this every check exits 127, which the hook allows — correctly, since it
  // fails open, but a commit check that never runs is enforcement in name
  // only, and the `--strict` output would be claiming something untrue.
  const posix = (p: string): string => p.split('\\').join('/');
  const launcher = posix(join(repoRoot, GUARD_REL));
  const command = `"${posix(process.execPath)}" "${launcher}" "$@"`;
  const path = join(gitDir, 'hooks', 'pre-commit');
  const change = writeIfChanged(path, preCommitHook(command));
  if (change.kind !== 'unchanged') {
    try {
      chmodSync(path, 0o755);
    } catch {
      // Windows has no execute bit; git runs the hook through sh regardless.
    }
  }
  return { ...change, detail: `git pre-commit hook: ${change.detail}` };
}
