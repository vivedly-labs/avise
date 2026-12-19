import type {
  ClaimStatus,
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Operation,
  Scope,
  ScopeKind,
} from '@avise/core';

export interface Agent {
  id: string;
  name: string;
  model: string | null;
  worktreePath: string | null;
  registeredAt: number;
  lastSeenAt: number;
}

export interface Intent {
  id: string;
  agentId: string;
  task: string | null;
  summary: string;
  status: IntentStatus;
  createdAt: number;
  updatedAt: number;
  scopes: Scope[];
}

export interface ClaimRow {
  id: string;
  agentId: string;
  intentId: string;
  raw: string;
  kind: ScopeKind;
  key: string;
  normKey: string;
  operation: Operation;
  status: ClaimStatus;
  grantedAt: number;
  expiresAt: number;
  releasedAt: number | null;
}

export interface DeniedClaim {
  scope: string;
  holder: string;
  holderAgentId: string;
  expiresAt: number;
}

export interface GrantResult {
  claimed: ClaimRow[];
  denied: DeniedClaim[];
}

export interface ConflictRow {
  id: string;
  normKey: string;
  verdict: 'warn' | 'block';
  rule: string;
  reason: string;
  incomingAgentId: string;
  incomingIntentId: string | null;
  incomingRaw: string;
  incomingOperation: Operation;
  holderAgentId: string;
  holderIntentId: string | null;
  holderRaw: string;
  holderOperation: Operation;
  detectedAt: number;
  resolvedAt: number | null;
  resolution: string | null;
  resolvedBy: string | null;
}

export interface EventRow {
  seq: number;
  at: number;
  actor: string;
  type: string;
  payload: unknown;
}

/** One message between agents. `toAgentId` null is a broadcast. */
export interface MessageRow {
  id: string;
  threadId: string;
  fromAgentId: string;
  /** null means every agent. */
  toAgentId: string | null;
  kind: 'ask' | 'tell' | 'answer' | 'handoff' | 'broadcast';
  subject: string;
  body: string;
  sentAt: number;
  deliveredAt: number | null;
  readAt: number | null;
  blockedAt: number | null;
  blockedWhy: string | null;
}

/**
 * What one agent may do, fixed when it joins.
 *
 * `allow` and `deny` hold scope patterns; `actions` holds named capabilities.
 * A boundary is checked by the referee before a claim is granted, which is
 * the difference between a role prompt an agent can talk itself out of and a
 * limit it cannot.
 */
export interface AgentBoundary {
  agentId: string;
  role: string | null;
  summary: string;
  allow: string[];
  deny: string[];
  actions: string[];
  source: 'seeded' | 'agreed' | 'human';
  createdAt: number;
  updatedAt: number;
}

/** An agent asking for another agent to be added to the fleet. */
export interface AgentRequestRow {
  id: string;
  requestedBy: string;
  role: string;
  reason: string;
  prompt: string;
  status: 'pending' | 'launched' | 'declined' | 'failed';
  fulfilledBy: string | null;
  detail: string | null;
  requestedAt: number;
  decidedAt: number | null;
}

export interface LedgerStatus {
  agents: Array<Agent & { heldScopes: number; openIntents: number }>;
  openIntents: Intent[];
  heldScopes: HeldScope[];
  openConflicts: ConflictRow[];
  /** Held scopes whose lease lapses within the next 5 minutes. */
  expiringSoon: HeldScope[];
  mission: Mission | null;
  now: number;
}

export type { Conflict, Decision, HeldScope, Mission, Scope };

/**
 * One step of the agreed plan.
 *
 * The planner posts these instead of describing them in a message. The
 * difference is that a row has a state, and a state can be advanced but not
 * repeated: `done -> done` changes nothing and costs nobody a turn, whereas
 * "confirming step 7 is done" is a message that obliges a reply, and the
 * reply obliges another.
 */
export interface WorkItem {
  id: string;
  /** The planner's own step number. Unique, which makes re-posting idempotent. */
  step: number;
  title: string;
  detail: string;
  state: WorkState;
  /** The role the plan wants for this step. Advisory, not enforced. */
  role: string | null;
  assignee: string | null;
  /** avise scope strings this step will claim. */
  scopes: string[];
  /** Work item ids that must be `done` before this one may start. */
  dependsOn: string[];
  result: string | null;
  blocker: string | null;
  postedBy: string;
  createdAt: number;
  updatedAt: number;
}

export type WorkState = 'planned' | 'assigned' | 'claimed' | 'in_review' | 'done' | 'blocked';

export const WORK_STATES: readonly WorkState[] = Object.freeze([
  'planned',
  'assigned',
  'claimed',
  'in_review',
  'done',
  'blocked',
]);
