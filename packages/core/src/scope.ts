import {
  OPERATIONS,
  SCOPE_KINDS,
  type ContainmentResolver,
  type Operation,
  type Scope,
  type ScopeKind,
} from './types.js';

export class ScopeParseError extends Error {
  readonly raw: string;
  /** A concrete, actionable repair instruction for the agent. */
  readonly hint: string;

  constructor(raw: string, message: string, hint: string) {
    super(message);
    this.name = 'ScopeParseError';
    this.raw = raw;
    this.hint = hint;
  }
}

const KIND_SET: ReadonlySet<string> = new Set<string>(SCOPE_KINDS);
const OPERATION_SET: ReadonlySet<string> = new Set<string>(OPERATIONS);

const KINDS_LIST = SCOPE_KINDS.join(' | ');
const OPERATIONS_LIST = OPERATIONS.join(' | ');

const EXAMPLE = 'file:src/payments/index.ts=MODIFY';

/**
 * Strips trailing slashes without a regular expression.
 *
 * `/\/+$/` is quadratic on a run of slashes, which CodeQL reports as
 * js/polynomial-redos. The keys reaching normalizeKey come from whatever an
 * agent passed to declare_intent, so this is attacker-reachable input rather
 * than an operator flag. Deliberately a second copy of the helper in
 * @avise/server rather than an import: core stays dependency-free, which is
 * what makes its determinism claim defensible. 0x2f is '/'.
 */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
  return value.slice(0, end);
}

/**
 * Canonicalizes the key half of a scope so that two agents who wrote the same
 * target differently still collide. Deliberately conservative: it only removes
 * notation that cannot carry meaning.
 */
function normalizeKey(kind: ScopeKind, key: string): string {
  let k = key.trim();
  if (kind === 'file') {
    k = k.replace(/\\/g, '/');
    k = k.replace(/\/{2,}/g, '/');
    while (k.startsWith('./')) k = k.slice(2);
    k = withoutTrailingSlashes(k);
  } else if (kind === 'route') {
    // `GET /users/:id` and `get   /users/:id` are the same route.
    const m = /^([A-Za-z]+)\s+(\S.*)$/.exec(k);
    if (m) k = `${m[1]!.toUpperCase()} ${withoutTrailingSlashes(m[2]!) || '/'}`;
  } else if (kind === 'dep') {
    k = k.toLowerCase();
  }
  // Collapse internal whitespace for every kind; it is never significant.
  return k.replace(/\s+/g, ' ').trim();
}

/**
 * Parses `kind:key=OPERATION` into a normalized `Scope`.
 * Throws `ScopeParseError` — which carries a `hint` — on anything malformed.
 */
export function parseScope(raw: string): Scope {
  if (typeof raw !== 'string') {
    throw new ScopeParseError(
      String(raw),
      'scope must be a string',
      `Write a scope as kind:key=OPERATION, for example ${EXAMPLE}`,
    );
  }

  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new ScopeParseError(
      raw,
      'scope is empty',
      `Write a scope as kind:key=OPERATION, for example ${EXAMPLE}`,
    );
  }

  const eq = trimmed.lastIndexOf('=');
  if (eq === -1) {
    throw new ScopeParseError(
      trimmed,
      'scope is missing the =OPERATION suffix',
      `Append =OPERATION to say what you will do. One of: ${OPERATIONS_LIST}. For example ${trimmed}=MODIFY`,
    );
  }

  const left = trimmed.slice(0, eq).trim();
  const opRaw = trimmed.slice(eq + 1).trim();

  if (opRaw === '') {
    throw new ScopeParseError(
      trimmed,
      'operation is empty',
      `Name the operation after =. One of: ${OPERATIONS_LIST}`,
    );
  }

  const op = opRaw.toUpperCase();
  if (!OPERATION_SET.has(op)) {
    throw new ScopeParseError(
      trimmed,
      `unknown operation "${opRaw}"`,
      `Operation must be one of: ${OPERATIONS_LIST}`,
    );
  }

  const colon = left.indexOf(':');
  if (colon === -1) {
    throw new ScopeParseError(
      trimmed,
      'scope is missing the kind: prefix',
      `Prefix the target with its kind. One of: ${KINDS_LIST}. For example file:${left}=${op}`,
    );
  }

  const kindRaw = left.slice(0, colon).trim();
  const key = left.slice(colon + 1).trim();

  const kind = kindRaw.toLowerCase();
  if (!KIND_SET.has(kind)) {
    throw new ScopeParseError(
      trimmed,
      `unknown scope kind "${kindRaw}"`,
      `Kind must be one of: ${KINDS_LIST}`,
    );
  }

  if (key === '') {
    throw new ScopeParseError(
      trimmed,
      'scope key is empty',
      `Name the target after ${kind}:, for example ${kind}:PaymentService=${op}`,
    );
  }

  const typedKind = kind as ScopeKind;
  const normKey = `${typedKind}:${normalizeKey(typedKind, key)}`;

  return Object.freeze({
    raw: trimmed,
    kind: typedKind,
    key,
    normKey,
    operation: op as Operation,
  });
}

export interface ParseScopesResult {
  readonly scopes: readonly Scope[];
  readonly invalid: ReadonlyArray<{ raw: string; error: string; hint: string }>;
}

/**
 * Parses many scopes, partitioning rather than failing. Callers persist
 * `scopes` and hand `invalid` straight back to the agent so it can self-repair.
 */
export function parseScopes(raws: readonly string[]): ParseScopesResult {
  const scopes: Scope[] = [];
  const invalid: Array<{ raw: string; error: string; hint: string }> = [];
  const seen = new Set<string>();

  for (const raw of raws ?? []) {
    try {
      const scope = parseScope(raw);
      const dedupe = `${scope.normKey}=${scope.operation}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      scopes.push(scope);
    } catch (err) {
      if (err instanceof ScopeParseError) {
        invalid.push({ raw: err.raw, error: err.message, hint: err.hint });
      } else {
        throw err;
      }
    }
  }

  return { scopes, invalid };
}

/**
 * The v0.1 containment resolver: a scope contains only itself.
 * Under-blocking is the explicit design bias — a false positive makes people
 * uninstall the tool, so broad containment waits for real syntax analysis.
 */
export const nullResolver: ContainmentResolver = (a, b) => a.normKey === b.normKey;

/**
 * True when two scopes refer to overlapping ground, and so must be compared
 * through the conflict matrix. Symmetric by construction.
 */
export function overlaps(
  a: Scope,
  b: Scope,
  resolver: ContainmentResolver = nullResolver,
): boolean {
  if (a.normKey === b.normKey) return true;
  if (a.kind !== b.kind) return false;
  return resolver(a, b) || resolver(b, a);
}
