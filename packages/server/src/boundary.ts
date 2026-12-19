/**
 * The held scope: what an agent may touch, decided before it starts.
 *
 * This exists because of a specific failure, and the failure is worth naming
 * because it is not an edge case: a review agent, given a role prompt that
 * says plainly "propose actions before performing them, never merge without
 * approval", read the repository, found a problem, fixed it, and opened a
 * pull request. Nothing malfunctioned. The prompt was advice, the agent
 * weighed it against being helpful, and being helpful won.
 *
 * A prompt cannot be the boundary, because the thing being bounded is also
 * the thing reading it. So the boundary is a row the referee owns, written
 * once when the agent joins, and checked on the path that actually grants
 * permission. An agent can narrow its own boundary and can never widen it;
 * only a human can do that. That asymmetry is the whole design.
 *
 * Two kinds of limit, because agents overstep in two different ways:
 *
 *  - **Scope patterns** answer "which files". A frontend agent that starts
 *    editing the deployment workflow is out of its lane even though the edit
 *    itself is competent.
 *  - **Actions** answer "which verbs". `git-push`, `spawn-agents`,
 *    `deploy`: these are not files at all, and a boundary expressed only in
 *    paths cannot describe the PR the reviewer should not have opened.
 *
 * Everything here is pure, and takes the boundary as an argument rather than
 * reading it. Deciding whether a scope is inside a boundary is a function of
 * two values, and a function of two values should be testable with two
 * literals.
 */

import type { AgentBoundary } from '@avise/ledger';
import type { Operation, Scope } from '@avise/core';

/** A capability that is not a file: a verb an agent may or may not use. */
export type BoundaryAction =
  | 'read'
  | 'write'
  | 'git-commit'
  | 'git-push'
  | 'open-pr'
  | 'merge'
  | 'deploy'
  | 'install-deps'
  | 'spawn-agents'
  | 'message'
  | 'set-mission'
  // Posting the work ledger. Separate from 'set-mission' because the two are
  // genuinely different reaches: a mission is a paragraph about why the work
  // exists, and a plan assigns named steps to named roles. A role that may
  // describe the goal is not automatically a role that may hand out the work.
  | 'post-plan';

export const BOUNDARY_ACTIONS: readonly BoundaryAction[] = Object.freeze([
  'read',
  'write',
  'git-commit',
  'git-push',
  'open-pr',
  'merge',
  'deploy',
  'install-deps',
  'spawn-agents',
  'message',
  'set-mission',
  'post-plan',
]);

/** Operations that change something. Anything else is a read. */
const WRITING: readonly Operation[] = Object.freeze([
  'MODIFY',
  'EXTEND',
  'REPLACE',
  'DELETE',
  'RENAME',
]);

export function isWrite(operation: Operation): boolean {
  return WRITING.includes(operation);
}

/**
 * Turn one pattern into a matcher.
 *
 * `**` crosses path separators and `*` does not, which is the convention
 * every developer already has in their fingers from .gitignore and tsconfig.
 * Getting this backwards would be quietly dangerous: a boundary of
 * `file:packages/cli/*` that silently matched `packages/cli/src/bin.ts`
 * would be wider than the person who wrote it believes, and a boundary that
 * is wider than it reads is worse than none, because it is trusted.
 */
function toRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i++;
        // `**/` should also match zero directories, so `src/**/x` matches
        // `src/x`. Without this, every boundary needs two patterns.
        if (glob[i + 1] === '/') i++;
        if (!out.endsWith('.*')) out += '.*';
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

/**
 * Does one pattern cover one scope?
 *
 * A pattern is `kind:keyGlob`, optionally `=OPERATION`. A bare `kind` covers
 * every key of that kind; `*` as the kind covers every kind. An operation on
 * the pattern narrows it to that operation, which is how "may read anything,
 * may write nothing" is written as two patterns rather than a special case.
 */
export function patternCovers(pattern: string, scope: Scope): boolean {
  const text = pattern.trim();
  if (text === '' ) return false;
  if (text === '*' || text === '**') return true;

  const eq = text.lastIndexOf('=');
  const head = eq === -1 ? text : text.slice(0, eq);
  const op = eq === -1 ? null : text.slice(eq + 1).trim().toUpperCase();
  if (op !== null && op !== '*' && op !== scope.operation) return false;

  const colon = head.indexOf(':');
  const kind = colon === -1 ? head : head.slice(0, colon);
  const key = colon === -1 ? '*' : head.slice(colon + 1);
  if (kind !== '*' && kind.toLowerCase() !== scope.kind) return false;
  if (key === '' || key === '*' || key === '**') return true;
  return toRegExp(key).test(scope.key);
}

export interface BoundaryVerdict {
  readonly allowed: boolean;
  /** Why not, written for the agent that is about to be refused. */
  readonly reason: string;
  /** The pattern that decided it, when one did. */
  readonly rule: string | null;
}

const OK: BoundaryVerdict = Object.freeze({ allowed: true, reason: '', rule: null });

/**
 * Is this scope inside this agent's boundary?
 *
 * No boundary means no opinion. That is deliberate and it is the compatible
 * default: avise has always worked with agents nobody configured, and a
 * missing row must not start refusing them. A boundary is something you opt
 * into by joining through the fleet, which is the path that writes one.
 *
 * Deny beats allow, and an empty allow list means "anything not denied" —
 * not "nothing". An empty list is what a boundary looks like before anyone
 * has narrowed it, and reading that as a total lockout would refuse every
 * agent at the moment the feature shipped.
 */
export function checkScope(boundary: AgentBoundary | null, scope: Scope): BoundaryVerdict {
  if (boundary === null) return OK;

  for (const rule of boundary.deny) {
    if (patternCovers(rule, scope)) {
      return {
        allowed: false,
        rule,
        reason:
          `${scope.raw} is outside your boundary: "${rule}" is on your deny list. ` +
          'This is not a conflict and waiting will not clear it — no other agent ' +
          'holds this scope. Hand this part of the work to an agent whose role ' +
          'covers it, or ask the human to widen your boundary.',
      };
    }
  }

  if (isWrite(scope.operation) && !boundary.actions.includes('write')) {
    return {
      allowed: false,
      rule: 'action:write',
      reason:
        `${scope.raw} is a write, and your role does not write. ` +
        'Report what needs changing and hand it to a coding agent. ' +
        'Declaring the same scope as READ is fine.',
    };
  }

  if (boundary.allow.length > 0 && !boundary.allow.some((rule) => patternCovers(rule, scope))) {
    return {
      allowed: false,
      rule: null,
      reason:
        `${scope.raw} is outside your boundary. You may touch: ${boundary.allow.join(', ')}. ` +
        'This is not a conflict and waiting will not clear it. Hand this part of ' +
        'the work to an agent whose role covers it.',
    };
  }

  return OK;
}

/** The same check over a list, keeping every refusal rather than the first. */
export function checkScopes(
  boundary: AgentBoundary | null,
  scopes: readonly Scope[],
): { inside: Scope[]; refused: Array<{ scope: Scope; verdict: BoundaryVerdict }> } {
  const inside: Scope[] = [];
  const refused: Array<{ scope: Scope; verdict: BoundaryVerdict }> = [];
  for (const scope of scopes) {
    const verdict = checkScope(boundary, scope);
    if (verdict.allowed) inside.push(scope);
    else refused.push({ scope, verdict });
  }
  return { inside, refused };
}

export function checkAction(
  boundary: AgentBoundary | null,
  action: BoundaryAction,
): BoundaryVerdict {
  if (boundary === null) return OK;
  if (boundary.actions.includes(action)) return OK;
  return {
    allowed: false,
    rule: `action:${action}`,
    reason:
      `"${action}" is not one of the things your role does. ` +
      `You may: ${boundary.actions.length > 0 ? boundary.actions.join(', ') : '(nothing yet — your boundary has not been set)'}.`,
  };
}

/**
 * Is `next` no wider than `current`?
 *
 * The one rule that makes a boundary worth having: an agent may narrow
 * itself and may not widen itself. Checked structurally rather than
 * semantically — every allow pattern must already be covered by the current
 * allow list, no deny may be dropped, and no action may be added. That is
 * stricter than necessary (it refuses a genuine narrowing written with
 * different patterns), and strict-and-predictable is the right failure for
 * something whose job is to not be talked around.
 */
export function isNarrowing(
  current: AgentBoundary,
  next: { allow: readonly string[]; deny: readonly string[]; actions: readonly string[] },
): { ok: true } | { ok: false; why: string } {
  const added = next.actions.filter((a) => !current.actions.includes(a));
  if (added.length > 0) {
    return { ok: false, why: `it adds the action${added.length === 1 ? '' : 's'} ${added.join(', ')}` };
  }
  const dropped = current.deny.filter((d) => !next.deny.includes(d));
  if (dropped.length > 0) {
    return { ok: false, why: `it drops the deny rule${dropped.length === 1 ? '' : 's'} ${dropped.join(', ')}` };
  }
  if (current.allow.length > 0) {
    const widened = next.allow.filter((a) => !current.allow.includes(a));
    if (widened.length > 0) {
      return {
        ok: false,
        why: `it adds the allow rule${widened.length === 1 ? '' : 's'} ${widened.join(', ')}, which your current boundary does not list`,
      };
    }
  }
  return { ok: true };
}
