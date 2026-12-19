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
  // The work ledger. A plan posted as rows, and every advance of a step.
  // These replaced the status messages agents used to send each other, so
  // they now carry the history that used to live in 'message.sent'.
  'plan.posted',
  'work.updated',
  // A message the referee refused: a reply nobody was owed, a thread already
  // answered, or an agent talking twice without having moved the work in
  // between. Worth its own event because a fleet being refused a lot is a
  // fleet whose prompts need changing, and that is only visible in the log.
  'message.refused',
] as const;

export type EventType = (typeof EVENT_TYPES)[number];
