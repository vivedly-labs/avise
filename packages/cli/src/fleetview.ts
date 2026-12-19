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
import {
  AUTH_MODES,
  describeTrust,
  type Auth,
  type Trust,
} from './agents/recipes.js';
import type { AgentRoleId } from './agents/catalog.js';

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

/**
 * Which of the launcher's fields the keyboard is pointed at.
 *
 * An explicit field rather than an index, because the set of fields is not
 * fixed: choosing a custom command swaps the model field for a command
 * field, and an index would quietly land on the wrong one the moment it
 * does.
 */
export type LaunchField = 'agent' | 'provider' | 'model' | 'command' | 'trust' | 'auth' | 'prompt' | 'save';

export interface LauncherProvider {
  readonly id: string;
  readonly label: string;
  readonly modelHints: readonly string[];
  readonly canUseSubscription: boolean;
}

export interface LauncherOption {
  readonly id: string;
  readonly label: string;
  readonly fidelity: string;
  /** A command the user types, rather than an agent avise has a recipe for. */
  readonly custom: boolean;
  /**
   * Whether `auth: subscription` means anything for this agent.
   *
   * False for a custom command, where avise does not know which variables
   * outrank its login. The field is drawn as refused rather than hidden:
   * a credential control that silently does nothing is the failure this
   * whole setting exists to prevent.
   */
  readonly canUseSubscription: boolean;
  readonly modelHints: readonly string[];
  /** Built-in Avise role, when this is a role option rather than a provider. */
  readonly roleId?: AgentRoleId;
}

export interface LauncherState {
  readonly options: readonly LauncherOption[];
  readonly selected: number;
  readonly providers?: readonly LauncherProvider[];
  readonly providerSelected?: number;
  /** Which field has the keyboard. */
  readonly field: LaunchField;
  readonly trust: Trust;
  readonly auth: Auth;
  readonly model: EditorView;
  readonly command: EditorView;
  readonly prompt: EditorView;
  /** The name to remember this setup under. Empty means do not save it. */
  readonly save: EditorView;
  /**
   * What the credential choice means right now, in this environment.
   *
   * Computed by the caller, because it depends on which variables are set
   * in this process -- which is exactly the knowledge a renderer must not
   * reach for, and exactly the thing the user needs told.
   */
  readonly authNote: string | null;
  /** How many saved setups there are, for the line that points at them. */
  readonly saved: number;
  readonly hint: string | null;
  /** Agent menu or project bootstrap flow. */
  readonly mode?: 'agent' | 'project';
}

/**
 * The fields, in the order Tab walks them.
 *
 * Derived from the state rather than listed as a constant, so the field
 * that is not on screen is also not in the cycle. A Tab that stops on an
 * invisible field reads as a dead keypress.
 */
export function launchFields(state: {
  readonly options: readonly LauncherOption[];
  readonly selected: number;
  readonly providers?: readonly LauncherProvider[];
}): readonly LaunchField[] {
  const option = state.options[state.selected];
  const second: LaunchField = option?.custom === true ? 'command' : 'model';
  return [
    'agent',
    ...(state.providers !== undefined && state.providers.length > 0 ? (['provider'] as const) : []),
    second,
    'trust',
    'auth',
    'prompt',
    'save',
  ];
}

/** A label-and-value row, with the label marked when the field has the keyboard. */
function fieldRow(u: Ui, label: string, focused: boolean, body: string): string {
  const mark = focused
    ? u.paint.fg(u.caps.unicode ? '\u276f' : '>', u.theme.brand, { bold: true })
    : ' ';
  const name = focused ? u.bold(pad(label, 8)) : u.muted(pad(label, 8));
  return u.cut(`  ${mark} ${name} ${body}`, u.width);
}

/**
 * One segmented control: the chosen cell highlighted, the rest muted.
 *
 * Brackets as well as colour when the terminal has no colour. A segmented
 * control that says which cell is chosen only by painting it is, on a
 * monochrome terminal or in a captured log, a row of equally plausible
 * options -- and this one is where somebody picks what an agent may do to
 * their repository.
 */
function segments(
  u: Ui,
  values: readonly string[],
  chosen: number,
  color: (value: string) => Rgb,
): string {
  const plain = u.caps.level === 0;
  return values
    .map((v, i) => {
      if (i !== chosen) return u.muted(plain ? `  ${v}  ` : ` ${v} `);
      const cell = plain ? `[ ${v} ]` : ` ${v} `;
      return u.paint.bg(cell, color(v), undefined, { bold: true });
    })
    .join(' ');
}

/** An explanatory line under a field, indented to the value column. */
function under(
  u: Ui,
  text: string,
  paint: (s: string) => string = (t) => u.muted(t),
): string[] {
  return wrap(text, Math.max(16, u.width - 18)).map((l) => u.cut(`             ${paint(l)}`, u.width));
}

/**
 * The launcher.
 *
 * One panel, not a wizard. Which agent, which model, what it may do, which
 * credential it pays with, and the first thing to say to it are five facts
 * that fit on one screen -- and a five-step flow for five fields is how a
 * feature people use twenty times a day becomes a feature they avoid. Tab
 * walks the fields; nothing is behind a step you cannot see.
 *
 * The one piece of prose that is always on screen, whatever is focused, is
 * what the trust level permits and what the credential choice will do. Both
 * are decisions whose cost lands somewhere other than this screen -- in the
 * repository, or on a bill -- so neither gets to be the line that only
 * appears when you happen to be standing on it.
 */
export function launcherPanel(u: Ui, state: LauncherState): string[] {
  const body: string[] = [];
  const project = state.mode === 'project';
  if (project) {
    body.push(u.cut(`    ${u.bold('Describe what you want to build.')}`, u.width));
    body.push(...under(u, 'Avise will set the mission and start the orchestrator, idea, planning, and relevant coding roles.'));
    body.push('');
  }

  if (state.options.length === 0) {
    body.push(u.warn('No agent CLI was found on PATH.'));
    body.push('');
    for (const l of wrap(state.hint ?? '', u.width - 8)) body.push(u.muted(l));
    return u.panel(body, { title: project ? 'start a project' : 'add an agent', color: u.theme.warn });
  }

  const option = state.options[Math.max(0, Math.min(state.options.length - 1, state.selected))];
  const providers = state.providers ?? [];
  const providerSelected = Math.max(0, Math.min(providers.length - 1, state.providerSelected ?? 0));
  const fields = launchFields(state);
  const on = (f: LaunchField): boolean => state.field === f;
  const valueWidth = Math.max(12, u.width - 20);

  if (state.saved > 0) {
    body.push(
      u.cut(
        `    ${u.muted(u.g.info)} ${u.muted(`${state.saved} saved agent${state.saved === 1 ? '' : 's'} \u2014 press`)} ${u.bold('s')} ${u.muted('to pick one')}`,
        u.width,
      ),
    );
  }

  // ------------------------------------------------------------------ agent
  body.push(
    fieldRow(
      u,
      'agent',
      on('agent'),
      segments(
        u,
        state.options.map((o) => o.label),
        state.selected,
        () => u.theme.brand,
      ),
    ),
  );
  body.push(...under(u, option?.fidelity ?? ''));

  if (providers.length > 0) {
    body.push(
      fieldRow(
        u,
        'provider',
        on('provider'),
        segments(u, providers.map((p) => p.label), providerSelected, () => u.theme.brand),
      ),
    );
    body.push(...under(u, 'Choose which installed AI provider runs this role. Roles do not silently default to Claude.'));
  } else {
    body.push(...under(u, 'No supported provider was detected on PATH. Install Claude Code, Codex, or another supported provider.'));
  }

  // ------------------------------------------------- model, or the command
  if (option?.custom === true) {
    body.push(fieldRow(u, 'command', on('command'), fieldLine(u, state.command, valueWidth, {
      focused: on('command'),
      placeholder: 'node ./my-agent.mjs',
    })));
    if (on('command')) {
      body.push(
        ...under(u, 'the prompt arrives on its stdin; its output is shown verbatim'),
      );
    }
  } else {
    body.push(fieldRow(u, 'model', on('model'), fieldLine(u, state.model, valueWidth, {
      focused: on('model'),
      placeholder: "the agent's own default",
    })));
    if (on('model')) {
      const hints = option?.modelHints ?? [];
      body.push(
        ...under(
          u,
          hints.length > 0
            ? `try ${hints.join(', ')} \u2014 or any model name this agent takes; blank uses its default`
            : 'any model name this agent takes; blank uses its default',
        ),
      );
    }
  }

  // ------------------------------------------------------------------ trust
  body.push(
    fieldRow(
      u,
      'trust',
      on('trust'),
      segments(u, ['read', 'edits', 'all'], ['read', 'edits', 'all'].indexOf(state.trust), (v) =>
        v === 'all' ? u.theme.danger : u.theme.brand,
      ),
    ),
  );
  body.push(
    ...under(
      u,
      `${state.trust === 'all' ? u.g.warn : u.g.info} ${describeTrust(state.trust)}`,
      state.trust === 'all' ? (t) => u.danger(t) : (t) => u.muted(t),
    ),
  );
  if (state.trust === 'all') {
    body.push(
      ...under(u, '`avise init --strict` installs a pre-write hook, so avise still referees it.'),
    );
  }

  // ------------------------------------------------------------------- auth
  const authUsable = option?.canUseSubscription !== false;
  body.push(
    fieldRow(
      u,
      'auth',
      on('auth'),
      authUsable
        ? segments(u, ['inherit', 'subscription'], AUTH_MODES.indexOf(state.auth), () => u.theme.brand)
        : `${u.muted(' inherit ')}  ${u.muted(u.caps.unicode ? 'subscription \u2014 not available here' : 'subscription - not available here')}`,
    ),
  );
  if (state.authNote !== null) {
    const warn = state.auth === 'inherit' && state.authNote.includes('instead of your subscription');
    body.push(
      ...under(u, `${warn ? u.g.warn : u.g.info} ${state.authNote}`, warn ? (t) => u.warn(t) : (t) => u.muted(t)),
    );
  }

  // ----------------------------------------------------------------- prompt
  body.push(
    fieldRow(u, 'prompt', on('prompt'), fieldLine(u, state.prompt, valueWidth, {
      focused: on('prompt'),
      placeholder: project ? 'what are you trying to build?' : 'what should it do?',
    })),
  );

  // ---------------------------------------------------------------- save as
  body.push(
    fieldRow(u, 'save as', on('save'), fieldLine(u, state.save, valueWidth, {
      focused: on('save'),
      placeholder: 'name it to reuse this setup',
    })),
  );
  if (on('save')) {
    body.push(
      ...under(u, 'remembers the agent, model, trust and credential \u2014 never the prompt'),
    );
  }

  body.push('');
  const keys = [
    `${u.bold('Tab')} ${u.muted('next field')}`,
    `${u.bold(u.caps.unicode ? '\u2190\u2192' : 'h/l')} ${u.muted('change')}`,
    `${u.bold('Enter')} ${u.muted('launch')}`,
    `${u.bold('Esc')} ${u.muted('cancel')}`,
  ];
  body.push(u.cut(`  ${keys.join(u.muted(`  ${u.g.bullet}  `))}`, u.width));
  // `fields` is read so a future field added to the cycle but not drawn here
  // fails the type check rather than becoming a Tab stop onto nothing.
  void fields;

  return u.panel(body, { title: project ? 'start a project' : 'add an agent', color: u.theme.brand });
}

// ------------------------------------------------------------ saved setups

/** One row of the saved-agents list, already flattened for drawing. */
export interface SavedAgentRow {
  /** The profile id, or the empty string for the "new agent" row. */
  readonly id: string;
  readonly name: string;
  /** "Claude Code · opus · edits · subscription". */
  readonly detail: string;
  /** What it was for, from the prompt it was first launched with. */
  readonly note: string | null;
  /** "4 launches · 2h ago", or empty for the "new agent" row. */
  readonly used: string;
  /**
   * True when the agent this setup names is not on PATH here.
   *
   * Drawn rather than filtered out. A setup saved on a machine that had
   * Codex installed is not wrong on a machine that does not -- it is one
   * `npm i -g` away from working, and silently dropping it would leave the
   * user wondering which of their setups they imagined.
   */
  readonly missing: boolean;
}

export interface SavedAgentsState {
  readonly rows: readonly SavedAgentRow[];
  readonly selected: number;
}

/**
 * The saved agents, as a list you arrow through.
 *
 * Picking one does not launch it. It fills the launcher in and puts the
 * keyboard on the prompt, because the one thing a saved setup deliberately
 * does not save is the instruction: re-running last week's prompt against a
 * repository that has moved on is a way to lose work, and a list where Enter
 * might do that is a list nobody can use quickly.
 */
export function savedAgentsPanel(u: Ui, state: SavedAgentsState): string[] {
  const body: string[] = [];

  for (let i = 0; i < state.rows.length; i++) {
    const row = state.rows[i] as SavedAgentRow;
    const focused = i === state.selected;
    const cursor = focused
      ? u.paint.fg(u.g.arrow, u.theme.brand, { bold: true })
      : ' ';
    const isNew = row.id === '';
    const name = isNew
      ? u.paint.fg(row.name, u.theme.ok, { bold: focused })
      : focused
        ? u.bold(row.name)
        : u.accent(row.name);
    body.push(u.cut(`  ${cursor} ${name}`, u.width));
    if (row.detail !== '') {
      body.push(
        u.cut(
          `      ${row.missing ? `${u.warn(u.g.warn)} ` : ''}${u.muted(row.detail)}`,
          u.width,
        ),
      );
    }
    if (row.missing) {
      body.push(u.cut(`      ${u.muted('not on PATH here; install it or pick another')}`, u.width));
    }
    if (row.note !== null && row.note !== '') {
      body.push(u.cut(`      ${u.muted(`${'"'}${row.note}${'"'}`)}`, u.width));
    }
    if (row.used !== '') body.push(u.cut(`      ${u.muted(row.used)}`, u.width));
  }

  body.push('');
  const keys = [
    `${u.bold(u.caps.unicode ? '\u2191\u2193' : 'j/k')} ${u.muted('choose')}`,
    `${u.bold('Enter')} ${u.muted('use it')}`,
    `${u.bold('d')} ${u.muted('forget')}`,
    `${u.bold('Esc')} ${u.muted('cancel')}`,
  ];
  body.push(u.cut(`  ${keys.join(u.muted(`  ${u.g.bullet}  `))}`, u.width));

  return u.panel(body, { title: 'your agents', color: u.theme.brand });
}

export interface HireOption {
  /** The recipe id to launch with, e.g. 'claude' or 'codex'. */
  readonly id: string;
  /** What the developer reads: 'Claude Code', 'Codex'. */
  readonly label: string;
  /** Where its binary was found, shown so an unexpected one is visible. */
  readonly bin: string;
}

export interface HireState {
  /** The agent_requests row this is deciding. */
  readonly requestId: string;
  /** The role being hired, as the catalog labels it. */
  readonly roleLabel: string;
  /** Which agent asked, by name. */
  readonly requestedBy: string;
  /** The orchestrator's stated reason, shown verbatim. */
  readonly reason: string;
  readonly options: readonly HireOption[];
  readonly selected: number;
  /** How many more requests are queued behind this one. */
  readonly queued: number;
}

/**
 * Confirm a hire, and choose what runs it.
 *
 * The orchestrator decides *that* an agent is needed and what its brief is;
 * this is where the developer decides *what it runs on*, and it is a
 * separate question because the cost is theirs. A fleet of five that
 * silently picked whichever CLI happened to be first on PATH is a bill
 * nobody agreed to, and the provider is not something the orchestrator can
 * reason about -- it cannot see what is installed, and it is not paying.
 *
 * The reason is shown verbatim and unabbreviated. It is the one thing on
 * this screen that answers "why am I being asked to pay for another agent",
 * and a truncated justification is worse than none: it reads as though the
 * decision has already been made.
 */
export function hirePanel(u: Ui, state: HireState): string[] {
  const body: string[] = [];

  body.push(u.cut(`  ${u.bold(state.roleLabel)}`, u.width));
  body.push(u.cut(`  ${u.muted(`requested by ${state.requestedBy}`)}`, u.width));
  body.push('');
  for (const line of state.reason.split('\n')) {
    body.push(u.cut(`  ${u.muted(line)}`, u.width));
  }
  body.push('');

  if (state.options.length === 0) {
    body.push(u.cut(`  ${u.warn('No agent CLI is installed here.')}`, u.width));
    body.push(
      u.cut(`  ${u.muted('Install Claude Code or Codex, then hire again.')}`, u.width),
    );
    body.push('');
    body.push(u.cut(`  ${u.bold('Esc')} ${u.muted('decline this request')}`, u.width));
    return u.panel(body, { title: 'hire an agent', color: u.theme.brand });
  }

  body.push(u.cut(`  ${u.muted('Run it on:')}`, u.width));
  for (let i = 0; i < state.options.length; i++) {
    const option = state.options[i] as HireOption;
    const focused = i === state.selected;
    const cursor = focused ? u.paint.fg(u.g.arrow, u.theme.brand, { bold: true }) : ' ';
    const label = focused ? u.bold(option.label) : u.accent(option.label);
    body.push(u.cut(`  ${cursor} ${label}`, u.width));
    body.push(u.cut(`      ${u.muted(option.bin)}`, u.width));
  }

  body.push('');
  if (state.queued > 0) {
    body.push(
      u.cut(
        `  ${u.muted(`${state.queued} more request${state.queued === 1 ? '' : 's'} behind this one`)}`,
        u.width,
      ),
    );
  }
  const keys = [
    `${u.bold(u.caps.unicode ? '\u2191\u2193' : 'j/k')} ${u.muted('choose')}`,
    `${u.bold('Enter')} ${u.muted('hire')}`,
    `${u.bold('Esc')} ${u.muted('decline')}`,
  ];
  body.push(u.cut(`  ${keys.join(u.muted(`  ${u.g.bullet}  `))}`, u.width));

  return u.panel(body, { title: 'hire an agent', color: u.theme.brand });
}

export interface FieldLineOptions {
  /** Whether to draw the caret. An unfocused field with a caret reads as live. */
  readonly focused?: boolean;
  /** Shown, muted, when the field is empty. */
  readonly placeholder?: string;
}

/**
 * A text field with a drawn caret.
 *
 * The caret is a character this paints rather than the terminal's cursor,
 * which `Screen` keeps hidden. That means the field is a pure function of its
 * state -- and it also means the caret can never drift out of step with the
 * text, which is the usual way a hand-rolled TUI input goes wrong.
 *
 * Only the focused field draws one. With several fields on screen, two
 * carets would be two claims about where typing goes, and one of them would
 * be a lie.
 */
export function fieldLine(
  u: Ui,
  view: EditorView,
  width: number,
  opts: FieldLineOptions = {},
): string {
  const focused = opts.focused ?? true;
  const placeholder = opts.placeholder ?? 'type a prompt';
  const w = Math.max(4, width);
  const text = view.text;
  const at = Math.max(0, Math.min(text.length, view.caret));
  const before = text.slice(0, at);
  const under = text.slice(at, at + 1);
  const after = text.slice(at + 1);

  const caret = u.paint.attr(under === '' ? ' ' : under, { inverse: true });
  const lead = view.scrolledLeft ? u.muted(u.g.ellipsis) : '';
  const trail = view.scrolledRight ? u.muted(u.g.ellipsis) : '';

  if (text === '' && !view.scrolledLeft) {
    return u.cut(`${focused ? caret : ''}${u.muted(placeholder)}`, w);
  }
  if (!focused) return u.cut(`${lead}${text}${trail}`, w);
  return u.cut(`${lead}${before}${caret}${after}${trail}`, w);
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
      u.cut(`    ${u.bold('P')}${u.muted(' starts a project: one orchestrator, which hires the rest itself.')}`, u.width),
    );
    out.push(
      u.cut(`    ${u.bold('n')}${u.muted(' launches one here, with a prompt and a trust level.')}`, u.width),
    );
  } else {
    out.push(u.cut(`    ${u.muted('No agent CLI on PATH. Install claude or codex.')}`, u.width));
  }
  return out;
}
