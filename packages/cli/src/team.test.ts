import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  decodeJoinCode,
  encodeJoinCode,
  forgetTeam,
  isCodeError,
  JOIN_CODE_PREFIX,
  loadTeam,
  redactJoinCode,
  saveTeam,
  teamPath,
} from './team.js';

const invite = { url: 'https://avise.example.com', token: 'tok-abcdef123456', name: 'payments' };

test('a code round-trips the relay, the token and the team name', () => {
  const code = encodeJoinCode(invite);
  assert.ok(code.startsWith(JOIN_CODE_PREFIX));
  const back = decodeJoinCode(code);
  assert.equal(isCodeError(back), false);
  if (isCodeError(back)) return;
  assert.equal(back.url, invite.url);
  assert.equal(back.token, invite.token);
  assert.equal(back.name, 'payments');
});

test('a code survives the places a code actually gets pasted', () => {
  // base64url, so none of these need escaping or get mangled on the way.
  const code = encodeJoinCode({ url: 'http://10.0.0.4:7391', token: 'a/b+c=d' });
  assert.equal(/^[A-Za-z0-9_-]+$/.test(code.slice(JOIN_CODE_PREFIX.length)), true);
  const back = decodeJoinCode(code);
  if (isCodeError(back)) throw new Error(back.error);
  // The token came back exactly, characters that base64 would have eaten and all.
  assert.equal(back.token, 'a/b+c=d');
});

test('surrounding whitespace from a paste is not an error', () => {
  const code = encodeJoinCode(invite);
  const back = decodeJoinCode(`\n  ${code}\t\n`);
  assert.equal(isCodeError(back), false);
});

test('a trailing slash on the relay URL is normalised away, both ways', () => {
  const code = encodeJoinCode({ url: 'https://avise.example.com///', token: 'tok' });
  const back = decodeJoinCode(code);
  if (isCodeError(back)) throw new Error(back.error);
  assert.equal(back.url, 'https://avise.example.com');
});

test('each way a code goes wrong is refused in its own words', () => {
  // The point is that these are four different messages, because they need
  // four different actions from the person holding the code.
  const blank = decodeJoinCode('   ');
  const foreign = decodeJoinCode('https://avise.example.com');
  const empty = decodeJoinCode(JOIN_CODE_PREFIX);
  const damaged = decodeJoinCode(JOIN_CODE_PREFIX + Buffer.from('not json', 'utf8').toString('base64url'));

  for (const r of [blank, foreign, empty, damaged]) assert.equal(isCodeError(r), true);
  const messages = [blank, foreign, empty, damaged].map((r) => (isCodeError(r) ? r.error : ''));
  assert.equal(new Set(messages).size, 4, `each refusal should differ: ${messages.join(' | ')}`);
  // Someone who pasted a bare URL is told where a code comes from.
  assert.match(isCodeError(foreign) ? foreign.hint : '', /avise team code/);
});

test('a code that decodes but names no relay or no token is refused', () => {
  const noToken = JOIN_CODE_PREFIX + Buffer.from(JSON.stringify({ v: 1, url: 'https://x.test' })).toString('base64url');
  const noUrl = JOIN_CODE_PREFIX + Buffer.from(JSON.stringify({ v: 1, token: 'tok' })).toString('base64url');
  for (const code of [noToken, noUrl]) {
    const r = decodeJoinCode(code);
    assert.equal(isCodeError(r), true);
    assert.match(isCodeError(r) ? r.error : '', /missing the relay address or its token/);
  }
});

test('a relay reached over something other than http is refused by name', () => {
  const code = JOIN_CODE_PREFIX + Buffer.from(JSON.stringify({ v: 1, url: 'ftp://x.test', token: 't' })).toString('base64url');
  const r = decodeJoinCode(code);
  assert.equal(isCodeError(r), true);
  assert.match(isCodeError(r) ? r.error : '', /not ftp/);
});

test('encoding refuses to make a code that cannot be joined', () => {
  assert.throws(() => encodeJoinCode({ url: '', token: 'tok' }), /relay URL/);
  assert.throws(() => encodeJoinCode({ url: 'https://x.test', token: '  ' }), /join token/);
});

test('a redacted code shows the relay and never the token', () => {
  const code = encodeJoinCode(invite);
  const shown = redactJoinCode(code);
  // Anchored: an unanchored host pattern matches any host that merely
  // contains this one, which CodeQL reports as js/regex/missing-regexp-anchor.
  assert.match(shown, /^https:\/\/avise\.example\.com /);
  assert.equal(shown.includes(invite.token), false, 'the token must not appear');
  assert.match(shown, /\.\.\.3456/);
  assert.equal(redactJoinCode('nonsense'), '(not a join code)');
});

test('a membership round-trips through the file, and is forgotten on request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-team-'));
  try {
    const path = teamPath(dir);
    assert.equal(loadTeam(path), null, 'no team before joining');
    assert.equal(forgetTeam(path), false, 'nothing to forget');

    saveTeam(path, { ...invite, joinedAt: 1700000000000 });
    const back = loadTeam(path);
    assert.notEqual(back, null);
    assert.equal(back?.url, invite.url);
    assert.equal(back?.token, invite.token);
    assert.equal(back?.name, 'payments');
    assert.equal(back?.joinedAt, 1700000000000);

    assert.equal(forgetTeam(path), true);
    assert.equal(loadTeam(path), null, 'forgotten');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unreadable or malformed team file reads as no team, never as a crash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-team-'));
  try {
    const path = teamPath(dir);
    // A machine that cannot read this file has no team. Throwing here would
    // take out `avise status`, which has nothing to do with teams.
    writeFileSync(path, 'not json at all', 'utf8');
    assert.equal(loadTeam(path), null);
    writeFileSync(path, JSON.stringify({ url: 'https://x.test' }), 'utf8');
    assert.equal(loadTeam(path), null, 'a membership with no token is no membership');
    writeFileSync(path, JSON.stringify([1, 2, 3]), 'utf8');
    assert.equal(loadTeam(path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the saved file holds the token and so must never be committed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-team-'));
  try {
    const path = teamPath(dir);
    saveTeam(path, { ...invite, joinedAt: 1 });
    // Asserted rather than assumed: this is why .avise/ is gitignored, and a
    // future change that moved this file out of .avise/ would push a
    // credential to a remote.
    assert.match(readFileSync(path, 'utf8'), /tok-abcdef123456/);
    assert.match(path.replace(/\\/g, '/'), /\/team\.json$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
