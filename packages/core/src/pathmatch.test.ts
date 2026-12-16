import assert from 'node:assert/strict';
import test from 'node:test';
import { firstMatch, matchesGlob } from './pathmatch.js';

test('* does not cross a directory boundary', () => {
  assert.ok(matchesGlob('a.lock', '*.lock'));
  assert.ok(!matchesGlob('src/a.lock', '*.lock'), '* must not swallow a slash');
  assert.ok(matchesGlob('src/a.lock', '*/*.lock'));
});

test('** crosses directory boundaries, and covers the directory itself', () => {
  assert.ok(matchesGlob('dist/a.js', 'dist/**'));
  assert.ok(matchesGlob('dist/deep/a.js', 'dist/**'));
  assert.ok(matchesGlob('dist', 'dist/**'), 'a pattern naming contents covers the directory');
  assert.ok(!matchesGlob('distant/a.js', 'dist/**'), 'a prefix is not a parent');
});

test('**/ in the middle may match nothing', () => {
  assert.ok(matchesGlob('a/x.lock', 'a/**/*.lock'));
  assert.ok(matchesGlob('a/b/c/x.lock', 'a/**/*.lock'));
  assert.ok(matchesGlob('x.lock', '**/*.lock'), 'a leading **/ matches the root too');
});

test('? matches exactly one character and never a slash', () => {
  assert.ok(matchesGlob('ab', 'a?'));
  assert.ok(!matchesGlob('abc', 'a?'));
  assert.ok(!matchesGlob('a/c', 'a?c'));
});

test('a dot is literal, so one pattern cannot widen into another extension', () => {
  assert.ok(matchesGlob('go.sum', 'go.sum'));
  assert.ok(!matchesGlob('goXsum', 'go.sum'), 'the . must not read as any-character');
});

test('regex metacharacters in a pattern are literal, not a sub-expression', () => {
  // A policy file is not a regex, and a pattern that behaved like one could
  // be widened by accident — `(a|b)` matching everything, say.
  assert.ok(matchesGlob('a+b.txt', 'a+b.txt'));
  assert.ok(!matchesGlob('ab.txt', 'a+b.txt'));
  assert.ok(matchesGlob('x(1).txt', 'x(1).txt'));
});

test('an empty pattern matches nothing, so a blank line cannot exempt the repo', () => {
  assert.ok(!matchesGlob('anything', ''));
  assert.ok(!matchesGlob('anything', '   '));
});

test('firstMatch returns the first pattern in order, not the most specific', () => {
  // Order is the only rule a human can check by reading the file top to
  // bottom, so it has to be the rule.
  assert.equal(firstMatch('dist/a.js', ['vendor/**', 'dist/**', 'dist/a.js']), 'dist/**');
  assert.equal(firstMatch('src/a.ts', ['dist/**']), null);
});
