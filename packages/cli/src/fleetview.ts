/**
 * Drawing the fleet: the roster, one agent's transcript, the launcher and the
 * composer.
 *
 * Every function here is pure, and the reason is the same one that made
 * `frame()` pure in `watch.ts`: a layout bug in a live view is almost
 * impossible to find by looking at a live view. Frames flicker past, the
 * interesting one lasts 90ms, and the failure (a row one column too wide)
 * corrupts every row below it so the evidence destroys itself. Rendered from
 * plain data instead, the same bug is a string you can assert about.
 *
 * So the live objects never reach a renderer. `projectFleet` flattens the
 * sessions into `AgentCard`s — numbers, strings and already-sliced lines —
 * and the drawing functions see only those.
 */

import { formatDuration } from '@avise/core';

import { breathe, spinner, sweep } from './ui/anim.js';
import { Ui } from './ui/components.js';
import type { EditorView } from './ui/editor.js';
import { faceAt, moodColor, moodLabel, speciesFor, type Mood } from './ui/pets.js';
import { displayWidth, pad, wrap } from './ui/style.js';
import type { Rgb } from './ui/theme.js';
import type { TranscriptLine } from './agents/lines.js';
import type { Fleet } from './agents/fleet.js';
import type { SessionState } from './agents/session.js';
import { describeTrust, type Trust } from './agents/recipes.js';

/** One agent, flattened for drawing. */
export interface AgentCard {
  readonly handle: string;
  readonly name: string;
  readonly agentLabel: string;
  readonly state: SessionState;
  readonly trust: Trust;
  readonly model: string | null;
  readonly turns: number;
  readonly costUsd: number;
  readonly tools: number;
  readonly queued: number;
  readonly currentTool: string | null;
  readonly lastActivityAt: number;
  readonly startedAt: number;
  readonly ledgerAgentId: string | null;
  readonly error: string | null;
  readonly pid: number | null;
  /** A tail of the transcript, already sliced to what a pane could show. */
  readonly lines: readonly TranscriptLine[];
  readonly totalLines: number;
  readonly droppedLines: number;
}

export interface FleetSnapshot {
  readonly cards: readonly AgentCard[];
  readonly busy: number;
  /**
   * How many agent CLIs are installed here.
   *
   * Carried in the snapshot so the empty state can tell the two empty
   * cases apart. "Press n to launch one" is good advice when there is
   * something to launch and a dead end when there is not, and a dead end
   * offered confidently is worse than no advice at all.
   */
  readonly installed: number;
}

export function projectFleet(fleet: Fleet, tail = 400): FleetSnapshot {
  const cards = fleet.sessions().map<AgentCard>((s) => ({
    handle: s.handle,
    name: s.name,
    agentLabel: s.recipe.label,
    state: s.state,
    trust: s.trust,
    model: s.model,
    turns: s.stats.turns,
    costUsd: s.stats.costUsd,
    tools: s.stats.tools,
    queued: s.queued,
    currentTool: s.stats.currentTool,
    lastActivityAt: s.stats.lastActivityAt,
    startedAt: s.stats.startedAt,
    ledgerAgentId: s.ledgerAgentId,
    error: s.error,
    pid: s.pid,
    lines: s.transcript.tail(tail),
    totalLines: s.transcript.total,
    droppedLines: s.transcript.dropped,
  }));
  return { cards, busy: fleet.busyCount(), installed: fleet.installed };
}

/**
 * The mood a session's own process state implies.
 *
 * Separate from `deriveMood`, which reads the ledger, because these are
 * different kinds of knowledge and the process kind is stronger. The ledger
 * can only say "this agent last spoke eleven minutes ago"; the supervisor can
 * say "the process exited". Where they disagree the fact wins, and `null`
 * here means the process has nothing to add so the ledger should decide.
 */
export function processMood(state: SessionState, queued: number): Mood | null {
  switch (state) {
    case 'failed':
    case 'exited':
      return 'dead';
    case 'starting':
      return 'booting';
    case 'working':
      return 'working';
    case 'waiting':
      return 'waiting';
    case 'idle':
      // A queued prompt means work is about to begin, which is worth showing
      // as motion rather than as an idle pet next to a full inbox.
      return queued > 0 ? 'waiting' : null;
  }
}

const STATE_LABEL: Readonly<Record<SessionState, string>> = Object.freeze({
  idle: 'idle',
  starting: 'starting',
  working: 'working',
  waiting: 'waiting',
  exited: 'stopped',
  failed: 'failed',
});

function stateColor(u: Ui, state: SessionState): Rgb {
  switch (state) {
    case 'working':
      return u.theme.ok;
    case 'starting':
      return u.theme.active;
    case 'waiting':
      return u.theme.accent;
    case 'failed':
      return u.theme.danger;
    case 'exited':
      return u.theme.border;
    case 'idle':
      return u.theme.muted;
  }
}

/**
 * The trust marker.
 *
 * Drawn on every row of every frame, and `all` is drawn in the danger colour.
 * This is the one piece of the view that is there for safety rather than for
 * information: "which of these processes can run commands on my machine
 * without asking" must never require remembering what was typed ten minutes
 * ago, and it must never be the thing that scrolls off.
 */
export function trustMark(u: Ui, trust: Trust): string {
  switch (trust) {
    case 'read':
      return u.muted('read');
    case 'edits':
      return u.paint.fg('edit', u.theme.accent);
    case 'all':
      return u.paint.fg('ALL', u.theme.danger, { bold: true });
  }
}

/** What an agent is doing, in one line, with motion if it is live. */
function activityCell(u: Ui, card: AgentCard, elapsed: number, now: number): string {
  const seed = card.handle.charCodeAt(card.handle.length - 1);
  switch (card.state) {
    case 'starting': {
      // An indeterminate sweep, not a percentage. Nothing here knows how long
      // an agent takes to boot, and a progress bar that invents a fraction is
      // worse than one that admits it is only telling you the process is
      // alive -- which, during the twenty seconds before an agent's first
      // event, is exactly the question being asked.
      const waited = Math.round((now - card.lastActivityAt) / 1000);
      return `${u.paint.fg(sweep(10, elapsed, u.caps, seed), u.theme.active)} ${u.muted(`launching${waited > 2 ? ` ${waited}s` : ''}`)}`;
    }
    case 'working': {
      const spin = u.paint.fg(spinner('braille', elapsed, u.caps, seed), u.theme.ok);
      if (card.currentTool !== null) return `${spin} ${u.accent(card.currentTool)}`;
      return `${spin} ${u.muted('thinking')}`;
    }
    case 'waiting':
      return `${u.paint.fg(spinner('dots', elapsed, u.caps, seed), u.theme.accent)} ${u.muted(card.queued > 0 ? `${card.queued} queued` : 'waiting')}`;
    case 'failed':
      return u.danger(card.error ?? 'failed');
    case 'exited':
      return u.muted('stopped');
    case 'idle': {
      const bits: string[] = [];
      if (card.turns > 0) bits.push(`${card.turns} turn${card.turns === 1 ? '' : 's'}`);
      if (card.costUsd > 0) bits.push(`$${card.costUsd.toFixed(4)}`);
      if (card.queued > 0) bits.push(`${card.queued} queued`);
      return u.muted(bits.length > 0 ? bits.join(` ${u.g.bullet} `) : 'ready for a prompt');
    }
  }
}

export interface FleetViewState {
  readonly focus: number;
  readonly elapsed: number;
  readonly now: number;
  readonly showPets: boolean;
}

/**
 * The roster.
 *
 * Fixed-width left columns so the rows read as a table without the cost of
 * one, and the activity cell takes whatever is left -- it is the only column
 * whose content is unbounded, so it is the only one that should absorb the
 * slack.
 */
export function fleetBlock(u: Ui, fleet: FleetSnapshot, state: FleetViewState): string[] {
  if (fleet.cards.length === 0) return [];

  const out = [u.heading('fleet', fleet.cards.length)];
  const narrow = u.width < 72;
  const veryNarrow = u.width < 56;

  for (let i = 0; i < fleet.cards.length; i++) {
    const card = fleet.cards[i] as AgentCard;
    const focused = i === state.focus;
    const mood = processMood(card.state, card.queued) ?? 'idle';
    const color = moodColor(mood, u.theme);
    const seed = i * 7 + 1;

    // The focus marker is a glyph, not a background. An inverse-video row in
    // a diffed view repaints on every animation frame and flickers; a marker
    // in the gutter costs one cell and never moves.
    const cursor = focused ? u.paint.fg(u.g.arrow, u.theme.brand, { bold: true }) : ' ';
    const handle = focused ? u.bold(card.handle) : u.accent(card.handle);
    const face = state.showPets
      ? ` ${u.paint.fg(faceAt(speciesFor(card.name), mood, state.elapsed, seed), color)}`
      : '';

    const head = `  ${cursor} ${handle}${face}`;
    const parts: string[] = [head];
    if (!veryNarrow) parts.push(pad(u.cut(card.name, 16), 16));
    if (!narrow) parts.push(pad(trustMark(u, card.trust), 4));
    parts.push(pad(u.paint.fg(STATE_LABEL[card.state], stateColor(u, card.state)), 9));

    const left = parts.join(' ');
    const room = u.width - displayWidth(left) - 2;
    const activity = room > 6 ? ` ${activityCell(u, card, state.elapsed, state.now)}` : '';
    out.push(u.cut(`${left}${activity}`, u.width));

    // The unregistered warning gets its own row, and only when it is true for
    // long enough to matter. An agent that has been running for ten seconds
    // without registering is still booting; one that has been running for
    // thirty and has not is writing to this repository with no referee, which
    // is the single most important thing this view can tell anybody.
    if (
      card.ledgerAgentId === null &&
      card.state !== 'exited' &&
      state.now - card.startedAt > 30_000
    ) {
      out.push(
        u.cut(
          `      ${u.warn(u.g.warn)} ${u.muted('has not registered with avise: its writes are not being refereed')}`,
          u.width,
        ),
      );
    }
  }
  return out;
}

const KIND_MARK: Readonly<Record<TranscriptLine['kind'], string>> = Object.freeze({
  echo: '>',
  text: ' ',
  thinking: '.',
  tool: '*',
  result: '+',
  error: 'x',
  notice: '-',
  raw: ' ',
});

function paintLine(u: Ui, line: TranscriptLine): { mark: string; body: string; cont: string } {
  const g = u.caps.unicode;
  switch (line.kind) {
    case 'echo':
      return {
        mark: u.paint.fg(g ? '❯' : '>', u.theme.brand, { bold: true }),
        body: u.bold(line.text),
        cont: '  ',
      };
    case 'tool': {
      const name = line.label ?? 'tool';
      return {
        mark: u.paint.fg(g ? '▸' : KIND_MARK.tool, u.theme.accent),
        body: `${u.accent(name)}${line.text === '' ? '' : `  ${u.muted(line.text)}`}`,
        cont: '  ',
      };
    }
    case 'result':
      return { mark: u.ok(u.g.ok), body: u.ok(line.text), cont: '  ' };
    case 'error':
      return { mark: u.danger(u.g.error), body: u.danger(line.text), cont: '  ' };
    case 'thinking':
      return {
        mark: u.muted(g ? '·' : KIND_MARK.thinking),
        body: u.paint.attr(u.muted(line.text), { italic: true }),
        cont: '  ',
      };
    case 'notice':
      return { mark: u.muted(g ? '·' : KIND_MARK.notice), body: u.muted(line.text), cont: '  ' };
    default:
      return { mark: ' ', body: line.text, cont: '  ' };
  }
}

/**
 * One agent's transcript, wrapped and scrollable.
 *
 * Built from the newest line backwards. Rendering forwards and cutting the
 * overflow is the obvious way and it is wrong: wrapping means a block of
 * `limit` lines can occupy any number of rows, so a forward pass either
 * overflows the pane or stops short of the bottom -- and the bottom is where
 * the only line anybody is actually reading lives.
 */
export function transcriptRows(
  u: Ui,
  card: AgentCard,
  height: number,
  scroll: number,
): string[] {
  if (height <= 0) return [];
  const inner = Math.max(10, u.width - 6);
  const rows: string[] = [];

  const lines = card.lines;
  const end = Math.max(0, lines.length - Math.max(0, scroll));
  for (let i = end - 1; i >= 0 && rows.length < height; i--) {
    const line = lines[i] as TranscriptLine;
    const { mark, body, cont } = paintLine(u, line);
    const wrapped = wrap(body, inner);
    const block = wrapped.map((text, j) =>
      j === 0 ? `  ${mark} ${text}` : `  ${cont} ${text}`,
    );
    // Prepend whole blocks, so a wrapped paragraph is never shown headless.
    rows.unshift(...block);
  }
  // A block that overran the top is trimmed from its own first rows, which is
  // the correct end to lose: its continuation still reads.
  return rows.slice(Math.max(0, rows.length - height)).map((r) => u.cut(r, u.width));
}

/** The header of the single-agent pane: who, what, how much. */
export function agentPaneHeader(u: Ui, card: AgentCard, state: FleetViewState): string[] {
  const mood = processMood(card.state, card.queued) ?? 'idle';
  const face = u.paint.fg(
    faceAt(speciesFor(card.name), mood, state.elapsed, 3),
    moodColor(mood, u.theme),
  );
  const title = `${face}  ${u.bold(card.handle)} ${u.accent(card.name)}`;
  const bits = [
    card.agentLabel,
    ...(card.model !== null ? [card.model] : []),
    `trust ${card.trust}`,
    ...(card.pid !== null ? [`pid ${card.pid}`] : []),
    ...(card.ledgerAgentId !== null
      ? [`avise ${card.ledgerAgentId.slice(0, 8)}`]
      : ['not registered']),
  ];
  const stats = [
    `${card.turns} turn${card.turns === 1 ? '' : 's'}`,
    `${card.tools} tool call${card.tools === 1 ? '' : 's'}`,
    ...(card.costUsd > 0 ? [`$${card.costUsd.toFixed(4)}`] : []),
    `${card.totalLines} line${card.totalLines === 1 ? '' : 's'}`,
  ];

  const out = [u.cut(`  ${title}  ${u.muted(bits.join(` ${u.g.bullet} `))}`, u.width)];
  out.push(u.cut(`     ${u.muted(stats.join(` ${u.g.bullet} `))}`, u.width));
  out.push(u.border(u.g.h.repeat(u.width)));
  return out;
}

export interface LauncherState {
  readonly options: ReadonlyArray<{ readonly id: string; readonly label: string; readonly fidelity: string }>;
  readonly selected: number;
  readonly trust: Trust;
  readonly prompt: EditorView;
  readonly hint: string | null;
}

/**
 * The launcher.
 *
 * One panel, not a wizard. Which agent, what it may do, and the first thing
 * to say to it are three facts that fit on three rows, and a three-step flow
 * for three fields is how a feature people use twenty times a day becomes a
 * feature they avoid.
 */
export function launcherPanel(u: Ui, state: LauncherState): string[] {
  const body: string[] = [];

  if (state.options.length === 0) {
    body.push(u.warn('No agent CLI was found on PATH.'));
    body.push('');
    for (const l of wrap(state.hint ?? '', u.width - 8)) body.push(u.muted(l));
    return u.panel(body, { title: 'launch an agent', color: u.theme.warn });
  }

  body.push(u.muted('agent') + u.muted(`   ${u.caps.unicode ? '↑↓' : 'jk'} to change`));
  for (let i = 0; i < state.options.length; i++) {
    const o = state.options[i] as LauncherState['options'][number];
    const on = i === state.selected;
    const mark = on
      ? u.paint.fg(u.caps.unicode ? '◉' : '(*)', u.theme.brand, { bold: true })
      : u.muted(u.caps.unicode ? '○' : '( )');
    body.push(
      u.cut(`  ${mark} ${on ? u.bold(o.label) : o.label}   ${u.muted(o.fidelity)}`, u.width - 4),
    );
  }

  body.push('');
  body.push(u.muted('trust') + u.muted(`   ${u.caps.unicode ? '←→' : 'hl'} to change`));
  const cells = (['read', 'edits', 'all'] as const).map((t) => {
    if (t !== state.trust) return u.muted(t);
    const color = t === 'all' ? u.theme.danger : u.theme.brand;
    return u.paint.bg(` ${t} `, color, undefined, { bold: true });
  });
  body.push(`  ${cells.join('  ')}`);
  body.push(
    u.cut(
      `  ${state.trust === 'all' ? u.danger(u.g.warn) : u.muted(u.g.info)} ${u.muted(describeTrust(state.trust))}`,
      u.width - 4,
    ),
  );
  if (state.trust === 'all') {
    body.push(
      u.cut(
        `    ${u.muted('`avise init --strict` installs a pre-write hook, so avise still referees it.')}`,
        u.width - 4,
      ),
    );
  }

  body.push('');
  body.push(u.muted('first prompt'));
  body.push(`  ${fieldLine(u, state.prompt, u.width - 8)}`);
  body.push('');
  body.push(
    u.muted(`  Enter launches  ${u.g.bullet}  Esc cancels  ${u.g.bullet}  Tab moves between fields`),
  );

  return u.panel(body, { title: 'launch an agent', color: u.theme.brand });
}

/**
 * A text field with a drawn caret.
 *
 * The caret is a character this paints rather than the terminal's cursor,
 * which `Screen` keeps hidden. That means the field is a pure function of its
 * state -- and it also means the caret can never drift out of step with the
 * text, which is the usual way a hand-rolled TUI input goes wrong.
 */
export function fieldLine(u: Ui, view: EditorView, width: number): string {
  const w = Math.max(4, width);
  const text = view.text;
  const at = Math.max(0, Math.min(text.length, view.caret));
  const before = text.slice(0, at);
  const under = text.slice(at, at + 1);
  const after = text.slice(at + 1);

  const caret = u.paint.attr(under === '' ? ' ' : under, { inverse: true });
  const lead = view.scrolledLeft ? u.muted(u.g.ellipsis) : '';
  const trail = view.scrolledRight ? u.muted(u.g.ellipsis) : '';
  const line = `${lead}${before}${caret}${after}${trail}`;

  if (text === '' && !view.scrolledLeft) {
    return u.cut(`${caret}${u.muted('type a prompt')}`, w);
  }
  return u.cut(line, w);
}

export interface ComposeState {
  readonly handle: string;
  readonly name: string;
  readonly view: EditorView;
  readonly queued: number;
  readonly busy: boolean;
}

/**
 * The composer, pinned to the bottom two rows.
 *
 * It says who the prompt is going to on the same row as the field. Sending a
 * prompt to the wrong agent is both easy and expensive -- it is a real
 * instruction to a real process with real file access -- and a label two rows
 * away is a label nobody reads while typing.
 */
export function composerBar(u: Ui, state: ComposeState): string[] {
  const to = `${u.paint.fg(u.caps.unicode ? '❯' : '>', u.theme.brand, { bold: true })} ${u.bold(state.handle)} ${u.muted(state.name)}`;
  const note =
    state.busy && state.queued === 0
      ? u.muted('  (mid-turn: this will be queued)')
      : state.queued > 0
        ? u.muted(`  (${state.queued} already queued)`)
        : '';
  const head = `  ${to}${note}`;
  const room = u.width - displayWidth(head) - 3;
  if (room >= 12) {
    return [u.border(u.g.h.repeat(u.width)), u.cut(`${head}  ${fieldLine(u, state.view, room)}`, u.width)];
  }
  // Too narrow for one row: the label and the field get one each rather than
  // the label being dropped, because "which agent" must not be the thing that
  // disappears when the window is small.
  return [
    u.border(u.g.h.repeat(u.width)),
    u.cut(head, u.width),
    u.cut(`  ${fieldLine(u, state.view, u.width - 4)}`, u.width),
  ];
}

/**
 * The empty state.
 *
 * Shown when no agent has been launched, and written to be the thing that
 * teaches the feature. An empty pane with a keybinding in the footer is a
 * feature nobody finds.
 */
export function emptyFleet(u: Ui, elapsed: number, available: number): string[] {
  const pulse = breathe(elapsed, 2400);
  const glow: Rgb = {
    r: Math.round(u.theme.border.r + (u.theme.brand.r - u.theme.border.r) * pulse),
    g: Math.round(u.theme.border.g + (u.theme.brand.g - u.theme.border.g) * pulse),
    b: Math.round(u.theme.border.b + (u.theme.brand.b - u.theme.border.b) * pulse),
  };
  const out = [u.heading('fleet')];
  out.push(
    u.cut(
      `  ${u.paint.fg(u.caps.unicode ? '◌' : 'o', glow)} ${u.muted('No agent is running under avise.')}`,
      u.width,
    ),
  );
  if (available > 0) {
    out.push(
      u.cut(`    ${u.bold('n')}${u.muted(' launches one here, with a prompt and a trust level.')}`, u.width),
    );
  } else {
    out.push(u.cut(`    ${u.muted('No agent CLI on PATH. Install claude or codex.')}`, u.width));
  }
  return out;
}
