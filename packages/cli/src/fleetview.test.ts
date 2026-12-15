/**
 * The fleet, rendered.
 *
 * Every test here is a frame read as text, because that is the only way these
 * bugs are findable. A row one column too wide wraps in a diffed full-screen
 * view, shifts every row below it, and then the diff disagrees with the
 * screen for as long as the view stays open — so the evidence destroys
 * itself and you are left with "the dashboard looks broken sometimes". The
 * same layout rendered into an array is an assertion.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  agentPaneHeader,
  composerBar,
  emptyFleet,
  fieldLine,
  fleetBlock,
  launcherPanel,
  launchFields,
  processMood,
  savedAgentsPanel,
  transcriptRows,
  trustMark,
  type AgentCard,
  type FleetSnapshot,
  type FleetViewState,
  type LauncherOption,
  type LauncherState,
} from './fleetview.js';
import { baseState, frame, type WatchSnapshot } from './watch.js';
import { Ui } from './ui/components.js';
import { LineEditor } from './ui/editor.js';
import { displayWidth, stripAnsi } from './ui/style.js';
import { resolveTheme } from './ui/theme.js';
import type { Capabilities } from './ui/capabilities.js';
import type { TranscriptLine } from './agents/lines.js';

const NOW = 1_700_000_000_000;

const CLAUDE_OPTION: LauncherOption = {
  id: 'claude',
  label: 'Claude Code',
  fidelity: 'full: tool calls, costs and turns',
  custom: false,
  canUseSubscription: true,
  modelHints: ['opus', 'sonnet', 'haiku'],
};

const CODEX_OPTION: LauncherOption = {
  id: 'codex',
  label: 'Codex',
  fidelity: 'good: shell commands and patches',
  custom: false,
  canUseSubscription: true,
  modelHints: [],
};

const CUSTOM_OPTION: LauncherOption = {
  id: '',
  label: 'a command of your own',
  fidelity: 'plain: output verbatim, one turn per run',
  custom: true,
  canUseSubscription: false,
  modelHints: [],
};

/** A launcher state with every field filled in, so a test overrides only what it means. */
function launcher(over: Partial<LauncherState> = {}): LauncherState {
  const blank = new LineEditor();
  return {
    options: [CLAUDE_OPTION, CODEX_OPTION, CUSTOM_OPTION],
    selected: 0,
    field: 'prompt',
    trust: 'edits',
    auth: 'inherit',
    model: blank.view(40),
    command: blank.view(40),
    prompt: blank.view(40),
    save: blank.view(40),
    authNote: null,
    saved: 0,
    hint: null,
    ...over,
  };
}

function caps(over: Partial<Capabilities> = {}): Capabilities {
  return { level: 3, unicode: true, interactive: true, width: 100, tty: true, ...over };
}

const ui = (over: Partial<Capabilities> = {}, theme = 'aurora'): Ui =>
  new Ui(caps(over), resolveTheme(theme));

function card(over: Partial<AgentCard> = {}): AgentCard {
  return {
    handle: 'a1',
    name: 'claude-3f2a',
    agentLabel: 'Claude Code',
    state: 'working',
    trust: 'edits',
    model: 'claude-opus-5',
    turns: 2,
    costUsd: 0.0412,
    tools: 18,
    queued: 0,
    currentTool: 'Edit',
    lastActivityAt: NOW - 2_000,
    startedAt: NOW - 90_000,
    ledgerAgentId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    error: null,
    pid: 4242,
    lines: [],
    totalLines: 0,
    droppedLines: 0,
    ...over,
  };
}

function lines(n: number): TranscriptLine[] {
  const kinds: Array<TranscriptLine['kind']> = [
    'echo',
    'text',
    'thinking',
    'tool',
    'result',
    'error',
    'notice',
    'raw',
  ];
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    at: NOW - (n - i) * 1000,
    kind: kinds[i % kinds.length] as TranscriptLine['kind'],
    text: `line ${i} ${'detail '.repeat((i % 7) + 1)}`,
    ...(i % kinds.length === 3 ? { label: 'Edit' } : {}),
  }));
}

const fleetOf = (...cards: AgentCard[]): FleetSnapshot => ({
  cards,
  busy: cards.filter((c) => c.state === 'working' || c.state === 'starting').length,
  installed: 1,
});

const viewState = (over: Partial<FleetViewState> = {}): FleetViewState => ({
  focus: 0,
  elapsed: 1234,
  now: NOW,
  showPets: true,
  ...over,
});

/** A minimal ledger snapshot: these tests are about the fleet, not the board. */
function snapshot(over: Record<string, unknown> = {}): WatchSnapshot {
  const status = {
    agents: [],
    openIntents: [],
    heldScopes: [],
    openConflicts: [],
    expiringSoon: [],
    mission: null,
    now: NOW,
    ...over,
  };
  return {
    status: status as unknown as WatchSnapshot['status'],
    events: [],
    lastDoneAt: new Map(),
  };
}

/** Every rendered line must fit, with the paint discounted. */
function assertFits(rows: readonly string[], width: number, label: string): void {
  rows.forEach((line, i) => {
    assert.ok(
      displayWidth(line) <= width,
      `${label}: row ${i} is ${displayWidth(line)} of ${width} columns: ${JSON.stringify(stripAnsi(line))}`,
    );
  });
}

// ------------------------------------------------------------------- the mood

test('process state outranks silence, and only where it knows better', () => {
  assert.equal(processMood('failed', 0), 'dead');
  assert.equal(processMood('exited', 0), 'dead');
  assert.equal(processMood('starting', 0), 'booting');
  assert.equal(processMood('working', 0), 'working');
  // An idle agent with nothing queued tells the ledger nothing it does not
  // already know, so the ledger decides. An idle agent with a full inbox is
  // about to work, and drawing it as asleep next to one would be wrong.
  assert.equal(processMood('idle', 0), null);
  assert.equal(processMood('idle', 3), 'waiting');
});

// ------------------------------------------------------------------ the roster

test('the roster fits every width it can be asked for', () => {
  const fleet = fleetOf(
    card(),
    card({ handle: 'a2', name: 'codex-9a1b-with-a-long-name', state: 'starting', trust: 'all' }),
    card({ handle: 'a3', name: 'claude-77cc', state: 'failed', error: 'exited 1' }),
  );
  for (const width of [40, 48, 56, 60, 72, 80, 100, 120, 200]) {
    for (const unicode of [true, false]) {
      for (const level of [0, 3] as const) {
        const u = ui({ width, unicode, level });
        assertFits(fleetBlock(u, fleet, viewState()), width, `w=${width} u=${unicode} c=${level}`);
      }
    }
  }
});

test('every agent gets a row, however narrow the terminal', () => {
  // A missing row reads as an agent that is not running, which is the one
  // thing this roster must never say by accident.
  const fleet = fleetOf(card(), card({ handle: 'a2' }), card({ handle: 'a3' }), card({ handle: 'a4' }));
  for (const width of [40, 56, 72, 120]) {
    const rows = fleetBlock(ui({ width }), fleet, viewState()).join('\n');
    for (const handle of ['a1', 'a2', 'a3', 'a4']) {
      assert.match(stripAnsi(rows), new RegExp(`\\b${handle}\\b`), `w=${width} lost ${handle}`);
    }
  }
});

test('the focused row is marked, and exactly one row is', () => {
  const fleet = fleetOf(card(), card({ handle: 'a2' }), card({ handle: 'a3' }));
  const marked = (focus: number): number =>
    fleetBlock(ui(), fleet, viewState({ focus }))
      .slice(1)
      .filter((l) => stripAnsi(l).trimStart().startsWith('→')).length;
  assert.equal(marked(1), 1);
  assert.equal(marked(-1), 0, 'nothing focused marks nothing');
});

test('the trust level is on every row, and "all" is the loud one', () => {
  // Drawn on every frame because "which of these can run commands on my
  // machine" must never require remembering what was typed ten minutes ago.
  const u = ui();
  assert.match(stripAnsi(trustMark(u, 'all')), /ALL/);
  assert.match(stripAnsi(trustMark(u, 'edits')), /edit/);
  assert.match(stripAnsi(trustMark(u, 'read')), /read/);
  assert.notEqual(trustMark(u, 'all'), stripAnsi(trustMark(u, 'all')), 'and it is painted');

  const rows = stripAnsi(fleetBlock(u, fleetOf(card({ trust: 'all' })), viewState()).join('\n'));
  assert.match(rows, /ALL/);
});

test('an agent that never registered is called out, but not immediately', () => {
  // Thirty seconds in, "launched but never checked in with the referee" is
  // the single most important thing this view can say: that agent is writing
  // to the repository with nobody refereeing it.
  const u = ui();
  const fresh = fleetBlock(
    u,
    fleetOf(card({ ledgerAgentId: null, startedAt: NOW - 5_000 })),
    viewState(),
  );
  assert.doesNotMatch(stripAnsi(fresh.join('\n')), /not being refereed/, 'still booting');

  const stale = fleetBlock(
    u,
    fleetOf(card({ ledgerAgentId: null, startedAt: NOW - 60_000 })),
    viewState(),
  );
  assert.match(stripAnsi(stale.join('\n')), /not being refereed/);

  const stopped = fleetBlock(
    u,
    fleetOf(card({ ledgerAgentId: null, startedAt: NOW - 60_000, state: 'exited' })),
    viewState(),
  );
  assert.doesNotMatch(
    stripAnsi(stopped.join('\n')),
    /not being refereed/,
    'a stopped agent is not writing to anything',
  );
});

test('a starting agent shows motion rather than a made-up percentage', () => {
  const u = ui();
  const at = (elapsed: number): string =>
    stripAnsi(fleetBlock(u, fleetOf(card({ state: 'starting' })), viewState({ elapsed })).join('|'));
  assert.notEqual(at(0), at(500), 'the loader moves');
  assert.match(at(0), /launching/);
});

test('an empty fleet teaches the key instead of showing a blank pane', () => {
  for (const width of [40, 60, 100]) {
    const rows = emptyFleet(ui({ width }), 1000, 1);
    assertFits(rows, width, `w=${width}`);
    assert.match(stripAnsi(rows.join(' ')), /No agent is running/);
    assert.match(stripAnsi(rows.join(' ')), /\bn\b/, 'and names the key that fixes it');
  }
  assert.match(
    stripAnsi(emptyFleet(ui(), 1000, 0).join(' ')),
    /PATH/,
    'with nothing installed it says so instead of offering a key that cannot work',
  );
});

// --------------------------------------------------------------- the transcript

test('the transcript fills its height exactly and never exceeds it', () => {
  const c = card({ lines: lines(200), totalLines: 200 });
  for (const width of [40, 56, 80, 120]) {
    for (const height of [1, 2, 5, 12, 30, 60]) {
      const rows = transcriptRows(ui({ width }), c, height, 0);
      assert.ok(rows.length <= height, `w=${width} h=${height}: ${rows.length} rows`);
      assertFits(rows, width, `w=${width} h=${height}`);
    }
  }
});

test('the newest line is at the bottom, which is the one being read', () => {
  const c = card({ lines: lines(50), totalLines: 50 });
  const rows = transcriptRows(ui(), c, 10, 0).map(stripAnsi);
  assert.match(rows[rows.length - 1] as string, /line 49/);
});

test('scrolling back moves the window and stops at the top', () => {
  const c = card({ lines: lines(50), totalLines: 50 });
  const bottom = transcriptRows(ui(), c, 6, 0).map(stripAnsi).join('|');
  const up = transcriptRows(ui(), c, 6, 20).map(stripAnsi).join('|');
  assert.notEqual(bottom, up);
  assert.doesNotThrow(() => transcriptRows(ui(), c, 6, 9999));
  assert.deepEqual(transcriptRows(ui(), c, 6, 9999), [], 'scrolled past the start shows nothing');
});

test('a wrapped line is never shown as a headless continuation', () => {
  // Rendering forwards and cutting the overflow is the obvious approach and
  // it is wrong: wrapping means a block occupies any number of rows, so a
  // forward pass either overflows or stops short of the bottom.
  const long = 'word '.repeat(200).trim();
  const c = card({
    lines: [{ seq: 1, at: NOW, kind: 'text', text: long }],
    totalLines: 1,
  });
  const rows = transcriptRows(ui({ width: 40 }), c, 4, 0);
  assert.equal(rows.length, 4);
  assertFits(rows, 40, 'wrapped');
});

test('an empty transcript renders nothing rather than a blank row', () => {
  assert.deepEqual(transcriptRows(ui(), card({ lines: [] }), 10, 0), []);
  assert.deepEqual(transcriptRows(ui(), card({ lines: lines(5) }), 0, 0), []);
});

test('each line kind is marked, and the marks survive an ascii terminal', () => {
  const c = card({ lines: lines(16), totalLines: 16 });
  for (const unicode of [true, false]) {
    const rows = transcriptRows(ui({ unicode }), c, 20, 0);
    for (const row of rows) {
      assert.doesNotMatch(stripAnsi(row), /�/, 'no replacement characters');
    }
    assertFits(rows, 100, `unicode=${unicode}`);
  }
});

// ------------------------------------------------------------------- the panels

test('the agent pane header fits, and never drops who it is about', () => {
  for (const width of [40, 56, 80, 120]) {
    const rows = agentPaneHeader(ui({ width }), card(), viewState());
    assertFits(rows, width, `w=${width}`);
    assert.match(stripAnsi(rows.join(' ')), /a1/, `w=${width} lost the handle`);
  }
});

test('the header says plainly when an agent has not registered', () => {
  assert.match(
    stripAnsi(agentPaneHeader(ui(), card({ ledgerAgentId: null }), viewState()).join(' ')),
    /not registered/,
  );
});

test('the composer names its target on the same row as the field', () => {
  // Sending a prompt to the wrong agent is easy and expensive: it is a real
  // instruction to a real process with file access. A label two rows away is
  // a label nobody reads while typing.
  const editor = new LineEditor();
  editor.set('refactor the payment client');
  for (const width of [40, 56, 80, 120]) {
    const u = ui({ width });
    const rows = composerBar(u, {
      handle: 'a2',
      name: 'codex-9a1b',
      view: editor.view(Math.max(12, width - 28)),
      queued: 0,
      busy: false,
    });
    assertFits(rows, width, `w=${width}`);
    assert.match(stripAnsi(rows.join(' ')), /a2/, `w=${width} dropped the target`);
  }
});

test('the composer says when a prompt will be queued rather than sent', () => {
  const editor = new LineEditor();
  const bar = (over: { queued: number; busy: boolean }): string =>
    stripAnsi(
      composerBar(ui(), {
        handle: 'a1',
        name: 'n',
        view: editor.view(40),
        ...over,
      }).join(' '),
    );
  assert.match(bar({ queued: 0, busy: true }), /queued/);
  assert.match(bar({ queued: 2, busy: true }), /2 already queued/);
  assert.doesNotMatch(bar({ queued: 0, busy: false }), /queued/);
});

test('the launcher fits every width, with and without colour', () => {
  const editor = new LineEditor();
  editor.set('add retry handling to the payment client');
  for (const width of [40, 56, 72, 100, 140]) {
    for (const trust of ['read', 'edits', 'all'] as const) {
      for (const level of [0, 3] as const) {
        const u = ui({ width, level });
        for (const field of ['agent', 'model', 'trust', 'auth', 'prompt', 'save'] as const) {
          const rows = launcherPanel(
            u,
            launcher({
              selected: 1,
              field,
              trust,
              auth: 'subscription',
              prompt: editor.view(Math.max(12, width - 20)),
              authNote:
                'ANTHROPIC_API_KEY is set, so Claude Code will use it instead of your ' +
                'subscription login — and will bill it.',
              saved: 3,
            }),
          );
          assertFits(rows, width, `w=${width} trust=${trust} c=${level} f=${field}`);
        }

        // And the custom-command shape, which swaps one field for another.
        assertFits(
          launcherPanel(u, launcher({ selected: 2, field: 'command', trust })),
          width,
          `custom w=${width} trust=${trust} c=${level}`,
        );
      }
    }
  }
});

test('the launcher explains what the chosen trust level allows', () => {
  const editor = new LineEditor();
  const panel = (trust: 'read' | 'edits' | 'all'): string =>
    stripAnsi(
      launcherPanel(ui(), launcher({ trust, prompt: editor.view(60) })).join(' '),
    );
  assert.match(panel('read'), /refuses to write/);
  assert.match(panel('all'), /shell commands/);
  // And it points at the thing that makes `all` defensible.
  assert.match(panel('all'), /--strict/);
  assert.doesNotMatch(panel('edits'), /--strict/);
});

test('the launcher names the model, the credential and where the setups are', () => {
  const panel = (over = {}) => stripAnsi(launcherPanel(ui(), launcher(over)).join('\n'));

  // Every field is on one screen rather than behind a step.
  const all = panel();
  for (const label of ['agent', 'model', 'trust', 'auth', 'prompt', 'save as']) {
    assert.match(all, new RegExp(label), `${label} is on the panel`);
  }

  // The model hints belong to the selected agent, and only show when you
  // are standing on the field -- a form this tall cannot afford prose for
  // rows nobody is editing.
  assert.match(panel({ field: 'model' }), /opus, sonnet, haiku/);
  assert.doesNotMatch(panel({ field: 'prompt' }), /opus, sonnet, haiku/);
  // Codex publishes no stable aliases, so the hint says so rather than guessing.
  assert.doesNotMatch(panel({ field: 'model', selected: 1 }), /opus/);
  assert.match(panel({ field: 'model', selected: 1 }), /any model name/);

  // The saved list is advertised only when there is one.
  assert.match(panel({ saved: 3 }), /3 saved agents/);
  assert.match(panel({ saved: 1 }), /1 saved agent\b/);
  assert.doesNotMatch(panel({ saved: 0 }), /saved agent/);
});

test('the credential note is always on screen, and warns rather than reassures', () => {
  const panel = (over = {}) => stripAnsi(launcherPanel(ui(), launcher(over)).join('\n'));

  const warning =
    'ANTHROPIC_API_KEY is set, so Claude Code will use it instead of your subscription ' +
    'login — and will bill it.';
  assert.match(panel({ auth: 'inherit', authNote: warning }), /will bill it/);
  assert.match(
    panel({ auth: 'subscription', authNote: 'ignores ANTHROPIC_API_KEY for this run' }),
    /ignores ANTHROPIC_API_KEY/,
  );

  // A custom command cannot be told to use a subscription, and the field
  // says so instead of offering a control that would do nothing.
  const custom = panel({ selected: 2, field: 'auth' });
  assert.match(custom, /not available here/);
});

test('choosing a custom command swaps the model field for a command field', () => {
  // The field labels, not the whole panel: one of the agent options is
  // itself called "a command of your own". A label is the only text
  // followed by the padding of the value column.
  const hasField = (selected: number, label: string): boolean =>
    launcherPanel(ui(), launcher({ selected })).some((r) =>
      new RegExp(`(?:^|\\s)${label}\\s{2,}`).test(stripAnsi(r)),
    );

  assert.ok(hasField(0, 'model'), 'a known agent has a model field');
  assert.ok(!hasField(0, 'command'), 'and no command field');
  assert.ok(hasField(2, 'command'), 'a custom command has a command field');
  assert.ok(!hasField(2, 'model'), 'and no model field');

  // And the Tab cycle follows, so no key lands on a field that is not drawn.
  const options = [CLAUDE_OPTION, CODEX_OPTION, CUSTOM_OPTION];
  assert.deepEqual(launchFields({ options, selected: 0 }), [
    'agent',
    'model',
    'trust',
    'auth',
    'prompt',
    'save',
  ]);
  assert.deepEqual(launchFields({ options, selected: 2 })[1], 'command');
});

test('only the focused field draws a caret', () => {
  const typed = new LineEditor();
  typed.set('opus');
  const rows = launcherPanel(ui(), launcher({ field: 'prompt', model: typed.view(40) }));
  const modelRow = rows.find((r) => stripAnsi(r).includes('model')) as string;
  assert.ok(modelRow !== undefined);
  assert.match(stripAnsi(modelRow), /opus/);
  assert.ok(!modelRow.includes('\u001b[7m'), 'an unfocused field has no caret');

  const focused = launcherPanel(ui(), launcher({ field: 'model', model: typed.view(40) }));
  const focusedRow = focused.find((r) => stripAnsi(r).includes('model')) as string;
  assert.ok(focusedRow.includes('\u001b[7m'), 'the focused field has one');
});

test('the saved agents list fits, and flags a setup whose agent is gone', () => {
  const rows = [
    {
      id: 'backend-1',
      name: 'backend refactorer',
      detail: 'Claude Code · opus · edits · subscription',
      note: 'add retry handling to the payment client',
      used: '4 launches · last used 2h ago',
      missing: false,
    },
    {
      id: 'docs-1',
      name: 'docs writer',
      detail: 'Codex · default model · read · inherit',
      note: null,
      used: '1 launch · last used 3d ago',
      missing: true,
    },
    { id: '', name: '+ a new agent…', detail: '', note: null, used: '', missing: false },
  ];

  for (const width of [40, 56, 72, 100, 140]) {
    for (const level of [0, 3] as const) {
      for (let selected = 0; selected < rows.length; selected++) {
        const panel = savedAgentsPanel(ui({ width, level }), { rows, selected });
        assertFits(panel, width, `w=${width} c=${level} sel=${selected}`);
      }
    }
  }

  const text = stripAnsi(savedAgentsPanel(ui(), { rows, selected: 0 }).join('\n'));
  assert.match(text, /backend refactorer/);
  assert.match(text, /opus/);
  // The setup it was built for, so a list of four reads as four jobs.
  assert.match(text, /add retry handling/);
  // Not on PATH here, and said so rather than quietly dropped.
  assert.match(text, /not on PATH here/);
  // And a way out that is not "remember the other key".
  assert.match(text, /a new agent/);
});

test('the launcher with nothing installed says so instead of offering a dead field', () => {
  const rows = launcherPanel(
    ui({ width: 60 }),
    launcher({
      options: [],
      hint: 'No agent CLI was found on PATH. Install claude or codex, or use --cmd.',
    }),
  );
  assertFits(rows, 60, 'empty launcher');
  assert.match(stripAnsi(rows.join(' ')), /No agent CLI/);
});

test('the caret is always drawn, including on an empty field', () => {
  const editor = new LineEditor();
  const empty = fieldLine(ui(), editor.view(30), 30);
  assert.ok(empty.includes('\u001b[7m') || stripAnsi(empty).length > 0, 'something is drawn');
  assert.match(stripAnsi(empty), /type a prompt/);

  editor.set('abc');
  const filled = stripAnsi(fieldLine(ui(), editor.view(30), 30));
  assert.match(filled, /abc/);
  for (const width of [1, 2, 4, 8]) {
    assert.doesNotThrow(() => fieldLine(ui(), editor.view(width), width), `w=${width}`);
  }
});

// ------------------------------------------------------- the frame, end to end

test('the whole frame fits and is exactly as tall as asked, in every mode', () => {
  const fleet = fleetOf(
    card(),
    card({ handle: 'a2', state: 'starting', trust: 'all', ledgerAgentId: null }),
    card({ handle: 'a3', state: 'failed', error: 'exited 1', lines: lines(40), totalLines: 40 }),
  );
  const editor = new LineEditor();
  editor.set('a prompt being typed right now');

  const modes = [
    baseState(NOW),
    baseState(NOW, { pane: 'agent', focus: 0 }),
    baseState(NOW, { pane: 'agent', focus: 2, scroll: 5 }),
    baseState(NOW, {
      compose: { handle: 'a1', name: 'claude-3f2a', view: editor.view(40), queued: 1, busy: true },
    }),
    baseState(NOW, {
      pane: 'agent',
      focus: 0,
      compose: { handle: 'a1', name: 'claude-3f2a', view: editor.view(40), queued: 0, busy: false },
    }),
    baseState(NOW, {
      launcher: launcher({
        trust: 'all',
        auth: 'subscription',
        field: 'auth',
        prompt: editor.view(40),
        authNote: 'ignores ANTHROPIC_API_KEY for this run; run `claude /login`',
        saved: 2,
      }),
    }),
    baseState(NOW, {
      savedAgents: {
        rows: [
          {
            id: 'backend-1',
            name: 'backend refactorer',
            detail: 'Claude Code · opus · edits · subscription',
            note: 'add retry handling to the payment client',
            used: '4 launches · last used 2h ago',
            missing: false,
          },
          {
            id: 'docs-1',
            name: 'docs',
            detail: 'Codex · default model · read · inherit',
            note: null,
            used: '1 launch · last used 3d ago',
            missing: true,
          },
          { id: '', name: '+ a new agent…', detail: '', note: null, used: '', missing: false },
        ],
        selected: 1,
      },
    }),
    baseState(NOW, { confirmQuit: true }),
    baseState(NOW, { showHelp: true }),
    baseState(NOW, { showPets: false }),
  ];

  for (const [i, state] of modes.entries()) {
    for (const width of [40, 56, 80, 120]) {
      for (const height of [8, 10, 14, 24, 40, 60]) {
        const u = ui({ width });
        const rows = frame(u, snapshot(), state, height, fleet);
        assert.equal(rows.length, height, `mode ${i} w=${width} h=${height}: ${rows.length} rows`);
        assertFits(rows, width, `mode ${i} w=${width} h=${height}`);
      }
    }
  }
});

test('a focus index past the end of the roster falls back to the board', () => {
  // The session was closed while its pane was open. An empty pane would look
  // like an agent that had gone silent.
  const rows = frame(ui(), snapshot(), baseState(NOW, { pane: 'agent', focus: 7 }), 24, fleetOf(card()));
  assert.equal(rows.length, 24);
  assert.match(stripAnsi(rows.join('\n')), /FLEET/i, 'the board is drawn instead');
});

test('the agent pane keeps the global header, so a block elsewhere still shows', () => {
  // Reading one transcript is exactly when a conflict elsewhere is easiest to
  // miss. The header is not a row the pane is allowed to spend.
  const conflicted = snapshot({
    openConflicts: [
      {
        id: 'c1',
        normKey: 'file:src/a.ts',
        verdict: 'block',
        rule: 'mutation-vs-destructive',
        reason: 'a rewrite would discard an in-flight edit',
        incomingAgentId: 'x',
        incomingIntentId: null,
        incomingRaw: 'file:src/a.ts=REPLACE',
        incomingOperation: 'REPLACE',
        holderAgentId: 'y',
        holderIntentId: null,
        holderRaw: 'file:src/a.ts=MODIFY',
        holderOperation: 'MODIFY',
        detectedAt: NOW - 1000,
        resolvedAt: null,
        resolution: null,
        resolvedBy: null,
      },
    ],
  });
  const rows = frame(
    ui(),
    conflicted,
    baseState(NOW, { pane: 'agent', focus: 0 }),
    24,
    fleetOf(card({ lines: lines(10), totalLines: 10 })),
  );
  const text = stripAnsi(rows.join('\n'));
  assert.match(text, /1 block|blocked|BLOCK/i, 'the conflict is visible from the transcript');
});

test('the board frame puts the fleet above what the ledger knows', () => {
  // The fleet rows are the only ones whose state can change because of
  // something the reader does in the next second.
  const rows = stripAnsi(
    frame(ui(), snapshot(), baseState(NOW), 40, fleetOf(card())).join('\n'),
  );
  const fleetAt = rows.search(/FLEET/i);
  const heldAt = rows.search(/HELD SCOPES/i);
  assert.ok(fleetAt >= 0, 'the fleet is drawn');
  assert.ok(heldAt < 0 || fleetAt < heldAt, 'and it comes first');
});

test('a frame with no fleet at all is the old frame, unbroken', () => {
  for (const height of [8, 14, 24, 40]) {
    const rows = frame(ui(), snapshot(), baseState(NOW), height);
    assert.equal(rows.length, height);
    assertFits(rows, 100, `h=${height}`);
  }
});
