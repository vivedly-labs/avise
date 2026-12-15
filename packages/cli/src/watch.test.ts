/**
 * Tests for the live view.
 *
 * Weighted towards layout arithmetic and the mood mapping, because those are
 * where this code can be wrong while still looking plausible. Several of
 * these are regressions for bugs that type-checked, passed the suite as it
 * stood, and were only found by rendering a frame and reading it.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  baseState,
  frame,
  resolvePets,
  stillFrame,
  type WatchSnapshot,
  type WatchViewState,
} from './watch.js';
import { Ui } from './ui/components.js';
import { resolveTheme } from './ui/theme.js';
import { decodeKeys, Screen } from './ui/screen.js';
import { bar, spinner, sweep } from './ui/anim.js';
import { deriveMood, driftAt, faceAt, hashId, moodColor, speciesFor } from './ui/pets.js';
import { stripAnsi, displayWidth, truncate } from './ui/style.js';
import type { Capabilities } from './ui/capabilities.js';

const caps = (over: Partial<Capabilities> = {}): Capabilities => ({
  level: 3,
  unicode: true,
  interactive: true,
  width: 100,
  tty: true,
  ...over,
});

const NOW = 1_765_000_000_000;

const makeUi = (over: Partial<Capabilities> = {}, theme = 'aurora'): Ui =>
  new Ui(caps(over), resolveTheme(theme));

function snapshot(over: Partial<WatchSnapshot['status']> = {}): WatchSnapshot {
  const scope = (normKey: string, operation: string) => ({
    raw: `${normKey}=${operation}`,
    kind: normKey.split(':')[0],
    key: normKey.split(':').slice(1).join(':'),
    normKey,
    operation,
  });
  const status = {
    now: NOW,
    mission: {
      id: 'm',
      goal: 'finish the CLI visual layer',
      constraints: ['zero new runtime dependencies'],
      nonGoals: ['web dashboard work'],
      setBy: 'human',
      setAt: NOW - 60_000,
    },
    agents: [
      {
        id: 'a1',
        name: 'claude-impl',
        model: null,
        worktreePath: null,
        registeredAt: NOW - 600_000,
        lastSeenAt: NOW - 3_000,
        heldScopes: 1,
        openIntents: 1,
      },
      {
        id: 'b2',
        name: 'codex-rewrite',
        model: null,
        worktreePath: null,
        registeredAt: NOW - 300_000,
        lastSeenAt: NOW - 1_000,
        heldScopes: 0,
        openIntents: 1,
      },
    ],
    openIntents: [],
    heldScopes: [
      {
        claimId: 'c1',
        agentId: 'a1',
        agentName: 'claude-impl',
        intentId: 'i1',
        intentSummary: 'restyle doctor through the Ui layer',
        scope: scope('file:packages/cli/src/commands.ts', 'MODIFY'),
        grantedAt: NOW - 60_000,
        expiresAt: NOW + 27 * 60_000,
      },
    ],
    expiringSoon: [],
    openConflicts: [
      {
        id: '65a0d311-aab5-4a62-bfb7-aaa5c9a6a3ea',
        normKey: 'file:packages/cli/src/commands.ts',
        verdict: 'block' as const,
        rule: 'mutation-vs-destructive',
        reason: 'A REPLACE would discard work already in progress.',
        incomingAgentId: 'b2',
        incomingIntentId: 'i2',
        incomingRaw: 'file:packages/cli/src/commands.ts=REPLACE',
        incomingOperation: 'REPLACE' as const,
        holderAgentId: 'a1',
        holderIntentId: 'i1',
        holderRaw: 'file:packages/cli/src/commands.ts=MODIFY',
        holderOperation: 'MODIFY' as const,
        detectedAt: NOW - 42_000,
        resolvedAt: null,
        resolution: null,
        resolvedBy: null,
      },
    ],
    ...over,
  };
  return {
    // The fixture is structurally the ledger's shape; the casts keep the test
    // readable without restating every core type.
    status: status as unknown as WatchSnapshot['status'],
    events: [
      { seq: 1, at: NOW - 42_000, actor: 'b2', type: 'conflict.detected', payload: {} },
      { seq: 2, at: NOW - 60_000, actor: 'a1', type: 'claim.granted', payload: {} },
    ],
    lastDoneAt: new Map(),
  };
}

const state = (over: Partial<WatchViewState> = {}): WatchViewState =>
  baseState(NOW, { selected: 0, ...over });

// --------------------------------------------------------------- mood mapping

test('a blocked agent reads as blocked whatever else is true of it', () => {
  const mood = deriveMood({
    blockedConflicts: 1,
    heldScopes: 4,
    openIntents: 2,
    msToNearestExpiry: 20 * 60_000,
    msSinceLastSeen: 1_000,
    msSinceRegistered: 600_000,
    msSinceLastDone: null,
  });
  assert.equal(mood, 'blocked');
});

test('an agent that has gone quiet is asleep, not working', () => {
  // The failure this guards against is the one that would make the whole
  // strip untrustworthy: a dead session still holding leases, drawn as a
  // happily working pet.
  const mood = deriveMood({
    blockedConflicts: 0,
    heldScopes: 3,
    openIntents: 1,
    msToNearestExpiry: 20 * 60_000,
    msSinceLastSeen: 40 * 60_000,
    msSinceRegistered: 60 * 60_000,
    msSinceLastDone: null,
  });
  assert.equal(mood, 'asleep');
});

test('a lease inside five minutes is urgent, outside it is working', () => {
  const base = {
    blockedConflicts: 0,
    heldScopes: 1,
    openIntents: 0,
    msSinceLastSeen: 1_000,
    msSinceRegistered: 600_000,
    msSinceLastDone: null,
  };
  assert.equal(deriveMood({ ...base, msToNearestExpiry: 4 * 60_000 }), 'urgent');
  assert.equal(deriveMood({ ...base, msToNearestExpiry: 6 * 60_000 }), 'working');
});

test('declared but unclaimed is waiting; fresh with nothing is booting', () => {
  const base = {
    blockedConflicts: 0,
    heldScopes: 0,
    msToNearestExpiry: null,
    msSinceLastSeen: 500,
    msSinceLastDone: null,
  };
  assert.equal(deriveMood({ ...base, openIntents: 1, msSinceRegistered: 600_000 }), 'waiting');
  assert.equal(deriveMood({ ...base, openIntents: 0, msSinceRegistered: 2_000 }), 'booting');
  assert.equal(deriveMood({ ...base, openIntents: 0, msSinceRegistered: 600_000 }), 'idle');
});

test('resolvePets marks the agent on the wrong end of a block, not the holder', () => {
  const pets = resolvePets(snapshot());
  const byName = new Map(pets.map((p) => [p.name, p.mood]));
  assert.equal(byName.get('codex-rewrite'), 'blocked', 'the incoming agent is blocked');
  assert.equal(byName.get('claude-impl'), 'working', 'the holder is not');
});

// --------------------------------------------------------------------- pets

test('an agent id always picks the same pet', () => {
  const a = speciesFor('65a0d311-aab5-4a62-bfb7-aaa5c9a6a3ea');
  const b = speciesFor('65a0d311-aab5-4a62-bfb7-aaa5c9a6a3ea');
  assert.equal(a.name, b.name);
  assert.notEqual(hashId('aaaa'), hashId('bbbb'));
});

test('every species has a frame for every mood', () => {
  const moods = [
    'blocked',
    'urgent',
    'waiting',
    'working',
    'booting',
    'done',
    'idle',
    'asleep',
  ] as const;
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
    const sp = speciesFor(id);
    for (const m of moods) {
      const frames = sp.faces[m];
      assert.ok(frames.length > 0, `${sp.name}/${m} has frames`);
      for (const f of frames) {
        assert.equal(displayWidth(f), displayWidth(frames[0] as string), 'frames are equal width');
      }
    }
  }
});

test('a pet animates, and every mood has a colour', () => {
  const sp = speciesFor('a1');
  const frames = new Set([0, 200, 400, 600, 800, 1000].map((t) => faceAt(sp, 'working', t, 0)));
  assert.ok(frames.size > 1, 'the face changes over time');
  const theme = resolveTheme('aurora');
  for (const m of ['blocked', 'urgent', 'working', 'idle', 'asleep'] as const) {
    assert.ok(moodColor(m, theme), `${m} has a colour`);
  }
});

test('drift stays inside the span it is given', () => {
  for (const mood of ['working', 'idle', 'urgent', 'blocked', 'asleep'] as const) {
    for (let t = 0; t < 8000; t += 97) {
      const x = driftAt(mood, t, 3, 12);
      assert.ok(x >= 0 && x <= 12, `${mood} drifted to ${x}`);
    }
  }
  assert.equal(driftAt('working', 1234, 3, 0), 0, 'a zero span cannot move');
});

// ------------------------------------------------------------------- layout

test('a frame is exactly as tall as the terminal, at every height', () => {
  const u = makeUi();
  const snap = snapshot();
  for (const h of [10, 12, 14, 18, 24, 30, 40, 60]) {
    const lines = frame(u, snap, state(), h);
    assert.equal(lines.length, h, `height ${h}`);
  }
});

test('no line is wider than the terminal, at every width', () => {
  const snap = snapshot();
  for (const w of [40, 50, 60, 72, 80, 100, 120]) {
    for (const unicode of [true, false]) {
      const u = makeUi({ width: w, unicode });
      for (const lines of [
        frame(u, snap, state(), 30),
        frame(u, snap, state({ showHelp: true }), 30),
        frame(u, snap, state({ showMission: true }), 30),
        frame(u, snap, state({ flash: 'Allowed file:x.ts.' }), 30),
      ]) {
        lines.forEach((l, i) => {
          const got = displayWidth(l);
          assert.ok(got <= w, `w=${w} unicode=${unicode} row ${i} is ${got} columns: ${stripAnsi(l)}`);
        });
      }
    }
  }
});

test('an open block survives a short terminal', () => {
  // The regression: the mission used to be the first scrolling section, and
  // five lines of mission text pushed the only BLOCK off a 14-row screen.
  // The urgent thing has to outrank the reference material.
  const u = makeUi();
  const text = stripAnsi(frame(u, snapshot(), state(), 14).join('\n'));
  assert.match(text, /BLOCK/, 'the block is on screen');
  assert.match(text, /MISSION/, 'and the mission is still named');
});

test('a section is never drawn as a heading with nothing under it', () => {
  const u = makeUi();
  const snap = snapshot();
  for (let h = 8; h <= 40; h++) {
    const lines = stripAnsi(frame(u, snap, state(), h).join('\n')).split('\n');
    lines.forEach((line, i) => {
      if (!/^(AGENTS|HELD SCOPES|CONFLICTS|ACTIVITY)/.test(line)) return;
      const next = lines[i + 1] ?? '';
      assert.notEqual(next.trim(), '', `h=${h}: "${line}" has an empty row under it`);
    });
  }
});

test('every agent appears in the paddock, however narrow the terminal', () => {
  // A pet dropped for want of room reads as an agent that is not running,
  // which is worse than a cramped strip.
  const many = snapshot({
    agents: Array.from({ length: 7 }, (_, i) => ({
      id: `agent-${i}`,
      name: `a-very-long-agent-name-${i}`,
      model: null,
      worktreePath: null,
      registeredAt: NOW - 600_000,
      lastSeenAt: NOW - 1_000,
      heldScopes: 0,
      openIntents: 0,
    })),
  } as never);
  for (const w of [40, 60, 80, 120]) {
    const u = makeUi({ width: w });
    const lines = frame(u, many, state(), 30).map(stripAnsi);
    // The nameplates sit at their lane origins, one token each, so counting
    // them counts the cast actually on screen.
    const nameRow = lines.find((l) => l.includes('a-ve')) ?? '';
    const drawn = nameRow.trim().split(/\s+/).filter((t) => t.length > 0).length;
    const marker = /\+(\d+)/.exec(lines.slice(0, 8).join(' '));
    const counted = marker ? Number(marker[1]) : 0;
    assert.ok(drawn > 0, `w=${w} draws no pets at all`);
    assert.equal(
      drawn + counted,
      7,
      `w=${w}: ${drawn} pets drawn and ${counted} reported, out of 7`,
    );
  }
});

test('pets keep their lanes rather than swapping places', () => {
  const u = makeUi({ width: 100 });
  const snap = snapshot();
  const order = (t: number): string[] => {
    const row = stripAnsi(frame(u, snap, state({ elapsed: t }), 30)[5] ?? '');
    return row.trim().split(/\s+/);
  };
  const first = order(0);
  for (const t of [500, 1500, 4000, 9000]) {
    assert.deepEqual(order(t), first, `the cast reordered itself at t=${t}`);
  }
});

test('the still frame needs no terminal and emits no escapes when plain', () => {
  const u = new Ui(caps({ level: 0, width: 80 }), resolveTheme('aurora'));
  const lines = stillFrame(u, snapshot(), NOW);
  const text = lines.join('\n');
  assert.equal(text, stripAnsi(text), 'no escape sequences');
  assert.match(text, /BLOCK/);
});

test('with no agents the paddock says so instead of rendering nothing', () => {
  const u = makeUi();
  const empty = snapshot({ agents: [], heldScopes: [], openConflicts: [] } as never);
  const text = stripAnsi(frame(u, empty, state({ selected: -1 }), 24).join('\n'));
  assert.match(text, /no agents yet/);
  assert.match(text, /nothing claimed/);
});

// ------------------------------------------------------------------ keyboard

test('arrow keys decode as arrows, not as their escape bytes', () => {
  // Left unhandled, an arrow key arrives as ESC, '[', 'A' -- and 'A' would be
  // read as a keystroke.
  assert.deepEqual(decodeKeys('\u001b[A').map((k) => k.name), ['up']);
  assert.deepEqual(decodeKeys('\u001b[B').map((k) => k.name), ['down']);
  assert.deepEqual(decodeKeys('\u001bOA').map((k) => k.name), ['up'], 'application cursor mode');
  assert.deepEqual(decodeKeys('\u001b[200~').map((k) => k.name), ['unknown'], 'consumed whole');
});

test('ordinary keys, ctrl-c and enter decode as themselves', () => {
  assert.deepEqual(
    decodeKeys('qa').map((k) => k.ch),
    ['q', 'a'],
  );
  assert.equal(decodeKeys('\u0003')[0]?.name, 'ctrl-c');
  assert.equal(decodeKeys('\r')[0]?.name, 'enter');
  assert.equal(decodeKeys(' ')[0]?.name, 'space');
  assert.equal(decodeKeys('\u001b')[0]?.name, 'escape');
});

// -------------------------------------------------------------------- screen

test('the screen clamps every row to the terminal width', () => {
  // One column too many wraps, every row below shifts up, and the diff then
  // disagrees with the screen for as long as the view is open.
  const s = new Screen({ inert: true, out: { rows: 5, columns: 20 } as NodeJS.WriteStream });
  s.render(['x'.repeat(40), 'short']);
  const got = s.lastFrame();
  assert.equal(got.length, 5, 'padded to the terminal height');
  for (const line of got) assert.ok(displayWidth(line) <= 20, line);
});

// ------------------------------------------------------------------ anim

test('bars and sweeps stay exactly the width asked for', () => {
  for (const w of [1, 4, 8, 20]) {
    for (const f of [-1, 0, 0.5, 1, 2]) {
      assert.equal(displayWidth(bar(f, w, caps())), w, `bar ${f}/${w}`);
    }
    for (const t of [0, 300, 1700, 99_999]) {
      assert.equal(displayWidth(sweep(w, t, caps())), w, `sweep ${t}/${w}`);
    }
  }
  assert.equal(bar(0.5, 0, caps()), '');
});

test('spinners fall back to ascii and never return undefined', () => {
  for (const style of ['braille', 'dots', 'bar', 'arc', 'pulse', 'bounce'] as const) {
    for (const t of [0, 55, 901, 12_345]) {
      const uni = spinner(style, t, caps());
      const asc = spinner(style, t, caps({ unicode: false }));
      assert.ok(uni.length > 0, `${style} unicode`);
      assert.equal(asc, stripAnsi(asc));
      for (const ch of asc) {
        assert.ok(ch.charCodeAt(0) < 128, `${style} ascii frame "${asc}" is not ascii`);
      }
    }
  }
  // A negative seed must not index past the start of the frame list.
  assert.ok(spinner('braille', 0, caps(), -3).length > 0);
});

// ------------------------------------------------------------------ truncate

test('truncation uses a mark the terminal can draw, and still fits', () => {
  // A hardcoded U+2026 is a replacement box on a console without Unicode,
  // and it lands on the longest cell -- the one most worth reading.
  assert.equal(truncate('claude-implementer', 10, 'end', '...'), 'claude-...');
  assert.equal(displayWidth(truncate('claude-implementer', 10, 'end', '...')), 10);
  assert.equal(truncate('packages/cli/src/commands.ts', 14, 'start', '...'), '...commands.ts');
  assert.equal(displayWidth(truncate('a'.repeat(30), 3, 'end', '...')), 3);
  assert.equal(truncate('abc', 2, 'end', '...'), '..', 'the mark itself is cut to fit');
});
