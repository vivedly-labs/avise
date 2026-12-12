/**
 * `avise pets` -- the field.
 *
 * `avise watch` is the working view: conflicts, leases, transcripts, and a
 * one-row paddock of pets along the top because that is all the rows a
 * dashboard can spare. This is the other half of that trade. Here the field
 * is the whole screen, the creatures roam it freely, and the tables are
 * reduced to a roster at the foot.
 *
 * It is a real view over the ledger, not a toy. Every creature in the field
 * is an agent that registered, its mood comes from the same `deriveMood` the
 * dashboard uses, and nothing on screen is invented. What changes is the
 * question being asked. `watch` answers "what exactly is blocked and what do
 * I press"; this answers "is my fleet alright", from across the room, without
 * reading a word -- which is the question a developer actually has ninety
 * percent of the time a long run is going.
 *
 * That is also why it is a separate command rather than a mode of `watch`.
 * The two want opposite layouts: one maximises rows of text, the other
 * maximises empty space for things to move in. Trying to serve both from one
 * frame produced a paddock too short to roam in and a conflict list too short
 * to read, which is the usual outcome of splitting a terminal two ways.
 */

import type { Ledger } from '@avise/ledger';
import { formatDuration } from '@avise/core';

import { Canvas } from './ui/canvas.js';
import { Ui } from './ui/components.js';
import { Screen, canRunLive, type Key } from './ui/screen.js';
import { stdoutCapabilities } from './ui/capabilities.js';
import { resolveTheme, themeNames, type Theme } from './ui/theme.js';
import { breathe } from './ui/anim.js';
import { displayWidth, pad } from './ui/style.js';
import {
  MOOD_URGENCY,
  faceAt,
  moodColor,
  moodLabel,
  speciesFor,
  type Mood,
} from './ui/pets.js';
import { activityFor, bodyFor, bubbleFor, roamAt } from './ui/roam.js';
import { readSnapshot, resolvePets, type Resolved, type WatchSnapshot } from './watch.js';

/** How many rows a creature owns: bubble, face, feet, name. */
const PET_ROWS = 4;

export interface PetFieldState {
  /** Monotonic ms since the view opened. Drives every animation. */
  readonly elapsed: number;
  /** Wall-clock now, for durations in the roster. */
  readonly now: number;
  /** Index into the roster, or -1 for nothing followed. */
  readonly follow: number;
  readonly showHelp: boolean;
  /**
   * Freeze the animation clock.
   *
   * Sounds like a gimmick; it is the one control that makes the field usable
   * for its stated purpose. The moment you notice something wrong you want to
   * read the name under it, and reading a name attached to a creature that is
   * still walking is genuinely hard.
   */
  readonly paused: boolean;
  readonly flash: string | null;
}

export function baseFieldState(now: number, patch: Partial<PetFieldState> = {}): PetFieldState {
  return {
    elapsed: 0,
    now,
    follow: -1,
    showHelp: false,
    paused: false,
    flash: null,
    ...patch,
  };
}

/**
 * Draw the creatures onto a canvas of the given size.
 *
 * Split from `fieldFrame` so a test can assert on the plain character grid
 * without a theme, a header or a roster in the way.
 */
export function paintField(
  canvas: Canvas,
  pets: readonly Resolved[],
  state: PetFieldState,
  u: Ui,
): void {
  const { width, height } = canvas;
  if (width <= 0 || height <= 0 || pets.length === 0) return;

  // ----------------------------------------------------------- the scenery
  //
  // A ground line, and that is all. The temptation here is stars, grass and
  // weather, and every one of them costs contrast that the creatures need:
  // the field's whole job is that a trembling pet is instantly findable, and
  // a busy background is exactly how you hide a small moving thing. The
  // ground earns its place by giving the roaming somewhere to be relative
  // to -- without it the pets read as floating, not walking.
  const groundRow = height - 1;
  if (groundRow >= 0) {
    const g = u.caps.unicode ? '╌' : '-';
    canvas.text(0, groundRow, g.repeat(width), {
      color: u.theme.border,
      z: -10,
      transparent: false,
    });
  }

  // ---------------------------------------------------------- the plots
  //
  // Each creature roams a private rectangle rather than the whole field.
  //
  // The first version of this really did let them all wander the full
  // canvas, which is what "roaming freely" sounds like it should mean, and
  // it was unusable: pets walked through each other, and a sprite drawn
  // later erased the neighbour's name mid-stride, so the field showed
  // creatures labelled with fragments of other creatures' names. Worse, the
  // overlap was silent -- two agents could occupy one cell and look like
  // one agent, which is a view that under-reports a fleet.
  //
  // Partitioning fixes it by construction rather than by nudging sprites
  // apart afterwards, which is what the paddock in `watch` learned to do the
  // hard way. Nothing is lost: a plot is many times the size of a creature,
  // so the motion inside one is still free, two-dimensional and
  // non-repeating -- it simply cannot trespass. The guarantee is worth more
  // than the extra few columns of range, because "every registered agent is
  // visible, separately" is the one promise the field makes.
  const nameOf = (p: Resolved): string => u.cut(p.name, 10);
  const contentW = Math.max(
    ...pets.map((p) => Math.max(displayWidth(nameOf(p)), 7)),
  );
  const cellW = contentW + 2;

  // Leave the ground line out of the plots so nothing walks through it.
  const usableH = Math.max(PET_ROWS, height - 1);
  const maxRows = Math.max(1, Math.floor(usableH / PET_ROWS));

  // How many plots the terminal can actually hold. Both factors are a hard
  // limit of the canvas, not a preference: widening the grid past what the
  // width allows does not fit more creatures in, it just places them off the
  // edge where the canvas clips them -- which is the silent agent-dropping
  // this view must not do. So capacity is computed from the fit, and the
  // overflow is reported rather than absorbed.
  const cols = Math.max(1, Math.floor(width / cellW));
  const maxCols = Math.max(1, Math.min(cols, pets.length));
  const rowCount = Math.max(1, Math.min(maxRows, Math.ceil(pets.length / maxCols)));
  const capacity = maxCols * rowCount;
  const plotW = Math.max(contentW, Math.floor(width / maxCols));
  const plotH = Math.max(PET_ROWS, Math.floor(usableH / rowCount));

  // Sorted so the urgent moods take the earliest plots and composite last.
  // Two things at once: a blocked pet is never the one dropped when the
  // field is over capacity, and it is never drawn under a napping one.
  const ordered = [...pets]
    .slice()
    .sort((a, b) => MOOD_URGENCY[b.mood] - MOOD_URGENCY[a.mood]);
  // Every plot gets a creature. The "+N more" note is written along the
  // ground line, which is scenery rather than a plot, so reserving a plot for
  // it would be paying a creature's seat for a caption about the creatures --
  // and on a field with exactly one plot it left nobody on screen at all.
  const shown = ordered.slice(0, capacity);

  for (let i = 0; i < shown.length; i++) {
    const pet = shown[i] as Resolved;
    const clock = state.elapsed;
    const face = faceAt(speciesFor(pet.speciesKey), pet.mood, clock, pet.seed);
    // Facing is read from a zero-sized probe so the body's own width, which
    // depends on the tail, which depends on facing, is not a cycle.
    const facing = roamAt(pet.mood, clock, pet.seed, { width: 0, height: 0 }).facing;
    const body = bodyFor(speciesFor(pet.speciesKey), pet.mood, face, facing, clock, pet.seed);
    const bodyW = Math.max(...body.map((r) => r.length));
    const label = nameOf(pet);

    const col = i % maxCols;
    const row = Math.floor(i / maxCols);
    const originX = col * plotW;
    const originY = row * plotH;

    // The slack is what is left of the plot once the creature's own
    // footprint is taken out. This is the range it may wander, and
    // subtracting first is what keeps bubble, body and name on screen
    // without a post-hoc clamp -- a clamp would pile every pet against its
    // plot's edges, because a sine spends most of its time near its
    // extremes.
    const footprintW = Math.max(bodyW, displayWidth(label));
    const slackW = Math.max(0, Math.min(plotW, width - originX) - footprintW - 1);
    const slackH = Math.max(0, Math.min(plotH, usableH - originY) - PET_ROWS);
    const place = roamAt(pet.mood, clock, pet.seed, { width: slackW, height: slackH });

    const x = originX + place.x;
    // +1 leaves the bubble its row above the body; the lift is the gait.
    const y = originY + place.y + 1 - place.lift;
    const z = MOOD_URGENCY[pet.mood] * 10 + i;
    const color = moodColor(pet.mood, u.theme);
    const followed = state.follow >= 0 && pets[state.follow]?.agentId === pet.agentId;

    // The bubble.
    const said = bubbleFor(pet.mood);
    if (said !== null && y - 1 >= 0) {
      const loud = pet.mood === 'blocked' || pet.mood === 'urgent';
      // Blocked and urgent bubbles blink, and only those two. A blinking
      // "zzz" would be an attention-grabbing animation attached to the least
      // urgent thing on screen, which is how a view trains people to ignore
      // its own alarms.
      const on = !loud || breathe(state.elapsed, 900) > 0.35;
      if (on) {
        canvas.text(x, y - 1, u.cut(said, Math.max(1, plotW - 1)), {
          color,
          bold: loud,
          z: z + 1,
          transparent: false,
        });
      }
    }

    // The creature.
    canvas.sprite(x, y, body, { color, bold: pet.mood === 'blocked', z });

    // The name, under the feet. Drawn opaque so it stays legible over the
    // ground line, and bracketed when followed so a reader who pressed a
    // number can find that one creature in a busy field.
    const nameRow = y + body.length;
    if (nameRow < height) {
      canvas.text(x, nameRow, followed ? u.cut(`[${label}]`, plotW) : label, {
        color: followed ? u.theme.text : u.theme.muted,
        bold: followed,
        z,
        transparent: false,
      });
    }
  }

  // Say so when the field could not seat everyone, rather than quietly
  // showing a subset. A fleet view that silently drops agents is worse than
  // one that admits the terminal is too small.
  const hidden = ordered.length - shown.length;
  if (hidden > 0 && groundRow >= 0) {
    const note = `+${hidden} more`;
    canvas.text(Math.max(0, width - note.length - 1), groundRow, note, {
      color: u.theme.muted,
      z: 50,
      transparent: false,
    });
  }
}

/** The roster: one line per creature, so a name can be matched to a mood. */
function roster(u: Ui, pets: readonly Resolved[], state: PetFieldState): string[] {
  if (pets.length === 0) return [];
  const nameW = Math.min(18, Math.max(...pets.map((p) => displayWidth(p.name))));
  return pets.slice(0, 9).map((p, i) => {
    const color = moodColor(p.mood, u.theme);
    const face = faceAt(speciesFor(p.speciesKey), p.mood, state.elapsed, p.seed);
    const key = state.follow === i ? u.bold(`${i + 1}`) : u.muted(`${i + 1}`);
    const held = p.heldScopes > 0 ? `${p.heldScopes} held` : p.openIntents > 0 ? 'declared' : '';
    const quiet = formatDuration(Math.max(0, state.now - p.lastSeenAt));
    return u.cut(
      `  ${key} ${u.paint.fg(face, color)}  ${u.paint.fg(pad(u.cut(p.name, nameW), nameW), color)}` +
        `  ${u.muted(pad(moodLabel(p.mood), 16))}` +
        `  ${u.muted(pad(held, 8))}  ${u.muted(quiet)}`,
      u.width,
    );
  });
}

const KEYS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['1 - 9', 'follow that pet'],
  ['Space', 'pause the field'],
  ['t', 'next theme'],
  ['r', 'reread the ledger'],
  ['?', 'this help'],
  ['q', 'back to work'],
]);

function helpOverlay(u: Ui): string[] {
  const out = [u.rule('keys'), ''];
  for (const [k, what] of KEYS) {
    out.push(u.cut(`   ${u.bold(pad(k, 8))} ${u.muted(what)}`, u.width));
  }
  out.push('');
  out.push(
    u.cut(
      `   ${u.muted('Every creature is an agent in the ledger. Its mood is derived, never invented.')}`,
      u.width,
    ),
  );
  return out;
}

/**
 * Exactly `height` rows, with the footer pinned to the last of them.
 *
 * The same contract `watch`'s `fit` keeps, and for the same reason: the screen
 * pads and clamps, so a short frame is merely untidy, but a frame taller than
 * the terminal has its last rows dropped -- and the last row is the one that
 * teaches the keys. On a very short terminal even the footer has to give way,
 * which is why this truncates it rather than assuming it fits.
 */
function exactly(rows: readonly string[], foot: readonly string[], height: number): string[] {
  const h = Math.max(0, height);
  if (h === 0) return [];
  const tail = foot.slice(0, h);
  const room = h - tail.length;
  const body = rows.slice(0, room);
  return [...body, ...Array<string>(Math.max(0, room - body.length)).fill(''), ...tail];
}

/**
 * One complete frame.
 *
 * Pure, and exactly `height` rows: the same contract `watch`'s `fit` keeps,
 * and for the same reason. A frame taller than the terminal loses its last
 * rows silently, and the last row is the one that teaches the keys.
 */
export function fieldFrame(
  u: Ui,
  pets: readonly Resolved[],
  state: PetFieldState,
  height: number,
): string[] {
  const h = Math.max(0, height);
  if (h === 0) return [];

  const live = u.caps.interactive;
  const head = [
    u.cut(
      `  ${u.brand('avise')} ${u.muted(u.g.bullet)} ${u.muted('the field')}` +
        `   ${u.muted(`${pets.length} agent${pets.length === 1 ? '' : 's'}`)}` +
        (state.paused ? `   ${u.warn('paused')}` : ''),
      u.width,
    ),
    u.border(u.g.h.repeat(u.width)),
  ];

  const foot: string[] = [];
  foot.push(u.border(u.g.h.repeat(u.width)));
  if (state.flash !== null) {
    foot.push(u.cut(`  ${u.ok(state.flash)}`, u.width));
  } else if (live) {
    foot.push(
      u.cut(
        `  ${u.bold('1-9')}${u.muted(' follow')}   ${u.bold('space')}${u.muted(' pause')}` +
          `   ${u.bold('t')}${u.muted(' theme')}   ${u.bold('?')}${u.muted(' keys')}` +
          `   ${u.bold('q')}${u.muted(' back')}`,
        u.width,
      ),
    );
  } else {
    foot.push(
      u.cut(`  ${u.muted('a snapshot. Run "avise pets" in a terminal for the live field.')}`, u.width),
    );
  }

  if (state.showHelp) {
    return exactly([...head, ...helpOverlay(u)], foot, h);
  }

  if (pets.length === 0) {
    return exactly(
      [
        ...head,
        '',
        u.cut(`  ${u.muted('No agents registered. The field fills as they arrive.')}`, u.width),
        '',
        u.cut(`  ${u.muted(`Start one with  ${u.bold('avise run')}  in another terminal.`)}`, u.width),
      ],
      foot,
      h,
    );
  }

  const list = roster(u, pets, state);
  const listBlock = list.length === 0 ? [] : [u.heading('roster', pets.length), ...list];

  // The field takes whatever the chrome does not. It is given a floor of a
  // few rows rather than being allowed to vanish: a field of one row is a
  // strip, and `watch` already has a better strip than this would be.
  const fieldH = Math.max(0, h - head.length - foot.length - listBlock.length);
  const canvas = new Canvas(u.width, fieldH);
  if (fieldH >= 3) paintField(canvas, pets, state, u);

  const body = fieldH >= 3 ? canvas.toLines(u.paint) : Array<string>(fieldH).fill('');

  const rows = [...head, ...body, ...listBlock, ...foot];
  return exactly(rows, foot, h);
}

/** A single frame for a pipe or a log: no cursor games, no keys. */
export function stillField(ledger: Ledger, opts: { theme?: string } = {}): string[] {
  const caps = stdoutCapabilities();
  const u = new Ui(caps, resolveTheme(opts.theme ?? process.env['AVISE_THEME']));
  const snap: WatchSnapshot = readSnapshot(ledger);
  const pets = resolvePets(snap);
  const now = snap.status.now;
  return fieldFrame(u, pets, baseFieldState(now, { elapsed: 0 }), Math.max(12, 18));
}

export interface RunPetsOptions {
  readonly ledger: Ledger;
  readonly frameMs?: number;
  readonly pollMs?: number;
  /** Stop after this many ms. For tests and for a scripted demo. */
  readonly durationMs?: number;
  readonly theme?: string;
}

/**
 * Open the field and block until the reader quits.
 *
 * Resolves rather than exiting the process, so the caller closes the ledger
 * and node exits on its own -- the same contract `runWatch` keeps, and the
 * reason neither view can be tested if it is broken.
 */
export async function runPets(opts: RunPetsOptions): Promise<void> {
  const { ledger } = opts;
  const frameMs = opts.frameMs ?? 90;
  const pollMs = opts.pollMs ?? 500;

  const caps = stdoutCapabilities();
  let theme: Theme = resolveTheme(opts.theme ?? process.env['AVISE_THEME']);
  let u = new Ui(caps, theme);

  // No TTY: print one frame and leave. Offering keystrokes to a pipe would
  // be telling a file to press space.
  if (!canRunLive(caps)) {
    for (const line of stillField(ledger, opts.theme === undefined ? {} : { theme: opts.theme })) {
      process.stdout.write(`${line}\n`);
    }
    return;
  }

  let snap = readSnapshot(ledger);
  let pets = resolvePets(snap);
  const started = Date.now();
  let state = baseFieldState(Date.now());
  // The animation clock is tracked separately from wall time so that pausing
  // holds the creatures still without the field then jumping forward by the
  // length of the pause when it resumes.
  let clock = 0;
  let lastTick = started;
  let flashUntil = 0;

  const screen = new Screen();
  const field = new Ui({ ...caps, width: Math.max(40, Math.min(220, screen.columns)) }, theme);
  u = field;

  return await new Promise<void>((resolve) => {
    let tick: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    let done = false;

    const finish = (): void => {
      if (done) return;
      done = true;
      if (tick !== undefined) clearInterval(tick);
      if (poll !== undefined) clearInterval(poll);
      screen.stop();
      resolve();
    };

    const flash = (text: string): void => {
      state = { ...state, flash: text };
      flashUntil = Date.now() + 1600;
    };

    screen.onKey((k: Key) => {
      if (k.name === 'char' && k.ch === 'q') return finish();
      if (k.name === 'ctrl-c') return finish();

      if (state.showHelp) {
        // Any key closes the help. A reader who has finished with an overlay
        // presses something -- which key is not a thing anyone should have to
        // learn for a pane with nothing in it but a list.
        state = { ...state, showHelp: false };
        return;
      }

      if (k.name === 'char' && k.ch === '?') {
        state = { ...state, showHelp: true };
      } else if (k.name === 'char' && k.ch === ' ') {
        state = { ...state, paused: !state.paused };
      } else if (k.name === 'char' && k.ch === 't') {
        const names = themeNames();
        const next = names[(names.indexOf(theme.name) + 1) % names.length] as string;
        theme = resolveTheme(next);
        u = new Ui({ ...caps, width: Math.max(40, Math.min(220, screen.columns)) }, theme);
        flash(`Theme: ${next}`);
      } else if (k.name === 'char' && k.ch === 'r') {
        snap = readSnapshot(ledger);
        pets = resolvePets(snap);
        flash('Reread the ledger.');
      } else if (k.name === 'char' && k.ch !== undefined && /^[1-9]$/u.test(k.ch)) {
        const i = Number(k.ch) - 1;
        if (i < pets.length) {
          state = { ...state, follow: state.follow === i ? -1 : i };
        }
      }
    });

    screen.onResized(() => {
      u = new Ui({ ...caps, width: Math.max(40, Math.min(220, screen.columns)) }, theme);
    });

    screen.start();

    const draw = (): void => {
      const now = Date.now();
      if (!state.paused) clock += now - lastTick;
      lastTick = now;
      if (state.flash !== null && now > flashUntil) state = { ...state, flash: null };
      state = { ...state, elapsed: clock, now };
      // A followed pet that left the roster -- its agent went away -- must not
      // leave the brackets on whoever inherited the index.
      if (state.follow >= pets.length) state = { ...state, follow: -1 };
      screen.render(fieldFrame(u, pets, state, screen.rows));
      if (opts.durationMs !== undefined && now - started >= opts.durationMs) finish();
    };

    tick = setInterval(draw, frameMs);
    poll = setInterval(() => {
      snap = readSnapshot(ledger);
      pets = resolvePets(snap);
    }, pollMs);
    draw();
  });
}
