import assert from 'node:assert/strict';
import test from 'node:test';

import { Canvas } from './ui/canvas.js';
import { Ui } from './ui/components.js';
import { PLAIN } from './ui/capabilities.js';
import { resolveTheme } from './ui/theme.js';
import { Painter } from './ui/style.js';
import { activityFor, bodyFor, bubbleFor, roamAt } from './ui/roam.js';
import { MOOD_URGENCY, type Mood } from './ui/pets.js';
import { baseFieldState, fieldFrame, paintField } from './petfield.js';
import type { Resolved } from './watch.js';

const MOODS: readonly Mood[] = [
  'blocked',
  'dead',
  'urgent',
  'waiting',
  'booting',
  'working',
  'done',
  'idle',
  'asleep',
];

const ui = (width = 100): Ui => new Ui({ ...PLAIN, width }, resolveTheme('aurora'));

const pet = (i: number, mood: Mood, name = `pet${i}`): Resolved =>
  ({
    agentId: `agent-${i}`,
    name,
    mood,
    handle: null,
    registered: true,
    speciesKey: `agent-${i}`,
    seed: i * 97 + 13,
    heldScopes: 0,
    openIntents: 0,
    lastSeenAt: 1_000_000,
  }) as Resolved;

// ------------------------------------------------------------------ canvas

test('the canvas clips rather than throwing on out-of-range writes', () => {
  const c = new Canvas(5, 3);
  // Every one of these is off the grid in a different direction. A pet whose
  // coordinate is briefly outside during a resize must not take the frame down.
  assert.doesNotThrow(() => {
    c.set(-1, 0, 'x');
    c.set(0, -1, 'x');
    c.set(99, 0, 'x');
    c.set(0, 99, 'x');
    c.sprite(-3, -3, ['abc', 'def']);
    c.text(3, 1, 'overlong-by-miles');
  });
  assert.equal(c.toPlain().length, 3);
  assert.equal(c.toPlain()[1], '   ov', 'the part that lands inside is still drawn');
});

test('z-order decides the cell, whatever order the writes arrive in', () => {
  const low = new Canvas(3, 1);
  low.set(0, 0, 'A', { z: 5 });
  low.set(0, 0, 'B', { z: 1 });
  assert.equal(low.toPlain()[0], 'A', 'a lower z must not overwrite a higher one');

  const high = new Canvas(3, 1);
  high.set(0, 0, 'B', { z: 1 });
  high.set(0, 0, 'A', { z: 5 });
  assert.equal(high.toPlain()[0], 'A');
});

test('spaces are transparent by default and opaque on request', () => {
  const see = new Canvas(3, 1);
  see.text(0, 0, 'xxx');
  see.text(0, 0, ' o ');
  assert.equal(see.toPlain()[0], 'xox', 'a sprite shows the scene through its gaps');

  const solid = new Canvas(3, 1);
  solid.text(0, 0, 'xxx');
  solid.text(0, 0, ' o ', { transparent: false });
  assert.equal(solid.toPlain()[0], ' o', 'a bubble owns its whole rectangle');
});

test('colour is emitted in runs, not per character', () => {
  const c = new Canvas(6, 1);
  const red = { r: 255, g: 0, b: 0 };
  c.text(0, 0, 'aaabbb', { color: red });
  const line = c.toLines(new Painter({ level: 3 })) as string[];
  const opens = (line[0] as string).match(/\u001b\[38;2;/gu) ?? [];
  assert.equal(opens.length, 1, 'six same-coloured cells must cost one escape, not six');
});

// -------------------------------------------------------------------- roam

test('every mood maps to an activity, and the mapping is total', () => {
  for (const m of MOODS) {
    assert.ok(activityFor(m), `${m} has no activity`);
    assert.equal(typeof activityFor(m), 'string');
  }
});

test('placement is pure: the same inputs give the same cell', () => {
  for (const m of MOODS) {
    const a = roamAt(m, 4321, 77, { width: 40, height: 8 });
    const b = roamAt(m, 4321, 77, { width: 40, height: 8 });
    assert.deepEqual(a, b, `${m} is not reproducible, so no frame of it is testable`);
  }
});

test('a pet never leaves the bounds it was given, at any time or seed', () => {
  // The bound is the whole safety property: the canvas clips, so an escape
  // would not crash, it would silently truncate a creature at the edge and
  // leave an agent looking like half a sprite.
  for (const m of MOODS) {
    for (let seed = 0; seed < 120; seed += 7) {
      for (let t = 0; t < 60_000; t += 977) {
        const p = roamAt(m, t, seed, { width: 23, height: 5 });
        assert.ok(p.x >= 0 && p.x <= 23, `${m} x=${p.x} out of range at t=${t} seed=${seed}`);
        assert.ok(p.y >= 0 && p.y <= 5, `${m} y=${p.y} out of range at t=${t} seed=${seed}`);
        assert.ok(p.lift === 0 || p.lift === 1);
      }
    }
  }
});

test('a zero-sized plot is survivable', () => {
  for (const m of MOODS) {
    const p = roamAt(m, 1234, 9, { width: 0, height: 0 });
    assert.equal(p.x, 0);
    assert.equal(p.y, 0);
  }
});

test('the moods that must hold still do not move at all', () => {
  // `dead` is a fact, not an inference: avise watched the process exit. Any
  // motion on it is a claim that something might still be running.
  const a = roamAt('dead', 0, 31, { width: 30, height: 6 });
  const b = roamAt('dead', 45_000, 31, { width: 30, height: 6 });
  assert.deepEqual(a, b, 'a dead pet must be perfectly still');
  assert.equal(a.y, 6, 'and on the floor, not hovering mid-field');

  const n1 = roamAt('asleep', 0, 31, { width: 30, height: 6 });
  const n2 = roamAt('asleep', 45_000, 31, { width: 30, height: 6 });
  assert.deepEqual(n1, n2, 'a napping pet has picked its spot and stays in it');
});

test('a blocked pet stays on its spot and shivers within one column', () => {
  const xs = new Set<number>();
  for (let t = 0; t < 3000; t += 45) xs.add(roamAt('blocked', t, 17, { width: 50, height: 6 }).x);
  assert.ok(xs.size <= 2, `a blocked pet travelled across ${xs.size} columns; it must not travel`);
});

test('a working pet actually covers ground', () => {
  const xs = new Set<number>();
  for (let t = 0; t < 120_000; t += 500) {
    xs.add(roamAt('working', t, 17, { width: 40, height: 6 }).x);
  }
  assert.ok(xs.size > 10, `a patrolling pet only reached ${xs.size} columns`);
});

test('a body is a rectangle, and keeps its width between frames', () => {
  // A pet one column wider on alternate frames shoves its neighbours around
  // and makes the whole field twitch.
  for (const m of MOODS) {
    const widths = new Set<number>();
    for (let t = 0; t < 4000; t += 60) {
      const rows = bodyFor(
        { name: 'x', faces: {} as never },
        m,
        '/o_o\\',
        'right',
        t,
        9,
      );
      assert.equal(rows.length, 2);
      assert.equal(
        (rows[0] as string).length,
        (rows[1] as string).length,
        `${m} body rows disagree on width`,
      );
      widths.add((rows[0] as string).length);
    }
    assert.equal(widths.size, 1, `${m} changes width mid-animation: ${[...widths].join(',')}`);
  }
});

test('nothing with a pulse gets a resting bubble, and the dead say so once', () => {
  assert.equal(bubbleFor('working'), null, 'a field where everyone talks is noise');
  assert.equal(bubbleFor('idle'), null);
  assert.ok(bubbleFor('blocked'));
  assert.ok(bubbleFor('dead'));
});

// ------------------------------------------------------------------- field

test('no pet ever tramples another, at any point in the animation', () => {
  // The invariant the plots exist for, and the bug that was actually shipped
  // before them: pets roamed the whole canvas, so a sprite drawn later erased
  // a neighbour's name mid-stride and the field showed creatures labelled with
  // fragments of other creatures' names. Two agents could also land on one
  // cell and read as one agent, which is a fleet view that under-reports the
  // fleet.
  //
  // Names are the probe because they are the fragile part -- a body is five
  // dense columns that garbles visibly, a name is the thing that quietly
  // loses a letter. If every name survives every frame intact, nothing
  // reached across a plot boundary.
  const pets = MOODS.map((m, i) => pet(i, m, `name${i}`));
  const u = ui(100);
  for (let t = 0; t < 40_000; t += 611) {
    const canvas = new Canvas(100, 14);
    paintField(canvas, pets, baseFieldState(1_000_000, { elapsed: t }), u);
    const text = canvas.toPlain().join('\n');
    for (const p of pets) {
      assert.ok(text.includes(p.name), `${p.name} was trampled at t=${t}`);
    }
    assert.equal(canvas.toPlain().length, 14);
  }
});

test('two identical agents still get separate plots', () => {
  // Same mood, and seeds chosen to collide on the old shared-canvas maths.
  const twins = [pet(0, 'idle', 'castor'), pet(0, 'idle', 'pollux')];
  const canvas = new Canvas(60, 10);
  paintField(canvas, twins, baseFieldState(1_000_000, { elapsed: 0 }), ui(60));
  const text = canvas.toPlain().join('\n');
  assert.ok(text.includes('castor') && text.includes('pollux'));
});

test('every registered agent appears in the field', () => {
  const pets = MOODS.map((m, i) => pet(i, m, `n${i}`));
  const canvas = new Canvas(120, 16);
  paintField(canvas, pets, baseFieldState(1_000_000, { elapsed: 3000 }), ui(120));
  const text = canvas.toPlain().join('\n');
  for (const p of pets) {
    assert.ok(text.includes(p.name), `${p.name} (${p.mood}) is missing from the field`);
  }
});

test('an over-full field says how many it could not seat', () => {
  const many = Array.from({ length: 60 }, (_, i) => pet(i, 'idle', `agent${i}`));
  const canvas = new Canvas(40, 9);
  paintField(canvas, many, baseFieldState(1_000_000, { elapsed: 0 }), ui(40));
  const text = canvas.toPlain().join('\n');
  assert.match(text, /\+\d+ more/u, 'dropping agents silently is worse than admitting it');
});

test('the frame is exactly the height asked for, and ends with the footer', () => {
  const pets = MOODS.map((m, i) => pet(i, m));
  for (const h of [1, 2, 3, 6, 8, 14, 24, 40]) {
    const lines = fieldFrame(ui(90), pets, baseFieldState(1_000_000), h);
    assert.equal(lines.length, h, `asked for ${h} rows, got ${lines.length}`);
  }
  // The last row teaches the keys; a frame taller than the terminal loses it.
  const live = new Ui({ ...PLAIN, interactive: true, width: 90 }, resolveTheme('aurora'));
  const tall = fieldFrame(live, pets, baseFieldState(1_000_000), 30);
  assert.match(tall[29] as string, /follow/u);
});

test('an empty ledger explains itself instead of showing a blank field', () => {
  const lines = fieldFrame(ui(80), [], baseFieldState(1_000_000), 14);
  assert.match(lines.join('\n'), /No agents registered/u);
  assert.match(lines.join('\n'), /avise run/u, 'and says how to get one');
});

test('a pipe is told it is a snapshot, not offered keystrokes', () => {
  const piped = new Ui({ ...PLAIN, interactive: false, width: 80 }, resolveTheme('aurora'));
  const lines = fieldFrame(piped, [pet(0, 'working')], baseFieldState(1_000_000), 14);
  assert.match(lines.join('\n'), /snapshot/u);
  assert.doesNotMatch(lines.join('\n'), /space pause/u);
});

test('the urgent moods outrank the quiet ones when the field is tight', () => {
  // Capacity for very few, and a blocked agent last in the list. It must
  // still be the one drawn.
  const pets = [
    pet(0, 'asleep', 'sleeper'),
    pet(1, 'idle', 'idler'),
    pet(2, 'blocked', 'stuck'),
  ];
  const canvas = new Canvas(14, 5);
  paintField(canvas, pets, baseFieldState(1_000_000, { elapsed: 0 }), ui(14));
  assert.match(canvas.toPlain().join('\n'), /stuck/u, 'the blocked pet must never be the one dropped');
});

test('following a pet brackets its name', () => {
  const pets = [pet(0, 'idle', 'alpha'), pet(1, 'idle', 'beta')];
  const canvas = new Canvas(60, 10);
  paintField(canvas, pets, baseFieldState(1_000_000, { elapsed: 0, follow: 0 }), ui(60));
  assert.match(canvas.toPlain().join('\n'), /\[alpha\]/u);
});

test('pausing holds every creature exactly where it was', () => {
  const pets = MOODS.map((m, i) => pet(i, m));
  const u = ui(100);
  const a = new Canvas(100, 14);
  const b = new Canvas(100, 14);
  // A paused view renders a frozen `elapsed`, so two draws agree.
  paintField(a, pets, baseFieldState(1_000_000, { elapsed: 7000, paused: true }), u);
  paintField(b, pets, baseFieldState(1_200_000, { elapsed: 7000, paused: true }), u);
  assert.deepEqual(a.toPlain(), b.toPlain());
});

test('mood urgency is a total order with blocked at the top', () => {
  const ranked = [...MOODS].sort((x, y) => MOOD_URGENCY[y] - MOOD_URGENCY[x]);
  assert.equal(ranked[0], 'blocked');
});
