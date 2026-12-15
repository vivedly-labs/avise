/**
 * Agent pets: a living glyph per agent, whose mood is the agent's real state.
 *
 * The point is not decoration. A dashboard of tables tells you what is true
 * if you read it; a pet tells you something is wrong from across the room.
 * Peripheral vision catches motion and colour long before it reads a column,
 * so the pets carry the states where *noticing late* is expensive: blocked,
 * lease about to lapse, agent gone quiet.
 *
 * Three things are mixed, deliberately:
 *
 *  - **State.** The mood is derived from the ledger, never random. A worried
 *    pet means a real conflict, so the animation can be trusted and is worth
 *    glancing at. Anything purely cosmetic would teach people to ignore it.
 *  - **Personality.** Each agent gets a stable species and name from a hash
 *    of its id, so the same agent is the same creature across restarts and
 *    across machines. Recognising "the fox is stuck again" is faster than
 *    re-reading a uuid every time.
 *  - **Ambient life.** Idle pets drift, blink and nap. A still screen reads
 *    as a frozen program; motion that is obviously ambient reads as calm,
 *    and makes the sharp, fast motion of a blocked pet mean something.
 */

import type { Theme, Rgb } from './theme.js';

/**
 * What a pet can be feeling. Ordered by urgency: when an agent is in several
 * of these at once, the highest-urgency one wins, because the pet is a
 * summary and the worst thing is the thing worth summarising.
 */
export type Mood =
  /** Blocked by a conflict. Needs a human. */
  | 'blocked'
  /** Holds a lease that lapses in under five minutes. */
  | 'urgent'
  /** Declared, not yet claimed: waiting on a verdict. */
  | 'waiting'
  /** Holds a lease and is presumably working. */
  | 'working'
  /** Starting up, before its first declaration. */
  | 'booting'
  /** Just announced done. */
  | 'done'
  /** Registered, nothing in flight. */
  | 'idle'
  /** Not seen for a long time. Probably dead. */
  | 'asleep'
  /**
   * The process avise launched is gone.
   *
   * Distinct from `asleep`, which is an inference drawn from silence. This
   * one is a fact: avise started the process and watched it exit. A
   * supervisor acts very differently on "might be stuck" than on "is not
   * running", so the strip must not blur the two into one quiet pet.
   */
  | 'dead';

export const MOOD_URGENCY: Readonly<Record<Mood, number>> = Object.freeze({
  blocked: 8,
  dead: 7,
  urgent: 6,
  waiting: 5,
  booting: 4,
  working: 3,
  done: 2,
  idle: 1,
  asleep: 0,
});

export interface Species {
  readonly name: string;
  /** Per-mood animation frames, cycled. Each frame is one display cell wide
   *  in ASCII terms but may be a wider grapheme; width is measured, not
   *  assumed, by the caller. */
  readonly faces: Readonly<Record<Mood, readonly string[]>>;
}

/**
 * The cast.
 *
 * Every face is deliberately narrow (two or three columns) because the pets
 * sit in a strip above the data and must not reflow it. The emoticon style
 * rather than emoji is a portability decision: emoji are double-width on
 * some terminals and single on others, and a pet that is sometimes one
 * column wider drags every pet right of it out of alignment mid-animation.
 */
const SPECIES: readonly Species[] = Object.freeze([
  Object.freeze({
    name: 'fox',
    faces: Object.freeze({
      blocked: Object.freeze(['/o_o\\', '/O_O\\', '/o_o\\', '/x_x\\']),
      urgent: Object.freeze(['/o~o\\', '/O~O\\']),
      waiting: Object.freeze(['/-_-\\', '/-,-\\']),
      working: Object.freeze(['/^_^\\', '/^-^\\', '/^_^\\', '/^o^\\']),
      booting: Object.freeze(['/._.\\', '/.o.\\', '/.O.\\', '/.o.\\']),
      done: Object.freeze(['/^v^\\', '\\^v^/']),
      idle: Object.freeze(['/o_o\\', '/o_o\\', '/-_-\\', '/o_o\\']),
      asleep: Object.freeze(['/-.-\\', '/-.-\\', '/_._\\']),
      dead: Object.freeze(['/x_x\\']),
    }),
  }),
  Object.freeze({
    name: 'cat',
    faces: Object.freeze({
      blocked: Object.freeze(['=O.O=', '=o.o=', '=O.O=', '=x.x=']),
      urgent: Object.freeze(['=o~o=', '=O~O=']),
      waiting: Object.freeze(['=-.-=', '=~.~=']),
      working: Object.freeze(['=^.^=', '=^-^=', '=^.^=', '=^o^=']),
      booting: Object.freeze(['=...=', '=.o.=', '=.O.=', '=.o.=']),
      done: Object.freeze(['=^w^=', '=^v^=']),
      idle: Object.freeze(['=o.o=', '=o.o=', '=-.-=', '=o.o=']),
      asleep: Object.freeze(['=-.-=', '=_._=', '=_._=']),
      dead: Object.freeze(['=x.x=']),
    }),
  }),
  Object.freeze({
    name: 'owl',
    faces: Object.freeze({
      blocked: Object.freeze(['(O@O)', '(o@o)', '(O@O)', '(x@x)']),
      urgent: Object.freeze(['(o~o)', '(O~O)']),
      waiting: Object.freeze(['(-.-)', '(~.~)']),
      working: Object.freeze(['(^.^)', '(^-^)', '(^.^)', '(o.o)']),
      booting: Object.freeze(['(...)', '(.o.)', '(.O.)', '(.o.)']),
      done: Object.freeze(['(^v^)', '(^o^)']),
      idle: Object.freeze(['(o.o)', '(o.o)', '(-.-)', '(o.o)']),
      asleep: Object.freeze(['(-.-)', '(_._)', '(_._)']),
      dead: Object.freeze(['(x@x)']),
    }),
  }),
  Object.freeze({
    name: 'crab',
    faces: Object.freeze({
      blocked: Object.freeze(['>O_O<', '>o_o<', '>O_O<', '>x_x<']),
      urgent: Object.freeze(['>o~o<', '>O~O<']),
      waiting: Object.freeze(['>-_-<', '>~_~<']),
      working: Object.freeze(['>^_^<', '>^-^<', '>^_^<', '>^o^<']),
      booting: Object.freeze(['>._.<', '>.o.<', '>.O.<', '>.o.<']),
      done: Object.freeze(['>^v^<', '>^o^<']),
      idle: Object.freeze(['>o_o<', '>o_o<', '>-_-<', '>o_o<']),
      asleep: Object.freeze(['>-.-<', '>_._<', '>_._<']),
      dead: Object.freeze(['>x_x<']),
    }),
  }),
  Object.freeze({
    name: 'bot',
    faces: Object.freeze({
      blocked: Object.freeze(['[O_O]', '[o_o]', '[O_O]', '[x_x]']),
      urgent: Object.freeze(['[o~o]', '[O~O]']),
      waiting: Object.freeze(['[-_-]', '[~_~]']),
      working: Object.freeze(['[^_^]', '[+_+]', '[^_^]', '[*_*]']),
      booting: Object.freeze(['[._.]', '[.o.]', '[.O.]', '[.o.]']),
      done: Object.freeze(['[^v^]', '[^o^]']),
      idle: Object.freeze(['[o_o]', '[o_o]', '[-_-]', '[o_o]']),
      asleep: Object.freeze(['[-.-]', '[_._]', '[_._]']),
      dead: Object.freeze(['[x_x]']),
    }),
  }),
  Object.freeze({
    name: 'moth',
    faces: Object.freeze({
      blocked: Object.freeze(['}O.O{', '}o.o{', '}O.O{', '}x.x{']),
      urgent: Object.freeze(['}o~o{', '}O~O{']),
      waiting: Object.freeze(['}-.-{', '}~.~{']),
      working: Object.freeze(['}^.^{', '}^-^{', '}^.^{', '}^o^{']),
      booting: Object.freeze(['}...{', '}.o.{', '}.O.{', '}.o.{']),
      done: Object.freeze(['}^v^{', '}^o^{']),
      idle: Object.freeze(['}o.o{', '}o.o{', '}-.-{', '}o.o{']),
      asleep: Object.freeze(['}-.-{', '}_._{', '}_._{']),
      dead: Object.freeze(['}x.x{']),
    }),
  }),
]);

/** ASCII-only faces, for terminals without Unicode. These already are. */
export function speciesCount(): number {
  return SPECIES.length;
}

/**
 * A stable 32-bit hash. FNV-1a: tiny, no dependency, and good enough to
 * spread uuids evenly across six species.
 *
 * Stability is the requirement, not cryptographic strength. The same agent
 * id must pick the same pet on every machine and every release, or the
 * recognition the pets are for does not survive a restart.
 */
export function hashId(id: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function speciesFor(agentId: string): Species {
  return SPECIES[hashId(agentId) % SPECIES.length] as Species;
}

/** The colour a mood reads in. The urgent moods take the loud roles. */
export function moodColor(mood: Mood, theme: Theme): Rgb {
  switch (mood) {
    case 'blocked':
      return theme.danger;
    case 'urgent':
      return theme.warn;
    case 'waiting':
      return theme.accent;
    case 'working':
      return theme.ok;
    case 'booting':
      return theme.active;
    case 'done':
      return theme.ok;
    case 'idle':
      return theme.muted;
    case 'asleep':
      return theme.border;
    case 'dead':
      return theme.danger;
  }
}

/** A one-line read on what the pet is telling you. */
export function moodLabel(mood: Mood): string {
  switch (mood) {
    case 'blocked':
      return 'blocked';
    case 'urgent':
      return 'lease lapsing';
    case 'waiting':
      return 'awaiting verdict';
    case 'working':
      return 'working';
    case 'booting':
      return 'starting up';
    case 'done':
      return 'just finished';
    case 'idle':
      return 'idle';
    case 'asleep':
      return 'quiet a while';
    case 'dead':
      return 'process gone';
  }
}

/**
 * How fast a mood animates, in milliseconds per frame.
 *
 * Urgency reads as speed before it reads as colour, and a sleeping pet that
 * twitches at ten frames a second is not asleep. These are the numbers that
 * make the strip feel alive rather than busy.
 */
export function moodPeriod(mood: Mood): number {
  switch (mood) {
    case 'blocked':
      return 180;
    case 'urgent':
      return 260;
    case 'working':
      return 420;
    case 'booting':
      return 160;
    case 'done':
      return 500;
    case 'waiting':
      return 700;
    case 'idle':
      return 900;
    case 'asleep':
      return 1600;
    case 'dead':
      return 4000;
  }
}

/** What a pet is saying, if anything. Only the states worth interrupting for. */
export function speech(mood: Mood): string | null {
  switch (mood) {
    case 'blocked':
      return 'blocked!';
    case 'urgent':
      return 'lease!';
    case 'done':
      return 'done';
    case 'booting':
      return '...';
    case 'dead':
      return 'gone';
    default:
      return null;
  }
}

/** The facts about an agent a pet needs. Nothing about rendering. */
export interface PetState {
  readonly agentId: string;
  readonly name: string;
  readonly mood: Mood;
  /** Column it currently occupies, in the strip's coordinates. */
  readonly x: number;
}

/**
 * Derive a mood from ledger facts.
 *
 * Kept as a pure function of plain numbers so the mapping is testable
 * without a database, and so there is exactly one place where "what does
 * this agent's situation feel like" is decided.
 */
export function deriveMood(input: {
  readonly blockedConflicts: number;
  readonly heldScopes: number;
  readonly openIntents: number;
  readonly msToNearestExpiry: number | null;
  readonly msSinceLastSeen: number;
  readonly msSinceRegistered: number;
  readonly msSinceLastDone: number | null;
}): Mood {
  const {
    blockedConflicts,
    heldScopes,
    openIntents,
    msToNearestExpiry,
    msSinceLastSeen,
    msSinceRegistered,
    msSinceLastDone,
  } = input;

  // Silence outranks everything except an active block: an agent that has
  // not spoken in ten minutes is not "working", whatever it still holds, and
  // saying otherwise is the one failure that makes the strip untrustworthy.
  const quiet = msSinceLastSeen > 10 * 60_000;

  if (blockedConflicts > 0) return 'blocked';
  if (quiet) return 'asleep';
  if (heldScopes > 0 && msToNearestExpiry !== null && msToNearestExpiry < 5 * 60_000) {
    return 'urgent';
  }
  if (heldScopes > 0) return 'working';
  if (openIntents > 0) return 'waiting';
  if (msSinceLastDone !== null && msSinceLastDone < 30_000) return 'done';
  if (msSinceRegistered < 15_000) return 'booting';
  return 'idle';
}

/**
 * The face for a pet at a moment in time.
 *
 * Time is a parameter rather than read from the clock so a frame is
 * reproducible: the same inputs render the same strip in a test.
 */
export function faceAt(species: Species, mood: Mood, nowMs: number, seed: number): string {
  const frames = species.faces[mood];
  const period = moodPeriod(mood);
  // The seed staggers the cast so six pets in the same mood do not blink in
  // lockstep, which reads as one animation rather than six creatures.
  const tick = Math.floor((nowMs + seed * 137) / period);
  return frames[tick % frames.length] as string;
}

/**
 * Where a pet is, horizontally, at a moment in time.
 *
 * A slow sine drift rather than a random walk: random movement is noisy and
 * draws the eye for no reason, while a smooth drift is ignorable until the
 * mood changes its speed. Blocked pets stop dead, which is far more
 * noticeable in a strip of drifting ones than any amount of motion.
 */
export function driftAt(mood: Mood, nowMs: number, seed: number, span: number): number {
  if (span <= 0) return 0;
  // Perfectly still, at the left of its lane. Every other pet in the strip
  // drifts or breathes, so absolute stillness is unmistakable at a glance --
  // and it is the one mood where any motion at all would be a lie about a
  // process that is not running.
  if (mood === 'dead') return 0;
  if (mood === 'blocked') {
    // A tight, fast shiver. It stays in place and vibrates.
    return Math.round(Math.abs(Math.sin((nowMs / 90 + seed) * Math.PI)) * Math.min(1, span));
  }
  if (mood === 'asleep') return Math.round((seed % Math.max(1, span)) as number);
  const speed = mood === 'working' ? 2600 : mood === 'urgent' ? 1400 : 5200;
  const phase = (nowMs / speed + seed * 0.37) * Math.PI * 2;
  return Math.round(((Math.sin(phase) + 1) / 2) * span);
}
