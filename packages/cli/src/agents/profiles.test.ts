/**
 * Saved agent setups.
 *
 * The interesting cases are all about a file a human can edit: what a typo
 * in it does, what a trust level nobody defines does, what two rows with the
 * same name do. None of those is hypothetical — the file is JSON in the
 * repository, which is the point of putting it there — and every one of them
 * has a wrong answer that is worse than the bug it came from. A launcher
 * that will not open because of a stray comma is worse than one that has
 * forgotten a setup, and a row claiming `"trust": "root"` must not become an
 * agent with more authority than avise defines.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  describeProfile,
  findProfile,
  forgetProfile,
  loadProfiles,
  noteFromPrompt,
  parseProfiles,
  profilesPath,
  rememberProfile,
  renameProfile,
  saveProfiles,
  serializeProfiles,
  sortProfiles,
  touchProfile,
  MAX_PROFILES,
  type AgentProfile,
  type ProfileDraft,
} from './profiles.js';

const NOW = 1_700_000_000_000;

function draft(over: Partial<ProfileDraft> = {}): ProfileDraft {
  return {
    name: 'backend refactorer',
    recipeId: 'claude',
    command: null,
    model: 'opus',
    trust: 'edits',
    auth: 'subscription',
    note: 'add retry handling to the payment client',
    ...over,
  };
}

test('a saved setup keeps every answer the launcher asked for', () => {
  const [saved] = rememberProfile([], draft(), NOW);
  assert.ok(saved !== undefined);
  assert.equal(saved.name, 'backend refactorer');
  assert.equal(saved.recipeId, 'claude');
  assert.equal(saved.model, 'opus');
  assert.equal(saved.trust, 'edits');
  assert.equal(saved.auth, 'subscription');
  assert.equal(saved.note, 'add retry handling to the payment client');
  assert.equal(saved.uses, 1);
  assert.equal(saved.createdAt, NOW);
});

test('saving over a name updates the settings and keeps the history', () => {
  const first = rememberProfile([], draft(), NOW);
  const second = rememberProfile(
    first,
    draft({ model: 'sonnet', trust: 'read', note: null }),
    NOW + 1000,
  );

  assert.equal(second.length, 1, 'one setup, not two');
  const [p] = second;
  assert.ok(p !== undefined);
  assert.equal(p.model, 'sonnet');
  assert.equal(p.trust, 'read');
  // The id and the creation date survive, so a rename of the model does not
  // look like a brand-new setup to anything holding the old id.
  assert.equal(p.id, first[0]?.id);
  assert.equal(p.createdAt, NOW);
  assert.equal(p.uses, 2);
  // A draft with no note keeps the one it had rather than erasing what the
  // setup was for.
  assert.equal(p.note, 'add retry handling to the payment client');
});

test('names match case-insensitively, because a human typing one means the other', () => {
  const list = rememberProfile([], draft({ name: 'Backend' }), NOW);
  const again = rememberProfile(list, draft({ name: '  backend  ' }), NOW + 1);
  assert.equal(again.length, 1);
  assert.equal(findProfile(again, 'BACKEND')?.uses, 2);
});

test('an unnamed setup is not saved', () => {
  assert.deepEqual(rememberProfile([], draft({ name: '   ' }), NOW), []);
});

test('a custom command is saved as one, and never as a recipe', () => {
  const [p] = rememberProfile(
    [],
    draft({ recipeId: 'claude', command: 'node ./my-agent.mjs' }),
    NOW,
  );
  assert.ok(p !== undefined);
  assert.equal(p.command, 'node ./my-agent.mjs');
  assert.equal(p.recipeId, null, 'a command and a recipe id would be two answers to one question');
});

test('the list is most-recently-used first, and capped', () => {
  let list: AgentProfile[] = [];
  for (let i = 0; i < MAX_PROFILES + 10; i++) {
    list = rememberProfile(list, draft({ name: `setup ${i}` }), NOW + i);
  }
  assert.equal(list.length, MAX_PROFILES);
  assert.equal(list[0]?.name, `setup ${MAX_PROFILES + 9}`, 'newest first');
  // The oldest were evicted, not the newest.
  assert.equal(findProfile(list, 'setup 0'), null);

  const bumped = touchProfile(list, list[5]?.id ?? '', NOW + 10_000);
  assert.equal(bumped[0]?.id, list[5]?.id);
  assert.equal(bumped[0]?.uses, (list[5]?.uses ?? 0) + 1);
});

test('forgetting one leaves the rest alone', () => {
  const list = rememberProfile(rememberProfile([], draft({ name: 'a' }), NOW), draft({ name: 'b' }), NOW + 1);
  const after = forgetProfile(list, list[0]?.id ?? '');
  assert.equal(after.length, 1);
  assert.equal(after[0]?.name, 'a');
});

test('renaming preserves identity and history, and refuses collisions', () => {
  const first = rememberProfile([], draft({ name: 'backend' }), NOW);
  const withOther = rememberProfile(first, draft({ name: 'docs' }), NOW + 1);
  const backend = findProfile(withOther, 'backend');
  assert.ok(backend !== null);
  const renamed = renameProfile(withOther, backend.id, ' Backend refactorer ');
  assert.ok(renamed !== null);
  const result = findProfile(renamed, 'backend refactorer');
  assert.ok(result !== null);
  assert.equal(result.id, backend.id);
  assert.equal(result.uses, backend.uses);
  assert.equal(renameProfile(renamed, result.id, 'DOCS'), null);
  assert.equal(renameProfile(renamed, result.id, '   '), null);
});

// ------------------------------------------------------------ reading a file

test('a file that is not usable is no setups, never an exception', () => {
  for (const text of [null, '', '   ', 'not json', '[]', '{}', '{"profiles":"no"}', 'null']) {
    assert.deepEqual(parseProfiles(text, NOW), [], JSON.stringify(text));
  }
});

test('a row with a trust or auth level avise does not define is dropped', () => {
  const text = JSON.stringify({
    version: 1,
    profiles: [
      { name: 'bad trust', recipeId: 'claude', trust: 'root', auth: 'inherit' },
      { name: 'bad auth', recipeId: 'claude', trust: 'read', auth: 'apikey' },
      { name: 'no agent', trust: 'read', auth: 'inherit' },
      { name: '', recipeId: 'claude', trust: 'read', auth: 'inherit' },
      { name: 'good', recipeId: 'claude', trust: 'read', auth: 'inherit' },
    ],
  });
  const list = parseProfiles(text, NOW);
  assert.deepEqual(
    list.map((p) => p.name),
    ['good'],
  );
  // The usable row survived its neighbours, which is the whole point: one
  // bad hand-edit must not cost the feature.
  assert.equal(list[0]?.trust, 'read');
});

test('two rows with one name become one, deterministically', () => {
  const text = JSON.stringify({
    version: 1,
    profiles: [
      { id: 'a', name: 'dup', recipeId: 'claude', trust: 'read', auth: 'inherit', lastUsedAt: 9 },
      { id: 'b', name: 'DUP', recipeId: 'codex', trust: 'all', auth: 'inherit', lastUsedAt: 9 },
    ],
  });
  const list = parseProfiles(text, NOW);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, 'a');
});

test('what is written reads back as what was written', () => {
  const list = rememberProfile(
    rememberProfile([], draft(), NOW),
    draft({ name: 'docs', recipeId: 'codex', model: null, trust: 'read', auth: 'inherit' }),
    NOW + 1,
  );
  assert.deepEqual(parseProfiles(serializeProfiles(list), NOW), sortProfiles(list));
});

test('saving goes through a temporary file and survives a missing directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-profiles-'));
  const path = profilesPath(join(dir, 'nested', '.avise'));

  const list = rememberProfile([], draft(), NOW);
  assert.equal(saveProfiles(path, list), null);
  assert.deepEqual(loadProfiles(path, NOW), list);

  // A file left half-written by something else is read as no setups rather
  // than taken down the launcher with it.
  writeFileSync(path, '{"version":1,"profiles":[{"name":"half', 'utf8');
  assert.deepEqual(loadProfiles(path, NOW), []);

  // And a path that cannot be written reports rather than throws.
  assert.notEqual(saveProfiles(join(path, 'under-a-file', 'x.json'), list), null);
});

test('loading a file that is not there is no setups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-profiles-'));
  assert.deepEqual(loadProfiles(join(dir, 'nope.json')), []);
});

test('the written file is JSON a human can edit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-profiles-'));
  const path = profilesPath(dir);
  saveProfiles(path, rememberProfile([], draft(), NOW));
  const text = readFileSync(path, 'utf8');
  assert.match(text, /\n {2}"profiles"/, 'indented');
  assert.ok(text.endsWith('\n'), 'ends with a newline');
  assert.match(text, /"version": 1/);
});

// ------------------------------------------------------------------ describing

test('a setup describes itself with its credential, always', () => {
  const [p] = rememberProfile([], draft(), NOW);
  assert.ok(p !== undefined);
  const line = describeProfile(p, (id) => (id === 'claude' ? 'Claude Code' : null));
  assert.equal(line, 'Claude Code · opus · edits · subscription');

  // Including when it is the default, because `inherit` is the value whose
  // cost shows up somewhere other than this screen.
  const [q] = rememberProfile([], draft({ model: null, auth: 'inherit' }), NOW);
  assert.ok(q !== undefined);
  assert.match(describeProfile(q), /default model · edits · inherit/);
});

test('the note is the first prompt, flattened and capped', () => {
  assert.equal(noteFromPrompt('  add   retry\nhandling '), 'add retry handling');
  assert.equal(noteFromPrompt('   '), null);
  const long = noteFromPrompt('x'.repeat(400));
  assert.ok(long !== null && long.length <= 120, `got ${long?.length}`);
  assert.ok(long.endsWith('…'));
});
