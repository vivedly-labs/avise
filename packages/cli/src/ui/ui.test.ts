import assert from 'node:assert/strict';
import test from 'node:test';
import { detectCapabilities, PLAIN } from './capabilities.js';
import { Ui } from './components.js';
import { displayWidth, Painter, stripAnsi, truncate, wrap } from './style.js';
import { isKnownTheme, resolveTheme, THEMES } from './theme.js';

const tty = (env: NodeJS.ProcessEnv = {}): ReturnType<typeof detectCapabilities> =>
  detectCapabilities({ env: { COLORTERM: 'truecolor', ...env }, isTTY: true, columns: 80 });

// ------------------------------------------------------------- capabilities

test('a pipe gets no colour, whatever the terminal claims', () => {
  const caps = detectCapabilities({
    env: { COLORTERM: 'truecolor', TERM: 'xterm-256color' },
    isTTY: false,
    columns: 200,
  });
  assert.equal(caps.level, 0, 'escape codes must not reach a file or another program');
  assert.equal(caps.interactive, false);
});

test('NO_COLOR is honoured, and FORCE_COLOR overrides it', () => {
  assert.equal(tty({ NO_COLOR: '1' }).level, 0);
  // Someone setting FORCE_COLOR is answering exactly this question, and
  // should not have to unset something else as well.
  assert.equal(tty({ NO_COLOR: '1', FORCE_COLOR: '3' }).level, 3);
  // Empty is not set, per no-color.org.
  assert.notEqual(tty({ NO_COLOR: '' }).level, 0);
});

test('colour level is read from what the terminal advertises', () => {
  assert.equal(tty({ COLORTERM: 'truecolor' }).level, 3);
  assert.equal(tty({ COLORTERM: '', WT_SESSION: 'x' }).level, 3);
  assert.equal(tty({ COLORTERM: '', TERM: 'xterm-256color' }).level, 2);
  assert.equal(tty({ COLORTERM: '', TERM: 'xterm' }).level, 1);
  assert.equal(tty({ COLORTERM: '', TERM: 'dumb' }).level, 0);
});

test('CI keeps colour but loses animation', () => {
  const caps = tty({ CI: 'true' });
  assert.ok(caps.level > 0, 'a CI log renders colour fine');
  assert.equal(
    caps.interactive,
    false,
    'a spinner in CI is thousands of carriage returns in a file someone has to read',
  );
});

test('width is clamped, so a rule is never absurd', () => {
  assert.equal(detectCapabilities({ env: {}, isTTY: true, columns: 400 }).width, 120);
  assert.equal(detectCapabilities({ env: {}, isTTY: true, columns: 10 }).width, 40);
  assert.equal(detectCapabilities({ env: {}, isTTY: true, columns: undefined }).width, 80);
});

// -------------------------------------------------------------------- style

test('at level 0 every painter call returns its input byte for byte', () => {
  const p = new Painter({ level: 0 });
  const theme = resolveTheme('aurora');
  assert.equal(p.fg('hello', theme.ok), 'hello');
  assert.equal(p.bg('hello', theme.ok), 'hello');
  assert.equal(p.attr('hello', { bold: true }), 'hello');
  assert.equal(p.gradient('hello', theme.brand, theme.brandAlt), 'hello');
  assert.equal(p.enabled, false);
});

test('colour downgrades rather than disappearing', () => {
  const theme = resolveTheme('aurora');
  const truecolor = new Painter({ level: 3 }).fg('x', theme.ok);
  const cube = new Painter({ level: 2 }).fg('x', theme.ok);
  const basic = new Painter({ level: 1 }).fg('x', theme.ok);

  assert.match(truecolor, /38;2;74;222;128/);
  assert.match(cube, /38;5;\d+/);
  assert.match(basic, /\u001b\[9?\d+m/);
  for (const s of [truecolor, cube, basic]) assert.equal(stripAnsi(s), 'x');
});

test('a gradient flattens below truecolor rather than banding', () => {
  const theme = resolveTheme('aurora');
  // Across a short word the 256-cube quantises to two or three bands, which
  // reads as a rendering fault. A flat brand colour is the better downgrade.
  const banded = new Painter({ level: 2 }).gradient('avise', theme.brand, theme.brandAlt);
  assert.equal((banded.match(/38;5;/g) ?? []).length, 1);
});

test('width counts columns, not code units', () => {
  assert.equal(displayWidth('abc'), 3);
  assert.equal(displayWidth('\u001b[31mabc\u001b[0m'), 3, 'escapes occupy no columns');
  // The repository this ships from lives under a path with Japanese in it,
  // so a table that measured these as one column each would be misaligned
  // for its own authors.
  assert.equal(displayWidth('ドキュメント'), 12);
  assert.equal(displayWidth('á'), 1, 'a combining mark adds no column');
});

test('truncate keeps colour on the cells long enough to need it', () => {
  const red = '\u001b[31mabcdefghij\u001b[0m';
  const cut = truncate(red, 5);
  assert.equal(displayWidth(cut), 5);
  assert.match(cut, /\u001b\[31m/, 'the longest cell must not be the only uncoloured one');
  assert.ok(cut.endsWith('\u001b[0m'), 'a cut must not leak colour onto the rest of the line');
});

test('a path truncates from the left, where the useful part is at the end', () => {
  const cut = truncate('/a/very/long/path/to/pay.ts', 12, 'start');
  assert.equal(displayWidth(cut), 12);
  assert.ok(cut.endsWith('pay.ts'), 'cutting the tail would make every path identical');
});

test('wrap breaks on words and keeps paragraph breaks', () => {
  assert.deepEqual(wrap('one two three four', 9), ['one two', 'three', 'four']);
  assert.deepEqual(wrap('a\n\nb', 10), ['a', '', 'b']);
});

// --------------------------------------------------------------------- theme

test('an unknown theme falls back instead of failing', () => {
  // Someone running `avise status` wants their agents' state, not a lecture
  // about an environment variable. doctor is where a bad name gets reported.
  assert.equal(resolveTheme('nope').name, 'aurora');
  assert.equal(resolveTheme(undefined).name, 'aurora');
  assert.equal(resolveTheme('  EMBER ').name, 'ember');
  assert.equal(isKnownTheme('nope'), false);
});

test('every theme defines every role', () => {
  const roles = [
    'text',
    'muted',
    'border',
    'brand',
    'brandAlt',
    'ok',
    'warn',
    'danger',
    'active',
    'accent',
  ] as const;
  for (const theme of THEMES.values()) {
    for (const role of roles) {
      const c = theme[role];
      assert.ok(c, `${theme.name} is missing ${role}`);
      for (const ch of [c.r, c.g, c.b]) {
        assert.ok(Number.isInteger(ch) && ch >= 0 && ch <= 255, `${theme.name}.${role}`);
      }
    }
  }
});

// ---------------------------------------------------------------- components

test('plain rendering emits no escape sequences anywhere', () => {
  const u = new Ui(PLAIN, resolveTheme('aurora'));
  const out = [
    u.rule('title'),
    u.heading('agents', 2),
    ...u.panel(['body'], { title: 'p' }),
    ...u.table(['A', 'B'], [['1', '2']]),
    u.badge('BLOCKED', u.theme.danger),
    u.meter(0.5, 10, u.theme.ok),
    u.statusLine('error', 'broken', 'detail'),
    ...u.wordmark('tagline'),
  ].join('\n');
  assert.equal(stripAnsi(out), out, 'the plain path is the same rendering with the paint removed');
  assert.match(u.badge('X', u.theme.ok), /\[X\]/, 'a background with no colour is invisible');
});

test('a table stays inside the terminal and keeps its columns aligned', () => {
  const u = new Ui({ ...PLAIN, width: 40 }, resolveTheme('aurora'));
  const rows = u.table(
    ['NAME', 'PATH'],
    [
      ['short', '/a/very/long/path/that/will/not/fit/at/all'],
      ['a-much-longer-name', '/b'],
    ],
  );
  for (const line of rows) {
    assert.ok(displayWidth(line) <= 40, `line overflows: ${JSON.stringify(line)}`);
  }
  // Column two starts at the same column on every row, including the header.
  const starts = rows.map((l) => l.indexOf(l.trimStart().split(/\s{2,}/)[1] ?? ''));
  assert.equal(new Set(starts).size, 1, 'a drifting column is the bug colour padding causes');
});

test('coloured cells do not shift the columns to their right', () => {
  const u = new Ui({ ...PLAIN, level: 3, width: 60 }, resolveTheme('aurora'));
  const rows = u.table(
    ['A', 'B'],
    [
      [u.ok('yes'), 'tail'],
      ['no', 'tail'],
    ],
  );
  const widths = rows.map((l) => displayWidth(l));
  assert.equal(widths[1], widths[2], 'the colour must cost no columns');
});

test('a panel is exactly the terminal width on every line', () => {
  const u = new Ui({ ...PLAIN, width: 50 }, resolveTheme('aurora'));
  for (const line of u.panel(['short', 'x'.repeat(200)], { title: 'wide' })) {
    assert.equal(displayWidth(line), 50);
  }
});

test('a meter never exceeds its width, at either extreme', () => {
  const u = new Ui({ ...PLAIN, level: 3 }, resolveTheme('aurora'));
  for (const f of [-1, 0, 0.001, 0.5, 0.999, 1, 2]) {
    assert.equal(displayWidth(u.meter(f, 12, u.theme.ok)), 12, `fraction ${f}`);
  }
});

test('ascii mode swaps the glyphs rather than dropping them', () => {
  const uni = new Ui({ ...PLAIN, unicode: true }, resolveTheme('aurora'));
  const ascii = new Ui({ ...PLAIN, unicode: false }, resolveTheme('aurora'));
  assert.equal(uni.g.ok, '●');
  assert.equal(ascii.g.ok, '*');
  assert.ok(ascii.rule('x').includes('-'));
  // Every ascii glyph has to be representable in one byte, or the fallback
  // fails on exactly the terminals it exists for.
  for (const v of Object.values(ascii.g)) {
    const items = Array.isArray(v) ? v : [v];
    for (const s of items) {
      assert.ok(/^[\x20-\x7e]*$/.test(s as string), `non-ascii fallback glyph: ${String(s)}`);
    }
  }
});
