import type { Conflict, Decision, Mission } from './types.js';

/**
 * Conflict rendering. This is product surface, not logging: an agent acts on
 * these strings, so every message names the holder, the operation, the age of
 * the claim, the holder's own words, the rule, and concrete next actions.
 *
 * It lives in `core` because it is pure string building and must stay
 * byte-stable for the golden tests.
 */

const LABEL_WIDTH = 16;

function label(text: string): string {
  const padded = `${text}:`;
  return padded.length >= LABEL_WIDTH ? `${padded} ` : padded.padEnd(LABEL_WIDTH, ' ');
}

/** `12m`, `2h 5m`, `45s`. Always a short, human span. */
export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  if (h < 24) return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
  const d = Math.floor(h / 24);
  const hRem = h % 24;
  return hRem === 0 ? `${d}d` : `${d}d ${hRem}h`;
}

function holderTiming(conflict: Conflict, now: number): string {
  const age = formatDuration(now - conflict.holder.grantedAt);
  if (conflict.holder.status === 'expired' || conflict.holder.expiresAt <= now) {
    return `claimed ${age} ago, lease expired ${formatDuration(now - conflict.holder.expiresAt)} ago`;
  }
  return `claimed ${age} ago, lease expires in ${formatDuration(conflict.holder.expiresAt - now)}`;
}

function holderName(conflict: Conflict): string {
  return conflict.holder.agentName ?? conflict.holder.agentId;
}

/**
 * Renders one conflict in the canonical block. Shape is fixed by the golden
 * test; change it deliberately or not at all.
 */
export function formatConflict(conflict: Conflict, now: number = Date.now()): string {
  const heading = conflict.verdict === 'block' ? 'BLOCKED' : 'WARNING';
  const name = holderName(conflict);
  const summary = conflict.holder.intentSummary ?? '(no summary given)';

  const lines: string[] = [];
  lines.push(`${heading}  ${conflict.normKey}`);
  lines.push('');
  lines.push(`  ${label('You declared')}${conflict.incoming.operation}`);
  lines.push(
    `  ${label(`${name} holds`)}${conflict.holder.scope.operation}  (${holderTiming(conflict, now)})`,
  );
  lines.push(`  ${label('Their intent')}"${summary}"`);
  lines.push(`  ${label('Rule')}${conflict.rule}`);
  lines.push('');
  lines.push(`  ${conflict.reason}`);
  lines.push('');
  lines.push('  Options:');
  lines.push(`    1. query_scope("${conflict.normKey}") to see their full plan`);
  lines.push('    2. Narrow your scope so it does not overlap');
  if (conflict.leaseExpired) {
    lines.push(`    3. Confirm with ${name} that their work landed, then re-declare`);
  } else {
    lines.push("    3. Wait for their lease to expire, then re-declare");
  }

  return lines.join('\n');
}

/** Renders every conflict, most severe first. */
export function formatConflicts(
  conflicts: readonly Conflict[],
  now: number = Date.now(),
): string {
  return conflicts.map((c) => formatConflict(c, now)).join('\n\n');
}


/**
 * How old a mission may be before a human-facing surface stops presenting it
 * as the current one.
 *
 * Seven days is not a guess about how long work takes. It is the point past
 * which a reader who did not set the mission can no longer tell, from the
 * panel alone, whether they are looking at this week's brief or a leftover.
 * That ambiguity is the whole failure: a mission set for other work reads
 * exactly like one set this morning, so an agent is trusted to be following
 * a brief that nobody still means.
 */
export const MISSION_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What a surface should show for the mission, decided once here.
 *
 * `stale` deliberately still carries the mission. A view that wants to say
 * "the last one was <goal>, <age> ago" needs the text, and the ledger never
 * loses it -- a superseded mission is kept on record. What `stale` denies is
 * the right to render it as the mission in force.
 *
 * This is a presentation rule and nothing else. It must not reach the agent
 * path: an agent reading a seven-day-old non-goal still forms a better plan
 * than one reading none, so `get_mission` and `declare_intent` keep sending
 * the mission and mark it stale instead of withholding it.
 */
export type MissionFreshness<M extends { readonly setAt: number } = Mission> =
  | { readonly kind: 'none' }
  | { readonly kind: 'fresh'; readonly mission: M; readonly ageMs: number }
  | { readonly kind: 'stale'; readonly mission: M; readonly ageMs: number };

/**
 * Generic in the mission so the dashboard's own `DashMission` -- the same
 * fields minus the ledger id -- can be judged by this function rather than
 * by a second copy of the rule living in the view layer.
 */
export function missionFreshness<M extends { readonly setAt: number }>(
  mission: M | null,
  now: number = Date.now(),
  staleAfterMs: number = MISSION_STALE_AFTER_MS,
): MissionFreshness<M> {
  if (mission === null) return { kind: 'none' };
  // Clamped at zero: a clock that moved backwards, or a mission written by a
  // machine a few seconds ahead, must read as brand new rather than as a
  // negative age that no comparison below handles sensibly.
  const ageMs = Math.max(0, now - mission.setAt);
  return ageMs >= staleAfterMs
    ? { kind: 'stale', mission, ageMs }
    : { kind: 'fresh', mission, ageMs };
}

export function formatMission(mission: Mission | null): string {
  if (mission === null) {
    return 'MISSION  (none set)\n\n  No mission recorded. Ask a human to run `avise mission set`, or call set_mission.';
  }
  const lines: string[] = [];
  lines.push('MISSION');
  lines.push('');
  lines.push(`  Goal:        ${mission.goal}`);
  if (mission.constraints.length > 0) {
    lines.push('  Constraints:');
    for (const c of mission.constraints) lines.push(`    - ${c}`);
  }
  if (mission.nonGoals.length > 0) {
    lines.push('  Non-goals:');
    for (const g of mission.nonGoals) lines.push(`    - NOT ${g}`);
  }
  lines.push(`  Set by:      ${mission.setBy}`);
  return lines.join('\n');
}

export function formatDecisions(decisions: readonly Decision[]): string {
  if (decisions.length === 0) return '';
  const lines: string[] = ['DECISIONS governing these scopes', ''];
  for (const d of decisions) {
    lines.push(`  ${d.title}`);
    for (const line of d.body.split('\n')) lines.push(`    ${line}`);
    if (d.scopeKeys.length > 0) lines.push(`    scopes: ${d.scopeKeys.join(', ')}`);
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
