import type { HeldScope } from './types.js';
import { strictlyInside } from './replay.js';
import { firstMatch } from './pathmatch.js';

/**
 * The guard's decision, and the exit-code contract the two hooks read it
 * through.
 *
 * ## The asymmetry
 *
 * This is the part of avise that is easiest to get backwards, so it is
 * written down here rather than left to be inferred from two shell scripts:
 *
 * | situation                            | write (PreToolUse) | commit (pre-commit) |
 * | ------------------------------------ | ------------------ | ------------------- |
 * | a held claim covers it               | allow              | allow               |
 * | policy exempts the path              | allow, with a warning | allow, with a warning |
 * | nothing covers it                    | REFUSE             | REFUSE              |
 * | the referee could not be reached     | REFUSE             | ALLOW               |
 *
 * The last row is the one that matters. A write is refused when avise could
 * not check it, because the referee must not approve what it could not see:
 * reporting "allowed" there would make the one guarantee avise sells
 * ("nobody writes outside a claim") conditional on the ledger never being
 * corrupt. A commit is allowed in the same situation, because a broken
 * referee must never stop a person from saving their work — the cost of
 * over-blocking a commit is somebody's afternoon, and the cost of
 * over-blocking a commit twice is avise being uninstalled.
 *
 * The costs are not symmetric either way round. A refused write costs an
 * agent one tool call and a message telling it exactly what to declare. A
 * refused commit costs a human something they cannot get back by trying
 * again.
 */
export const GUARD_EXIT = {
  /** A held claim covers it, or policy exempts the path. */
  allowed: 0,
  /** A definite "nothing covers this file". The referee looked and said no. */
  refused: 1,
  /** The caller is wrong: bad flags, missing arguments. */
  usage: 2,
  /**
   * The referee could not reach a verdict — the ledger would not open, the
   * relay did not answer. Distinct from `refused` on purpose: `refused` is an
   * answer, this is the absence of one, and the two hooks must treat them
   * differently.
   */
  undecided: 3,
} as const;

export type GuardExit = (typeof GUARD_EXIT)[keyof typeof GUARD_EXIT];

/** Why the guard decided what it decided. */
export type GuardReason =
  /** A claim on this exact key, held by the asking agent. */
  | 'claim-exact'
  /** A claim on an ancestor key (a directory), held by the asking agent. */
  | 'claim-ancestor'
  /** A `[paths]` policy pattern exempts this path. */
  | 'policy-allow'
  /** Somebody else holds a claim bearing on it. */
  | 'held-by-other'
  /** Nobody holds it and the asking agent has not claimed it. */
  | 'unclaimed'
  /** The asking agent is not registered, so nothing can be checked. */
  | 'unknown-agent';

export interface GuardDecision {
  readonly allowed: boolean;
  readonly reason: GuardReason;
  /** The policy pattern that exempted the path, when `reason` is policy-allow. */
  readonly pattern: string | null;
  /** The claim that decided it, when one did. */
  readonly claim: HeldScope | null;
  /** Claims held by other agents bearing on this key, holders first. */
  readonly others: readonly HeldScope[];
}

export interface GuardFacts {
  /** The normalized scope key, e.g. `file:src/pay.ts`. */
  readonly normKey: string;
  /** The repo-relative POSIX path, for policy matching. */
  readonly relPath: string;
  /** The asking agent's id, or null when it is not registered. */
  readonly agentId: string | null;
  /** Every claim currently held that bears on this key, from any agent. */
  readonly bearing: readonly HeldScope[];
  /** `[paths]` patterns whose value is `allow`, in the order they were written. */
  readonly allowPatterns: readonly string[];
}

/**
 * Whether a held claim bears on the key being written: the same key, or an
 * ancestor of it. A claim on `file:src/` really does cover `file:src/pay.ts`
 * as far as the referee is concerned — but only in that direction. A claim on
 * `file:src/pay.ts` does not license a write to `file:src/`, and treating it
 * as if it did would let a one-file declaration cover a whole tree.
 */
export function bearsOn(claimKey: string, normKey: string): 'exact' | 'ancestor' | null {
  if (claimKey === normKey) return 'exact';
  return strictlyInside(normKey, claimKey) ? 'ancestor' : null;
}

/**
 * The decision, as a pure function of the facts.
 *
 * Policy is consulted *before* ownership, and that ordering is deliberate: a
 * `[paths]` exemption says this path is not something agents coordinate over
 * at all (it is generated, vendored, or a lockfile), so there is no holder to
 * respect. Checking ownership first would refuse a lockfile write because
 * another agent's `npm install` happened to claim it, which is precisely the
 * noise the exemption exists to remove.
 *
 * An unregistered agent is refused rather than exempted. "I do not know who
 * you are" is not a reason to approve a write.
 */
export function decideGuard(facts: GuardFacts): GuardDecision {
  const pattern = firstMatch(facts.relPath, facts.allowPatterns);
  if (pattern !== null) {
    return { allowed: true, reason: 'policy-allow', pattern, claim: null, others: [] };
  }

  if (facts.agentId === null) {
    return { allowed: false, reason: 'unknown-agent', pattern: null, claim: null, others: [] };
  }

  const mine: Array<{ claim: HeldScope; match: 'exact' | 'ancestor' }> = [];
  const others: HeldScope[] = [];
  for (const claim of facts.bearing) {
    const match = bearsOn(claim.scope.normKey, facts.normKey);
    if (match === null) continue;
    if (claim.agentId === facts.agentId) mine.push({ claim, match });
    else others.push(claim);
  }

  // An exact claim is the better answer to show the agent, so prefer it over
  // an ancestor when the agent happens to hold both.
  const best = mine.find((m) => m.match === 'exact') ?? mine[0];
  if (best !== undefined) {
    return {
      allowed: true,
      reason: best.match === 'exact' ? 'claim-exact' : 'claim-ancestor',
      pattern: null,
      claim: best.claim,
      others,
    };
  }

  return {
    allowed: false,
    reason: others.length > 0 ? 'held-by-other' : 'unclaimed',
    pattern: null,
    claim: null,
    others,
  };
}

// --------------------------------------------------------- override telemetry

/**
 * How often somebody set the referee's verdict aside.
 *
 * This is the single most important health number avise produces, and it is
 * not a discipline metric. A high override rate does not mean the humans are
 * careless; it means **the matrix is wrong** — avise is refusing writes that
 * should have been allowed, people are routing around it, and the step after
 * routing around it is uninstalling it.
 */
export const OVERRIDE_RATE_EMERGENCY = 0.2;

export interface OverrideCounts {
  /** Writes a held claim covered. */
  readonly allowed: number;
  /** Writes avise refused. */
  readonly blocked: number;
  /** Refusals a human set aside in the moment (AVISE_SKIP, AVISE_OVERRIDE). */
  readonly skipped: number;
  /** Writes a `[paths]` exemption allowed. */
  readonly policyAllowed: number;
}

export interface OverrideHealth {
  /**
   * skipped / (skipped + blocked), or null when nothing was ever observed.
   *
   * Null is not zero, and the distinction is the whole point: no
   * observations means the guard hook is not installed, and reporting that as
   * a 0% override rate would be the most flattering possible lie about an
   * unenforced repository.
   *
   * Policy allowances are deliberately NOT in this ratio. They are a decision
   * the human already made and wrote down, not a rejection of avise's
   * verdict, and a repository that legitimately exempts its lockfiles would
   * otherwise sit permanently above the emergency threshold — at which point
   * the alarm means nothing and nobody reads it.
   */
  readonly rate: number | null;
  /** The denominator, so the rate is never reported without its sample size. */
  readonly decisions: number;
  readonly emergency: boolean;
  readonly counts: OverrideCounts;
}

export function overrideHealth(counts: OverrideCounts): OverrideHealth {
  const decisions = counts.skipped + counts.blocked;
  const observed = decisions + counts.allowed + counts.policyAllowed;
  const rate = decisions === 0 ? null : counts.skipped / decisions;
  return {
    rate: observed === 0 ? null : rate,
    decisions,
    emergency: rate !== null && rate > OVERRIDE_RATE_EMERGENCY,
    counts,
  };
}
