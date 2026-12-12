import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Agent token material.
 *
 * What remains of `auth.ts` after MCP and the relay were removed. That file
 * was mostly HTTP: bearer parsing, the join secret, the `acts_as` rules, and
 * the one audited path by which a request became an authenticated agent. None
 * of it has a caller now.
 *
 * These three do. `register_agent` still issues a token and the ledger still
 * stores only its hash, because the token identifies an agent to whatever
 * transport later carries the calls -- that was true before MCP and stays true
 * without it. Keeping the hashing here, rather than inlining it at the one
 * call site in `backend/local.ts`, keeps the rule that a raw token is never
 * written to the ledger in a file whose whole subject is that rule.
 */

/**
 * 32 bytes. Long enough that guessing is not a strategy, short enough to paste
 * into a shell without wrapping.
 */
const TOKEN_BYTES = 32;

export function newToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Compare two hex digests in constant time.
 *
 * Nothing in-process currently compares tokens -- the path that did was the
 * HTTP check -- but the comparison belongs with the hashing rather than being
 * re-derived by the next caller that needs it, and a `===` on secret material
 * is exactly the shortcut this exists to make unnecessary.
 */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}
