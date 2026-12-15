import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHello, spawnShape } from './client.js';

test('parseHello accepts the line avise dash --json prints', () => {
  const line = JSON.stringify({
    url: 'http://127.0.0.1:7390/?t=abc',
    port: 7390,
    token: 'abc',
    repoRoot: 'C:\\repo',
    dbPath: 'C:\\repo\\.avise\\ledger.db',
  });
  const hello = parseHello(`${line}\n`);
  assert.ok(!('error' in hello));
  assert.equal(hello.port, 7390);
  assert.equal(hello.token, 'abc');
  assert.equal(hello.repoRoot, 'C:\\repo');
});

test('parseHello explains a banner instead of reporting a JSON syntax error', () => {
  // This is what an older CLI prints: the human banner. The user needs to be
  // told to upgrade, not shown "Unexpected token a in JSON at position 2".
  const banner = '  avise dash  on 127.0.0.1:7390';
  const out = parseHello(banner);
  assert.ok('error' in out);
  assert.match(out.error, /older than this extension/);
  assert.ok(!out.error.includes('JSON at position'));
});

test('parseHello refuses a line missing any of url, port or token', () => {
  for (const partial of [
    {},
    { url: 'http://x', port: 1 },
    { url: 'http://x', token: 'a' },
    { port: 1, token: 'a' },
    { url: '', port: 1, token: 'a' },
    { url: 'http://x', port: 0, token: 'a' },
    { url: 'http://x', port: '7390', token: 'a' },
  ]) {
    const out = parseHello(JSON.stringify(partial));
    assert.ok('error' in out, `expected refusal for ${JSON.stringify(partial)}`);
  }
});

test('parseHello refuses empty input', () => {
  const out = parseHello('   \n  ');
  assert.ok('error' in out);
  assert.match(out.error, /printed nothing/);
});

test('spawnShape routes a bare command through cmd on Windows', () => {
  // `avise` on Windows is a .cmd shim. `spawn` does no PATHEXT resolution and
  // cannot execute a batch file, so a bare name fails with ENOENT even though
  // the same word works in the user's terminal.
  const win = spawnShape('avise', ['dash', '--json'], 'win32');
  assert.match(win.file, /cmd\.exe$/i);
  assert.deepEqual(win.args.slice(0, 4), ['/d', '/s', '/c', 'avise']);
  assert.deepEqual(win.args.slice(4), ['dash', '--json']);
});

test('spawnShape routes an explicit .cmd path through cmd too', () => {
  const win = spawnShape('C:\\tools\\avise.cmd', ['dash'], 'win32');
  assert.match(win.file, /cmd\.exe$/i);
  assert.equal(win.args[3], 'C:\\tools\\avise.cmd');
});

test('spawnShape leaves a real executable alone on Windows', () => {
  // A .exe or an absolute path to a binary needs no shell, and sending it
  // through cmd would expose its path to a command parser for no reason.
  const exe = spawnShape('C:\\tools\\avise.exe', ['dash'], 'win32');
  assert.equal(exe.file, 'C:\\tools\\avise.exe');
  assert.deepEqual(exe.args, ['dash']);
});

test('spawnShape never uses cmd off Windows', () => {
  for (const platform of ['darwin', 'linux', 'freebsd']) {
    const out = spawnShape('avise', ['dash'], platform);
    assert.equal(out.file, 'avise', platform);
    assert.deepEqual(out.args, ['dash']);
  }
});
