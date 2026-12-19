/**
 * Replay: a pure reconstruction of what happened, from the append-only event
 * log and nothing else.
 *
 * This is the honest answer to "why should I trust the referee?" — a user who
 * can replay every verdict it ever gave does not have to. That only holds if
 * the reconstruction is reproducible, so it lives in `packages/core` for the
 * same reason the referee does: here the purity lint makes a clock, a
 * filesystem or a database a build failure rather than a convention.
 *
 * It takes its own minimal event shape instead of importing the ledger's, so
 * core still depends on nothing.
 *
 * The hardest requirement in here is not the timeline. It is saying when the
 * timeline is incomplete. An agent crashes mid-session; a ledger is restored
 * from a backup; somebody copies a half-written file. Presenting a partial
 * history as a complete one is worse than refusing to print it, so every
 * reconstruction carries its own integrity findings — see `findGaps`.
 */
import { MISSION_TITLE, type Operation, type Scope } from './types.js';
import { parseScope } from './scope.js';

// --------------------------------------------------------------------- input

/** One row of the audit log, as this reducer needs it. */
export interface ReplayEvent {
  /** Monotonic ledger sequence. Ordering is by this, never by `at`. */
  readonly seq: number;
  /** Epoch milliseconds. Used only for durations, never for "now". */
  readonly at: number;
  /** The agent id that caused it, or `system` / `human` / `unknown`. */
  readonly actor: string;
  readonly type: string;
  readonly payload: unknown;
}

/** An inclusive `at` window. Omitted bounds are open. */
export interface ReplayWindow {
  readonly fromAt?: number;
  readonly toAt?: number;
}

export interface ReplayOptions {
  /**
   * Show only entries whose `at` falls inside this window.
   *
   * Pairing, name resolution and the integrity findings still run over every
   * event handed in, so a claim granted before the window and released inside
   * it reports its true duration, and a scoped read never invents a gap that
   * is really just the edge of the window.
   */
  readonly window?: ReplayWindow;
}

/** The replay schema version. Bumped when a field's meaning changes. */
export const REPLAY_SCHEMA_VERSION = 1;

/** Actors that are not agents and so are never expected to have registered. */
const NON_AGENT_ACTORS: readonly string[] = ['human', 'system', 'unknown'];

const UNKNOWN_AGENT = '(unregistered)';

// -------------------------------------------------------------------- output

export type GapKind =
  | 'events-missing'
  | 'log-starts-mid-stream'
  | 'clock-went-backwards'
  | 'actor-never-registered'
  | 'close-without-open';

/**
 * Something the log cannot account for. Reported as data, beside the entries,
 * never repaired and never inferred away.
 */
export interface ReplayGap {
  readonly kind: GapKind;
  /** The sequence at which the finding was made. */
  readonly atSeq: number;
  readonly at: number | null;
  /** How many event rows are provably absent, when that is knowable. */
  readonly missing: number | null;
  /** One sentence a human can act on. */
  readonly what: string;
}

export interface ReplayEntry {
  readonly seq: number;
  readonly at: number;
  readonly type: string;
  readonly actor: string;
  /** Resolved from `agent.registered`, or `(unregistered)`. */
  readonly actorName: string;
  /** One line, written to be read in a terminal. */
  readonly headline: string;
  /** The normalized scope keys this entry touches, for filtering. */
  readonly keys: readonly string[];
  readonly intentId: string | null;
  readonly conflictId: string | null;
  /** ms since the previous shown entry. Null for the first. */
  readonly sinceMs: number | null;
  /** Set when this entry closes something that opened earlier in the log. */
  readonly opensSeq: number | null;
  /** ms from that opening to here. */
  readonly durationMs: number | null;
}

export interface ReplayTimeline {
  readonly schemaVersion: number;
  readonly entries: readonly ReplayEntry[];
  readonly gaps: readonly ReplayGap[];
  readonly events: {
    /** Events handed in. */
    readonly total: number;
    /** Events inside the window, hence entries shown. */
    readonly shown: number;
    readonly firstSeq: number | null;
    readonly lastSeq: number | null;
    readonly firstAt: number | null;
    readonly lastAt: number | null;
    /** `lastAt - firstAt` over the shown entries. */
    readonly spanMs: number;
  };
  readonly window: {
    readonly scoped: boolean;
    readonly fromAt: number | null;
    readonly toAt: number | null;
    readonly hiddenBefore: number;
    readonly hiddenAfter: number;
  };
  /**
   * False when the log holds no write observation at all, which means the
   * guard hook was never installed. A reader who takes that for "no agent
   * ever wrote outside its claim" has been misled by us.
   */
  readonly writesInstrumented: boolean;
}

// ----------------------------------------------------------------- internals

function asRecord(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === 'object'
    ? (payload as Record<string, unknown>)
    : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Scope raws out of a payload field that may be a string or a list. */
function rawList(value: unknown): string[] {
  if (typeof value === 'string') return value === '' ? [] : [value];
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v !== '');
}

/**
 * Parses a scope raw, tolerating a bare `kind:key` with no `=OPERATION` —
 * several payloads carry keys rather than full scopes. Returns null for
 * anything unparseable rather than throwing: a reducer over historical data
 * has to survive a row written by an older version.
 */
function tryParse(raw: string): Scope | null {
  try {
    return parseScope(raw);
  } catch {
    try {
      return parseScope(`${raw}=MODIFY`);
    } catch {
      return null;
    }
  }
}

function keyOf(raw: string): string | null {
  return tryParse(raw)?.normKey ?? null;
}

function keysOf(value: unknown): string[] {
  const out: string[] = [];
  for (const raw of rawList(value)) {
    const key = keyOf(raw);
    if (key !== null && !out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Containment, syntactically and conservatively. `child` is strictly inside
 * `parent` when they share a kind and the child's key sits under the parent's
 * as a path or dotted segment. Nothing else counts: a blame report that
 * guessed here would accuse an agent of claiming something it never declared.
 */
export function strictlyInside(child: string, parent: string): boolean {
  if (child === parent) return false;
  const ci = child.indexOf(':');
  const pi = parent.indexOf(':');
  if (ci === -1 || pi === -1) return false;
  if (child.slice(0, ci) !== parent.slice(0, pi)) return false;
  const ck = child.slice(ci + 1);
  const pk = parent.slice(pi + 1);
  if (pk === '' || pk === '.') return true;
  return ck.startsWith(`${pk}/`) || ck.startsWith(`${pk}.`);
}

function ordered(events: readonly ReplayEvent[]): ReplayEvent[] {
  return [...events].sort((a, b) => a.seq - b.seq);
}

/** Agent id to the name it registered under. */
function agentNames(events: readonly ReplayEvent[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const ev of events) {
    if (ev.type !== 'agent.registered') continue;
    const name = str(asRecord(ev.payload)['name']);
    if (name !== null) names.set(ev.actor, name);
  }
  return names;
}

function nameFor(names: Map<string, string>, actor: string): string {
  if (NON_AGENT_ACTORS.includes(actor)) return actor;
  return names.get(actor) ?? UNKNOWN_AGENT;
}

// ------------------------------------------------------------- the headlines

function list(keys: readonly string[], limit = 3): string {
  if (keys.length === 0) return '(no scope)';
  if (keys.length <= limit) return keys.join(', ');
  return `${keys.slice(0, limit).join(', ')} +${keys.length - limit} more`;
}

function quote(text: string | null): string {
  return text === null ? '(none given)' : `"${text}"`;
}

/**
 * One line per event, for a human. These strings are product surface: a
 * reader decides whether to believe a verdict from them, so each names the
 * actor's own words rather than summarizing them.
 */
function headlineFor(ev: ReplayEvent, keys: readonly string[]): string {
  const p = asRecord(ev.payload);
  switch (ev.type) {
    case 'agent.registered': {
      const model = str(p['model']);
      return `registered as ${str(p['name']) ?? ev.actor}, model ${model ?? '(not reported)'}`;
    }
    case 'agent.token.issued':
      return 'credential issued (the token itself is never recorded)';
    case 'intent.declared':
      return `declared ${quote(str(p['summary']))} over ${list(keys)}`;
    case 'claim.granted': {
      const lease = num(p['leaseSeconds']);
      return `claimed ${list(keys)}${lease === null ? '' : `, lease ${lease}s`}`;
    }
    case 'claim.denied': {
      const denied = Array.isArray(p['denied']) ? p['denied'] : [];
      const first = asRecord(denied[0]);
      const holder = str(first['holder']);
      return `DENIED ${list(keys)}${holder === null ? '' : ` — held by ${holder}`}`;
    }
    case 'claim.released':
      return `released ${list(keys)}`;
    case 'claim.expired':
      return `lease EXPIRED on ${list(keys)} — not released, it lapsed`;
    case 'conflict.detected': {
      const verdict = (str(p['verdict']) ?? 'conflict').toUpperCase();
      const key = str(p['normKey']) ?? list(keys);
      const rule = str(p['rule']);
      return `${verdict} ${key}${rule === null ? '' : ` (${rule})`}`;
    }
    case 'conflict.resolved':
      return `arbitrated: ${str(p['resolution']) ?? '(no resolution recorded)'}`;
    case 'decision.added': {
      const title = str(p['title']);
      // The mission is stored as a decision under a reserved title. Printing
      // the sentinel would show a reader an internal detail and tell them
      // nothing; the mission.set entry beside it says what actually changed.
      if (title === MISSION_TITLE) return 'mission record written (see mission.set)';
      return `decision recorded: ${quote(title)}`;
    }
    case 'intent.done': {
      const summary = str(p['changesetSummary']);
      const released = rawList(p['released']).length;
      return `announced done${summary === null ? '' : `: ${summary}`} (${released} scope${released === 1 ? '' : 's'} released)`;
    }
    case 'intent.status':
      return `intent is now ${str(p['status']) ?? '(unknown status)'}`;
    case 'mission.set':
      return `mission set: ${str(p['goal']) ?? '(no goal)'}`;
    case 'write.allowed': {
      const op = str(p['operation']);
      return `write ALLOWED ${str(p['normKey']) ?? list(keys)}${op === null ? '' : ` (${op})`}`;
    }
    case 'write.blocked':
      return `write BLOCKED ${str(p['normKey']) ?? list(keys)} — ${str(p['reason']) ?? 'no claim covered it'}`;
    case 'write.override': {
      // The two kinds read differently and must not be blurred: one is a
      // human rejecting the verdict, the other a rule they wrote in advance.
      const why = str(p['override']);
      const where = str(p['normKey']) ?? list(keys);
      if (why === 'policy') {
        const pattern = str(p['pattern']);
        return `write ALLOWED ${where} by policy${pattern === null ? '' : ` ("${pattern}")`}`;
      }
      return `write OVERRIDDEN ${where} — refused, and allowed anyway`;
    }
    case 'scope.queried':
      return `queried ${str(p['normKey']) ?? list(keys)}`;
    default:
      // An event type this version does not know about is still shown. The
      // vocabulary is append-only and a newer ledger must not read as empty.
      return `${ev.type}${keys.length === 0 ? '' : ` ${list(keys)}`}`;
  }
}

/** The keys an event bears on, by type. */
function keysFor(ev: ReplayEvent): string[] {
  const p = asRecord(ev.payload);
  switch (ev.type) {
    case 'intent.declared':
    case 'claim.granted':
    case 'claim.released':
    case 'claim.expired':
    case 'intent.done':
      return keysOf(p['scopes'] ?? p['scope'] ?? p['released']);
    case 'claim.denied': {
      const out: string[] = [];
      for (const d of Array.isArray(p['denied']) ? p['denied'] : []) {
        const key = keyOf(str(asRecord(d)['scope']) ?? '');
        if (key !== null && !out.includes(key)) out.push(key);
      }
      return out;
    }
    case 'conflict.detected': {
      const key = str(p['normKey']) ?? keyOf(str(p['incoming']) ?? '');
      return key === null ? [] : [key];
    }
    case 'decision.added':
      return keysOf(p['scopeKeys']);
    case 'write.allowed':
    case 'write.blocked':
    case 'write.override':
    case 'scope.queried': {
      const key = str(p['normKey']) ?? keyOf(str(p['scope']) ?? '');
      return key === null ? [] : [key];
    }
    default:
      return [];
  }
}

function intentIdFor(ev: ReplayEvent): string | null {
  return str(asRecord(ev.payload)['intentId']);
}

function conflictIdFor(ev: ReplayEvent): string | null {
  return str(asRecord(ev.payload)['conflictId']);
}

// ---------------------------------------------------------------- the pairing

const CLAIM_OPENERS: readonly string[] = ['claim.granted'];
const CLAIM_CLOSERS: readonly string[] = ['claim.released', 'claim.expired'];

interface Pair {
  readonly opensSeq: number;
  readonly durationMs: number;
}

/**
 * Pairs each closing event with the thing it closes, so a release can report
 * how long the lease was actually held.
 *
 * Three kinds of pair:
 *
 *   - a claim released or expired, against the most recent still-open grant
 *     of that key by that same actor;
 *   - a conflict resolved, against its detection;
 *   - an intent done or re-statused, against its declaration.
 *
 * An `intent.status` does *not* consume the declaration, because a status can
 * change more than once; only `intent.done` closes an intent. Pairing is in
 * sequence order throughout, so a close never pairs with a later open.
 *
 * A close whose open is absent is not paired and is reported by `findGaps`.
 */
function pairs(events: readonly ReplayEvent[]): Map<number, Pair> {
  const out = new Map<number, Pair>();
  /** `actor|key` to the seq/at stack of open grants, oldest first. */
  const openClaims = new Map<string, Array<{ seq: number; at: number }>>();
  const openConflicts = new Map<string, { seq: number; at: number }>();
  const openIntents = new Map<string, { seq: number; at: number }>();

  for (const ev of events) {
    if (CLAIM_OPENERS.includes(ev.type)) {
      for (const key of keysFor(ev)) {
        const slot = `${ev.actor}|${key}`;
        const stack = openClaims.get(slot) ?? [];
        stack.push({ seq: ev.seq, at: ev.at });
        openClaims.set(slot, stack);
      }
      continue;
    }

    if (CLAIM_CLOSERS.includes(ev.type)) {
      // One close can end several keys. The entry reports a single duration,
      // so it reports the longest-held of them: that is the lease a reader is
      // asking about, and understating it would flatter the agent.
      let best: { seq: number; at: number } | null = null;
      for (const key of keysFor(ev)) {
        const stack = openClaims.get(`${ev.actor}|${key}`);
        const open = stack?.pop();
        if (open === undefined) continue;
        if (best === null || open.at < best.at) best = open;
      }
      if (best !== null) {
        out.set(ev.seq, { opensSeq: best.seq, durationMs: Math.max(0, ev.at - best.at) });
      }
      continue;
    }

    if (ev.type === 'conflict.detected') {
      const id = conflictIdFor(ev);
      if (id !== null) openConflicts.set(id, { seq: ev.seq, at: ev.at });
      continue;
    }

    if (ev.type === 'conflict.resolved') {
      const id = conflictIdFor(ev);
      const open = id === null ? undefined : openConflicts.get(id);
      if (open !== undefined && id !== null) {
        openConflicts.delete(id);
        out.set(ev.seq, { opensSeq: open.seq, durationMs: Math.max(0, ev.at - open.at) });
      }
      continue;
    }

    if (ev.type === 'intent.declared') {
      const id = intentIdFor(ev);
      if (id !== null) openIntents.set(id, { seq: ev.seq, at: ev.at });
      continue;
    }

    if (ev.type === 'intent.done' || ev.type === 'intent.status') {
      const id = intentIdFor(ev);
      const open = id === null ? undefined : openIntents.get(id);
      if (open !== undefined && id !== null) {
        if (ev.type === 'intent.done') openIntents.delete(id);
        out.set(ev.seq, { opensSeq: open.seq, durationMs: Math.max(0, ev.at - open.at) });
      }
    }
  }

  return out;
}

// ------------------------------------------------------------------ the gaps

/**
 * Everything the log cannot account for.
 *
 * `events.seq` is `INTEGER PRIMARY KEY AUTOINCREMENT` and the schema carries
 * triggers that abort any UPDATE or DELETE, so a hole in the sequence is not
 * a thing the running system can produce. When one appears, rows are gone —
 * a restored backup, a copied half-written file, a truncated WAL — and the
 * timeline above it is a fragment. Saying that out loud is the whole point.
 *
 * Runs over every event handed in, never over the window, so a scoped read
 * never reports the edge of its own window as damage.
 */
export function findGaps(events: readonly ReplayEvent[]): ReplayGap[] {
  const out: ReplayGap[] = [];
  if (events.length === 0) return out;

  const first = events[0]!;
  if (first.seq > 1) {
    out.push({
      kind: 'log-starts-mid-stream',
      atSeq: first.seq,
      at: first.at,
      missing: first.seq - 1,
      what:
        `the log begins at sequence ${first.seq}, so ${first.seq - 1} earlier ` +
        'event(s) are not in this ledger; everything before this point is unknown',
    });
  }

  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!;
    const ev = events[i]!;
    const skipped = ev.seq - prev.seq - 1;
    if (skipped > 0) {
      out.push({
        kind: 'events-missing',
        atSeq: ev.seq,
        at: ev.at,
        missing: skipped,
        what:
          `${skipped} event(s) are missing between sequence ${prev.seq} and ${ev.seq}; ` +
          'the events table is append-only, so these rows were lost, not deleted',
      });
    }
    if (ev.at < prev.at) {
      out.push({
        kind: 'clock-went-backwards',
        atSeq: ev.seq,
        at: ev.at,
        missing: null,
        what:
          `sequence ${ev.seq} is timestamped ${prev.at - ev.at}ms before sequence ${prev.seq}; ` +
          'ordering here is by sequence, but every duration shown around it is suspect',
      });
    }
  }

  // Actors with no registration anywhere in the log.
  const names = agentNames(events);
  const seen = new Set<string>();
  for (const ev of events) {
    if (NON_AGENT_ACTORS.includes(ev.actor)) continue;
    if (names.has(ev.actor) || seen.has(ev.actor)) continue;
    seen.add(ev.actor);
    out.push({
      kind: 'actor-never-registered',
      atSeq: ev.seq,
      at: ev.at,
      missing: null,
      what:
        `agent ${ev.actor} acted at sequence ${ev.seq} but never registered in this log, ` +
        'so its name and model are unknown and its earlier activity is missing',
    });
  }

  out.push(...closesWithoutOpens(events));
  return out.sort((a, b) => a.atSeq - b.atSeq || a.kind.localeCompare(b.kind));
}

/** Closing records whose opening record is not in the log. */
function closesWithoutOpens(events: readonly ReplayEvent[]): ReplayGap[] {
  const out: ReplayGap[] = [];
  const grantedKeys = new Set<string>();
  const detectedConflicts = new Set<string>();
  const declaredIntents = new Set<string>();

  for (const ev of events) {
    if (ev.type === 'claim.granted') {
      for (const key of keysFor(ev)) grantedKeys.add(`${ev.actor}|${key}`);
      continue;
    }
    if (ev.type === 'conflict.detected') {
      const id = conflictIdFor(ev);
      if (id !== null) detectedConflicts.add(id);
      continue;
    }
    if (ev.type === 'intent.declared') {
      const id = intentIdFor(ev);
      if (id !== null) declaredIntents.add(id);
      continue;
    }

    if (CLAIM_CLOSERS.includes(ev.type)) {
      const keys = keysFor(ev);
      const orphans = keys.filter((k) => !grantedKeys.has(`${ev.actor}|${k}`));
      if (orphans.length > 0) {
        out.push({
          kind: 'close-without-open',
          atSeq: ev.seq,
          at: ev.at,
          missing: null,
          what:
            `${ev.type} at sequence ${ev.seq} ends a lease on ${list(orphans)} that was ` +
            'never granted in this log, so the claim.granted row is missing',
        });
      }
      continue;
    }

    if (ev.type === 'conflict.resolved') {
      const id = conflictIdFor(ev);
      if (id !== null && !detectedConflicts.has(id)) {
        out.push({
          kind: 'close-without-open',
          atSeq: ev.seq,
          at: ev.at,
          missing: null,
          what:
            `conflict ${id} was arbitrated at sequence ${ev.seq} but its conflict.detected ` +
            'row is not in this log, so what was ruled on cannot be reconstructed',
        });
      }
      continue;
    }

    if (ev.type === 'intent.done' || ev.type === 'intent.status') {
      const id = intentIdFor(ev);
      if (id !== null && !declaredIntents.has(id)) {
        out.push({
          kind: 'close-without-open',
          atSeq: ev.seq,
          at: ev.at,
          missing: null,
          what:
            `intent ${id} changed state at sequence ${ev.seq} but was never declared in this ` +
            'log, so the scopes it covered are unknown',
        });
      }
    }
  }

  return out;
}

// -------------------------------------------------------------- the timeline

const WRITE_TYPES: readonly string[] = ['write.allowed', 'write.blocked', 'write.override'];

/**
 * Reconstructs the timeline. Pure: the same events in sequence order always
 * produce the same timeline, with no reference to the current time.
 */
export function buildTimeline(
  events: readonly ReplayEvent[],
  options: ReplayOptions = {},
): ReplayTimeline {
  const all = ordered(events);
  const names = agentNames(all);
  const paired = pairs(all);
  const gaps = findGaps(all);

  const fromAt = options.window?.fromAt ?? null;
  const toAt = options.window?.toAt ?? null;
  const scoped = fromAt !== null || toAt !== null;

  let hiddenBefore = 0;
  let hiddenAfter = 0;
  const entries: ReplayEntry[] = [];
  let previousAt: number | null = null;

  for (const ev of all) {
    if (fromAt !== null && ev.at < fromAt) {
      hiddenBefore++;
      continue;
    }
    if (toAt !== null && ev.at > toAt) {
      hiddenAfter++;
      continue;
    }
    const keys = keysFor(ev);
    const pair = paired.get(ev.seq) ?? null;
    entries.push({
      seq: ev.seq,
      at: ev.at,
      type: ev.type,
      actor: ev.actor,
      actorName: nameFor(names, ev.actor),
      headline: headlineFor(ev, keys),
      keys,
      intentId: intentIdFor(ev),
      conflictId: conflictIdFor(ev),
      sinceMs: previousAt === null ? null : Math.max(0, ev.at - previousAt),
      opensSeq: pair?.opensSeq ?? null,
      durationMs: pair?.durationMs ?? null,
    });
    previousAt = ev.at;
  }

  const firstEntry = entries[0] ?? null;
  const lastEntry = entries[entries.length - 1] ?? null;

  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    entries,
    gaps,
    events: {
      total: all.length,
      shown: entries.length,
      firstSeq: firstEntry?.seq ?? null,
      lastSeq: lastEntry?.seq ?? null,
      firstAt: firstEntry?.at ?? null,
      lastAt: lastEntry?.at ?? null,
      spanMs:
        firstEntry === null || lastEntry === null ? 0 : Math.max(0, lastEntry.at - firstEntry.at),
    },
    window: { scoped, fromAt, toAt, hiddenBefore, hiddenAfter },
    writesInstrumented: all.some((e) => WRITE_TYPES.includes(e.type)),
  };
}

// --------------------------------------------------------------- one conflict

export interface ConflictSide {
  readonly agentId: string;
  readonly agentName: string;
  /** The scope exactly as the agent wrote it. */
  readonly scope: string;
  readonly operation: Operation | null;
  /** When this side declared the scope, if that declaration is in the log. */
  readonly declaredAt: number | null;
  readonly declaredSeq: number | null;
  readonly intentId: string | null;
  readonly intentSummary: string | null;
}

export interface ConflictReplay {
  readonly conflictId: string;
  readonly normKey: string;
  readonly verdict: string;
  readonly rule: string;
  readonly detectedAt: number;
  readonly detectedSeq: number;
  /** The agent whose declaration was refused. */
  readonly incoming: ConflictSide;
  /** The agent that already held the scope. */
  readonly holder: ConflictSide;
  readonly resolution: {
    readonly at: number;
    readonly seq: number;
    readonly by: string;
    readonly byName: string;
    readonly resolution: string;
    readonly afterMs: number;
  } | null;
  /**
   * What the blocked agent did next on that key, between detection and
   * resolution (or the end of the log). This is how the conflict actually
   * resolved, as opposed to how it was ruled on.
   */
  readonly aftermath: readonly ReplayEntry[];
}

/**
 * One conflict, end to end, reconstructed from the log alone.
 *
 * Both sides' declarations are read out of the events rather than out of the
 * `conflicts` table, so the answer is reproducible by anybody holding a copy
 * of the audit trail — which is the only reason a verdict is worth anything.
 */
export function conflictDetail(
  events: readonly ReplayEvent[],
  conflictId: string,
): ConflictReplay | null {
  const all = ordered(events);
  const names = agentNames(all);

  const detected = all.find(
    (e) => e.type === 'conflict.detected' && conflictIdFor(e) === conflictId,
  );
  if (detected === undefined) return null;

  const p = asRecord(detected.payload);
  const normKey = str(p['normKey']) ?? keyOf(str(p['incoming']) ?? '') ?? '(unknown scope)';
  const incomingRaw = str(p['incoming']) ?? normKey;
  const holderRaw = str(p['holderScope']) ?? normKey;
  const holderAgentId = str(p['holderAgentId']) ?? UNKNOWN_AGENT;

  const incoming = sideFor(all, names, {
    agentId: detected.actor,
    raw: incomingRaw,
    before: detected.seq,
    intentId: str(p['intentId']),
  });
  const holder = sideFor(all, names, {
    agentId: holderAgentId,
    raw: holderRaw,
    before: detected.seq,
    intentId: null,
  });

  const resolvedEvent = all.find(
    (e) => e.type === 'conflict.resolved' && conflictIdFor(e) === conflictId,
  );
  const resolution =
    resolvedEvent === undefined
      ? null
      : {
          at: resolvedEvent.at,
          seq: resolvedEvent.seq,
          by: resolvedEvent.actor,
          byName: nameFor(names, resolvedEvent.actor),
          resolution:
            str(asRecord(resolvedEvent.payload)['resolution']) ?? '(no resolution recorded)',
          afterMs: Math.max(0, resolvedEvent.at - detected.at),
        };

  const until = resolvedEvent?.seq ?? Number.POSITIVE_INFINITY;
  const timeline = buildTimeline(all);
  const aftermath = timeline.entries.filter(
    (e) =>
      e.seq > detected.seq &&
      e.seq <= until &&
      e.actor === detected.actor &&
      e.keys.some((k) => k === normKey || strictlyInside(k, normKey) || strictlyInside(normKey, k)),
  );

  return {
    conflictId,
    normKey,
    verdict: str(p['verdict']) ?? 'unknown',
    rule: str(p['rule']) ?? 'unknown',
    detectedAt: detected.at,
    detectedSeq: detected.seq,
    incoming,
    holder,
    resolution,
    aftermath,
  };
}

/**
 * Finds the declaration behind one side of a conflict: the newest
 * `intent.declared` by that agent, at or before the detection, that covers
 * the scope in question.
 */
function sideFor(
  all: readonly ReplayEvent[],
  names: Map<string, string>,
  want: { agentId: string; raw: string; before: number; intentId: string | null },
): ConflictSide {
  const key = keyOf(want.raw);
  let found: { ev: ReplayEvent; summary: string | null; intentId: string | null } | null = null;

  for (const ev of all) {
    if (ev.seq > want.before) break;
    if (ev.type !== 'intent.declared' || ev.actor !== want.agentId) continue;
    const p = asRecord(ev.payload);
    const intentId = str(p['intentId']);
    const covers =
      (want.intentId !== null && intentId === want.intentId) ||
      (key !== null && keysFor(ev).some((k) => k === key || strictlyInside(key, k)));
    if (!covers) continue;
    found = { ev, summary: str(p['summary']), intentId };
  }

  return {
    agentId: want.agentId,
    agentName: nameFor(names, want.agentId),
    scope: want.raw,
    operation: tryParse(want.raw)?.operation ?? null,
    declaredAt: found?.ev.at ?? null,
    declaredSeq: found?.ev.seq ?? null,
    intentId: found?.intentId ?? want.intentId,
    intentSummary: found?.summary ?? null,
  };
}

// --------------------------------------------------------------------- blame

export type BlameMatch = 'exact' | 'ancestor';

export interface BlameClaim {
  /** Whether the claim was on this key, or on one containing it. */
  readonly match: BlameMatch;
  /** The key that was actually claimed. */
  readonly claimedKey: string;
  /** The scope exactly as the agent declared it. */
  readonly scope: string;
  readonly operation: Operation | null;
  readonly agentId: string;
  readonly agentName: string;
  readonly intentId: string | null;
  readonly intentSummary: string | null;
  readonly grantedAt: number;
  readonly grantedSeq: number;
  readonly endedAt: number | null;
  readonly ending: 'released' | 'expired' | 'open';
  /** Null while the claim is still open at the end of the log. */
  readonly heldMs: number | null;
}

export interface BlameDeclaration {
  readonly match: BlameMatch;
  readonly declaredKey: string;
  readonly scope: string;
  readonly operation: Operation | null;
  readonly agentId: string;
  readonly agentName: string;
  readonly intentId: string | null;
  readonly intentSummary: string | null;
  readonly at: number;
  readonly seq: number;
}

export interface BlameWrite {
  readonly at: number;
  readonly seq: number;
  readonly agentId: string;
  readonly agentName: string;
  readonly allowed: boolean;
  readonly reason: string | null;
}

export interface BlameReport {
  readonly schemaVersion: number;
  readonly key: string;
  /** Newest first. */
  readonly claims: readonly BlameClaim[];
  /** Scopes declared over this key that no claim was ever granted for. */
  readonly declarationsWithoutClaims: readonly BlameDeclaration[];
  /** Write attempts avise observed on this key, newest first. */
  readonly writes: readonly BlameWrite[];
  /** False when no write was ever checked: the guard hook was not installed. */
  readonly writesInstrumented: boolean;
}

/**
 * Who claimed this key, under which intent, with which declared scope.
 *
 * Includes claims on an *ancestor* key, because a claim on `file:src/` really
 * does cover `file:src/pay.ts` as far as the referee is concerned. Each row
 * says which it was: a report that blurred the two would be used to accuse an
 * agent of declaring something it never declared.
 */
export function blameFor(events: readonly ReplayEvent[], normKey: string): BlameReport {
  const all = ordered(events);
  const names = agentNames(all);

  const bearing = (key: string): BlameMatch | null => {
    if (key === normKey) return 'exact';
    return strictlyInside(normKey, key) ? 'ancestor' : null;
  };

  /** Declarations, so a claim can name the intent it was made under. */
  interface Decl {
    readonly seq: number;
    readonly at: number;
    readonly agentId: string;
    readonly intentId: string | null;
    readonly summary: string | null;
    readonly raws: readonly string[];
    readonly match: BlameMatch;
    readonly key: string;
    claimed: boolean;
  }
  const decls: Decl[] = [];

  const claims: BlameClaim[] = [];
  const open = new Map<string, BlameClaim[]>();
  const writes: BlameWrite[] = [];

  const declFor = (agentId: string, intentId: string | null, key: string): Decl | null => {
    let best: Decl | null = null;
    for (const d of decls) {
      if (d.agentId !== agentId) continue;
      if (intentId !== null && d.intentId !== intentId) continue;
      if (intentId === null && d.key !== key) continue;
      best = d;
    }
    return best;
  };

  for (const ev of all) {
    const p = asRecord(ev.payload);

    if (ev.type === 'intent.declared') {
      for (const raw of rawList(p['scopes'])) {
        const key = keyOf(raw);
        if (key === null) continue;
        const match = bearing(key);
        if (match === null) continue;
        decls.push({
          seq: ev.seq,
          at: ev.at,
          agentId: ev.actor,
          intentId: str(p['intentId']),
          summary: str(p['summary']),
          raws: [raw],
          match,
          key,
          claimed: false,
        });
      }
      continue;
    }

    if (ev.type === 'claim.granted') {
      const intentId = str(p['intentId']);
      for (const raw of rawList(p['scopes'])) {
        const key = keyOf(raw);
        if (key === null) continue;
        const match = bearing(key);
        if (match === null) continue;
        const decl = declFor(ev.actor, intentId, key);
        if (decl !== null) decl.claimed = true;
        const claim: BlameClaim = {
          match,
          claimedKey: key,
          scope: raw,
          operation: tryParse(raw)?.operation ?? null,
          agentId: ev.actor,
          agentName: nameFor(names, ev.actor),
          intentId,
          intentSummary: decl?.summary ?? null,
          grantedAt: ev.at,
          grantedSeq: ev.seq,
          endedAt: null,
          ending: 'open',
          heldMs: null,
        };
        claims.push(claim);
        const slot = `${ev.actor}|${key}`;
        const stack = open.get(slot) ?? [];
        stack.push(claim);
        open.set(slot, stack);
      }
      continue;
    }

    if (CLAIM_CLOSERS.includes(ev.type)) {
      const ending = ev.type === 'claim.released' ? 'released' : 'expired';
      for (const raw of rawList(p['scopes'] ?? p['scope'])) {
        const key = keyOf(raw);
        if (key === null || bearing(key) === null) continue;
        const stack = open.get(`${ev.actor}|${key}`);
        const claim = stack?.pop();
        if (claim === undefined) continue;
        const index = claims.indexOf(claim);
        if (index !== -1) {
          claims[index] = {
            ...claim,
            endedAt: ev.at,
            ending,
            heldMs: Math.max(0, ev.at - claim.grantedAt),
          };
        }
      }
      continue;
    }

    if (WRITE_TYPES.includes(ev.type)) {
      const key = str(p['normKey']) ?? keyOf(str(p['scope']) ?? '');
      if (key !== normKey) continue;
      writes.push({
        at: ev.at,
        seq: ev.seq,
        agentId: ev.actor,
        agentName: nameFor(names, ev.actor),
        allowed: ev.type === 'write.allowed',
        reason: str(p['reason']),
      });
    }
  }

  const declarationsWithoutClaims: BlameDeclaration[] = decls
    .filter((d) => !d.claimed)
    .map((d) => ({
      match: d.match,
      declaredKey: d.key,
      scope: d.raws[0]!,
      operation: tryParse(d.raws[0]!)?.operation ?? null,
      agentId: d.agentId,
      agentName: nameFor(names, d.agentId),
      intentId: d.intentId,
      intentSummary: d.summary,
      at: d.at,
      seq: d.seq,
    }))
    .reverse();

  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    key: normKey,
    claims: [...claims].reverse(),
    declarationsWithoutClaims,
    writes: [...writes].reverse(),
    writesInstrumented: all.some((e) => WRITE_TYPES.includes(e.type)),
  };
}
