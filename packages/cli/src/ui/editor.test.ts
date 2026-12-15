/**
 * The composer.
 *
 * The caret is drawn rather than placed by the terminal, so the one thing
 * that can go wrong is the caret disagreeing with the text — which looks like
 * the field eating characters. Most of these tests are about that agreement
 * surviving editing, history and a window narrower than the value.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { LineEditor } from './editor.js';
import type { Key } from './screen.js';

const ch = (c: string): Key => ({ ch: c, name: 'char', ctrl: false });
const ctrl = (c: string): Key => ({ ch: c, name: 'char', ctrl: true });
const named = (name: Key['name']): Key => ({ ch: '', name, ctrl: false });

function type(ed: LineEditor, text: string): void {
  for (const c of text) ed.handle(c === ' ' ? named('space') : ch(c));
}

test('typing builds a value and keeps the caret at its end', () => {
  const ed = new LineEditor();
  type(ed, 'fix the tests');
  assert.equal(ed.value, 'fix the tests');
  assert.equal(ed.cursor, 13);
});

test('backspace, arrows and insertion in the middle all agree', () => {
  const ed = new LineEditor();
  type(ed, 'abcd');
  ed.handle(named('left'));
  ed.handle(named('left'));
  ed.handle(ch('X'));
  assert.equal(ed.value, 'abXcd');
  assert.equal(ed.cursor, 3);
  ed.handle(named('backspace'));
  assert.equal(ed.value, 'abcd');
  assert.equal(ed.cursor, 2);
});

test('the cursor cannot leave the value', () => {
  const ed = new LineEditor();
  type(ed, 'ab');
  for (let i = 0; i < 10; i++) ed.handle(named('left'));
  assert.equal(ed.cursor, 0);
  ed.handle(named('backspace'));
  assert.equal(ed.value, 'ab', 'backspace at the start is a no-op, not a crash');
  for (let i = 0; i < 10; i++) ed.handle(named('right'));
  assert.equal(ed.cursor, 2);
});

test('the shell control keys do what muscle memory expects', () => {
  const ed = new LineEditor();
  type(ed, 'one two three');
  ed.handle(ctrl('w'));
  assert.equal(ed.value, 'one two ', 'ctrl-w kills the word behind the caret');
  ed.handle(ctrl('a'));
  assert.equal(ed.cursor, 0);
  ed.handle(ctrl('e'));
  assert.equal(ed.cursor, 8);
  ed.handle(ctrl('u'));
  assert.equal(ed.value, '', 'ctrl-u kills to the start');

  const ed2 = new LineEditor();
  type(ed2, 'keep drop');
  ed2.handle(ctrl('a'));
  for (let i = 0; i < 4; i++) ed2.handle(named('right'));
  ed2.handle(ctrl('k'));
  assert.equal(ed2.value, 'keep', 'ctrl-k kills to the end');
});

test('an unknown control key is passed back rather than swallowed', () => {
  // So the caller's own shortcuts keep working while a field has focus.
  const ed = new LineEditor();
  assert.equal(ed.handle(ctrl('z')), 'pass');
  assert.equal(ed.value, '');
});

test('ctrl-c empties a non-empty line and cancels an empty one', () => {
  // Quitting on it would mean a half-typed prompt could tear down the view
  // and the agents with it. Every shell behaves this way.
  const ed = new LineEditor();
  type(ed, 'half a thought');
  assert.equal(ed.handle({ ch: '', name: 'ctrl-c', ctrl: true }), 'edit');
  assert.equal(ed.value, '');
  assert.equal(ed.handle({ ch: '', name: 'ctrl-c', ctrl: true }), 'cancel');
});

test('enter submits and escape cancels', () => {
  const ed = new LineEditor();
  type(ed, 'go');
  assert.equal(ed.handle(named('enter')), 'submit');
  assert.equal(ed.handle(named('escape')), 'cancel');
});

test('commit files the line in history and empties the field', () => {
  const ed = new LineEditor();
  type(ed, 'first');
  assert.equal(ed.commit(), 'first');
  assert.equal(ed.value, '');
  assert.deepEqual(ed.history(), ['first']);
});

test('history collapses a repeat and ignores blank lines', () => {
  const ed = new LineEditor();
  type(ed, 'same');
  ed.commit();
  type(ed, 'same');
  ed.commit();
  type(ed, '   ');
  ed.commit();
  assert.deepEqual(ed.history(), ['same'], 'one slot, not three');
});

test('walking back through history preserves the draft and returns to it', () => {
  const ed = new LineEditor({ history: ['older', 'newer'] });
  type(ed, 'draft');
  ed.handle(named('up'));
  assert.equal(ed.value, 'newer');
  ed.handle(named('up'));
  assert.equal(ed.value, 'older');
  ed.handle(named('up'));
  assert.equal(ed.value, 'older', 'the top of history is the top');
  ed.handle(named('down'));
  assert.equal(ed.value, 'newer');
  ed.handle(named('down'));
  assert.equal(ed.value, 'draft', 'and the draft comes back');
});

test('down at the bottom of history does nothing', () => {
  const ed = new LineEditor({ history: ['a'] });
  ed.handle(named('down'));
  assert.equal(ed.value, '');
});

test('typing abandons the history walk', () => {
  const ed = new LineEditor({ history: ['recalled'] });
  ed.handle(named('up'));
  type(ed, '!');
  assert.equal(ed.value, 'recalled!');
  ed.handle(named('up'));
  assert.equal(ed.value, 'recalled', 'walks from the top again, not from the edit');
});

test('history is bounded', () => {
  const ed = new LineEditor({ historyLimit: 3 });
  for (const n of ['a', 'b', 'c', 'd', 'e']) {
    ed.set(n);
    ed.commit();
  }
  assert.deepEqual(ed.history(), ['c', 'd', 'e']);
});

test('an empty editor has an empty value and a visible caret', () => {
  const ed = new LineEditor();
  assert.ok(ed.isEmpty);
  const view = ed.view(20);
  assert.equal(view.text, '');
  assert.equal(view.caret, 0);
  assert.equal(view.scrolledLeft, false);
  assert.equal(view.scrolledRight, false);
});

// ------------------------------------------------------------------ the window

test('a value that fits is shown whole', () => {
  const ed = new LineEditor();
  type(ed, 'short');
  const view = ed.view(40);
  assert.equal(view.text, 'short');
  assert.equal(view.caret, 5);
});

test('a long value scrolls to keep the caret in the window', () => {
  const ed = new LineEditor();
  type(ed, 'x'.repeat(200));
  const view = ed.view(20);
  assert.ok(view.text.length <= 20, `${view.text.length} columns`);
  assert.ok(view.caret >= 0 && view.caret <= view.text.length, 'the caret is inside the slice');
  assert.equal(view.scrolledLeft, true);
  assert.equal(view.scrolledRight, false);

  ed.handle(ctrl('a'));
  const atStart = ed.view(20);
  assert.equal(atStart.caret, 0);
  assert.equal(atStart.scrolledLeft, false);
  assert.equal(atStart.scrolledRight, true);
});

test('the window is measured in columns, not characters', () => {
  // A prompt naming a path with CJK in it is twice as wide as its length. A
  // window sized by length overflows the row, and in a diffed full-screen
  // view an over-wide row wraps and shifts every line below it.
  const ed = new LineEditor();
  ed.set('ドキュメント'.repeat(10));
  for (const width of [8, 12, 20, 41]) {
    const view = ed.view(width);
    let columns = 0;
    for (const c of view.text) columns += (c.codePointAt(0) ?? 0) > 0x1100 ? 2 : 1;
    assert.ok(columns <= width, `width ${width}: slice is ${columns} columns`);
  }
});

test('the window never throws however absurd the width', () => {
  const ed = new LineEditor();
  type(ed, 'something');
  for (const width of [-5, 0, 1, 2, 3]) {
    assert.doesNotThrow(() => ed.view(width), `width ${width}`);
    const view = ed.view(width);
    assert.ok(view.caret >= 0);
  }
});

test('clear resets the caret as well as the value', () => {
  // A caret left past the end of an empty value renders at a negative offset.
  const ed = new LineEditor();
  type(ed, 'typed');
  ed.clear();
  assert.equal(ed.value, '');
  assert.equal(ed.cursor, 0);
  assert.equal(ed.view(20).caret, 0);
});
