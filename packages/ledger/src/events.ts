/**
 * The audit vocabulary. Every state change in the ledger appends one of these.
 * The events table is append-only and is what later computes per-agent
 * compliance rates, so names here are a stable interface: add, never rename.
 */
export const EVENT_TYPES = [
  'agent.registered',
  'agent.token.issued',
  'intent.declared',
  'claim.granted',
  'claim.denied',
  'claim.released',
  'claim.expired',
  'conflict.detected',
  'conflict.resolved',
  'decision.added',
  'intent.done',
  'intent.status',
  'mission.set',

  // Enforcement. Appended by `avise guard`, so they only exist where the
  // hooks are installed: a ledger with none of these is an unenforced
  // repository, not a compliant one, and anything computing a rate from them
  // has to say so rather than report 100%.
  'write.allowed',
  'write.blocked',
  'write.override',
  'scope.queried',

  // The supervised-process events. `avise run` launches agents itself, so it
  // can record what no agent reports about itself: that it started, that it
  // died, and that avise freed what it was holding. The last is the one that
  // matters when reading the log afterwards -- it is the difference between
  // "the lease lapsed" and "the process was gone and avise acted".
  'process.started',
  'process.exited',
  'process.reaped',


  // The supervised network. Every message between two agents is a row in
  // `messages` *and* an event here, because the two answer different
  // questions: the table answers "what is in this agent's inbox", and the log
  // answers "what did this fleet say to itself, in order, while it worked".
  // Only the second survives a message being read and forgotten.
  'message.sent',
  'message.delivered',
  'message.blocked',
  // An agent's reach, fixed when it joins and checked on every claim.
  'boundary.set',
  'boundary.refused',
  // An agent asking for a colleague, and the fleet answering.
  'agent.requested',
  'agent.request.decided',
] as const;

/**
 * Counter names. These are derived from the events above and exist so that
 * `avise doctor` can print the override rate without scanning the log.
 *
 * `write.override` is split by reason because the two kinds are different
 * findings. A `skip` is a human rejecting avise's verdict in the moment and
 * belongs in the override rate. A `policy` allowance is a decision the human
 * already made and wrote into `.avise/policy.toml`; counting it in the rate
 * would park a repository that legitimately exempts its lockfiles permanently
 * above the emergency threshold, and an alarm that is always on is an alarm
 * nobody reads.
 */
export const COUNTERS = {
  writeAllowed: 'write.allowed',
  writeBlocked: 'write.blocked',
  overrideSkip: 'write.override.skip',
  overridePolicy: 'write.override.policy',
} as const;

export type CounterName = (typeof COUNTERS)[keyof typeof COUNTERS];

/** Why a refusal was set aside. See COUNTERS for why the two are separated. */
export type OverrideReason = 'skip' | 'policy';

export type EventType = (typeof EVENT_TYPES)[number];
