import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * A source-level guard against command injection in the terminal commands.
 *
 * The first version of `avise: Run an Agent Here…` built a command line and
 * escaped `"` in the prompt. CodeQL caught it: nothing escaped the backslash,
 * so a prompt containing `\"` closed the string early and the rest reached
 * the shell. A Windows path ending in `\` broke it without any malice at all.
 *
 * The fix was structural — `shellPath` plus a `shellArgs` array, which hands
 * argv to the process with no shell in between — and a structural fix
 * deserves a structural test. Asserting on behaviour is not possible here:
 * `createTerminal` only exists inside an editor. So this reads the source and
 * refuses the shapes that reintroduce the bug.
 */

// CommonJS output, so __dirname rather than import.meta.dirname.
const SRC = join(__dirname, '..', 'src');

function sources(): Array<[string, string]> {
  return readdirSync(SRC)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => [f, readFileSync(join(SRC, f), 'utf8')]);
}

test('no source sends a command line to a terminal', () => {
  // `sendText` writes a string into a shell, which means the string is parsed
  // as a command. There is no safe way to build one from a prompt the user
  // typed, so the call is banned outright rather than reviewed each time.
  for (const [name, text] of sources()) {
    assert.ok(!text.includes('sendText'), `${name} uses terminal.sendText; use shellArgs instead`);
  }
});

test('exactly one place creates a terminal, and it passes an argv array', () => {
  const hits = sources().filter(([, text]) => text.includes('createTerminal('));
  assert.equal(hits.length, 1, 'terminal creation must stay in one reviewed place');
  const [, text] = hits[0] as [string, string];
  assert.ok(text.includes('shellArgs'), 'the terminal must be given argv, not a command line');
  assert.ok(text.includes('shellPath'), 'the executable must be named directly, not via a shell');
});

test('no source escapes quotes by hand', () => {
  // The pattern that was wrong: `.replace(/"/g, '\\"')`. Escaping quotes by
  // hand is only ever done to build a command line, which is the thing being
  // prevented; and every such escape is incomplete until it also handles the
  // backslash, which is the bug CodeQL found.
  const quoteEscape = /replace\(\s*\/["'`]\/g/;
  for (const [name, text] of sources()) {
    assert.ok(!quoteEscape.test(text), `${name} escapes quotes by hand; build argv instead`);
  }
});

test('the executable from settings is never interpolated into a string', () => {
  // `avise.path` comes from a settings file, which is not a place to accept
  // shell metacharacters from. It may be passed as argv[0] and nowhere else.
  for (const [name, text] of sources()) {
    assert.ok(
      !/\$\{\s*(cfg\.command|settings\(\)\.command)\s*\}/.test(text),
      `${name} interpolates the configured executable into a string`,
    );
  }
});
