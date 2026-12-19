import type { Agent, EventRow } from './types.js';

/**
 * The subset of `Ledger` that provably appends nothing.
 *
 * There is a trap in the full `Ledger` surface that this type exists to close.
 * `status()`, `activeScopes()`, `scopeHolders()` and `heldFor()` all call
 * `expireStaleLeases()`, which UPDATEs `claims` and appends `claim.expired`
 * events. That is correct for a coordination path — a lapsed lease must never
 * wedge the repository — and it is a hazard for an audit path: a command whose
 * whole job is to report what happened would add to the log it is reporting
 * on, and then print its own writes back as history.
 *
 * So the audit commands (`avise replay`, `avise blame`) are typed against this
 * instead. `Ledger` satisfies it structurally, so call sites pass a `Ledger`
 * unchanged; what changes is that reaching for a mutating method from inside
 * one of them is a compile error rather than something a reviewer has to
 * notice.
 *
 * Every method here is a single indexed SELECT. If you are tempted to widen
 * this type, check what the method you are adding does on its way to the rows.
 */
export interface ReadOnlyLedger {
  /** The append-only audit log, in sequence order. */
  events(sinceSeq?: number): EventRow[];
  agents(): Agent[];
  getAgent(agentId: string): Agent | null;
}
