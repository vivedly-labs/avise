/**
 * The relay wire protocol: one catalogue, read by both ends.
 *
 * `remote.ts` reads it to decide what it may send and what it may retry;
 * `relay.ts` reads it to decide what it will answer and which credential it
 * demands. A single table is the point — two lists would drift, and the
 * direction they drift in is "the relay answers something the client was
 * never supposed to ask".
 *
 * Nothing here imports the ledger, the server or `node:http`, so both ends can
 * depend on it without pulling the other in.
 */

/** The path prefix the relay serves this protocol under. */
export const RELAY_RPC_PREFIX = '/backend/';

/**
 * Which credential a method requires, or that it is not on the wire at all.
 *
 * - `join`   enrolment: the server's join token, and *not* an agent token. An
 *            enrolled agent must not be able to mint further identities.
 * - `agent`  ordinary work: the per-agent token `register_agent` returned.
 * - `any`    either credential, provided it is a real one. Only `now`, which
 *            is neither enrolment nor an agent action: the relay's clock is
 *            not secret, and `avise doctor` has to be able to measure skew
 *            while holding nothing but the join token.
 * - `never`  not exposed. See the note on credential methods below.
 */
export type Exposure = 'join' | 'agent' | 'any' | 'never';

/**
 * Where an agent identity appears in a call's arguments, so the relay can
 * refuse one agent acting as another.
 *
 * The MCP tool surface gets this check from `checkAuth`, which compares the
 * `agent_id` in the tool arguments against the token's owner. The relay RPC
 * surface is lower level — identity is a positional argument, an object field,
 * or implied by an intent's owner — so each method declares where to look and
 * `relay.ts` enforces it before dispatch. Without this, an authenticated agent
 * could call `createIntent({ agentId: someoneElse })` and put words in another
 * agent's mouth, which other agents then read in conflict messages.
 *
 * - `arg`    positional argument `index` is the agent id.
 * - `field`  positional argument `index` is an object; `field` holds it.
 * - `intent` positional argument `index` is an intent id, and the intent must
 *            belong to the caller. Needs a ledger read, which is why this
 *            lives in `relay.ts` and not in `auth.ts`.
 */
export type ActsAsRule =
  | { readonly kind: 'arg'; readonly index: number }
  | { readonly kind: 'field'; readonly index: number; readonly field: string; readonly optional?: boolean }
  | { readonly kind: 'intent'; readonly index: number };

export interface WireMethod {
  readonly exposure: Exposure;
  /**
   * True when the call writes nothing. Only these may be retried after a
   * connection error whose timing is unknown: a retried `createIntent` would
   * record the intent twice.
   */
  readonly readOnly: boolean;
  /**
   * Every place this call names an agent. All of them must be the caller.
   * Absent means the call names no agent: a clock read, a scope lookup, a
   * decision query. Those are readable by any enrolled agent by design —
   * knowing who holds what is the product.
   */
  readonly actsAs?: readonly ActsAsRule[];
  /** Why a `never` method is not exposed, quoted back to whoever asked. */
  readonly whyNever?: string;
}

/**
 * Why four credential methods are `never`.
 *
 * They are `auth.ts`'s own store, called in-process by `checkAuth` and
 * `establishJoinToken`. A client has no business asking, and exposing the
 * writer among them would be a privilege escalation rather than a feature:
 * `setAgentTokenHash(someoneElse, sha256(myToken))` makes a valid credential
 * resolve to another agent, which is exactly what `auth.ts` exists to
 * prevent. Token issuance crosses the seam as `issueAgentToken` instead, so
 * no hash is ever a wire argument.
 */
const CREDENTIAL_STORE_NOTE =
  'it is part of the relay\'s own authentication store, which the relay reads in-process and never for a client';

export const WIRE_METHODS: Readonly<Record<string, WireMethod>> = Object.freeze({
  // --- clock
  now: { exposure: 'any', readOnly: true },

  // --- enrolment, join token only
  registerAgent: { exposure: 'join', readOnly: false },
  issueAgentToken: { exposure: 'join', readOnly: false },

  // --- agents
  touchAgent: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'arg', index: 0 }] },
  getAgent: { exposure: 'agent', readOnly: true },

  // --- intents
  createIntent: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'agentId' }],
  },
  setIntentStatus: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'intent', index: 0 }] },
  getIntent: { exposure: 'agent', readOnly: true },
  pendingIntentsFor: { exposure: 'agent', readOnly: true },

  // --- claims
  grantClaims: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [
      { kind: 'field', index: 0, field: 'agentId' },
      { kind: 'intent', index: 0 },
    ],
  },
  releaseClaims: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'intent', index: 0 }] },

  // --- reads that bear on a verdict
  activeScopes: { exposure: 'agent', readOnly: true },
  scopeHolders: { exposure: 'agent', readOnly: true },

  // --- conflicts, decisions, mission, audit
  recordConflict: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'arg', index: 1 }] },
  decisionsFor: { exposure: 'agent', readOnly: true },
  addDecision: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'authorAgent', optional: true }],
  },
  setMission: { exposure: 'agent', readOnly: false },
  getMission: { exposure: 'agent', readOnly: true },
  appendEvent: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'arg', index: 0 }] },

  // --- the agent network
  //
  // Messaging, boundaries and hiring reach the wire because team mode is the
  // case they exist for: an agent coordinating from another machine has to be
  // able to say something to the fleet and be bound by the same rules as one
  // sitting next to the ledger.
  //
  // Every one of them that names an agent names the caller. That is the whole
  // of the identity rule here, and it is load-bearing in a way it is not for
  // scopes: a forged `fromAgentId` puts words in another agent's mouth that a
  // human then reads as theirs, and an `undeliveredFor` for somebody else is
  // simply reading their mail.
  agentsByName: { exposure: 'agent', readOnly: true },
  sendMessage: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'fromAgentId' }],
  },
  undeliveredFor: { exposure: 'agent', readOnly: true, actsAs: [{ kind: 'arg', index: 0 }] },
  /**
   * The activity log, readable by any enrolled agent -- bodies included.
   *
   * This is deliberate and it is the same posture as `activeScopes`: a shared
   * ledger is what team mode *is*, and the live view, the dashboard and the
   * logs panel all render this. It is NOT a confidentiality boundary between
   * teammates. Anyone you hand a join code to can read every message in the
   * project, so hand it only to people you would give the repository to.
   */
  messages: { exposure: 'agent', readOnly: true },
  markDelivered: { exposure: 'agent', readOnly: false, actsAs: [{ kind: 'arg', index: 1 }] },
  /**
   * An agent may set its own boundary and nobody else's.
   *
   * The ratchet that keeps a boundary from being widened lives in
   * `AviseTools.declareBoundary`, which runs on whichever side serves the tool
   * surface. A client driving this raw seam directly is not put through it --
   * the same way `grantClaims` skips the verdict matrix. The seam trusts an
   * enrolled agent to referee honestly and enforces only identity; it is not a
   * sandbox around a hostile client.
   */
  setBoundary: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'agentId' }],
  },
  getBoundary: { exposure: 'agent', readOnly: true },
  requestAgent: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'requestedBy' }],
  },
  pendingAgentRequests: { exposure: 'agent', readOnly: true },

  // --- the work ledger
  //
  // `postPlan` names its author, so it carries the identity rule; the reads
  // do not, because the plan is the project's, not any one agent's, and an
  // agent that could not see the whole plan could not tell whether the step
  // it is about to claim depends on one somebody else has not finished.
  //
  // `updateWorkItem` names an actor and is checked against the caller. Without
  // that, one agent could mark another's step done and the fleet would move on
  // from work nobody did -- the same forgery risk as `sendMessage`, with a
  // worse failure, because a false message is read by a human and a false
  // completion is not read by anyone.
  postPlan: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'postedBy' }],
  },
  workItems: { exposure: 'agent', readOnly: true },
  workItemsSince: { exposure: 'agent', readOnly: true },
  updateWorkItem: {
    exposure: 'agent',
    readOnly: false,
    actsAs: [{ kind: 'field', index: 0, field: 'actor' }],
  },

  // --- the loop gate's reads
  //
  // `openAsksFor` is another agent's inbox by another name, so it names the
  // caller. The three that follow are counters over rows every enrolled agent
  // may already read through `messages`, so they add no reach.
  openAsksFor: { exposure: 'agent', readOnly: true, actsAs: [{ kind: 'arg', index: 0 }] },
  threadAnswered: { exposure: 'agent', readOnly: true },
  threadSendCount: { exposure: 'agent', readOnly: true },
  hasProgressSinceLastMessage: { exposure: 'agent', readOnly: true },

  // --- never on the wire
  setAgentTokenHash: { exposure: 'never', readOnly: false, whyNever: CREDENTIAL_STORE_NOTE },
  agentIdForTokenHash: { exposure: 'never', readOnly: true, whyNever: CREDENTIAL_STORE_NOTE },
  hasAgentToken: { exposure: 'never', readOnly: true, whyNever: CREDENTIAL_STORE_NOTE },
  setServerSecretHash: { exposure: 'never', readOnly: false, whyNever: CREDENTIAL_STORE_NOTE },
  serverSecretHash: { exposure: 'never', readOnly: true, whyNever: CREDENTIAL_STORE_NOTE },
  close: {
    exposure: 'never',
    readOnly: false,
    whyNever: 'closing a shared relay on one client\'s behalf is not a thing a client may do',
  },
});

export function wireMethod(name: string): WireMethod | undefined {
  return Object.prototype.hasOwnProperty.call(WIRE_METHODS, name)
    ? WIRE_METHODS[name]
    : undefined;
}

/** The request body. Positional, so it mirrors the interface exactly. */
export interface RelayRequest {
  args: readonly unknown[];
}

/** The response body. `error` and `result` are mutually exclusive. */
export interface RelayResponse {
  result?: unknown;
  error?: string;
  hint?: string;
}
