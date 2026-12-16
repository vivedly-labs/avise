/**
 * Free roaming: where a pet is in two dimensions, and what it is doing there.
 *
 * `pets.ts` answers "what does this agent feel like" and draws one face in a
 * one-row strip. This answers the next question -- where does that creature
 * go when you give it the whole terminal -- and it is a different problem,
 * because a strip hides everything interesting about motion. A pet confined
 * to a lane can only drift left and right, so the only thing its movement can
 * encode is speed. Given a field, movement can encode intent: a working pet
 * patrols a beat, a blocked one stops dead and shakes, a napping one has
 * picked a corner and stayed in it.
 *
 * Everything here is a pure function of `(mood, seed, nowMs, bounds)`.
 *
 * That is not a stylistic preference, it is what makes the feature testable
 * and cheap. There is no per-pet object holding a velocity that gets
 * integrated each tick, so:
 *
 *  - a frame is **reproducible**: the same inputs place every pet in the same
 *    cell, which is the only way to assert on a scene in a test;
 *  - nothing **accumulates error** or drifts out of bounds over an eight-hour
 *    session, which an integrated velocity with a reflecting edge eventually
 *    does;
 *  - a pet that appears, vanishes and reappears -- an agent reconnecting --
 *    resumes exactly where it would have been, instead of teleporting home;
 *  - and **no timer is owned here**, so the view can close without leaving
 *    the event loop alive, which is how a CLI hangs on exit.
 *
 * The wander is layered sines rather than a random walk. Two reasons, and the
 * second is the real one. A random walk needs retained state to be smooth, and
 * jitters distractingly when it is not. But more importantly, random motion is
 * a lie in this product: the whole claim of the pets is that what they do
 * means something about the ledger. Motion nobody can predict teaches the
 * reader to stop looking, and once they have stopped looking the blocked pet
 * shaking in the corner has nobody to tell.
 */

import type { Mood, Species } from './pets.js';

export interface Bounds {
  readonly width: number;
  readonly height: number;
}

export type Facing = 'left' | 'right';

/**
 * What the creature is visibly doing. Derived from mood, never set directly,
 * so there is one mapping from ledger state to behaviour and no way for the
 * two to disagree.
 */
export type Activity =
  /** Wandering the field on a long, lazy path. */
  | 'wander'
  /** Walking a purposeful horizontal beat. */
  | 'patrol'
  /** Agitated, fast, short turns. */
  | 'fret'
  /** Stopped, vibrating in place. */
  | 'shiver'
  /** Hopping on the spot, pleased. */
  | 'hop'
  /** Rising from the floor, just arrived. */
  | 'rise'
  /** Parked, bobbing gently. */
  | 'bob'
  /** Curled up in a chosen corner. */
  | 'nap'
  /** Absolutely motionless. */
  | 'still';

export function activityFor(mood: Mood): Activity {
  switch (mood) {
    case 'blocked':
      return 'shiver';
    case 'dead':
      return 'still';
    case 'urgent':
      return 'fret';
    case 'working':
      return 'patrol';
    case 'waiting':
      return 'bob';
    case 'booting':
      return 'rise';
    case 'done':
      return 'hop';
    case 'idle':
      return 'wander';
    case 'asleep':
      return 'nap';
  }
}

/** Where a pet is and which way it is looking. */
export interface Placement {
  readonly x: number;
  readonly y: number;
  readonly facing: Facing;
  /**
   * 0 or 1: the gait's up-beat. A walking creature that never changes height
   * slides rather than walks, and one pixel of bob at the right cadence is
   * the whole difference.
   */
  readonly lift: number;
}

/**
 * Per-pet motion constants, from its seed.
 *
 * The frequency ratio is deliberately irrational-ish (the golden ratio, and a
 * seed-dependent nudge) so a pet's path does not close into a visible loop.
 * A closed loop is the tell that turns "a creature exploring" back into "a
 * sine wave", usually after about a minute of watching.
 */
function motion(seed: number): {
  wx: number;
  wy: number;
  px: number;
  py: number;
} {
  const n = seed % 97;
  return {
    wx: 1 / (9000 + n * 180),
    wy: 1.618 / (11000 + ((n * 7) % 53) * 210),
    px: (n % 13) * 0.4833,
    py: ((n * 5) % 17) * 0.3701,
  };
}

const TAU = Math.PI * 2;

/** Map a sine's -1..1 onto 0..span, rounded to a cell. */
function spanned(v: number, span: number): number {
  if (span <= 0) return 0;
  return Math.round(((v + 1) / 2) * span);
}

/**
 * Place a pet in the field.
 *
 * `bounds` is the area the pet's top-left corner may occupy -- the caller has
 * already subtracted the sprite's own width and height, so nothing here needs
 * to know how big a creature is.
 */
export function roamAt(mood: Mood, nowMs: number, seed: number, bounds: Bounds): Placement {
  const w = Math.max(0, bounds.width);
  const h = Math.max(0, bounds.height);
  const p = roamRaw(mood, nowMs, seed, { width: w, height: h });
  // A final clamp, and it is a guard rather than the positioning logic.
  //
  // Each branch below already aims inside the plot, which is what keeps the
  // distribution even -- clamping *as* the placement would pile every pet
  // against its edges, because a sine spends most of its time near its
  // extremes. But "aims inside" is arithmetic in nine separate branches, and
  // two of them were off by one: a blocked pet's shiver stepped one column
  // past a plot it exactly filled, and a patrol's vertical offset could add
  // its home row to a full-height swing. Both put a creature outside its
  // plot, where the canvas clips it -- so an agent rendered as half a sprite,
  // or silently on top of its neighbour. The clamp makes that unrepresentable
  // no matter what a future activity gets wrong.
  return {
    x: Math.max(0, Math.min(w, p.x)),
    y: Math.max(0, Math.min(h, p.y)),
    facing: p.facing,
    lift: p.lift,
  };
}

function roamRaw(
  mood: Mood,
  nowMs: number,
  seed: number,
  bounds: Bounds,
): Placement {
  const w = Math.max(0, bounds.width);
  const h = Math.max(0, bounds.height);
  const act = activityFor(mood);
  const m = motion(seed);

  // A stable home cell per pet, for the activities that stay put. Derived
  // from the seed rather than from the index, so a pet keeps its spot when
  // another agent registers and renumbers the roster.
  const homeX = w === 0 ? 0 : seed % (w + 1);
  const homeY = h === 0 ? 0 : (seed >>> 3) % (h + 1);

  switch (act) {
    case 'still': {
      // On the floor, not merely stopped. A dead process should not be
      // hovering in the middle of the field looking like it might resume.
      return { x: homeX, y: h, facing: 'right', lift: 0 };
    }

    case 'nap': {
      return { x: homeX, y: homeY, facing: seed % 2 === 0 ? 'left' : 'right', lift: 0 };
    }

    case 'shiver': {
      // Stays on its spot and vibrates one column. Every other pet in the
      // field is travelling somewhere; a creature that has stopped moving
      // and is visibly trembling is the one thing in the scene that reads
      // as wrong from across the room, which is the entire point of it.
      const t = Math.floor(nowMs / 90);
      return {
        x: Math.min(w, homeX + (t % 2)),
        y: homeY,
        facing: t % 4 < 2 ? 'left' : 'right',
        lift: 0,
      };
    }

    case 'hop': {
      const t = Math.floor(nowMs / 170);
      return { x: homeX, y: homeY, facing: 'right', lift: t % 2 };
    }

    case 'rise': {
      // Comes up from the floor over its first second, then settles. A pet
      // that simply materialises mid-air gives no sense that something just
      // started; climbing into the scene does.
      const climb = Math.min(1, nowMs / 1000);
      const y = Math.round(h - climb * (h - homeY));
      return { x: homeX, y, facing: 'right', lift: Math.floor(nowMs / 140) % 2 };
    }

    case 'bob': {
      const v = Math.sin(nowMs / 900 + m.px);
      return {
        x: homeX,
        y: Math.max(0, Math.min(h, homeY + (v > 0 ? 0 : 1))),
        facing: 'right',
        lift: 0,
      };
    }

    case 'patrol': {
      // A horizontal beat across most of the width, with only a slight rise
      // and fall. Working agents should look like they are getting somewhere,
      // and a creature pacing a line reads as that far better than one
      // meandering, which reads as idle however fast it meanders.
      const px = Math.sin(nowMs * m.wx * 2.4 * TAU + m.px);
      const py = Math.sin(nowMs * m.wy * 0.8 * TAU + m.py);
      // The rise and fall is deliberately shallow -- a patrol is a beat, not
      // a wander -- so it swings within two rows of the pet's home row and
      // the sum is held inside the plot rather than allowed to run past it.
      const band = Math.min(h, 2);
      const base = Math.max(0, Math.min(h - band, homeY));
      return {
        x: spanned(px, w),
        y: base + spanned(py, band),
        facing: Math.cos(nowMs * m.wx * 2.4 * TAU + m.px) >= 0 ? 'right' : 'left',
        lift: Math.floor(nowMs / 200) % 2,
      };
    }

    case 'fret': {
      const px = Math.sin(nowMs * m.wx * 5 * TAU + m.px);
      const py = Math.sin(nowMs * m.wy * 4 * TAU + m.py);
      return {
        x: spanned(px, w),
        y: spanned(py, h),
        facing: Math.cos(nowMs * m.wx * 5 * TAU + m.px) >= 0 ? 'right' : 'left',
        lift: Math.floor(nowMs / 120) % 2,
      };
    }

    case 'wander': {
      const ax = nowMs * m.wx * TAU + m.px;
      const px = Math.sin(ax) * 0.75 + Math.sin(ax * 0.37 + 1.2) * 0.25;
      const py = Math.sin(nowMs * m.wy * TAU + m.py);
      return {
        x: spanned(px, w),
        y: spanned(py, h),
        facing: Math.cos(ax) >= 0 ? 'right' : 'left',
        lift: Math.floor(nowMs / 420) % 2,
      };
    }
  }
}

/**
 * The creature's body, as sprite rows.
 *
 * Two rows: the face, and the feet. The feet are what sell the walk -- a face
 * sliding across the field looks like a decal being dragged, and the same face
 * with two feet alternating under it looks like something walking. It is the
 * cheapest animation in the whole view and by far the most effective.
 *
 * Every row is padded to the same width so the caller can treat the body as a
 * rectangle when it reserves space, and so a pet never changes width between
 * frames -- a pet one column wider on alternate frames shoves its neighbours
 * around and makes the whole field twitch.
 */
export function bodyFor(
  species: Species,
  mood: Mood,
  face: string,
  facing: Facing,
  nowMs: number,
  seed: number,
): readonly string[] {
  const act = activityFor(mood);
  const width = face.length;

  const feet = ((): string => {
    switch (act) {
      case 'still':
        // Lying down: a flat line, not legs. Legs imply it could stand up.
        return '~'.repeat(width);
      case 'nap':
        return centre('v v', width);
      case 'shiver':
        // Both feet planted and splayed. Planted feet under a trembling body
        // is what distinguishes "stuck and straining" from "walking fast".
        return centre('M M', width);
      case 'hop':
        return Math.floor(nowMs / 170) % 2 === 0 ? centre('^ ^', width) : centre('v v', width);
      case 'bob':
        return centre('i i', width);
      case 'rise':
      case 'patrol':
      case 'fret':
      case 'wander': {
        // Alternating stride. The cadence is tied to the same clock as the
        // lift in `roamAt`, so the pet rises on the step rather than at some
        // unrelated interval, which is the difference between a gait and a
        // flicker.
        const period = act === 'fret' ? 120 : act === 'patrol' ? 200 : 420;
        const step = Math.floor(nowMs / period) % 2;
        if (facing === 'right') {
          return step === 0 ? centre('L  ', width) : centre('  L', width);
        }
        return step === 0 ? centre('  J', width) : centre('J  ', width);
      }
    }
  })();

  // A tail, on the species that read better with one, and only while the pet
  // is actually going somewhere. A wagging tail on a dead process would be
  // the single most misleading thing on the screen.
  const moving = act === 'patrol' || act === 'wander' || act === 'fret';
  const tail = moving && (seed & 1) === 1 ? (facing === 'right' ? '~' : '~') : '';
  const faceRow = facing === 'right' ? face + tail : tail + face;

  return Object.freeze([faceRow.padEnd(width + tail.length, ' '), feet.padEnd(width + tail.length, ' ')]);
}

/** Centre a short token in a field of `width`, so feet sit under the face. */
function centre(token: string, width: number): string {
  if (token.length >= width) return token.slice(0, width);
  const left = Math.floor((width - token.length) / 2);
  return ' '.repeat(left) + token + ' '.repeat(width - token.length - left);
}

/**
 * What a pet says, and for how long.
 *
 * Separate from `speech` in `pets.ts`, which answers the same question for the
 * one-line strip where there is only room for a word. Here there is room for
 * a bubble, so the quiet moods get a line too -- but only the ones worth
 * reading. A field where every creature is talking is noise, and noise is
 * what the urgent bubbles have to stand out against.
 */
export function bubbleFor(mood: Mood): string | null {
  switch (mood) {
    case 'blocked':
      return 'blocked!';
    case 'urgent':
      return 'lease!';
    case 'done':
      return 'done!';
    case 'booting':
      return 'hello';
    case 'dead':
      return 'gone';
    case 'asleep':
      return 'zzz';
    default:
      return null;
  }
}
