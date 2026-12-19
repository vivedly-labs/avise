/**
 * Identifier normalization for contract declarations.
 *
 * Two different normalizations live here, and keeping them apart is the whole
 * safety argument of the feature:
 *
 * - `contractKey` is the **identity** key. Conservative on purpose: case,
 *   separators and surrounding whitespace only. Two identifiers that produce
 *   the same contract key are the same name, so a shape disagreement between
 *   them is allowed to `block`.
 *
 * - `normalizeIdentifier` is the **similarity** form: tokens, singulars and a
 *   fixed abbreviation table. It is deliberately aggressive, and everything
 *   downstream of it can only ever `warn`. `userId` and `userIds` normalize
 *   together and legitimately coexist, so a check that blocked on this form
 *   would be wrong about real code.
 *
 * Every table below is fixed and exhaustive rather than a heuristic that
 * drifts: two agents on two machines, possibly on two versions of avise, must
 * reach the same verdict, and a benchmark run has to reproduce a year later.
 * Growing a table is a deliberate change with a test, never a tweak.
 *
 * Pure string handling. No I/O, and no model call anywhere near it — decision
 * 1 is a hard boundary, and the determinism is what makes the referee fast,
 * free, auditable and benchmarkable.
 */

/** Separators that carry no meaning inside one identifier segment. */
const SEPARATOR = /[_\-\s]+/;

/** `.` is structure, not a separator: it names the parent. */
export const PARENT_SEPARATOR = '.';

/**
 * Singularization, longest suffix first. At most one rule fires.
 * Small on purpose: this is not an English morphology engine, and a wrong
 * singular is a false warning.
 */
export const SINGULAR_SUFFIXES: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['ies', 'y'],
  ['ches', 'ch'],
  ['shes', 'sh'],
  ['sses', 'ss'],
  ['xes', 'x'],
  ['zes', 'z'],
  ['s', ''],
] as const);

/**
 * Endings that look plural and are not. Without these, `status` becomes
 * `statu` and every `status` field in the repository stops matching itself.
 */
export const NEVER_SINGULARIZE_ENDINGS: readonly string[] = Object.freeze([
  'ss',
  'us',
  'is',
  'os',
  'as',
]);

/**
 * Whole words the suffix rules get wrong. Exact matches only.
 *
 * `res` is here because it is an abbreviation of `response`, not a plural of
 * `re`. Without the entry it normalizes to `re`, which lands one character
 * from `req` — and the `req`/`res` opposition below would never fire, so
 * `reqId` and `resId` would warn at each other. A table that silently cancels
 * another table is worse than no table.
 */
export const NEVER_SINGULARIZE_WORDS: readonly string[] = Object.freeze([
  'data',
  'meta',
  'schema',
  'alias',
  'series',
  'species',
  'news',
  'always',
  'res',
]);

/**
 * The abbreviation table. Five entries, which is the point: every addition is
 * a judgement about what two developers meant, and a wrong one produces a
 * warning nobody asked for.
 *
 * `max` and `min` are deliberately absent. They are not abbreviations of each
 * other or of anything else, and conflating them would make every
 * `maxRetry`/`minRetry` pair in a codebase look like a mistake.
 */
export const ABBREVIATIONS: Readonly<Record<string, string>> = Object.freeze({
  num: 'number',
  cfg: 'config',
  cnt: 'count',
  msg: 'message',
  retries: 'retry',
});

/**
 * Token pairs that mean opposite things. When two identifiers differ at
 * exactly one position and that position holds one of these pairs, they are
 * **not** a near miss however short the edit distance is.
 *
 * This table exists entirely to suppress false positives, which is the failure
 * mode that gets a tool uninstalled. `sourceAccount` and `targetAccount` are
 * two fields, not a typo.
 */
export const OPPOSITIONS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['max', 'min'],
  ['first', 'last'],
  ['start', 'end'],
  ['begin', 'end'],
  ['before', 'after'],
  ['source', 'target'],
  ['src', 'dst'],
  ['from', 'to'],
  ['in', 'out'],
  ['input', 'output'],
  ['old', 'new'],
  ['previous', 'next'],
  ['prev', 'next'],
  ['enable', 'disable'],
  ['enabled', 'disabled'],
  ['allow', 'deny'],
  ['include', 'exclude'],
  ['open', 'close'],
  ['read', 'write'],
  ['request', 'response'],
  ['req', 'res'],
  ['lower', 'upper'],
  ['least', 'most'],
  ['asc', 'desc'],
  ['local', 'remote'],
  ['parent', 'child'],
  ['sent', 'received'],
  ['success', 'failure'],
  ['valid', 'invalid'],
] as const);

const OPPOSITION_SET: ReadonlySet<string> = new Set(
  OPPOSITIONS.flatMap(([a, b]) => [`${a}|${b}`, `${b}|${a}`]),
);

/** True when these two tokens are a documented opposition rather than a slip. */
export function areOpposites(a: string, b: string): boolean {
  return OPPOSITION_SET.has(`${a}|${b}`);
}

/**
 * The near-miss thresholds. Named constants rather than literals in a
 * condition, because they are part of the published contract: a published
 * result that cannot be reproduced against a stated threshold is not a result.
 *
 * Both are 1, and both are tight on purpose. A whole extra token is not a near
 * miss: a token carries meaning, so `retryCount` and `retryLimit` are two
 * fields rather than two spellings of one.
 */
export const NEAR_MISS_MAX_TOKEN_EDITS = 1;
export const NEAR_MISS_MAX_CHAR_EDITS = 1;

// ------------------------------------------------------------------ levenshtein

/**
 * Levenshtein distance over any sequence — characters of a token, or the
 * token sequence itself. `cap` stops the walk early: nothing here cares how
 * far apart two distant identifiers are, only that they are far apart.
 */
export function levenshtein(
  a: readonly string[] | string,
  b: readonly string[] | string,
  cap = Number.POSITIVE_INFINITY,
): number {
  const x = typeof a === 'string' ? [...a] : a;
  const y = typeof b === 'string' ? [...b] : b;
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  if (Math.abs(x.length - y.length) > cap) return cap + 1;

  let previous: number[] = Array.from({ length: y.length + 1 }, (_, i) => i);
  let current: number[] = new Array<number>(y.length + 1).fill(0);

  for (let i = 1; i <= x.length; i += 1) {
    current[0] = i;
    let rowMin = current[0]!;
    for (let j = 1; j <= y.length; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      current[j] = Math.min(
        previous[j]! + 1, // deletion
        current[j - 1]! + 1, // insertion
        previous[j - 1]! + cost, // substitution
      );
      if (current[j]! < rowMin) rowMin = current[j]!;
    }
    if (rowMin > cap) return cap + 1;
    const swap = previous;
    previous = current;
    current = swap;
  }

  return previous[y.length]!;
}

// ------------------------------------------------------------------- tokenizing

/**
 * One identifier segment into lowercase tokens. Splits on separators and on
 * camel-case boundaries, including the acronym boundary in `HTTPStatus`, and
 * keeps digit runs as their own token so `v2Retry` and `v2_retry` agree.
 */
export function tokenize(segment: string): readonly string[] {
  const spaced = segment
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2');

  return Object.freeze(
    spaced
      .split(SEPARATOR)
      .map((token) => token.toLowerCase())
      .filter((token) => token.length > 0),
  );
}

/** One token, singularized by the fixed suffix table. At most one rule fires. */
export function singularize(token: string): string {
  if (NEVER_SINGULARIZE_WORDS.includes(token)) return token;
  if (NEVER_SINGULARIZE_ENDINGS.some((ending) => token.endsWith(ending))) return token;
  for (const [suffix, replacement] of SINGULAR_SUFFIXES) {
    if (token.length > suffix.length && token.endsWith(suffix)) {
      const stem = `${token.slice(0, -suffix.length)}${replacement}`;
      // Never singularize down to something too short to carry meaning.
      return stem.length >= 2 ? stem : token;
    }
  }
  return token;
}

/** One token, through the fixed abbreviation table. */
export function expandAbbreviation(token: string): string {
  return ABBREVIATIONS[token] ?? token;
}

/**
 * The documented order, which is part of the contract and not an
 * implementation detail: lowercase and split, then singularize, then expand
 * the abbreviation table.
 */
function normalizeToken(token: string): string {
  return expandAbbreviation(singularize(token));
}

export interface NormalizedIdentifier {
  /** As written, trimmed. */
  readonly raw: string;
  /**
   * Identity key: lowercase, separators stripped, parent structure kept.
   * Equality here means "the same name", and only this may lead to a block.
   */
  readonly key: string;
  /** Normalized parent path, `''` for a root identifier. */
  readonly parent: string;
  /** The similarity form of the leaf: the normalized token sequence. */
  readonly tokens: readonly string[];
  /** `tokens` joined, for messages and for char-level comparison. */
  readonly normalized: string;
}

/** Lowercase, drop separators, keep `.`. The identity half. */
export function contractKey(identifier: string): string {
  return identifier
    .trim()
    .split(PARENT_SEPARATOR)
    .map((segment) => segment.replace(/[_\-\s]+/g, '').toLowerCase())
    .filter((segment) => segment.length > 0)
    .join(PARENT_SEPARATOR);
}

/**
 * Full normalization of one identifier: the identity key, the parent, and the
 * similarity tokens for the leaf. Deterministic and total — every table it
 * consults is frozen above.
 */
export function normalizeIdentifier(identifier: string): NormalizedIdentifier {
  const raw = identifier.trim();
  const segments = raw
    .split(PARENT_SEPARATOR)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  const leaf = segments.length > 0 ? segments[segments.length - 1]! : '';
  const parentSegments = segments.slice(0, -1);

  const tokens = Object.freeze(tokenize(leaf).map(normalizeToken));
  const parent = parentSegments
    .map((segment) => tokenize(segment).map(normalizeToken).join(''))
    .join(PARENT_SEPARATOR);

  return Object.freeze({
    raw,
    key: contractKey(raw),
    parent,
    tokens,
    normalized: tokens.join(''),
  });
}
