/**
 * Contract declarations and the four checks over them.
 *
 * A scope says where an agent is about to write. A contract declaration says
 * what shape it is about to introduce there — which is the collision the
 * referee could not see before, because the two agents never touch the same
 * target: they introduce the same name with a different shape, in two files,
 * and both get `clear`.
 *
 * The four checks, with their verdicts:
 *
 *   1. exact collision   same identifier, different shapes        block
 *   2. type mismatch     same identifier, incompatible types      block
 *   3. enum divergence   same identifier, different member sets   block
 *   4. near-miss naming  close identifiers under one parent       WARN, always
 *
 * Checks 1 to 3 are one lookup on an identity key that is conservative by
 * construction (case and separators only), so a block is only ever reached
 * when two agents really did write the same name.
 *
 * Check 4 is the dangerous one and is capped structurally rather than by
 * convention: see `NEAR_MISS_VERDICT` below. `userId` and `userIds`
 * legitimately coexist. Under-blocking is recoverable — the merge conflict
 * happens and a human fixes it, which is the world without avise.
 * Over-blocking is not, because the tool is uninstalled by the end of the week
 * and then nothing is caught at all.
 *
 * Pure and table-driven. No I/O, no model call: decision 1 is a hard boundary,
 * and determinism is what makes the referee fast, free, auditable and
 * benchmarkable.
 */

import {
  NEAR_MISS_MAX_CHAR_EDITS,
  NEAR_MISS_MAX_TOKEN_EDITS,
  areOpposites,
  levenshtein,
  normalizeIdentifier,
} from './normalize.js';
import { compareShapes, looksLikeShape, parseShape, type ContractShape } from './shape.js';
import {
  CONTRACT_KINDS,
  type ContractConflict,
  type ContractDeclaration,
  type ContractEvaluation,
  type ContractKind,
  type EvaluateContractsOptions,
  type HeldContract,
  type Verdict,
} from './types.js';

const CONTRACT_KIND_SET: ReadonlySet<string> = new Set<string>(CONTRACT_KINDS);
const CONTRACT_KINDS_LIST = CONTRACT_KINDS.join(' | ');

const EXAMPLE = 'contract:PaymentConfig.retryCount=number';

export class ContractParseError extends Error {
  readonly raw: string;
  readonly hint: string;

  constructor(raw: string, message: string, hint: string) {
    super(message);
    this.name = 'ContractParseError';
    this.raw = raw;
    this.hint = hint;
  }
}

/** True for a kind that may carry a shape. */
export function isContractKind(kind: string): kind is ContractKind {
  return CONTRACT_KIND_SET.has(kind);
}

/**
 * True when this string is a contract declaration rather than a scope: a kind
 * that may carry a shape, and a right-hand side that is a shape rather than
 * one of the six operations. The rule is checked by the caller in `scope.ts`;
 * this is the cheap test it uses.
 */
export function looksLikeContract(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  const eq = trimmed.lastIndexOf('=');
  const colon = trimmed.indexOf(':');
  if (eq === -1 || colon === -1 || colon > eq) return false;
  if (!isContractKind(trimmed.slice(0, colon).trim().toLowerCase())) return false;
  return looksLikeShape(trimmed.slice(eq + 1));
}

/**
 * Parses `kind:identifier=SHAPE`. Throws `ContractParseError`, which carries a
 * `hint` the caller hands straight back to the agent, on anything malformed.
 */
export function parseContract(raw: string): ContractDeclaration {
  if (typeof raw !== 'string') {
    throw new ContractParseError(
      String(raw),
      'contract declaration must be a string',
      `Write one as kind:identifier=SHAPE, for example ${EXAMPLE}`,
    );
  }

  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new ContractParseError(
      raw,
      'contract declaration is empty',
      `Write one as kind:identifier=SHAPE, for example ${EXAMPLE}`,
    );
  }

  const eq = trimmed.lastIndexOf('=');
  if (eq === -1) {
    throw new ContractParseError(
      trimmed,
      'contract declaration is missing the =SHAPE suffix',
      `Say what shape you are introducing. For example ${trimmed}=number`,
    );
  }

  const left = trimmed.slice(0, eq).trim();
  const shapeRaw = trimmed.slice(eq + 1).trim();

  const colon = left.indexOf(':');
  if (colon === -1) {
    throw new ContractParseError(
      trimmed,
      'contract declaration is missing the kind: prefix',
      `Prefix the identifier with its kind. One of: ${CONTRACT_KINDS_LIST}. For example contract:${left}=${shapeRaw}`,
    );
  }

  const kindRaw = left.slice(0, colon).trim();
  const kind = kindRaw.toLowerCase();
  if (!isContractKind(kind)) {
    throw new ContractParseError(
      trimmed,
      `kind "${kindRaw}" cannot carry a shape`,
      `A shape may only be declared on: ${CONTRACT_KINDS_LIST}. Every other kind takes an operation, for example ${kindRaw}:${left.slice(colon + 1)}=MODIFY`,
    );
  }

  const identifier = left.slice(colon + 1).trim();
  if (identifier === '') {
    throw new ContractParseError(
      trimmed,
      'contract identifier is empty',
      `Name what you are introducing after ${kind}:, for example ${kind}:PaymentConfig.retryCount=${shapeRaw}`,
    );
  }

  // Throws ShapeParseError, which carries its own hint. Deliberately not
  // caught and re-wrapped: the shape error is the more specific message, and
  // an agent repairs `enum()` from "enum has no members", not from
  // "malformed declaration".
  const shape: ContractShape = parseShape(shapeRaw);

  const normalized = normalizeIdentifier(identifier);
  if (normalized.key === '') {
    throw new ContractParseError(
      trimmed,
      `identifier "${identifier}" normalizes to nothing`,
      'An identifier needs at least one letter or digit.',
    );
  }

  return Object.freeze({
    raw: trimmed,
    kind,
    identifier,
    contractKey: `${kind}:${normalized.key}`,
    parent: normalized.parent,
    tokens: normalized.tokens,
    shape,
  });
}

// ------------------------------------------------------------- near-miss check

/**
 * The near-miss ceiling, as a value rather than a comment.
 *
 * Typed as the literal `'warn'`, so a near-miss result that tried to be a
 * block would not compile. The constraint is "never blocks, under any input,
 * ever", and a constraint that matters that much should not be enforced by
 * everybody remembering it.
 */
export const NEAR_MISS_VERDICT: 'warn' = 'warn';

export type NearMissResult =
  | { readonly near: false }
  | {
      readonly near: true;
      readonly rule: 'contract-near-miss-normalized' | 'contract-near-miss-typo';
      readonly detail: string;
    };

/**
 * Decides whether two different identifiers are suspiciously alike.
 *
 * Deliberately narrow, in four documented steps. Every one of them exists to
 * keep a false positive out:
 *
 *   1. The same identity key is not a near miss — that is checks 1 to 3.
 *   2. Only identifiers under the same parent are compared. Two similar leaf
 *      names on different parents are two different contracts.
 *   3. Identical normalized token sequences are a near miss: the difference is
 *      case, a separator, a plural or an abbreviation. `retryCount` against
 *      `retry_count`, `userId` against `userIds`.
 *   4. Otherwise, the sequences must be the same length and differ at exactly
 *      one position, that pair must not be a documented opposition, and the
 *      two differing tokens must be within `NEAR_MISS_MAX_CHAR_EDITS`. That
 *      catches a typo and nothing else.
 *
 * A whole extra or missing token is **not** a near miss. A token carries
 * meaning, so `retryCount` and `retryLimit` are two fields rather than two
 * spellings of one, and `maxRetry` and `retry` may well both belong.
 */
export function nearMiss(
  a: ContractDeclaration,
  b: ContractDeclaration,
): NearMissResult {
  const no = Object.freeze({ near: false as const });

  if (a.kind !== b.kind) return no;
  if (a.contractKey === b.contractKey) return no;
  if (a.parent !== b.parent) return no;

  const left = a.tokens;
  const right = b.tokens;

  if (left.length === right.length && left.every((token, i) => token === right[i])) {
    return Object.freeze({
      near: true as const,
      rule: 'contract-near-miss-normalized' as const,
      detail: `both normalize to "${left.join(' ')}"`,
    });
  }

  if (left.length !== right.length) return no;
  if (levenshtein(left, right, NEAR_MISS_MAX_TOKEN_EDITS) > NEAR_MISS_MAX_TOKEN_EDITS) return no;

  const differing: Array<readonly [string, string]> = [];
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) differing.push([left[i]!, right[i]!] as const);
  }
  if (differing.length !== 1) return no;

  const [mine, theirs] = differing[0]!;
  // The opposition table is the whole reason maxRetries and minRetries do not
  // warn. Without it, every bounded pair in a codebase looks like a mistake,
  // and an agent that learns to ignore warnings ignores the true ones too.
  if (areOpposites(mine, theirs)) return no;
  if (levenshtein(mine, theirs, NEAR_MISS_MAX_CHAR_EDITS) > NEAR_MISS_MAX_CHAR_EDITS) return no;

  return Object.freeze({
    near: true as const,
    rule: 'contract-near-miss-typo' as const,
    detail: `"${mine}" against "${theirs}", one character apart`,
  });
}

// ------------------------------------------------------------------- the checks

const RANK: Readonly<Record<Verdict, number>> = { ok: 0, warn: 1, block: 2 };

function worst(a: Verdict, b: Verdict): Verdict {
  return RANK[a] >= RANK[b] ? a : b;
}

/** Caps a verdict at `ceiling`, never raising it. */
function cap(verdict: Verdict, ceiling: Verdict | undefined): Verdict {
  if (ceiling === undefined) return verdict;
  return RANK[verdict] <= RANK[ceiling] ? verdict : ceiling;
}

function list(members: readonly string[]): string {
  return members.map((member) => `\`${member}\``).join(', ');
}

interface Finding {
  readonly verdict: Exclude<Verdict, 'ok'>;
  readonly rule: string;
  readonly reason: string;
}

/**
 * The verdict for one incoming declaration against one held declaration.
 * Returns `null` when they have nothing to say to each other, and an agreement
 * is `null` too: two agents declaring the same shape have not collided, they
 * have independently arrived at the same contract.
 */
export function checkContract(
  incoming: ContractDeclaration,
  held: ContractDeclaration,
  holderName = 'another agent',
): Finding | null {
  if (incoming.kind !== held.kind) return null;

  if (incoming.contractKey === held.contractKey) {
    const comparison = compareShapes(incoming.shape, held.shape);

    switch (comparison.outcome) {
      case 'identical':
        return null;

      case 'type-mismatch':
        return Object.freeze({
          verdict: 'block' as const,
          rule: 'contract-type-mismatch',
          reason:
            `You declare ${incoming.identifier} as \`${incoming.shape.rendered}\`; ` +
            `${holderName} declares it as \`${held.shape.rendered}\`. ` +
            'Both sides will compile and both test suites will pass, and the mismatch surfaces at integration. ' +
            'Agree the type before either of you writes it.',
        });

      case 'enum-divergence': {
        const onlyMine = comparison.onlyA;
        const onlyTheirs = comparison.onlyB;
        const parts: string[] = [];
        if (onlyMine.length > 0) parts.push(`only you declare ${list(onlyMine)}`);
        if (onlyTheirs.length > 0) parts.push(`only ${holderName} declares ${list(onlyTheirs)}`);
        return Object.freeze({
          verdict: 'block' as const,
          rule: 'contract-enum-divergence',
          reason:
            `${incoming.identifier} is declared with two different member sets: ${parts.join('; ')}. ` +
            'One side will write a match that does not handle the other side\'s members. ' +
            'Settle the full set first.',
        });
      }

      case 'parameter-divergence':
        return Object.freeze({
          verdict: 'block' as const,
          rule: 'contract-shape-collision',
          reason:
            `You declare ${incoming.identifier} as \`${incoming.shape.rendered}\`; ` +
            `${holderName} declares it as \`${held.shape.rendered}\`. ` +
            'Exactly one of those can be true, and whichever lands second silently changes the first.',
        });
    }
  }

  const near = nearMiss(incoming, held);
  if (!near.near) return null;

  return Object.freeze({
    // Structurally capped: `NEAR_MISS_VERDICT` is the literal type 'warn'.
    verdict: NEAR_MISS_VERDICT,
    rule: near.rule,
    reason:
      `${incoming.identifier} is close to ${held.identifier}, which ${holderName} already declared — ${near.detail}. ` +
      'These may well be two different things, so this is advisory and nothing is blocked. ' +
      'If they are the same thing, use one name.',
  });
}

/**
 * Compares declared shapes against the shapes already declared.
 *
 * Pure: the caller supplies `existing`. Mirrors `evaluate` for scopes — same
 * verdict ranking, same override semantics (downgrade only), same
 * most-severe-first ordering — so the two halves of the referee behave alike.
 */
export function evaluateContracts(
  incoming: readonly ContractDeclaration[],
  existing: readonly HeldContract[],
  opts: EvaluateContractsOptions = {},
): ContractEvaluation {
  const conflicts: ContractConflict[] = [];
  let verdict: Verdict = 'ok';

  for (const mine of incoming ?? []) {
    for (const held of existing ?? []) {
      if (opts.selfAgentId !== undefined && held.agentId === opts.selfAgentId) continue;

      const holderName = held.agentName ?? held.agentId;
      const finding = checkContract(mine, held.declaration, holderName);
      if (finding === null) continue;

      const ruled = cap(finding.verdict, opts.overrides?.[mine.contractKey]);
      verdict = worst(verdict, ruled);
      if (ruled === 'ok') continue;

      conflicts.push(
        Object.freeze({
          verdict: ruled,
          rule: finding.rule,
          reason: finding.reason,
          contractKey: mine.contractKey,
          incoming: mine,
          holder: held,
        }),
      );
    }
  }

  // Most severe first, so an agent reading the top of the list reads the
  // reason it was stopped.
  conflicts.sort((a, b) => RANK[b.verdict] - RANK[a.verdict]);

  return { verdict, conflicts };
}
