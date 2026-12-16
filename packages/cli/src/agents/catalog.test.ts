import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_CATALOG_VERSION,
  BUILT_IN_AGENT_ROLES,
  builtInAgentRole,
  projectRoles,
} from './catalog.js';

test('the built-in catalog has stable, unique role ids and complete contracts', () => {
  assert.equal(AGENT_CATALOG_VERSION, 1);
  const ids = new Set(BUILT_IN_AGENT_ROLES.map((role) => role.id));
  assert.equal(ids.size, BUILT_IN_AGENT_ROLES.length);
  for (const role of BUILT_IN_AGENT_ROLES) {
    assert.ok(role.label.length > 0);
    assert.ok(role.description.length > 0);
    assert.ok(role.prompt.includes('Avise'));
    assert.ok(role.skills.length > 0);
    assert.ok(['read', 'edits', 'all'].includes(role.defaultTrust));
  }
});

test('project roles always include orchestration and only add required coding roles', () => {
  assert.deepEqual(projectRoles({}).map((role) => role.id), ['orchestrator', 'idea', 'planner']);
  assert.deepEqual(projectRoles({ frontend: true, backend: true }).map((role) => role.id), [
    'orchestrator',
    'idea',
    'planner',
    'frontend-coder',
    'backend-coder',
  ]);
  assert.equal(builtInAgentRole('security')?.canWrite, false);
  assert.equal(builtInAgentRole('missing'), null);
});
