/**
 * The commit trailer that records which intent a commit was made under.
 *
 * A trailer rather than a free-form line, so `git interpret-trailers` and
 * `%(trailers:key=Avise-Intent)` both see it. That is the whole value: the
 * coordination record stops living only in `.avise/ledger.db` -- which is
 * local, gitignored, and gone the moment somebody clones fresh -- and starts
 * living in history, where `git blame` can still answer "which agent wrote
 * this, under what declared intent" with avise uninstalled.
 */
export const AVISE_INTENT_TRAILER = 'Avise-Intent';

/**
 * Hook templates. Both are opt-in: the default `avise init` leaves the system
 * advisory, because a false positive that blocks a legitimate write is the
 * fastest way to get the tool uninstalled.
 *
 * These are templates rather than code the hooks import, so that a user can
 * read exactly what will run before `--strict` installs it.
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
 * It fails *open* on its own errors — if the shim itself breaks, writes
 * continue. Only a real "no claim covers this file" answer blocks.
 */
export const CLAUDE_GUARD_SHIM = `#!/usr/bin/env node
// Installed by \`avise init --strict\`. Claude Code PreToolUse hook for
// Write/Edit: blocks a write that no held avise claim covers.
//
// Fails open on its own errors: a broken hook must not stop all work. Only a
// definite "nothing covers this file" answer blocks the write.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function readStdin() {
  try {
    return JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return null;
  }
}

const payload = readStdin();
const filePath =
  payload?.tool_input?.file_path ??
  payload?.tool_input?.notebook_path ??
  payload?.tool_input?.path ??
  null;

// Nothing to check: let it through.
if (!filePath) process.exit(0);

const agent = process.env.AVISE_AGENT_ID ?? process.env.AVISE_AGENT ?? '';
if (agent === '') {
  process.stderr.write(
    'avise: AVISE_AGENT_ID is not set, so this write cannot be checked against a claim.\\n' +
      'Call register_agent and export the agent_id as AVISE_AGENT_ID, or run ' +
      '\`avise init\` without --strict to keep avise advisory.\\n',
  );
  process.exit(2);
}

const result = spawnSync(
  process.execPath,
  [new URL('./guard-cli.mjs', import.meta.url).pathname, '--agent', agent, '--file', filePath],
  { encoding: 'utf8' },
);

if (result.error) {
  // The guard could not run at all. Fail open.
  process.exit(0);
}
if (result.stderr) process.stderr.write(result.stderr);
if (result.stdout) process.stderr.write(result.stdout);
process.exit(result.status === 0 ? 0 : 2);
`;

/**
 * The git pre-commit hook. Fails when a staged file is not covered by a held
 * claim. Opt-in, and skippable with AVISE_SKIP=1 for the cases a human
 * legitimately needs to commit outside the flow.
 */
export const PRE_COMMIT_HOOK = `#!/bin/sh
# Installed by \`avise init --strict\`.
# Fails the commit when a staged file is not covered by a held avise claim.
#
# Skip once:  AVISE_SKIP=1 git commit ...
# Remove:     rm .git/hooks/pre-commit  (or restore pre-commit.avise-backup)

if [ -n "$AVISE_SKIP" ]; then
  exit 0
fi

AGENT="\${AVISE_AGENT_ID:-\$AVISE_AGENT}"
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
  avise guard --agent "$AGENT" --file "$FILE" >/dev/null 2>&1
  STATUS=$?
  case "$STATUS" in
    0)
      # Covered by a claim this agent holds.
      ;;
    1)
      # A definite "no claim covers this file".
      FAILED="$FAILED  $FILE
"
      ;;
    *)
      # The guard could not run at all (not installed, not on PATH, usage
      # error). Fail open: a broken check must not stop the commit. Blocking
      # here would over-block, and over-blocking is what gets avise uninstalled.
      echo "avise: could not check $FILE (guard exited $STATUS); allowing the commit." >&2
      echo "       Run \\\`avise doctor\\\` to find out why." >&2
      ;;
  esac
done

if [ -n "$FAILED" ]; then
  echo "avise: these staged files are not covered by a claim you hold:" >&2
  printf '%s' "$FAILED" >&2
  echo "" >&2
  echo "       Declare and claim them first:" >&2
  echo "         declare_intent, then claim_scope" >&2
  echo "       Or commit anyway with: AVISE_SKIP=1 git commit ..." >&2
  exit 1
fi

exit 0
`;

/**
 * `prepare-commit-msg`: stamp the commit with the intent it was made under.
 *
 * The coordination record otherwise dies with the ledger. `.avise/ledger.db` is
 * local state and gitignored, so six months from now the question "which agent
 * wrote this line, and what had it declared?" has no answer. A trailer puts
 * that answer in history permanently, readable with nothing but git:
 *
 *     git log --grep="Avise-Intent" --format="%h %s %(trailers:key=Avise-Intent)"
 *
 * Four properties this hook must have, and all four are why it is this short:
 *
 *  - **It never fails a commit.** Every failure path exits 0. A hook that
 *    blocks a commit because avise was not running is a hook people uninstall,
 *    and then the pre-commit guard goes with it.
 *  - **It is silent when there is nothing to say.** No agent id means a human
 *    is committing; no open intent means the agent has not declared anything.
 *    Neither is an error and neither gets a message, because a hook that
 *    narrates on every ordinary commit trains people to stop reading it.
 *  - **`git interpret-trailers` does the writing.** Placement in a commit
 *    message is genuinely fiddly -- the trailer block is the last paragraph,
 *    unless the message is one line, unless there are comments after it -- and
 *    git already knows all of that. Appending the line by hand is how a
 *    trailer ends up inside the body, where no parser will find it, or below
 *    the comment block, where it is stripped entirely.
 *  - **It does not clobber other trailers.** `Signed-off-by` in particular
 *    survives: `interpret-trailers` adds into the same block rather than
 *    replacing it, and `--if-exists doNothing` means an amend or a rebase does
 *    not stack a second copy of the same id.
 *
 * `$2` is the source git gives for the message: `merge`, `squash` and `commit`
 * (an amend or a `-c` reuse) are skipped. A merge commit was not made under
 * anybody's intent, and amending a commit that already carries its trailer
 * should leave it exactly as it is.
 */
export const PREPARE_COMMIT_MSG_HOOK = `#!/bin/sh
# Installed by \`avise init --strict\`.
# Records which declared intent a commit was made under, as a git trailer.
#
# Skip once:  AVISE_SKIP=1 git commit ...
# Remove:     rm .git/hooks/prepare-commit-msg

if [ -n "$AVISE_SKIP" ]; then
  exit 0
fi

MSG_FILE="$1"
SOURCE="$2"
[ -f "$MSG_FILE" ] || exit 0

# A merge or squash message is not one agent's work, and an amend already
# carries whatever trailer it was given the first time.
case "$SOURCE" in
  merge|squash|commit) exit 0 ;;
esac

AGENT="\${AVISE_AGENT_ID:-\$AVISE_AGENT}"
# No agent id means a human is committing. Nothing to record, and nothing to
# say about it.
[ -n "$AGENT" ] || exit 0

# The ledger is asked rather than an environment variable trusted: a stale
# AVISE_INTENT_ID would stamp this commit with work that finished an hour ago,
# which is worse than no trailer at all.
TRAILER=$(avise intent --agent "$AGENT" --trailer 2>/dev/null) || exit 0
[ -n "$TRAILER" ] || exit 0

# git decides where a trailer goes, and \`--if-exists doNothing\` keeps a
# rebase from stacking a second copy. Other trailers, Signed-off-by included,
# are added into rather than replaced.
git interpret-trailers --in-place --if-exists doNothing \\
  --trailer "$TRAILER" "$MSG_FILE" 2>/dev/null || exit 0

exit 0
`;
