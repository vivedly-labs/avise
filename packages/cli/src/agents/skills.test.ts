import assert from 'node:assert/strict';
import test from 'node:test';

import { BUILT_IN_SKILLS, builtInSkill, SKILL_CATALOG_VERSION } from './skills.js';

test('built-in skills have stable versions and explicit trust requirements', () => {
  assert.equal(SKILL_CATALOG_VERSION, 1);
  const ids = new Set(BUILT_IN_SKILLS.map((skill) => skill.id));
  assert.equal(ids.size, BUILT_IN_SKILLS.length);
  for (const skill of BUILT_IN_SKILLS) {
    assert.match(skill.version, /^\d+\.\d+\.\d+$/);
    assert.ok(skill.description.length > 0);
    assert.ok(skill.tools.length > 0);
  }
});

test('skill lookup is explicit and unknown skills do not resolve', () => {
  assert.equal(builtInSkill('ui-design')?.requiredTrust, 'edits');
  assert.equal(builtInSkill('unknown-skill'), null);
});
