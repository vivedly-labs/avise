import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConflictRow, EventRow, LedgerStatus } from '@avise/ledger';
import { EVENT_TYPES } from '@avise/ledger';
import { eventSummary, EXPIRING_SOON_MS, project, shortId, STALE_AFTER_MS } from './project.js';

const NOW = 1_700_000_000_000;

function scope(raw: string) {
  const [left = '', operation = 'MODIFY'] = raw.split('=');
  const [kind = 'file', ...rest] = left.split(':');
  const key = rest.join(':');
  return {
    raw,
    kind: kind as never,
    key,
    normKey: `${kind}:${key}`,
    operation: operation as never,
  };
}

function agent(id: string, name: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    name,
    model: 'claude-opus-5',
    worktreePath: '/repo',
    registeredAt: NOW - 60_000,
    lastSeenAt: NOW - 1_000,
    heldScopes: 0,
    openIntents: 0,
    ...patch,
  };
}

function held(agentId: string, agentName: string, raw: string, expiresAt: number) {
  return {
    claimId: `c-${raw}`,
    agentId,
    agentName,
    intentId: `i-${agentId}`,
    intentSummary: 'do the thing',
    scope: scope(raw),
    status: 'active' as never,
    grantedAt: NOW - 600_000,
    expiresAt,
  };
}

function conflict(patch: Partial<ConflictRow> = {}): ConflictRow {
  return {
    id: 'cf1',
    normKey: 'file:src/a.ts',
    verdict: 'block',
    rule: 'mutation-vs-destructive',
    reason: 'agent_a would delete a file agent_b is editing',
    incomingAgentId: 'a1',
    incomingIntentId: 'i1',
    incomingRaw: 'file:src/a.ts=DELETE',
    incomingOperation: 'DELETE' as never,
    holderAgentId: 'b1',
    holderIntentId: 'i2',
    holderRaw: 'file:src/a.ts=MODIFY',
    holderOperation: 'MODIFY' as never,
    detectedAt: NOW - 30_000,
    resolvedAt: null,
    resolution: null,
    resolvedBy: null,
    ...patch,
  };
}

function status(patch: Partial<LedgerStatus> = {}): LedgerStatus {
  return {
    agents: [],
    openIntents: [],
    heldScopes: [],
    openConflicts: [],
    expiringSoon: [],
    mission: null,
    now: NOW,
    ...patch,
  } as LedgerStatus;
}

const base = { repoRoot: '/repo', events: [] as EventRow[], decisions: [] };

test('a snapshot is JSON-serializable, with no live objects left in it', () => {
  const s = project({
    ...base,
    status: status({
      agents: [agent('a1', 'agent_a', { heldScopes: 1 })],
      heldScopes: [held('a1', 'agent_a', 'file:src/a.ts=MODIFY', NOW + 1_800_000)],
      openConflicts: [conflict()],
    }),
  });
  // A structured clone would survive a getter; JSON.stringify is what the
  // server actually does, so that is what has to be total here.
  assert.doesNotThrow(() => JSON.stringify(s));
  assert.deepEqual(JSON.parse(JSON.stringify(s)), JSON.parse(JSON.stringify(s)));
});

test('health is the ledger’s verdict, not a count of claims', () => {
  assert.equal(project({ ...base, status: status() }).health, 'clear');

  const warnOnly = project({
    ...base,
    status: status({ openConflicts: [conflict({ verdict: 'warn' })] }),
  });
  assert.equal(warnOnly.health, 'warn');
  assert.equal(warnOnly.counts.blocks, 0);

  const blocked = project({
    ...base,
    status: status({ openConflicts: [conflict({ verdict: 'warn', id: 'w' }), conflict()] }),
  });
  assert.equal(blocked.health, 'blocked');
  assert.equal(blocked.counts.blocks, 1);
});

test('many held scopes with no conflict is still clear', () => {
  // The regression this guards: inferring danger from activity. Ten agents
  // each holding files they declared is a healthy repository, and a dashboard
  // that paints it red teaches the operator to ignore red.
  const scopes = Array.from({ length: 10 }, (_, i) =>
    held(`a${i}`, `agent_${i}`, `file:src/f${i}.ts=MODIFY`, NOW + 1_800_000),
  );
  const s = project({
    ...base,
    status: status({
      agents: scopes.map((h, i) => agent(h.agentId, `agent_${i}`, { heldScopes: 1 })),
      heldScopes: scopes,
    }),
  });
  assert.equal(s.health, 'clear');
  assert.equal(s.counts.claims, 10);
});

test('a conflict marks BOTH parties, not just the holder', () => {
  // The incoming agent is the one that cannot write. Attributing the conflict
  // only to its holder would leave the blocked agent looking idle, which is
  // the opposite of the truth.
  const s = project({
    ...base,
    status: status({
      agents: [agent('a1', 'agent_a'), agent('b1', 'agent_b', { heldScopes: 1 })],
      heldScopes: [held('b1', 'agent_b', 'file:src/a.ts=MODIFY', NOW + 1_800_000)],
      openConflicts: [conflict()],
    }),
  });
  const byName = new Map(s.agents.map((a) => [a.name, a]));
  assert.equal(byName.get('agent_a')?.state, 'blocked');
  assert.equal(byName.get('agent_b')?.state, 'blocked');
  assert.deepEqual(byName.get('agent_a')?.conflictIds, ['cf1']);
});

test('a self-conflict names the agent once', () => {
  const s = project({
    ...base,
    status: status({
      agents: [agent('a1', 'agent_a')],
      openConflicts: [conflict({ incomingAgentId: 'a1', holderAgentId: 'a1' })],
    }),
  });
  assert.deepEqual(s.agents[0]?.conflictIds, ['cf1']);
});

test('agent state ranks blocked over expiring over working', () => {
  const soon = NOW + EXPIRING_SOON_MS - 1_000;
  const far = NOW + 1_800_000;
  const s = project({
    ...base,
    status: status({
      agents: [
        agent('w1', 'worker', { heldScopes: 1 }),
        agent('e1', 'expiring_one', { heldScopes: 1 }),
        agent('b1', 'blocked_one', { heldScopes: 1 }),
      ],
      heldScopes: [
        held('w1', 'worker', 'file:w.ts=MODIFY', far),
        held('e1', 'expiring_one', 'file:e.ts=MODIFY', soon),
        held('b1', 'blocked_one', 'file:b.ts=MODIFY', far),
      ],
      openConflicts: [
        conflict({ incomingAgentId: 'b1', holderAgentId: 'b1', normKey: 'file:b.ts' }),
      ],
    }),
  });
  // Worst first: the row needing attention is never below the fold.
  assert.deepEqual(
    s.agents.map((a) => a.state),
    ['blocked', 'expiring', 'working'],
  );
});

test('an agent not seen for a long time is stale, and not counted as live', () => {
  const s = project({
    ...base,
    status: status({
      agents: [
        agent('old', 'forgotten', { lastSeenAt: NOW - STALE_AFTER_MS - 1 }),
        agent('new', 'present', { lastSeenAt: NOW - 1_000 }),
      ],
    }),
  });
  const byName = new Map(s.agents.map((a) => [a.name, a]));
  assert.equal(byName.get('forgotten')?.state, 'stale');
  assert.equal(byName.get('present')?.state, 'idle');
  assert.equal(s.counts.agents, 2);
  assert.equal(s.counts.live, 1);
});

test('a stale agent that still holds a scope is working, not stale', () => {
  // Holding a lease is a stronger signal than a cold `lastSeenAt`: an agent
  // can be mid-edit for twenty minutes without calling a tool, and showing it
  // as stale invites someone to arbitrate its files away.
  const s = project({
    ...base,
    status: status({
      agents: [agent('a1', 'quiet', { lastSeenAt: NOW - STALE_AFTER_MS - 1, heldScopes: 1 })],
      heldScopes: [held('a1', 'quiet', 'file:a.ts=MODIFY', NOW + 1_800_000)],
    }),
  });
  assert.equal(s.agents[0]?.state, 'working');
});

test('lease headroom is reported from the ledger’s clock, and can be negative', () => {
  const s = project({
    ...base,
    status: status({
      agents: [agent('a1', 'agent_a', { heldScopes: 1 })],
      heldScopes: [held('a1', 'agent_a', 'file:a.ts=MODIFY', NOW - 5_000)],
    }),
  });
  const c = s.claims[0];
  assert.ok(c);
  assert.equal(c.remainingMs, -5_000);
  assert.equal(c.expiring, true);
});

test('the event feed is newest-first, capped, and carries no payload', () => {
  const events: EventRow[] = Array.from({ length: 10 }, (_, i) => ({
    seq: i + 1,
    at: NOW - (10 - i) * 1_000,
    actor: 'a1',
    type: 'claim.granted',
    // A payload holds scope strings, which hold file paths. If this ever
    // reaches the snapshot it reaches the socket.
    payload: { secret: 'file:/home/someone/private/path.ts' },
  }));
  const s = project({
    ...base,
    events,
    eventLimit: 3,
    status: status({ agents: [agent('a1', 'agent_a')] }),
  });
  assert.equal(s.events.length, 3);
  assert.deepEqual(
    s.events.map((e) => e.seq),
    [10, 9, 8],
  );
  assert.equal(s.events[0]?.actorName, 'agent_a');
  assert.equal(s.events[0]?.summary, 'claimed scopes');
  assert.ok(!JSON.stringify(s).includes('private/path.ts'));
  assert.ok(!Object.hasOwn(s.events[0] as object, 'payload'));
});

test('every event type the ledger can write has a phrase', () => {
  // The map is typed `Record<EventType, string>`, so a missing entry is a
  // build error. This asserts the other half: that no entry renders as the
  // raw identifier, which is what a wrong *key* produced before -- the map
  // stayed total while four phrases were unreachable.
  for (const type of EVENT_TYPES) {
    const phrase = eventSummary(type);
    assert.notEqual(phrase, type, `${type} has no phrase and would render raw`);
    assert.ok(phrase.length > 0, `${type} has an empty phrase`);
  }
});

test('an unknown event type falls through as itself rather than vanishing', () => {
  const s = project({
    ...base,
    events: [{ seq: 1, at: NOW, actor: 'avise', type: 'something.new', payload: null }],
    status: status(),
  });
  assert.equal(s.events[0]?.summary, 'something.new');
  assert.equal(s.events[0]?.actorName, null);
});

test('eventLimit 0 empties the feed without throwing', () => {
  const s = project({
    ...base,
    events: [{ seq: 1, at: NOW, actor: 'a', type: 'intent.done', payload: null }],
    eventLimit: 0,
    status: status(),
  });
  assert.deepEqual(s.events, []);
});

test('an agent name missing from the roster degrades to a short id', () => {
  const s = project({
    ...base,
    status: status({ openConflicts: [conflict()] }),
  });
  assert.equal(s.conflicts[0]?.holderName, shortId('b1'));
});

test('the mission is copied, not aliased', () => {
  const constraints = ['no new dependencies'];
  const s = project({
    ...base,
    status: status({
      mission: {
        id: 'm1',
        goal: 'ship it',
        constraints,
        nonGoals: [],
        setBy: 'human',
        setAt: NOW,
      },
    }),
  });
  constraints.push('mutated after projection');
  assert.deepEqual(s.mission?.constraints, ['no new dependencies']);
});

test('now comes from the status, never from Date.now', () => {
  // A relay stamped the leases; a laptop with a skewed clock must not be able
  // to talk itself into believing a lease has lapsed.
  const s = project({ ...base, status: status({ now: 42 }) });
  assert.equal(s.now, 42);
});
