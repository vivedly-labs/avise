import type { Verdict } from '@avise/core';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Policy. A hand-rolled parser for the small TOML subset avise needs — a TOML
 * dependency would be more code than the surface it reads. `.avise/policy.json`
 * is accepted too, for anyone who would rather write JSON.
 */
export interface Policy {
  /** Default lease length for claim_scope, in seconds. */
  leaseSeconds: number;
  /** Whether the first agent to claim a scope keeps it. */
  firstClaimWins: boolean;
  /** `refuse` returns a blocked verdict; `warn` makes the system advisory-soft. */
  onBlock: 'refuse' | 'warn';
  /** How many blocks on one scope before `avise status` flags it for a human. */
  escalateAfter: number;
  /**
   * The most scopes one agent may hold at once.
   *
   * A blast-radius budget. Nothing else caps how much of the repository a
   * single agent can take, so an agent that goes haywire and claims every
   * path it can name locks everyone else out -- and the other agents get
   * `blocked` verdicts that are perfectly correct and completely useless,
   * because the holder is not coming back.
   *
   * The default is deliberately generous. A guardrail that fires during
   * ordinary work gets configured away, and then it is not a guardrail; this
   * one is sized to catch a runaway, not to ration honest agents.
   */
  maxConcurrentClaims: number;
  /** Per-normKey verdict ceilings for noisy paths. Only ever downgrades. */
  overrides: Record<string, Verdict>;
  /** Where the policy was read from, or null when defaults are in force. */
  source: string | null;
  /** Lines the parser could not understand, surfaced by `avise doctor`. */
  warnings: string[];
}

export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze<Policy>({
  leaseSeconds: 1800,
  firstClaimWins: true,
  onBlock: 'refuse',
  escalateAfter: 2,
  maxConcurrentClaims: 50,
  overrides: {},
  source: null,
  warnings: [],
});

function defaults(): Policy {
  return {
    leaseSeconds: DEFAULT_POLICY.leaseSeconds,
    firstClaimWins: DEFAULT_POLICY.firstClaimWins,
    onBlock: DEFAULT_POLICY.onBlock,
    escalateAfter: DEFAULT_POLICY.escalateAfter,
    maxConcurrentClaims: DEFAULT_POLICY.maxConcurrentClaims,
    overrides: {},
    source: null,
    warnings: [],
  };
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  return s;
}

/** Strips a trailing `# comment`, but not a `#` inside quotes. */
function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === '#' && !inSingle && !inDouble) return line.slice(0, i);
  }
  return line;
}

function asVerdict(value: string, where: string, warnings: string[]): Verdict | null {
  const v = unquote(value).toLowerCase();
  if (v === 'ok' || v === 'warn' || v === 'block') return v;
  warnings.push(`${where}: "${value}" is not a verdict (expected ok, warn or block) — ignored`);
  return null;
}

/** Parses the TOML subset: `[section]` headers and `key = value` lines. */
export function parsePolicyToml(text: string, source: string | null = null): Policy {
  const policy = defaults();
  policy.source = source;
  let section = '';

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = stripComment(lines[i]!).trim();
    if (line === '') continue;
    const where = `${source ?? 'policy'}:${i + 1}`;

    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1]!.trim().toLowerCase();
      if (section !== 'overrides' && section !== 'limits') {
        policy.warnings.push(`${where}: unknown section [${header[1]!}] — ignored`);
      }
      continue;
    }

    const eq = line.indexOf('=');
    if (eq === -1) {
      policy.warnings.push(`${where}: expected key = value, got "${line}" — ignored`);
      continue;
    }
    const key = unquote(line.slice(0, eq).trim());
    const value = line.slice(eq + 1).trim();

    if (section === 'overrides') {
      const verdict = asVerdict(value, where, policy.warnings);
      if (verdict !== null) policy.overrides[key] = verdict;
      continue;
    }

    switch (key) {
      case 'max_concurrent_claims': {
        const n = Number(unquote(value));
        if (Number.isFinite(n) && n > 0) policy.maxConcurrentClaims = Math.floor(n);
        else {
          policy.warnings.push(
            `${where}: max_concurrent_claims must be a positive number — ignored`,
          );
        }
        break;
      }
      case 'lease_seconds': {
        const n = Number(unquote(value));
        if (Number.isFinite(n) && n > 0) policy.leaseSeconds = Math.floor(n);
        else policy.warnings.push(`${where}: lease_seconds must be a positive number — ignored`);
        break;
      }
      case 'first_claim_wins': {
        const v = unquote(value).toLowerCase();
        if (v === 'true' || v === 'false') policy.firstClaimWins = v === 'true';
        else policy.warnings.push(`${where}: first_claim_wins must be true or false — ignored`);
        break;
      }
      case 'on_block': {
        const v = unquote(value).toLowerCase();
        if (v === 'refuse' || v === 'warn') policy.onBlock = v;
        else policy.warnings.push(`${where}: on_block must be "refuse" or "warn" — ignored`);
        break;
      }
      case 'escalate_after': {
        const n = Number(unquote(value));
        if (Number.isFinite(n) && n >= 0) policy.escalateAfter = Math.floor(n);
        else policy.warnings.push(`${where}: escalate_after must be a number — ignored`);
        break;
      }
      default:
        policy.warnings.push(`${where}: unknown key "${key}" — ignored`);
    }
  }

  return policy;
}

function fromJson(text: string, source: string): Policy {
  const policy = defaults();
  policy.source = source;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    policy.warnings.push(`${source}: not valid JSON (${(err as Error).message}) — using defaults`);
    return policy;
  }

  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : null;

  const lease = num(parsed['lease_seconds'] ?? parsed['leaseSeconds']);
  if (lease !== null && lease > 0) policy.leaseSeconds = lease;

  const first = parsed['first_claim_wins'] ?? parsed['firstClaimWins'];
  if (typeof first === 'boolean') policy.firstClaimWins = first;

  const onBlock = parsed['on_block'] ?? parsed['onBlock'];
  if (onBlock === 'refuse' || onBlock === 'warn') policy.onBlock = onBlock;

  const escalate = num(parsed['escalate_after'] ?? parsed['escalateAfter']);
  if (escalate !== null && escalate >= 0) policy.escalateAfter = escalate;

  const overrides = parsed['overrides'];
  if (overrides && typeof overrides === 'object') {
    for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
      const verdict = asVerdict(String(v), `${source} overrides.${k}`, policy.warnings);
      if (verdict !== null) policy.overrides[k] = verdict;
    }
  }

  return policy;
}

/**
 * Loads `<dir>/policy.toml`, else `<dir>/policy.json`, else returns defaults.
 * A missing policy file is the normal case and never an error.
 */
export function loadPolicy(aviseDir: string): Policy {
  for (const name of ['policy.toml', 'policy.json']) {
    const path = join(aviseDir, name);
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    return name.endsWith('.json') ? fromJson(text, path) : parsePolicyToml(text, path);
  }
  return defaults();
}
