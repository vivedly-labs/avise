import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plainUi } from './ui/index.js';
import { rememberProfile, saveProfiles, type AgentProfile } from './agents/profiles.js';
import { setups, setupsJson } from './setups.js';

const NOW = 1_700_000_000_000;

function profile(name: string): AgentProfile[] {
  return rememberProfile([], {
    name,
    recipeId: 'claude',
    command: null,
    model: 'sonnet',
    trust: 'edits',
    auth: 'subscription',
    note: 'review the retry path',
  }, NOW);
}

function fixture(list: AgentProfile[]) {
  const root = mkdtempSync(join(tmpdir(), 'avise-setups-'));
  const path = join(root, '.avise', 'agents.json');
  saveProfiles(path, list);
  return { root, path };
}

test('setups lists and shows saved launch configuration', () => {
  const { root } = fixture(profile('backend refactorer'));
  const listed = setups([], { repoRoot: root, now: NOW }, plainUi());
  assert.equal(listed.code, 0);
  assert.match(listed.text, /backend refactorer/);
  const shown = setups(['show', 'backend refactorer'], { repoRoot: root, now: NOW }, plainUi());
  assert.equal(shown.code, 0);
  assert.match(shown.text, /subscription/);
  assert.match(shown.text, /avise run/);
});

test('setups rename and remove return changes for the caller to persist', () => {
  const { root } = fixture(profile('backend'));
  const renamed = setups(['rename', 'backend', 'reviewer'], { repoRoot: root, now: NOW }, plainUi());
  assert.equal(renamed.code, 0);
  assert.equal(renamed.next?.[0]?.name, 'reviewer');
  const removed = setups(['remove', 'reviewer'], { repoRoot: root, read: () => renamed.next as AgentProfile[] }, plainUi());
  assert.equal(removed.code, 0);
  assert.deepEqual(removed.next, []);
});

test('setups JSON is the validated, automation-friendly representation', () => {
  const list = profile('backend');
  const parsed = JSON.parse(setupsJson(list, '/tmp/.avise/agents.json')) as { setups: Array<{ name: string; detail: string }> };
  assert.equal(parsed.setups[0]?.name, 'backend');
  assert.match(parsed.setups[0]?.detail ?? '', /subscription/);
});
