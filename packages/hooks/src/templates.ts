/**
 * Hook templates. Both are opt-in: the default `avise init` leaves the system
 * advisory, because a false positive that blocks a legitimate write is the
 * fastest way to get the tool uninstalled.
 *
 * These are templates rather than code the hooks import, so that a user can
 * read exactly what will run before `--strict` installs it.
 *
 * ## The asymmetry, which is the whole design
 *
 * | situation                        | write (PreToolUse) | commit (pre-commit) |
 * | -------------------------------- | ------------------ | ------------------- |
 * | a held claim covers it           | allow              | allow               |
 * | policy exempts the path          | allow, warned      | allow, warned       |
 * | nothing covers it                | REFUSE             | REFUSE              |
 * | the referee could not be reached | REFUSE             | ALLOW               |
 *
 * The last row is the one that is easy to get backwards, and it differs on
 * purpose. A write avise could not check has not been approved by avise: it
 * has not been looked at. Letting it through would report "checked, allowed"
 * to an agent about to overwrite someone else's work, and would make the one
 * guarantee avise sells — nobody writes outside a claim — conditional on the
 * ledger never being corrupt, the shim never being renamed, and node never
 * failing to start.
 *
 * A commit avise could not check is allowed, because a broken referee must
 * never stop a person from saving their work. The costs are not symmetric. A
 * refused write costs an agent one tool call and a message naming exactly
 * what to declare. A refused commit costs a human something they cannot get
 * back by trying again, at the moment they were trying to keep it — and the
 * second time that happens for a reason that was not their fault, avise is
 * uninstalled and the write hook goes with it.
 *
 * So: fail closed on the write, fail open on the commit. Changing either of
 * those lines is changing what avise promises.
 *
 * ## The guard's exit codes
 *
 *   0  allowed — a held claim covers it, or policy exempts the path
 *   1  refused — a definite "nothing covers this file"
 *   2  usage   — the caller is wrong, not the repository
 *   3  undecided — the referee could not reach a verdict
 *
 * 1 and 3 are different answers and the hooks treat them differently. Neither
 * hook may collapse "I said no" into "I could not tell", in either direction.
 */

/** The PreToolUse matcher Claude Code fires on, for Write and Edit. */
export const CLAUDE_HOOK_MATCHER = 'Write|Edit|MultiEdit|NotebookEdit';

/**
 * The `.claude/settings.json` fragment. A non-zero exit from the command
 * blocks the write, and the guard's stderr is shown to the agent.
 */
export function claudeHookEntry(guardCommand: string): {
  matcher: string;
  hooks: Array<{ type: 'command'; command: string }>;
} {
  return {
    matcher: CLAUDE_HOOK_MATCHER,
    hooks: [{ type: 'command', command: guardCommand }],
  };
}

/**
 * The guard shim Claude Code calls. It reads the PreToolUse JSON on stdin,
 * pulls out the file path, and defers the decision to `avise guard`.
 *
 * It fails *closed*: anything other than a clean exit 0 blocks the write.
 * That includes the shim's own failures. A referee that could not run has not
 * approved anything.
 */
export const CLAUDE_GUARD_SHIM = `#!/usr/bin/env node
// Installed by \`avise init --strict\`. Claude Code PreToolUse hook for
// Write/Edit: blocks a write that no held avise claim covers.
//
// FAILS CLOSED, including on its own errors. This is the inverse of the git
// pre-commit hook, and the difference is deliberate:
//
//   a write  avise could not check -> REFUSED. The referee must not approve
//            what it could not see. Exiting 0 here would report "checked,
//            allowed" about a file it never looked at.
//   a commit avise could not check -> ALLOWED (see .git/hooks/pre-commit).
//            A broken referee must never stop a person saving their work.
//
// If this hook is in your way, the honest escape hatches, in order of how
// little damage they do:
//
//   1. Declare and claim the scope. One tool call.
//   2. Add the path to [paths] in .avise/policy.toml, if a claim should never
//      have been needed there. Recorded, and visible in \`avise doctor\`.
//   3. AVISE_OVERRIDE=1 for this one write. Allowed and counted: a high
//      override rate is how we learn the matrix is wrong.
//
// Uninstalling is not on that list, and if you are reaching for it, the
// override rate exists so that you do not have to — run \`avise doctor\`.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Blocks the write. Exit 2 is how Claude Code is told to refuse the tool. */
function refuse(message) {
  process.stderr.write('avise: ' + message + '\\n');
  process.exit(2);
}

let payload = null;
let stdinFailed = false;
try {
  payload = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  stdinFailed = true;
}

const filePath =
  payload?.tool_input?.file_path ??
  payload?.tool_input?.notebook_path ??
  payload?.tool_input?.path ??
  null;

if (filePath === null) {
  // A payload that did not parse is not the same as a tool call with no file.
  // The first means we could not tell what was being written and must refuse;
  // the second means there is genuinely nothing to check.
  if (stdinFailed) {
    refuse(
      'the PreToolUse payload could not be read, so this write could not be checked.\\n' +
        '       Refusing it: avise does not approve writes it has not looked at.\\n' +
        '       Run \`avise doctor\`, or set AVISE_OVERRIDE=1 for this one write.',
    );
  }
  process.exit(0);
}

const agent = process.env.AVISE_AGENT_ID ?? process.env.AVISE_AGENT ?? '';
if (agent === '') {
  refuse(
    'AVISE_AGENT_ID is not set, so this write cannot be checked against a claim.\\n' +
      '       Call register_agent and export the agent_id as AVISE_AGENT_ID, or run\\n' +
      '       \`avise init\` without --strict to keep avise advisory.',
  );
}

const override = (process.env.AVISE_OVERRIDE ?? '') !== '';
// fileURLToPath, not URL.pathname: on Windows the latter yields "/C:/..." and
// node resolves that against the drive, giving "C:\C:\...". The shim then
// cannot find the guard at all — and because this hook fails closed, that
// would block every write in the repository while reporting it as a refusal.
const args = [
  fileURLToPath(new URL('./guard-cli.mjs', import.meta.url)),
  'guard',
  '--agent',
  agent,
  '--file',
  filePath,
];
if (override) args.push('--override');

const result = spawnSync(process.execPath, args, { encoding: 'utf8' });

if (result.stderr) process.stderr.write(result.stderr);
if (result.stdout) process.stderr.write(result.stdout);

if (result.error || result.signal !== null || typeof result.status !== 'number') {
  refuse(
    'the guard could not run (' +
      String(result.error?.message ?? result.signal ?? 'no exit status') +
      '), so this write could not be checked.\\n' +
      '       Refusing it. This is NOT "no claim covers this file" — avise could\\n' +
      '       not reach a verdict at all. Run \`avise doctor\` to find out why.',
  );
}

// Exit 0 is the only allowance. 1 is a refusal, 3 means the referee could not
// decide, 2 means we called it wrong — none of those is permission.
process.exit(result.status === 0 ? 0 : 2);
`;

/**
 * The git pre-commit hook. Fails when a staged file is not covered by a held
 * claim.
 *
 * Fails *open*, which is the inverse of the write hook above and is
 * deliberate: see the asymmetry table at the top of this file. Opt-in, and
 * skippable with AVISE_SKIP=1 — a skip is allowed and recorded, because an
 * escape hatch nobody can measure is an escape hatch everybody uses.
 */
export function preCommitHook(guardInvocation: string = 'avise "$@"'): string {
  return `#!/bin/sh
# Installed by \`avise init --strict\`.
# Fails the commit when a staged file is not covered by a held avise claim.
#
# FAILS OPEN. If avise cannot be reached, the commit proceeds. This is the
# inverse of the PreToolUse write hook, which fails closed, and the difference
# is the design rather than an oversight:
#
#   a write  avise could not check -> REFUSED. The referee must not approve
#            what it could not see.
#   a commit avise could not check -> ALLOWED. A broken referee must never
#            stop a person from saving their work.
#
# Skip once:  AVISE_SKIP=1 git commit ...   (allowed, and recorded as an
#                                            override — see \`avise doctor\`)
# Remove:     rm .git/hooks/pre-commit  (or restore pre-commit.avise-backup)

AGENT="\${AVISE_AGENT_ID:-\$AVISE_AGENT}"

# The guard, as resolved when \`avise init --strict\` ran, so this hook does
# not depend on "avise" being on PATH inside whatever shell git spawns. A
# command this hook cannot find makes every check exit 127, which it allows —
# correctly, since it fails open, but a commit check that never runs is
# enforcement in name only.
#
# A function rather than a variable: an interpreter path can contain spaces,
# and an unquoted "$VAR" holding a quoted command splits on them instead of
# honouring the quotes. Set AVISE_GUARD to a single command on PATH to
# override.
avise_guard() {
  if [ -n "$AVISE_GUARD" ]; then
    "$AVISE_GUARD" "$@"
  else
    ${guardInvocation}
  fi
}

if [ -n "$AVISE_SKIP" ]; then
  # Allowed, and recorded. A skip is a human rejecting avise's verdict in the
  # moment, and that is the single most useful thing avise can learn about
  # itself: if this happens often, the matrix is wrong. Recording must never
  # be able to fail the commit, hence the redirects and the lack of a status
  # check.
  if [ -n "$AGENT" ]; then
    for FILE in $(git diff --cached --name-only --diff-filter=ACMR); do
      avise_guard guard --agent "$AGENT" --file "$FILE" --override >/dev/null 2>&1 || true
    done
  fi
  echo "avise: AVISE_SKIP=1 — committing without checking claims." >&2
  echo "       Recorded as an override. If you need this often, avise is" >&2
  echo "       refusing writes it should allow: run \\\`avise doctor\\\`." >&2
  exit 0
fi

if [ -z "$AGENT" ]; then
  # No agent id means a human is committing, not a coordinated agent. avise
  # coordinates agents; it does not police people. Allow it, and say why.
  echo "avise: AVISE_AGENT_ID is not set, so this commit was not checked against" >&2
  echo "       any claim. That is expected for a human commit. An agent should" >&2
  echo "       export the agent_id that register_agent returned." >&2
  exit 0
fi

FAILED=""
for FILE in $(git diff --cached --name-only --diff-filter=ACMR); do
  avise_guard guard --agent "$AGENT" --file "$FILE" >/dev/null 2>&1
  STATUS=$?
  case "$STATUS" in
    0)
      # Covered by a claim this agent holds, or exempted by [paths] policy.
      ;;
    1)
      # A definite "no claim covers this file". The referee looked and said no.
      FAILED="$FAILED  $FILE
"
      ;;
    *)
      # 3 (the referee could not decide), 2 (we called it wrong), or anything
      # a future version adds. Fail open: a broken check must not stop the
      # commit. Over-blocking a commit is what gets avise uninstalled, and
      # then the write hook — which does fail closed — goes with it.
      echo "avise: could not check $FILE (guard exited $STATUS); allowing the commit." >&2
      echo "       Run \\\`avise doctor\\\` to find out why." >&2
      ;;
  esac
done

if [ -n "$FAILED" ]; then
  echo "avise: these staged files are not covered by a claim you hold:" >&2
  printf '%s' "$FAILED" >&2
  echo "" >&2
  echo "       Why, for any one of them:" >&2
  echo "         avise guard --explain <path>" >&2
  echo "       Declare and claim them first:" >&2
  echo "         declare_intent, then claim_scope" >&2
  echo "       Or commit anyway with: AVISE_SKIP=1 git commit ..." >&2
  exit 1
fi

exit 0
`;
}

/**
 * The hook as published, calling whatever `avise` is on PATH.
 *
 * `avise init --strict` writes a version with the path resolved instead; this
 * is what the package documents and what the tests read.
 */
export const PRE_COMMIT_HOOK = preCommitHook();
