import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DashSnapshot } from '@avise/dash' with { 'resolution-mode': 'import' };
import { buildTree, fileHolds, human, scopePath, statusBar, type ViewNode } from './view.js';

const NOW = 1_700_000_000_000;

function snap(patch: Partial<DashSnapshot> = {}): DashSnapshot {
  return {
    now: NOW,
    repoRoot: '/repo',
    health: 'clear',
    mission: null,
    agents: [],
    claims: [],
    conflicts: [],
    intents: [],
    decisions: [],
    events: [],
    counts: { agents: 0, live: 0, claims: 0, conflicts: 0, blocks: 0, expiring: 0 },
    ...patch,
  };
}

function claim(patch: Partial<DashSnapshot['claims'][number]> = {}) {
  return {
    raw: 'file:src/a.ts=MODIFY',
    kind: 'file',
    key: 'src/a.ts',
    normKey: 'file:src/a.ts',
    operation: 'MODIFY',
    agentId: 'a1',
    agentName: 'agent_a',
    intentId: 'i1',
    intentSummary: 'add retries',
    grantedAt: NOW - 600_000,
    expiresAt: NOW + 1_200_000,
    remainingMs: 1_200_000,
    expiring: false,
    ...patch,
  };
}

function conflict(patch: Partial<DashSnapshot['conflicts'][number]> = {}) {
  return {
    id: 'cf1',
    verdict: 'block' as const,
    rule: 'mutation-vs-destructive',
    reason: 'agent_a would delete a file agent_b is editing',
    normKey: 'file:src/a.ts',
    holderAgentId: 'b1',
    holderName: 'agent_b',
    holderRaw: 'file:src/a.ts=MODIFY',
    incomingAgentId: 'a1',
    incomingName: 'agent_a',
    incomingRaw: 'file:src/a.ts=DELETE',
    detectedAt: NOW - 30_000,
    ...patch,
  };
}

function agent(patch: Partial<DashSnapshot['agents'][number]> = {}) {
  return {
    id: 'a1',
    short: 'a1b2',
    name: 'agent_a',
    model: 'claude-opus-5',
    worktree: '/repo',
    registeredAt: NOW - 600_000,
    lastSeenAt: NOW - 5_000,
    idleMs: 5_000,
    held: 1,
    openIntents: 1,
    state: 'working' as const,
    conflictIds: [],
    ...patch,
  };
}

function ids(nodes: readonly ViewNode[]): string[] {
  return nodes.map((n) => n.id);
}

// ------------------------------------------------------------------- helpers

test('human reads in the same vocabulary as the CLI', () => {
  assert.equal(human(0), '0s');
  assert.equal(human(45_000), '45s');
  assert.equal(human(90_000), '1m');
  assert.equal(human(3_600_000), '1h 0m');
  assert.equal(human(5_400_000), '1h 30m');
  assert.equal(human(90_000_000), '1d');
  // A lapsed lease arrives as a negative, and must not print "-1m".
  assert.equal(human(-5_000), '0s');
});

test('only file scopes yield a path', () => {
  assert.equal(scopePath('file', 'src/a.ts'), 'src/a.ts');
  // A symbol can be declared in two files; badging one of them would be a
  // guess, and a wrong guess about who holds your file is worse than silence.
  assert.equal(scopePath('symbol', 'PaymentService'), undefined);
  assert.equal(scopePath('schema', 'orders.status'), undefined);
  assert.equal(scopePath('route', 'POST /checkout'), undefined);
});

// ---------------------------------------------------------------------- tree

test('with no snapshot the tree says so rather than looking empty', () => {
  const starting = buildTree(null, 'starting');
  assert.equal(starting.length, 1);
  assert.match(starting[0]?.label ?? '', /Connecting/);

  const failed = buildTree(null, 'failed');
  assert.match(failed[0]?.label ?? '', /Not connected/);
  assert.equal(failed[0]?.icon, 'error');
  // An empty tree would render as "no agents are running", which is a
  // statement about the repository rather than about the connection.
  assert.ok((failed[0]?.tooltip ?? '').includes('Restart'));
});

test('conflicts come first and are expanded', () => {
  const tree = buildTree(
    snap({
      conflicts: [conflict()],
      agents: [agent()],
      claims: [claim()],
      counts: { agents: 1, live: 1, claims: 1, conflicts: 1, blocks: 1, expiring: 0 },
    }),
    'live',
  );
  assert.equal(ids(tree)[0], 'section:conflicts');
  assert.equal(tree[0]?.expanded, true);
  assert.equal(tree[0]?.icon, 'error');
});

test('blocks sort above warns inside the conflicts section', () => {
  const tree = buildTree(
    snap({
      conflicts: [
        conflict({ id: 'warn1', verdict: 'warn', normKey: 'file:w.ts', detectedAt: NOW - 90_000 }),
        conflict({ id: 'block1', detectedAt: NOW - 1_000 }),
      ],
      counts: { agents: 0, live: 0, claims: 0, conflicts: 2, blocks: 1, expiring: 0 },
    }),
    'live',
  );
  // Even though the warn is older. A block is somebody unable to work now.
  assert.deepEqual(ids(tree[0]?.children ?? []), ['conflict:block1', 'conflict:warn1']);
});

test('a conflict node carries its id so one click can resolve it', () => {
  const tree = buildTree(snap({ conflicts: [conflict()] }), 'live');
  const node = tree[0]?.children?.[0];
  assert.equal(node?.conflictId, 'cf1');
  assert.equal(node?.filePath, 'src/a.ts');
  // The tooltip has to carry the reason: the label is one scope key, and
  // deciding an arbitration needs the sentence the matrix wrote.
  assert.match(node?.tooltip ?? '', /would delete a file/);
  assert.match(node?.tooltip ?? '', /agent_a wants file:src\/a\.ts=DELETE/);
});

test('a non-file conflict scope yields no filePath', () => {
  const tree = buildTree(
    snap({ conflicts: [conflict({ normKey: 'symbol:PaymentService' })] }),
    'live',
  );
  assert.equal(tree[0]?.children?.[0]?.filePath, undefined);
});

test('the agents section is always present, and says so when empty', () => {
  const tree = buildTree(snap(), 'live');
  const section = tree.find((n) => n.id === 'section:agents');
  assert.ok(section, 'the agents section must not disappear when empty');
  assert.match(section.children?.[0]?.label ?? '', /No agent has registered/);
});

test('agent icons track state, worst to best', () => {
  const tree = buildTree(
    snap({
      agents: [
        agent({ id: 'b', name: 'b', state: 'blocked' }),
        agent({ id: 'e', name: 'e', state: 'expiring' }),
        agent({ id: 'w', name: 'w', state: 'working' }),
        agent({ id: 'i', name: 'i', state: 'idle' }),
        agent({ id: 's', name: 's', state: 'stale' }),
      ],
      counts: { agents: 5, live: 4, claims: 0, conflicts: 0, blocks: 0, expiring: 0 },
    }),
    'live',
  );
  const section = tree.find((n) => n.id === 'section:agents');
  assert.deepEqual(
    (section?.children ?? []).map((c) => c.icon),
    ['error', 'warning', 'pass', 'circle-outline', 'clock'],
  );
});

test('claims sort soonest-to-lapse first and are collapsed when a conflict is open', () => {
  const base = {
    agents: [agent()],
    claims: [
      claim({ key: 'late.ts', normKey: 'file:late.ts', remainingMs: 900_000 }),
      claim({ key: 'soon.ts', normKey: 'file:soon.ts', remainingMs: 20_000, expiring: true }),
    ],
    counts: { agents: 1, live: 1, claims: 2, conflicts: 0, blocks: 0, expiring: 1 },
  };
  const calm = buildTree(snap(base), 'live');
  const section = calm.find((n) => n.id === 'section:claims');
  assert.deepEqual(
    (section?.children ?? []).map((c) => c.label),
    ['soon.ts', 'late.ts'],
  );
  assert.equal(section?.expanded, true, 'with nothing in conflict, claims are worth seeing');

  const busy = buildTree(snap({ ...base, conflicts: [conflict()] }), 'live');
  assert.equal(
    busy.find((n) => n.id === 'section:claims')?.expanded,
    false,
    'with a conflict open, the claims list must not push it off screen',
  );
});

test('a lapsed lease is described as lapsed, not as negative time', () => {
  const tree = buildTree(
    snap({
      claims: [claim({ remainingMs: -45_000, expiring: true })],
      counts: { agents: 0, live: 0, claims: 1, conflicts: 0, blocks: 0, expiring: 1 },
    }),
    'live',
  );
  const node = tree.find((n) => n.id === 'section:claims')?.children?.[0];
  assert.match(node?.tooltip ?? '', /lease lapsed 45s ago/);
  assert.ok(!(node?.description ?? '').includes('-'));
});

test('the mission shows non-goals, flagged', () => {
  const tree = buildTree(
    snap({
      mission: {
        goal: 'ship the control plane',
        constraints: ['no new dependencies'],
        nonGoals: ['no hosted service'],
        setBy: 'human',
        setAt: NOW - 86_400_000,
        ageMs: 86_400_000,
        stale: false,
      },
    }),
    'live',
  );
  const section = tree.find((n) => n.id === 'section:mission');
  assert.ok(section);
  const nonGoal = section.children?.find((c) => c.description === 'not in scope');
  assert.equal(nonGoal?.label, 'no hosted service');
  // Non-goals are the field that stops a colliding plan forming, and the one
  // a reader skips. It gets the warning icon for that reason.
  assert.equal(nonGoal?.icon, 'warning');
  assert.equal(section.expanded, false);
});

// The section used to be omitted when there was no mission, which is the
// one rendering of "none set" a reader cannot distinguish from a broken view.
test('with no mission the section is still built, and says so', () => {
  const tree = buildTree(snap({ mission: null }), 'live');
  const section = tree.find((n) => n.id === 'section:mission');
  assert.ok(section, 'the mission section must exist even with no mission');
  assert.equal(section.description, 'none set');
  assert.equal(section.children?.[0]?.label, 'No mission is set');
  assert.equal(section.children?.[0]?.icon, 'warning');
});

test('a stale mission reads as none set, and names the old goal', () => {
  const tree = buildTree(
    snap({
      mission: {
        goal: 'ship the payments retry path',
        constraints: [],
        nonGoals: ['no schema changes'],
        setBy: 'human',
        setAt: NOW - 8 * 86_400_000,
        ageMs: 8 * 86_400_000,
        stale: true,
      },
    }),
    'live',
  );
  const section = tree.find((n) => n.id === 'section:mission');
  assert.equal(section?.description, 'none set');
  const node = section?.children?.[0];
  // Shown as not in force...
  assert.match(node?.label ?? '', /No mission in force/);
  assert.match(node?.label ?? '', /8d/);
  // ...but the old goal survives in the tooltip. A reader who set it has to
  // be able to tell the view is working rather than empty.
  assert.match(node?.tooltip ?? '', /ship the payments retry path/);
  // And the non-goal must not be rendered as a live constraint any more.
  assert.equal(
    section?.children?.find((c) => c.description === 'not in scope'),
    undefined,
  );
});

test('the activity section is capped', () => {
  const tree = buildTree(
    snap({
      events: Array.from({ length: 120 }, (_, i) => ({
        seq: 120 - i,
        at: NOW - i * 1_000,
        actor: 'a1',
        actorName: 'agent_a',
        type: 'claim.granted',
        summary: 'claimed scopes',
      })),
    }),
    'live',
  );
  const section = tree.find((n) => n.id === 'section:activity');
  assert.equal(section?.children?.length, 40);
});

test('every node id is unique, or the tree collapses on itself', () => {
  const tree = buildTree(
    snap({
      conflicts: [conflict(), conflict({ id: 'cf2', normKey: 'file:b.ts' })],
      agents: [agent(), agent({ id: 'a2', name: 'agent_b' })],
      claims: [
        claim(),
        claim({ agentId: 'a2', key: 'src/b.ts', normKey: 'file:src/b.ts' }),
        // Two agents on one file: distinct nodes, because the id keys on both.
        claim({ agentId: 'a2', key: 'src/a.ts', normKey: 'file:src/a.ts' }),
      ],
      events: [
        { seq: 2, at: NOW, actor: 'a1', actorName: 'agent_a', type: 'intent.done', summary: 'finished' },
        { seq: 1, at: NOW, actor: 'a1', actorName: 'agent_a', type: 'intent.done', summary: 'finished' },
      ],
      mission: {
        goal: 'g',
        constraints: ['c1', 'c2'],
        nonGoals: ['n1'],
        setBy: 'human',
        setAt: NOW,
        ageMs: 0,
        stale: false,
      },
      counts: { agents: 2, live: 2, claims: 3, conflicts: 2, blocks: 2, expiring: 0 },
    }),
    'live',
  );
  const seen = new Set<string>();
  const walk = (nodes: readonly ViewNode[]): void => {
    for (const n of nodes) {
      assert.ok(!seen.has(n.id), `duplicate node id: ${n.id}`);
      seen.add(n.id);
      walk(n.children ?? []);
    }
  };
  walk(tree);
  assert.ok(seen.size > 10);
});

// --------------------------------------------------------------- status bar

test('the status bar escalates blocked over warn over clear', () => {
  assert.equal(statusBar(null, 'failed').severity, 'error');
  assert.equal(statusBar(null, 'starting').severity, 'none');

  const clear = statusBar(snap({ counts: { agents: 2, live: 2, claims: 3, conflicts: 0, blocks: 0, expiring: 0 } }), 'live');
  assert.equal(clear.severity, 'none');
  assert.match(clear.text, /avise 2/);
  assert.match(clear.tooltip, /nothing blocked/);

  const warn = statusBar(
    snap({ conflicts: [conflict({ verdict: 'warn' })], counts: { agents: 1, live: 1, claims: 1, conflicts: 1, blocks: 0, expiring: 0 } }),
    'live',
  );
  assert.equal(warn.severity, 'warning');

  const blocked = statusBar(
    snap({ conflicts: [conflict()], counts: { agents: 1, live: 1, claims: 1, conflicts: 1, blocks: 1, expiring: 0 } }),
    'live',
  );
  assert.equal(blocked.severity, 'error');
  assert.match(blocked.text, /1 blocked/);
});

test('zero agents is stated, not implied by a bare count', () => {
  const s = statusBar(snap(), 'live');
  assert.match(s.tooltip, /No agent has registered/);
});

// -------------------------------------------------------------- decorations

test('fileHolds covers only file scopes', () => {
  const holds = fileHolds(
    snap({
      claims: [
        claim(),
        claim({ kind: 'symbol', key: 'PaymentService', normKey: 'symbol:PaymentService' }),
        claim({ kind: 'config', key: 'package.json', normKey: 'config:package.json' }),
      ],
    }),
  );
  assert.deepEqual([...holds.keys()], ['src/a.ts']);
  assert.equal(holds.get('src/a.ts')?.operation, 'MODIFY');
});

test('a blocked file beats a merely held one, whichever order they arrive in', () => {
  const claims = [
    claim({ agentId: 'a1', agentName: 'agent_a' }),
    claim({ agentId: 'b1', agentName: 'agent_b' }),
  ];
  for (const order of [claims, [...claims].reverse()]) {
    const holds = fileHolds(snap({ claims: order, conflicts: [conflict()] }));
    const hold = holds.get('src/a.ts');
    // Both hold it and it is blocked; the badge must report the block
    // regardless of which claim the loop happened to see first.
    assert.equal(hold?.blocked, true);
  }
});

test('a warn conflict does not mark the file blocked', () => {
  const holds = fileHolds(snap({ claims: [claim()], conflicts: [conflict({ verdict: 'warn' })] }));
  assert.equal(holds.get('src/a.ts')?.blocked, false);
});

test('fileHolds on no snapshot is empty rather than throwing', () => {
  assert.equal(fileHolds(null).size, 0);
});
