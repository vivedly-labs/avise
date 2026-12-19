/**
 * Core vocabulary for avise. Pure types and frozen constant tables only —
 * no filesystem, network or database imports may ever appear in this package.
 */

import type { ContractShape } from './shape.js';

/** The kinds of thing an agent can declare a scope over. Exactly nine. */
export const SCOPE_KINDS = [
  'file',
  'symbol',
  'interface',
  'route',
  'schema',
  'config',
  'dep',
  'contract',
  'error',
] as const;

export type ScopeKind = (typeof SCOPE_KINDS)[number];

/** What an agent intends to do to a scope. Exactly six. */
export const OPERATIONS = [
  'READ',
  'MODIFY',
  'EXTEND',
  'REPLACE',
  'DELETE',
  'RENAME',
] as const;

export type Operation = (typeof OPERATIONS)[number];

/** A parsed, normalized scope declaration. */
export interface Scope {
  /** The original string the agent wrote, trimmed. */
  readonly raw: string;
  readonly kind: ScopeKind;
  /** The key as written, trimmed. */
  readonly key: string;
  /** Canonical `kind:key` used for all equality and index lookups. */
  readonly normKey: string;
  readonly operation: Operation;
}

export type Verdict = 'ok' | 'warn' | 'block';

/** The outcome of comparing two operations on the same scope. */
export interface MatrixResult {
  readonly verdict: Verdict;
  /** Stable machine-readable rule id, e.g. `mutation-vs-destructive`. */
  readonly rule: string;
  /** One sentence, written to be read by an LLM agent. */
  readonly reason: string;
}

export type ClaimStatus = 'held' | 'released' | 'expired';

export type IntentStatus = 'open' | 'blocked' | 'warned' | 'done' | 'abandoned';

/**
 * A scope currently (or very recently) spoken for by some agent.
 * Supplied to `evaluate` by the persistence layer; `core` never loads these.
 */
export interface HeldScope {
  readonly claimId?: string;
  readonly agentId: string;
  readonly agentName?: string;
  readonly intentId: string;
  readonly intentSummary?: string;
  readonly scope: Scope;
  readonly status: ClaimStatus;
  readonly grantedAt: number;
  readonly expiresAt: number;
}

/** A detected collision between an incoming scope and a held one. */
export interface Conflict {
  readonly verdict: Exclude<Verdict, 'ok'>;
  readonly rule: string;
  readonly reason: string;
  readonly normKey: string;
  readonly incoming: Scope;
  readonly holder: HeldScope;
  /** Set when the holder's lease had lapsed, which downgrades the verdict. */
  readonly leaseExpired: boolean;
}

export interface Evaluation {
  readonly verdict: Verdict;
  readonly conflicts: readonly Conflict[];
}

/**
 * Decides whether scope `a` contains or equals scope `b`.
 * v0.1 ships `nullResolver` (exact match only); tree-sitter containment is a
 * later milestone and must not change any of the signatures around it.
 */
export type ContainmentResolver = (a: Scope, b: Scope) => boolean;

export interface EvaluateOptions {
  /** Epoch ms used for lease-expiry checks. Defaults to `Date.now()`. */
  readonly now?: number;
  /** Scopes held by this agent are its own work and never conflict. */
  readonly selfAgentId?: string;
  readonly resolver?: ContainmentResolver;
  /**
   * Per-`normKey` verdict ceilings from `.avise/policy.toml` `[overrides]`.
   * A value of `warn` downgrades a `block` on that key; `ok` silences it.
   */
  readonly overrides?: Readonly<Record<string, Verdict>>;
}

export interface Decision {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly scopeKeys: readonly string[];
  readonly authorAgent: string | null;
  readonly supersedes: string | null;
  readonly createdAt: number;
}

/** The reserved `decisions.title` under which the mission record is stored. */
export const MISSION_TITLE = '__mission__';

export interface Mission {
  /** Why this work exists, one or two sentences. */
  readonly goal: string;
  readonly constraints: readonly string[];
  readonly nonGoals: readonly string[];
  readonly setBy: string;
  readonly setAt: number;
  readonly id: string;
}

// ---------------------------------------------------------------- contracts

/**
 * The kinds whose right-hand side may carry a shape instead of an operation.
 * Fixed: `kind:identifier=SHAPE` is only a contract declaration for these
 * three, and every other kind still takes an operation and nothing else.
 */
export const CONTRACT_KINDS = ['contract', 'error', 'config'] as const;

export type ContractKind = (typeof CONTRACT_KINDS)[number];

/**
 * A parsed contract declaration: the shape an agent is about to introduce,
 * rather than the target it is about to touch.
 */
export interface ContractDeclaration {
  /** The original string the agent wrote, trimmed. */
  readonly raw: string;
  readonly kind: ContractKind;
  /** The identifier as written, trimmed. */
  readonly identifier: string;
  /**
   * Canonical `kind:identity-key`, used for all equality. Case and separators
   * only — see `normalize.ts` for why identity is the conservative half.
   */
  readonly contractKey: string;
  /** Normalized parent path, `''` for a root identifier. */
  readonly parent: string;
  /** The similarity form of the leaf. Feeds the near-miss check, nothing else. */
  readonly tokens: readonly string[];
  readonly shape: ContractShape;
}

/**
 * A contract some agent has already declared. Supplied by the persistence
 * layer; `core` never loads these. Unlike a claim it carries no lease: a shape
 * that has been introduced stays introduced.
 */
export interface HeldContract {
  readonly agentId: string;
  readonly agentName?: string;
  readonly intentId: string;
  readonly intentSummary?: string;
  readonly declaration: ContractDeclaration;
  readonly declaredAt: number;
}

/** A detected disagreement between an incoming declaration and a held one. */
export interface ContractConflict {
  readonly verdict: Exclude<Verdict, 'ok'>;
  /** Stable machine-readable rule id, e.g. `contract-type-mismatch`. */
  readonly rule: string;
  readonly reason: string;
  /** The incoming declaration's contract key. */
  readonly contractKey: string;
  readonly incoming: ContractDeclaration;
  readonly holder: HeldContract;
}

export interface ContractEvaluation {
  readonly verdict: Verdict;
  readonly conflicts: readonly ContractConflict[];
}

export interface EvaluateContractsOptions {
  /** An agent's own declarations are its own business and never conflict. */
  readonly selfAgentId?: string;
  /**
   * Per-`contractKey` verdict ceilings from `.avise/policy.toml` `[overrides]`.
   * Only ever downgrades, exactly as for scopes.
   */
  readonly overrides?: Readonly<Record<string, Verdict>>;
}
