import assert from 'node:assert/strict';
import { test } from 'node:test';

import { MISSION_STALE_AFTER_MS, missionFreshness } from './format.js';
import type { Mission } from './types.js';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function mission(setAt: number): Mission {
  return {
    id: 'm1',
    goal: 'ship the payments retry path',
    constraints: [],
    nonGoals: ['no schema changes'],
    setBy: 'human',
    setAt,
  };
}

test('no mission is none, not a stale one of age zero', () => {
  // The distinction matters to every caller: 'none' has no mission to name,
  // and a view that reaches for `.mission` on it must fail to compile.
  const f = missionFreshness(null, NOW);
  assert.equal(f.kind, 'none');
  assert.ok(!('mission' in f));
});

test('a mission set moments ago is fresh, and carries its age', () => {
  const f = missionFreshness(mission(NOW - 90_000), NOW);
  assert.equal(f.kind, 'fresh');
  assert.equal(f.kind === 'fresh' && f.ageMs, 90_000);
});

test('a mission older than the window is stale but still carried', () => {
  const f = missionFreshness(mission(NOW - 8 * DAY), NOW);
  assert.equal(f.kind, 'stale');
  // Stale must not mean discarded. Every surface that says "none set" also
  // wants to say what the last one was, and the ledger keeps it on record.
  assert.equal(f.kind === 'stale' && f.mission.goal, 'ship the payments retry path');
  assert.equal(f.kind === 'stale' && f.ageMs, 8 * DAY);
});

test('the boundary is inclusive: exactly at the window is already stale', () => {
  assert.equal(missionFreshness(mission(NOW - MISSION_STALE_AFTER_MS), NOW).kind, 'stale');
  assert.equal(missionFreshness(mission(NOW - MISSION_STALE_AFTER_MS + 1), NOW).kind, 'fresh');
});

test('the window is overridable, so a test need not wait seven days', () => {
  const m = mission(NOW - 2 * DAY);
  assert.equal(missionFreshness(m, NOW).kind, 'fresh');
  assert.equal(missionFreshness(m, NOW, DAY).kind, 'stale');
});

test('a mission from the future reads as brand new, never as a negative age', () => {
  // A clock that moved backwards, or a mission written by a machine a few
  // seconds ahead. Either way the honest answer is "just now": a negative
  // age would format as nonsense and compares wrongly against the window.
  const f = missionFreshness(mission(NOW + 60_000), NOW);
  assert.equal(f.kind, 'fresh');
  assert.equal(f.kind === 'fresh' && f.ageMs, 0);
});

test('it judges anything carrying a setAt, not only a full Mission', () => {
  // The dashboard's DashMission is the same fields minus the ledger id. It
  // has to be judged by this function rather than by a second copy of the
  // rule, or the web view and the editor view drift apart on what is stale.
  const dashShaped = { goal: 'g', setBy: 'human', setAt: NOW - 9 * DAY };
  const f = missionFreshness(dashShaped, NOW);
  assert.equal(f.kind, 'stale');
  assert.equal(f.kind === 'stale' && f.mission.goal, 'g');
});
