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

  // Observations, not state changes. These three are what make per-model
  // compliance measurable at all: without them the events table records what
  // the ledger was told, never what an agent actually did next.
  'write.allowed',
  'write.blocked',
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

export type EventType = (typeof EVENT_TYPES)[number];
