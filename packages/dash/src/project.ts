import { missionFreshness } from '@avise/core';
import type { Decision, Mission } from '@avise/core';
import type { ConflictRow, EventRow, EventType, LedgerStatus } from '@avise/ledger';

/**
 * The ledger, flattened into plain JSON for a browser.
 *
 * This module is pure on purpose, and the purpose is not tidiness. The
 * dashboard is a second surface onto a ledger the CLI already draws, and the
 * one failure that would make it worse than useless is the two disagreeing:
 * a dashboard that says `clear` while `avise status` says `blocked` is not a
 * cosmetic bug, it is a licence to write over somebody.
 *
 * So the shape of the defence is:
 *
 *   - **One read.** `project()` takes a single `LedgerStatus`, which the ledger
 *     computes in one transaction. Nothing here re-queries, so no field can be
 *     a millisecond newer than its neighbour.
 *   - **No judgement that the ledger has not already made.** `blocked` here
 *     means `openConflicts` contains a `block` verdict, not a heuristic over
 *     claims. The matrix decides verdicts; this decides pixels.
 *   - **No derived clock.** `now` arrives from the caller, who got it from the
 *     backend. A browser's clock is irrelevant and a relay's is authoritative.
 *
 * Everything returned is structurally cloneable and free of live objects, so
 * `JSON.stringify` is total and the same snapshot can be asserted in a test
 * without a socket.
 */

/** Lease headroom below which a claim is worth drawing differently. */
export const EXPIRING_SOON_MS = 5 * 60 * 1000;

/**
 * An agent is `stale` once it has not been seen for this long.
 *
 * It is not a liveness check and must not be read as one — only `avise run`
 * knows whether a process exists. It marks the rows where the ledger's own
 * information has gone cold, so the view can say "last seen 40m ago" instead
 * of implying the agent is at work.
 */
export const STALE_AFTER_MS = 10 * 60 * 1000;

export type AgentState = 'blocked' | 'expiring' | 'working' | 'idle' | 'stale';

/** Worst-first, so a reducer can keep the maximum without a comparison table. */
const AGENT_STATE_RANK: Readonly<Record<AgentState, number>> = Object.freeze({
  blocked: 4,
  expiring: 3,
  working: 2,
  idle: 1,
  stale: 0,
});

export interface DashAgent {
  readonly id: string;
  /** First 4 hex of the id: what the CLI prints, so the two screens match. */
  readonly short: string;
  readonly name: string;
  readonly model: string | null;
  readonly worktree: string | null;
  readonly registeredAt: number;
  readonly lastSeenAt: number;
  readonly idleMs: number;
  readonly held: number;
  readonly openIntents: number;
  readonly state: AgentState;
  /** Ids of open conflicts in which this agent is the holder or the incoming. */
  readonly conflictIds: readonly string[];
}

export interface DashClaim {
  readonly raw: string;
  readonly kind: string;
  readonly key: string;
  readonly normKey: string;
  readonly operation: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly intentId: string;
  readonly intentSummary: string | null;
  readonly grantedAt: number;
  readonly expiresAt: number;
  readonly remainingMs: number;
  readonly expiring: boolean;
}

export interface DashConflict {
  readonly id: string;
  readonly verdict: 'warn' | 'block';
  readonly rule: string;
  readonly reason: string;
  readonly normKey: string;
  readonly holderAgentId: string;
  readonly holderName: string;
  readonly holderRaw: string;
  readonly incomingAgentId: string;
  readonly incomingName: string;
  readonly incomingRaw: string;
  readonly detectedAt: number;
}

export interface DashIntent {
  readonly id: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly summary: string;
  readonly task: string | null;
  readonly status: string;
  readonly createdAt: number;
  readonly scopes: readonly string[];
}

export interface DashEvent {
  readonly seq: number;
  readonly at: number;
  readonly actor: string;
  /** The actor's agent name when the actor is an agent id, else null. */
  readonly actorName: string | null;
  readonly type: string;
  /** A short human line. Never the raw payload: payloads carry file paths. */
  readonly summary: string;
}

export interface DashMission {
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly nonGoals: readonly string[];
  readonly setBy: string;
  readonly setAt: number;
  /**
   * How old the mission is, and whether that is old enough that a view
   * should stop presenting it as the brief currently in force.
   *
   * Decided here, by `missionFreshness` in core, so the web dashboard and
   * the VS Code tree cannot drift apart on what counts as stale. The VS Code
   * extension in particular ships with no runtime dependencies and cannot
   * call core itself, so it reads this field.
   */
  readonly ageMs: number;
  readonly stale: boolean;
}

export interface DashDecision {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly scopeKeys: readonly string[];
  readonly createdAt: number;
}

/** `blocked` outranks `warn` outranks `clear`, as in the CLI's header. */
export type DashHealth = 'clear' | 'warn' | 'blocked';

export interface DashSnapshot {
  readonly now: number;
  readonly repoRoot: string;
  readonly health: DashHealth;
  readonly mission: DashMission | null;
  readonly agents: readonly DashAgent[];
  readonly claims: readonly DashClaim[];
  readonly conflicts: readonly DashConflict[];
  readonly intents: readonly DashIntent[];
  readonly decisions: readonly DashDecision[];
  readonly events: readonly DashEvent[];
  readonly counts: {
    readonly agents: number;
    readonly live: number;
    readonly claims: number;
    readonly conflicts: number;
    readonly blocks: number;
    readonly expiring: number;
  };
}

export function shortId(id: string): string {
  return id.replace(/-/g, '').slice(0, 4);
}

/**
 * One human line per event type.
 *
 * Typed as a total `Record<EventType, string>` rather than a lookup with a
 * fallback, and that is the point: adding a row to `EVENT_TYPES` without a
 * phrase here is a build error, not a feed that quietly prints
 * `claim.granted` at the operator. The first draft of this map was written
 * from memory and got four names wrong — plural `claims.*` for the ledger's
 * singular `claim.*`, and `conflict.recorded` for `conflict.detected` — and
 * every one of them fell through the fallback and rendered as a raw
 * identifier. The compiler now catches that class of mistake.
 */
const EVENT_PHRASE: Readonly<Record<EventType, string>> = Object.freeze({
  'agent.registered': 'registered',
  'agent.token.issued': 'took a token',
  'intent.declared': 'declared an intent',
  'claim.granted': 'claimed scopes',
  'claim.denied': 'was denied a claim',
  'claim.released': 'released scopes',
  'claim.expired': 'had a lease expire',
  'conflict.detected': 'hit a conflict',
  'conflict.resolved': 'resolved a conflict',
  'decision.added': 'recorded a decision',
  'intent.done': 'finished',
  'intent.status': 'changed an intent’s status',
  'mission.set': 'set the mission',
  'process.started': 'started a process',
  'process.exited': 'had a process exit',
  'process.reaped': 'was reaped by avise',
  'process.unregistered': 'ran without registering',
  'message.sent': 'messaged the fleet',
  'message.delivered': 'received a message',
  'message.blocked': 'had a message blocked',
  'boundary.set': 'had its boundary set',
  'boundary.refused': 'was refused outside its boundary',
  'agent.requested': 'asked for another agent',
  'agent.request.decided': 'had an agent request decided',
  'plan.posted': 'posted the plan',
  'work.updated': 'advanced a step',
  'message.refused': 'was refused a message',
});

/**
 * Turns an event type into one line.
 *
 * `eventSummary` deliberately takes the type alone, so there is no way to
 * forward a `payload` by accident. A payload holds scope strings, which hold
 * file paths and sometimes branch names, and this snapshot is served over a
 * socket. The feed's job is "something happened, by whom, when" — the detail
 * belongs to the claim and conflict lists, which are already no more than the
 * ledger would tell anybody who asked it.
 *
 * An unknown type returns itself rather than being dropped. A ledger written
 * by a newer avise than this dashboard is the normal case during an upgrade,
 * and a silently missing row is worse than an ugly one.
 */
export function eventSummary(type: string): string {
  return EVENT_PHRASE[type as EventType] ?? type;
}

function nameOf(names: ReadonlyMap<string, string>, agentId: string): string {
  return names.get(agentId) ?? shortId(agentId);
}

/**
 * Which agents a conflict involves.
 *
 * Both sides, not just the holder. A blocked agent is the one that most needs
 * the row drawn red, and it is the incoming side — attributing a conflict only
 * to its holder would leave the agent that cannot write looking idle.
 */
function conflictParties(c: ConflictRow): readonly string[] {
  return c.holderAgentId === c.incomingAgentId
    ? [c.holderAgentId]
    : [c.holderAgentId, c.incomingAgentId];
}

export interface ProjectInput {
  readonly status: LedgerStatus;
  readonly events: readonly EventRow[];
  readonly decisions: readonly Decision[];
  readonly repoRoot: string;
  /** Newest events first, capped. The feed is a tail, not an archive. */
  readonly eventLimit?: number;
}

export function project(input: ProjectInput): DashSnapshot {
  const { status, repoRoot } = input;
  const now = status.now;
  const limit = Math.max(0, input.eventLimit ?? 200);

  const names = new Map<string, string>();
  for (const a of status.agents) names.set(a.id, a.name);

  // ---------------------------------------------------------------- conflicts
  const conflicts: DashConflict[] = status.openConflicts.map((c) => ({
    id: c.id,
    verdict: c.verdict,
    rule: c.rule,
    reason: c.reason,
    normKey: c.normKey,
    holderAgentId: c.holderAgentId,
    holderName: nameOf(names, c.holderAgentId),
    holderRaw: c.holderRaw,
    incomingAgentId: c.incomingAgentId,
    incomingName: nameOf(names, c.incomingAgentId),
    incomingRaw: c.incomingRaw,
    detectedAt: c.detectedAt,
  }));

  /** agentId -> the open conflicts it is a party to. */
  const byAgent = new Map<string, string[]>();
  /** agentId -> true when at least one of those is a hard block. */
  const blockedAgents = new Set<string>();
  for (const c of status.openConflicts) {
    for (const party of conflictParties(c)) {
      const list = byAgent.get(party);
      if (list === undefined) byAgent.set(party, [c.id]);
      else list.push(c.id);
      if (c.verdict === 'block') blockedAgents.add(party);
    }
  }

  // ------------------------------------------------------------------- claims
  const claims: DashClaim[] = status.heldScopes.map((h) => {
    const remainingMs = h.expiresAt - now;
    return {
      raw: h.scope.raw,
      kind: h.scope.kind,
      key: h.scope.key,
      normKey: h.scope.normKey,
      operation: h.scope.operation,
      agentId: h.agentId,
      agentName: h.agentName ?? nameOf(names, h.agentId),
      intentId: h.intentId,
      intentSummary: h.intentSummary ?? null,
      grantedAt: h.grantedAt,
      expiresAt: h.expiresAt,
      remainingMs,
      expiring: remainingMs <= EXPIRING_SOON_MS,
    };
  });

  const expiringAgents = new Set<string>();
  for (const c of claims) if (c.expiring) expiringAgents.add(c.agentId);

  // ------------------------------------------------------------------- agents
  const agents: DashAgent[] = status.agents.map((a) => {
    const idleMs = Math.max(0, now - a.lastSeenAt);
    const conflictIds = byAgent.get(a.id) ?? [];
    let state: AgentState;
    if (blockedAgents.has(a.id)) state = 'blocked';
    else if (expiringAgents.has(a.id)) state = 'expiring';
    else if (a.heldScopes > 0) state = 'working';
    else if (idleMs >= STALE_AFTER_MS) state = 'stale';
    else state = 'idle';
    return {
      id: a.id,
      short: shortId(a.id),
      name: a.name,
      model: a.model,
      worktree: a.worktreePath,
      registeredAt: a.registeredAt,
      lastSeenAt: a.lastSeenAt,
      idleMs,
      held: a.heldScopes,
      openIntents: a.openIntents,
      state,
      conflictIds,
    };
  });

  // Worst first, so the row that needs attention is never below the fold.
  const sortedAgents = [...agents].sort((x, y) => {
    const d = AGENT_STATE_RANK[y.state] - AGENT_STATE_RANK[x.state];
    return d !== 0 ? d : x.name.localeCompare(y.name);
  });

  // ------------------------------------------------------------------ intents
  const intents: DashIntent[] = status.openIntents.map((i) => ({
    id: i.id,
    agentId: i.agentId,
    agentName: nameOf(names, i.agentId),
    summary: i.summary,
    task: i.task,
    status: i.status,
    createdAt: i.createdAt,
    scopes: i.scopes.map((s) => s.raw),
  }));

  // ------------------------------------------------------------------- events
  const tail = limit === 0 ? [] : input.events.slice(-limit);
  const events: DashEvent[] = tail
    .map((e) => ({
      seq: e.seq,
      at: e.at,
      actor: e.actor,
      actorName: names.get(e.actor) ?? null,
      type: e.type,
      summary: eventSummary(e.type),
    }))
    .reverse();

  const mission: DashMission | null = toMission(status.mission, now);

  const blocks = conflicts.filter((c) => c.verdict === 'block').length;
  const health: DashHealth = blocks > 0 ? 'blocked' : conflicts.length > 0 ? 'warn' : 'clear';

  return {
    now,
    repoRoot,
    health,
    mission,
    agents: sortedAgents,
    claims,
    conflicts,
    intents,
    decisions: input.decisions.map((d) => ({
      id: d.id,
      title: d.title,
      body: d.body,
      scopeKeys: [...d.scopeKeys],
      createdAt: d.createdAt,
    })),
    events,
    counts: {
      agents: agents.length,
      live: agents.filter((a) => a.state !== 'stale').length,
      claims: claims.length,
      conflicts: conflicts.length,
      blocks,
      expiring: claims.filter((c) => c.expiring).length,
    },
  };
}

function toMission(m: Mission | null, now: number): DashMission | null {
  if (m === null) return null;
  const f = missionFreshness(m, now);
  return {
    goal: m.goal,
    constraints: [...m.constraints],
    nonGoals: [...m.nonGoals],
    setBy: m.setBy,
    setAt: m.setAt,
    // `f.kind` is never 'none' here: m is non-null. Narrowed rather than
    // asserted so a change to the helper's shape fails to compile.
    ageMs: f.kind === 'none' ? 0 : f.ageMs,
    stale: f.kind === 'stale',
  };
}
