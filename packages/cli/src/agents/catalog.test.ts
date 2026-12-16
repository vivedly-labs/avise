import assert from 'node:assert/strict';
import test from 'node:test';

import { BOUNDARY_ACTIONS } from '@avise/server';

import {
  AGENT_CATALOG_VERSION,
  BUILT_IN_AGENT_ROLES,
  builtInAgentRole,
  projectRoles,
  requestableRoles,
} from './catalog.js';

test('the built-in catalog has stable, unique role ids and complete contracts', () => {
  assert.equal(AGENT_CATALOG_VERSION, 2);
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

test('every role is told how to reach the rest of the fleet', () => {
  // An agent that has not been told the network exists does not use it, and
  // a network nobody uses is indistinguishable from not having built one.
  for (const role of BUILT_IN_AGENT_ROLES) {
    assert.ok(role.prompt.includes('read_messages'), `${role.id} is never told to read its inbox`);
    assert.ok(role.prompt.includes('send_message'), `${role.id} is never told how to reply`);
  }
});

test('a project starts with the orchestrator alone', () => {
  // The regression this guards is a paid one: the previous catalog hired an
  // idea agent and a planner at the moment the brief was typed, plus a coder
  // for every keyword that matched, before anybody had decided what was
  // being built.
  assert.deepEqual(
    projectRoles().map((role) => role.id),
    ['orchestrator'],
  );
  assert.ok(!requestableRoles().some((r) => r.id === 'orchestrator'));
  assert.ok(requestableRoles().some((r) => r.id === 'planner'));
  assert.equal(builtInAgentRole('security')?.canWrite, false);
  assert.equal(builtInAgentRole('missing'), null);
});

test('every role carries a boundary that matches what its prompt claims', () => {
  for (const role of BUILT_IN_AGENT_ROLES) {
    const b = role.boundary;
    assert.ok(b.summary.length > 0, `${role.id} has no boundary summary`);
    assert.ok(b.actions.length > 0, `${role.id} may do nothing at all`);
    for (const action of b.actions) {
      assert.ok(
        (BOUNDARY_ACTIONS as readonly string[]).includes(action),
        `${role.id} claims unknown action ${action}`,
      );
    }
    // The one invariant worth asserting: canWrite and the enforceable
    // boundary cannot disagree. If they do, either the role is refused work
    // it was hired for, or it can do work the catalog says it cannot.
    assert.equal(
      b.actions.includes('write'),
      role.canWrite,
      `${role.id}: canWrite and the boundary disagree`,
    );
  }
});

test('only the orchestrator may hire', () => {
  for (const role of BUILT_IN_AGENT_ROLES) {
    assert.equal(
      role.boundary.actions.includes('spawn-agents'),
      role.id === 'orchestrator',
      `${role.id} has the wrong hiring rights`,
    );
  }
});
