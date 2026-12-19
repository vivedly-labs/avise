import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLAUDE_GUARD_SHIM,
  CLAUDE_HOOK_MATCHER,
  claudeHookEntry,
  PRE_COMMIT_HOOK,
} from './templates.js';

test('the Claude Code matcher covers every write-shaped tool', () => {
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
    assert.match(CLAUDE_HOOK_MATCHER, new RegExp(`\\b${tool}\\b`), `${tool} must be matched`);
  }
  // Read-shaped tools must not be intercepted: avise gates writes, not reads.
  for (const tool of ['Read', 'Grep', 'Glob', 'Bash']) {
    assert.doesNotMatch(CLAUDE_HOOK_MATCHER, new RegExp(`\\b${tool}\\b`));
  }
});

test('claudeHookEntry produces a settings.json entry with the given command', () => {
  const entry = claudeHookEntry('node /abs/path/shim.mjs');
  assert.equal(entry.matcher, CLAUDE_HOOK_MATCHER);
  assert.equal(entry.hooks.length, 1);
  assert.equal(entry.hooks[0]!.type, 'command');
  assert.equal(entry.hooks[0]!.command, 'node /abs/path/shim.mjs');
});

test('the PreToolUse shim fails CLOSED on its own errors', () => {
  // The inverse of the commit hook below, and the single most important line
  // in this package. A write avise could not check has not been approved by
  // avise: it has not been looked at. Exiting 0 there would report "checked,
  // allowed" about a file the referee never saw, and would make the one
  // guarantee avise sells conditional on the ledger never being corrupt.
  assert.match(CLAUDE_GUARD_SHIM, /FAILS CLOSED/);
  assert.match(
    CLAUDE_GUARD_SHIM,
    /if \(result\.error \|\| result\.signal !== null \|\| typeof result\.status !== 'number'\)/,
    'every way the guard can fail to produce an exit status must refuse',
  );
  assert.match(
    CLAUDE_GUARD_SHIM,
    /refuse\(\s*'the guard could not run/,
    'the refusal names the real reason, not "no claim covers this file"',
  );
  // An unparseable payload is not the same as a tool call with no file: the
  // first means we could not tell what was being written.
  assert.match(CLAUDE_GUARD_SHIM, /stdinFailed = true/);
  assert.match(CLAUDE_GUARD_SHIM, /the PreToolUse payload could not be read/);
  assert.doesNotMatch(
    CLAUDE_GUARD_SHIM,
    /fails? open/i,
    'the write hook must not describe itself as failing open anywhere',
  );
});

test('the shim offers every escape hatch except uninstalling', () => {
  // A refusal with no way out is a refusal that gets the hook deleted. The
  // ways out are ordered by how little enforcement they cost.
  assert.match(CLAUDE_GUARD_SHIM, /Declare and claim the scope/);
  assert.match(CLAUDE_GUARD_SHIM, /\[paths\] in \.avise\/policy\.toml/);
  assert.match(CLAUDE_GUARD_SHIM, /AVISE_OVERRIDE=1/);
  assert.match(CLAUDE_GUARD_SHIM, /Uninstalling is not on that list/);
  // And the override reaches the guard, so it is counted rather than silent.
  assert.match(CLAUDE_GUARD_SHIM, /args\.push\('--override'\)/);
});

test('the two hooks are asymmetric, and each says so where the other can be read', () => {
  // Whoever changes one of these has to read why the other is different.
  assert.match(CLAUDE_GUARD_SHIM, /a commit avise could not check -> ALLOWED/);
  assert.match(PRE_COMMIT_HOOK, /a write {2}avise could not check -> REFUSED/);
});

test('the PreToolUse shim reads the file path from every field Claude Code uses', () => {
  for (const field of ['file_path', 'notebook_path', 'path']) {
    assert.match(CLAUDE_GUARD_SHIM, new RegExp(`tool_input\\?\\.${field}`));
  }
  assert.match(CLAUDE_GUARD_SHIM, /AVISE_AGENT_ID/);
  assert.match(CLAUDE_GUARD_SHIM, /process\.exit\(result\.status === 0 \? 0 : 2\)/);
});

test('the shim explains itself when the agent id is missing', () => {
  // Blocking with no explanation would leave the agent stuck with no way out.
  assert.match(CLAUDE_GUARD_SHIM, /AVISE_AGENT_ID is not set/);
  assert.match(CLAUDE_GUARD_SHIM, /Call register_agent/);
  assert.match(CLAUDE_GUARD_SHIM, /without --strict to keep avise advisory/);
});

test('the pre-commit hook fails OPEN when the guard cannot run', () => {
  // The inverse of the write hook, deliberately. A broken referee must never
  // stop a person from saving their work: the cost of over-blocking a commit
  // is somebody's afternoon, and the cost of doing it twice is avise being
  // uninstalled — taking the write hook, which does fail closed, with it.
  assert.match(PRE_COMMIT_HOOK, /FAILS OPEN/);
  assert.match(PRE_COMMIT_HOOK, /case "\$STATUS" in/);
  assert.match(PRE_COMMIT_HOOK, /could not check \$FILE \(guard exited \$STATUS\); allowing the commit/);
  assert.match(PRE_COMMIT_HOOK, /Fail open: a broken check must not stop the/);

  // The catch-all arm is what makes it fail open. If this ever becomes
  // `exit 1`, the asymmetry is gone, and this assertion is the only thing in
  // the repository that would say so.
  const catchAll = /\*\)([\s\S]*?)\s*esac/.exec(PRE_COMMIT_HOOK);
  assert.ok(catchAll, 'the catch-all arm exists');
  assert.doesNotMatch(catchAll[1]!, /exit 1/);

  // Only a definite exit 1 — "the referee looked and said no" — stops it.
  assert.match(PRE_COMMIT_HOOK, /A definite "no claim covers this file"/);
});

test('AVISE_SKIP allows the commit and records it as an override', () => {
  // An escape hatch nobody can measure is an escape hatch everybody uses.
  assert.match(PRE_COMMIT_HOOK, /--override >\/dev\/null 2>&1 \|\| true/);
  assert.match(PRE_COMMIT_HOOK, /Recorded as an override/);
  assert.match(
    PRE_COMMIT_HOOK,
    /if \[ -n "\$AVISE_SKIP" \][\s\S]*?exit 0/,
    'a skip must allow the commit',
  );
  // Recording must never be able to fail the commit it is recording.
  assert.match(PRE_COMMIT_HOOK, /Recording must never\n\s*#\s*be able to fail the commit/);
});

test('the pre-commit hook does not police human commits', () => {
  // No agent id means a person is committing. avise coordinates agents.
  assert.match(PRE_COMMIT_HOOK, /AVISE_AGENT_ID is not set/);
  assert.match(PRE_COMMIT_HOOK, /expected for a human commit/);
  assert.match(
    PRE_COMMIT_HOOK,
    /That is expected for a human commit[\s\S]*?exit 0/,
    'a missing agent id must allow the commit, not block it',
  );
});

test('the pre-commit hook checks staged files and never traps a human', () => {
  assert.match(PRE_COMMIT_HOOK, /^#!\/bin\/sh/);
  assert.match(PRE_COMMIT_HOOK, /git diff --cached --name-only --diff-filter=ACMR/);
  assert.match(PRE_COMMIT_HOOK, /avise_guard guard --agent/);
  // The command is resolved at install time rather than assumed on PATH: a
  // guard the hook cannot find exits 127, which this hook allows, and a
  // commit check that never runs is enforcement in name only.
  // A function, not a variable: an interpreter path can contain spaces, and an
  // unquoted "$VAR" holding a quoted command splits on them instead of
  // honouring the quotes — which made every check exit 127.
  assert.match(PRE_COMMIT_HOOK, /^avise_guard\(\) \{$/m);
  assert.match(PRE_COMMIT_HOOK, /"\$AVISE_GUARD" "\$@"/);
  assert.match(PRE_COMMIT_HOOK, /^ {4}avise "\$@"$/m, 'the published default is PATH');

  // An escape hatch, documented in the hook itself.
  assert.match(PRE_COMMIT_HOOK, /if \[ -n "\$AVISE_SKIP" \]/);
  assert.match(PRE_COMMIT_HOOK, /AVISE_SKIP=1 git commit/);
  assert.match(PRE_COMMIT_HOOK, /# Remove: {5}rm \.git\/hooks\/pre-commit/);

  // Diagnostics go to stderr, so they are visible during a failed commit.
  assert.match(PRE_COMMIT_HOOK, /not covered by a claim you hold:" >&2/);
  assert.match(PRE_COMMIT_HOOK, /declare_intent, then claim_scope/);
  // And it points at the command that answers "why", before the next commit.
  assert.match(PRE_COMMIT_HOOK, /avise guard --explain <path>/);
});

test('neither hook is installed by default: both are opt-in', () => {
  for (const template of [CLAUDE_GUARD_SHIM, PRE_COMMIT_HOOK]) {
    assert.match(template, /avise init --strict/, 'each hook says what installed it');
  }
});
