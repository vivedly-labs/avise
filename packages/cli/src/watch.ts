/**
 * `avise watch`: the ledger as a live screen.
 *
 * `avise status` answers "what is true right now" and exits. That is the
 * right shape for a script and the wrong shape for a human supervising
 * several agents, who needs to notice a block within seconds of it happening
 * rather than whenever they next think to re-run a command. Polling a
 * command by hand is also how people end up watching the wrong thing: the
 * interesting moment is short, and `status` only shows you the moment you
 * asked.
 *
 * The rendering is split in two on purpose:
 *
 *  - `frame()` is pure. Facts and a clock in, lines out. It is the whole
 *    layout, and it is testable without a terminal, a timer or a database.
 *  - `runWatch()` owns the clock, the keyboard and the ledger. It is the only
 *    part that cannot be tested by calling it, and it is deliberately thin.
 *
 * Two clocks, not one: data is re-read a few times a second, animation
 * advances every frame. Re-reading SQLite at 20fps would be wasteful and
 * animating at the data rate would stutter.
 */

import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { formatDuration, missionFreshness } from '@avise/core';
import type { Ledger, LedgerStatus, EventRow } from '@avise/ledger';

import { bar, breathe, ellipsis, spinner, sweep } from './ui/anim.js';
import {
  deriveMood,
  driftAt,
  faceAt,
  hashId,
  moodColor,
  moodLabel,
  speciesFor,
  speech,
  type Mood,
} from './ui/pets.js';
import { Screen, canRunLive, type Key } from './ui/screen.js';
import { displayWidth, pad, wrap } from './ui/style.js';
import { resolveTheme, themeNames, type Theme } from './ui/theme.js';
import { Ui } from './ui/components.js';
import { stdoutCapabilities } from './ui/capabilities.js';
import { LineEditor } from './ui/editor.js';
import { Fleet, MAX_SESSIONS, describeAvailable } from './agents/fleet.js';
import type { AgentRequestRow } from '@avise/ledger';
import type { TranscriptLine } from './agents/lines.js';
import {
  BUILT_IN_AGENT_ROLES,
  builtInAgentRole,
  projectRoles,
  type AgentRoleId,
  type BuiltInAgentRole,
} from './agents/catalog.js';
import {
  EMPTY_LOGS,
  EVENT_FACE,
  logsPanel,
  maxLogScroll,
  nextTab,
  LOG_TABS,
  type LogsData,
  type LogsState,
  type LogTabId,
} from './logsview.js';
import {
  autosavePath,
  captureScene,
  defaultScenePath,
  describeScene,
  loadScene,
  saveScene,
  SCENE_EXT,
  type Scene,
} from './scene.js';
import {
  customRecipe,
  findOnPath,
  splitCommand,
  authWarning,
  describeAuth,
  overridingAuthVars,
  recipeById,
  AUTH_MODES,
  TRUST_LEVELS,
  type Auth,
  type Recipe,
  type Trust,
} from './agents/recipes.js';
import {
  describeProfile,
  findProfile,
  forgetProfile,
  loadProfiles,
  noteFromPrompt,
  profilesPath,
  rememberProfile,
  saveProfiles,
  touchProfile,
  type AgentProfile,
} from './agents/profiles.js';
import {
  agentPaneHeader,
  composerBar,
  emptyFleet,
  fleetBlock,
  launcherPanel,
  launchFields,
  processMood,
  projectFleet,
  hirePanel,
  savedAgentsPanel,
  transcriptRows,
  type AgentCard,
  type ComposeState,
  type FleetSnapshot,
  type FleetViewState,
  type LaunchField,
  type LauncherProvider,
  type LauncherOption,
  type LauncherState,
  type HireOption,
  type HireState,
  type SavedAgentsState,
} from './fleetview.js';

/** Everything the view draws, gathered in one read so the frame is coherent. */
export interface WatchSnapshot {
  readonly status: LedgerStatus;
  readonly events: readonly EventRow[];
  /** Per-agent timestamp of the last `intent.done`, for the "done" mood. */
  readonly lastDoneAt: ReadonlyMap<string, number>;
  /**
   * The rows behind the logs panel: messages, hires, boundaries.
   *
   * Optional, and absent means empty rather than missing: a still frame, a
   * test fixture and an older caller all built a snapshot before this
   * existed, and none of them is wrong to leave it out. The panel is the
   * only thing that reads it.
   */
  readonly logs?: LogsData;
}

export interface WatchViewState {
  /** Human-readable project identity shown in the top bar. */
  readonly projectName?: string;
  /** Index into the open-conflict list, or -1 for nothing selected. */
  readonly selected: number;
  readonly showPets: boolean;
  readonly showHelp: boolean;
  readonly showMission: boolean;
  /** A transient line shown in the footer after an action. */
  readonly flash: string | null;
  readonly flashLevel: 'ok' | 'warn' | 'error';
  /** Monotonic ms since the view opened. Drives every animation. */
  readonly elapsed: number;
  /** Wall-clock now, for durations. */
  readonly now: number;

  // ------------------------------------------------------------ the fleet

  /** Index into the fleet roster, or -1 when nothing is focused. */
  readonly focus: number;
  /**
   * Which view is on screen.
   *
   * `board` is the dashboard; `agent` is one session's transcript at full
   * height. They are modes rather than split panes because a transcript in
   * a forty-row terminal needs the rows, and a half-height transcript that
   * shows four lines of a tool call is worse than a mode switch.
   */
  readonly pane: 'board' | 'agent';
  /** Rows scrolled back from the newest line, in the agent pane. */
  readonly scroll: number;
  /** The composer, when a prompt is being typed. Overlays either pane. */
  readonly compose: ComposeState | null;
  /** The launcher, when an agent is being started. */
  readonly launcher: LauncherState | null;
  /**
   * The saved-agents list, when one is being picked.
   *
   * Separate from `launcher` rather than a mode inside it, because they
   * answer different questions -- "which of the setups I already built" and
   * "what are this one's settings" -- and a single overlay that means both
   * would have to guess which keys belong to which.
   */
  readonly savedAgents: SavedAgentsState | null;
  /**
   * The hire confirmation, when the fleet has asked for an agent.
   *
   * Opened by `pumpAgentRequests` rather than by a keystroke, which makes it
   * the only overlay here the user did not ask for. That is deliberate: the
   * request costs money and the developer is the one paying, so it
   * interrupts rather than queues quietly behind whatever they are reading.
   */
  readonly hire: HireState | null;
  /**
   * The logs panel, when it is open, and which of its tabs.
   *
   * It holds its own scroll rather than reusing `scroll`: switching to the
   * logs and back should not move the transcript a reader was in the middle
   * of, and one shared number cannot remember two places.
   */
  readonly logs: LogsState | null;
  /**
   * True once `q` has been pressed with agents still running.
   *
   * A second press confirms. Quitting takes live processes down with it,
   * and losing three agents mid-task to a stray keystroke is not a mistake
   * anybody should be able to make in one keypress.
   */
  readonly confirmQuit: boolean;
}

const EMPTY_FLEET: FleetSnapshot = Object.freeze({ cards: [], busy: 0, installed: 0 });

/**
 * This build's version, for the scene header.
 *
 * Read rather than hard-coded, for the reason bin.ts gives at length, but
 * unlike bin.ts a failure here is not fatal: a scene whose header says
 * 'unknown' is still a scene, and refusing to save someone's evening over a
 * missing manifest field would be an absurd trade.
 */
function readAviseVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const v = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof v === 'string' && v.trim() !== '' ? v : 'unknown';
  } catch {
    return 'unknown';
  }
}

const AVISE_VERSION = readAviseVersion();

/**
 * A fresh view state.
 *
 * Exported so `stillFrame`, `runWatch` and the tests all start from one
 * definition. Three copies of a twelve-field literal is three places for a
 * new field to be forgotten, and a forgotten field in a frame is an
 * exception at render time rather than a type error at build time.
 */
export function baseState(now: number, patch: Partial<WatchViewState> = {}): WatchViewState {
  return {
    selected: -1,
    showPets: true,
    showHelp: false,
    showMission: false,
    flash: null,
    flashLevel: 'ok',
    elapsed: 0,
    now,
    focus: -1,
    pane: 'board',
    scroll: 0,
    compose: null,
    hire: null,
    launcher: null,
    savedAgents: null,
    logs: null,
    confirmQuit: false,
    ...patch,
  };
}

/** The slice of the state the fleet renderers need. */
function fleetState(state: WatchViewState): FleetViewState {
  return {
    focus: state.focus,
    elapsed: state.elapsed,
    now: state.now,
    showPets: state.showPets,
  };
}

const pad1 = (lines: readonly string[]): string[] => ['', ...lines];

/**
 * Exactly `height` rows, with `bottom` pinned to the last of them.
 *
 * Two guarantees, and the view is wrong without either:
 *
 *  - **Exactly** that many rows. `Screen.render` pads and clamps, so a short
 *    frame is merely untidy -- but a frame taller than the terminal has its
 *    last rows silently dropped, and the last rows are the footer. On a
 *    40x8 terminal the chrome alone came to nine rows, so the one line that
 *    teaches every key was off the bottom of the screen on exactly the
 *    terminals where a reader most needs it.
 *  - **The bottom is the bottom.** The blanks go in the middle, not at the
 *    end: a footer floating in the middle of a tall terminal reads as
 *    content, and the content above it reads as the footer.
 *
 * The middle is what gives way, from the end, because it is ordered by
 * priority already. The header survives by being first.
 */
function fit(top: readonly string[], bottom: readonly string[], height: number): string[] {
  const h = Math.max(0, height);
  const foot = bottom.slice(0, h);
  const room = h - foot.length;
  const body = top.slice(0, room);
  return [...body, ...Array<string>(room - body.length).fill(''), ...foot];
}

/** A pet with its derived mood, ready to draw. */
interface Resolved {
  readonly agentId: string;
  readonly name: string;
  readonly mood: Mood;
  /** The fleet handle, when avise is the one running this agent. */
  readonly handle: string | null;
  /**
   * What the species is hashed from.
   *
   * The agent id for an agent that registered itself, but the fleet name
   * for one avise launched -- because the roster can only know the name,
   * and a pet that is a fox in the paddock and an owl in the roster is
   * worse than no pet at all.
   */
  readonly speciesKey: string;
  /**
   * Whether the ledger has a row for this agent.
   *
   * False for a launched process that has not called `register_agent`.
   * It still gets a pet -- that moment is worth drawing -- but it must
   * not appear in a table headed AGENTS, which is a report of what the
   * ledger knows. Listing it there would say the referee has heard of an
   * agent it has not, which is the opposite of the truth and the single
   * most important thing about that agent.
   */
  readonly registered: boolean;
  readonly seed: number;
  readonly heldScopes: number;
  readonly openIntents: number;
  readonly lastSeenAt: number;
}

/**
 * Work out each agent's mood from the snapshot.
 *
 * Exported because the mapping from ledger rows to moods is the part of the
 * pets with real behaviour in it, and a pet that reads "working" while its
 * agent is blocked would make the whole strip worth ignoring.
 */
export function resolvePets(snap: WatchSnapshot, fleet?: FleetSnapshot): Resolved[] {
  const { status, lastDoneAt } = snap;
  const now = status.now;

  // Fleet sessions, indexed by the ledger row they registered as. Where
  // avise launched the process it knows things the ledger cannot: the
  // ledger's newest fact about a crashed agent is "last seen 40s ago",
  // which reads as working. The process table says it is gone.
  const byAgentId = new Map<string, AgentCard>();
  for (const card of fleet?.cards ?? []) {
    if (card.ledgerAgentId !== null) byAgentId.set(card.ledgerAgentId, card);
  }

  // Which agents are on the wrong end of an open block.
  const blockedBy = new Map<string, number>();
  for (const c of status.openConflicts) {
    if (c.verdict !== 'block') continue;
    blockedBy.set(c.incomingAgentId, (blockedBy.get(c.incomingAgentId) ?? 0) + 1);
  }

  // The soonest lease expiry per agent.
  const nearest = new Map<string, number>();
  for (const h of status.heldScopes) {
    const prev = nearest.get(h.agentId);
    if (prev === undefined || h.expiresAt < prev) nearest.set(h.agentId, h.expiresAt);
  }

  const resolved = status.agents.map((a) => {
    const expiry = nearest.get(a.id);
    const done = lastDoneAt.get(a.id);
    const card = byAgentId.get(a.id);
    const ledgerMood = deriveMood({
      blockedConflicts: blockedBy.get(a.id) ?? 0,
      heldScopes: a.heldScopes,
      openIntents: a.openIntents,
      msToNearestExpiry: expiry === undefined ? null : expiry - now,
      msSinceLastSeen: now - a.lastSeenAt,
      msSinceRegistered: now - a.registeredAt,
      msSinceLastDone: done === undefined ? null : now - done,
    });
    // A blocked agent is still blocked whatever its process is doing: the
    // human has to act either way, and that is the one mood that must not
    // be overwritten by a liveness fact.
    const fromProcess = card === undefined ? null : processMood(card.state, card.queued);
    const mood = ledgerMood === 'blocked' ? ledgerMood : (fromProcess ?? ledgerMood);
    return {
      agentId: a.id,
      name: a.name,
      mood,
      handle: card?.handle ?? null,
      registered: true,
      speciesKey: card?.name ?? a.id,
      seed: hashId(a.id) % 1000,
      heldScopes: a.heldScopes,
      openIntents: a.openIntents,
      lastSeenAt: a.lastSeenAt,
    };
  });

  // Sessions that have been launched but have not registered yet get a pet
  // too. That moment -- process up, referee not yet told -- is the most
  // confusing one in the whole view, and an empty paddock during it is
  // indistinguishable from nothing having happened at all.
  for (const card of fleet?.cards ?? []) {
    if (card.ledgerAgentId !== null) continue;
    const mood = processMood(card.state, card.queued) ?? 'booting';
    resolved.push({
      agentId: `fleet:${card.handle}`,
      name: card.name,
      mood,
      handle: card.handle,
      registered: false,
      speciesKey: card.name,
      seed: hashId(card.name) % 1000,
      heldScopes: 0,
      openIntents: 0,
      lastSeenAt: card.lastActivityAt,
    });
  }

  return resolved;
}

/**
 * The paddock: three rows of drifting pets.
 *
 * Pets are placed by their drift position and then nudged apart, rather than
 * laid out in a grid, so the strip reads as creatures in a space instead of
 * a row of icons. Collision handling is a single left-to-right pass: good
 * enough to stop overlap, cheap enough to run every frame.
 */
function paddock(u: Ui, pets: readonly Resolved[], state: WatchViewState): string[] {
  const width = u.width;
  if (pets.length === 0) {
    const pulse = breathe(state.elapsed, 2600);
    const dim = pulse > 0.5 ? (t: string) => u.muted(t) : (t: string) => u.border(t);
    return [
      '',
      `  ${dim('no agents yet')}  ${u.muted(
        `${spinner('dots', state.elapsed, u.caps)} waiting for one to register${ellipsis(state.elapsed)}`,
      )}`,
      '',
    ];
  }

  // Fit the cast to the strip rather than letting it overflow. A pet pushed
  // past the right edge used to be dropped from the render silently, which
  // is the one thing the paddock must never do: a missing pet reads as an
  // agent that is not there. Names shrink first, then the overflow is stated
  // as a count.
  const FACE = 5;
  const roomy = Math.max(...pets.map((p) => displayWidth(p.name) + 2), FACE + 2);
  const fair = Math.floor((width - 2) / pets.length);
  const cellWidth = Math.max(FACE + 1, Math.min(roomy, fair));
  const fits = Math.max(1, Math.floor((width - 2) / cellWidth));
  // When there is an overflow count to draw, it needs columns of its own --
  // otherwise it lands past the right edge and is skipped, which is exactly
  // the silent drop the count exists to prevent.
  const capacity =
    pets.length > fits ? Math.max(1, Math.floor((width - 7) / cellWidth)) : fits;
  const over = Math.max(0, pets.length - capacity);
  const cast = over > 0 ? pets.slice(0, capacity) : pets;
  // The marker's columns are taken out of the drift span too. Left in, the
  // last pet drifts over them, the render skips the overlapped token, and
  // the count that was supposed to report the overflow disappears.
  const reserved = over > 0 ? 5 : 0;
  const span = Math.max(0, width - 2 - cellWidth * cast.length - reserved);

  // Each pet owns a lane and drifts only inside it. Three passes used to do
  // this job -- lanes, then a push-apart, then an edge clamp -- and they
  // fought: differing drift let a pet cross into its neighbour's lane, the
  // push-apart cascaded the whole cast rightwards, and the clamp pulled two
  // of them onto the same column, where the renderer silently dropped one.
  // Bounding the drift by the lane's own slack makes a collision impossible
  // to express, so there is nothing left to resolve.
  const slack = Math.max(0, cellWidth - FACE);
  const placed = cast.map((p, i) => ({
    pet: p,
    lane: 2 + i * cellWidth,
    x: 2 + i * cellWidth + driftAt(p.mood, state.elapsed, p.seed, slack),
  }));
  const rows: Array<Array<{ x: number; text: string }>> = [[], [], []];
  for (const { pet, x, lane } of placed) {
    const color = moodColor(pet.mood, u.theme);
    const face = faceAt(speciesFor(pet.speciesKey), pet.mood, state.elapsed, pet.seed);
    const said = speech(pet.mood);

    if (said !== null) {
      const bubble = pet.mood === 'blocked' || pet.mood === 'urgent' ? u.bold(said) : said;
      rows[0]!.push({ x, text: u.paint.fg(bubble, color) });
    }
    rows[1]!.push({ x, text: u.paint.fg(face, color, { bold: pet.mood === 'blocked' }) });
    rows[2]!.push({ x: lane, text: u.muted(u.cut(pet.name, Math.max(3, cellWidth - 1))) });
  }

  if (over > 0) {
    rows[1]!.push({ x: Math.max(0, width - 4), text: u.muted(`+${over}`) });
  }

  return rows.map((items) => {
    let line = '';
    let col = 0;
    for (const it of items.sort((a, b) => a.x - b.x)) {
      if (it.x < col) continue;
      line += ' '.repeat(it.x - col) + it.text;
      col = it.x + displayWidth(it.text);
    }
    return line;
  });
}

/** The top bar: identity, liveness, the counts that matter, the clock. */
function header(u: Ui, snap: WatchSnapshot, state: WatchViewState): string[] {
  const s = snap.status;
  const blocked = s.openConflicts.filter((c) => c.verdict === 'block').length;
  const warns = s.openConflicts.length - blocked;

  const mark = u.paint.gradient('AVISE', u.theme.brand, u.theme.brandAlt, { bold: true });
  // The dot breathes whether or not data changed, so a frozen view is
  // visibly frozen rather than merely indistinguishable from a quiet one.
  const live = breathe(state.elapsed, 2000) > 0.45 ? u.ok(u.g.ok) : u.muted(u.g.ok);

  const bits: string[] = [
    u.accent(state.projectName ?? 'workspace'),
    `${live} ${u.muted('live')}`,
    `${u.accent(String(s.agents.length))} ${u.muted(s.agents.length === 1 ? 'agent' : 'agents')}`,
    `${u.ok(String(s.heldScopes.length))} ${u.muted('held')}`,
  ];
  if (blocked > 0) bits.push(u.danger(`${u.g.blocked} ${blocked} blocked`));
  if (warns > 0) bits.push(u.warn(`${u.g.warn} ${warns} warn`));
  if (s.expiringSoon.length > 0) {
    bits.push(u.warn(`${s.expiringSoon.length} lapsing`));
  }
  bits.push(u.muted(u.theme.name));

  const clock = u.muted(new Date(state.now).toTimeString().slice(0, 8));
  const sep = u.muted(`  ${u.g.bullet}  `);

  // Drop status bits from the right until the bar fits. The ordering above
  // is therefore a priority ordering: liveness and counts survive a narrow
  // terminal, the theme name does not. A bar that overflows is worse than a
  // short one, because the clock is what falls off and the clock is how you
  // tell a live view from a frozen one.
  let shown = [...bits];
  let left = '';
  for (;;) {
    left = `  ${mark}  ${shown.join(sep)}`;
    if (displayWidth(left) + displayWidth(clock) + 3 <= u.width || shown.length <= 1) break;
    shown.pop();
  }
  const gap = Math.max(1, u.width - displayWidth(left) - displayWidth(clock) - 1);

  return [u.cut(left + ' '.repeat(gap) + clock, u.width), u.border(u.g.h.repeat(u.width))];
}

/**
 * The mission as a single line, always on screen.
 *
 * It used to be the first of the scrolling sections, which inverted the
 * priority at short heights: on a 14-row terminal five lines of mission text
 * pushed an open BLOCK off the screen entirely. The mission is reference
 * material -- it changes once a day -- while a block is the thing that needs
 * someone *now*, so the mission is pinned to one row here and the full text
 * moved behind 'm'.
 */
function missionLine(u: Ui, snap: WatchSnapshot): string {
  const f = missionFreshness(snap.status.mission, snap.status.now);
  if (f.kind === 'none') {
    return u.cut(
      `  ${u.warn('MISSION')}  ${u.muted('none set -- agents do not know what is out of scope')}`,
      u.width,
    );
  }
  // A stale mission gets the same 'none set' tag as no mission at all,
  // because on one row there is no space to both show a goal and say it may
  // not be the goal -- and a reader who takes an old brief for the current
  // one is worse off than one who knows there is none.
  if (f.kind === 'stale') {
    return u.cut(
      `  ${u.warn('MISSION')}  ${u.muted(`none set -- the last one is ${formatDuration(f.ageMs)} old (m)`)}`,
      u.width,
    );
  }
  const m = f.mission;
  const tag = u.muted('MISSION');
  const extra =
    m.nonGoals.length > 0 ? u.muted(`  (${m.nonGoals.length} non-goals, m)`) : u.muted('  (m)');
  const room = u.width - 13 - displayWidth(extra);
  return u.cut(`  ${tag}  ${u.cut(m.goal, Math.max(10, room))}${extra}`, u.width);
}

function missionBlock(u: Ui, snap: WatchSnapshot): string[] {
  const f = missionFreshness(snap.status.mission, snap.status.now);
  if (f.kind === 'none') {
    return [
      u.heading('mission', 'none set'),
      `  ${u.muted('No mission. Agents have nothing saying what is out of scope.')}`,
    ];
  }
  if (f.kind === 'stale') {
    return [
      u.heading('mission', 'none set'),
      `  ${u.muted(`No mission in force. The last one is ${formatDuration(f.ageMs)} old:`)}`,
      `  ${u.muted(u.cut(f.mission.goal, u.width - 4))}`,
    ];
  }
  const m = f.mission;
  const out = [u.heading('mission'), `  ${u.bold(u.cut(m.goal, u.width - 4))}`];
  for (const c of m.constraints.slice(0, 2)) {
    out.push(`  ${u.muted('must:')} ${u.cut(c, u.width - 10)}`);
  }
  for (const n of m.nonGoals.slice(0, 2)) {
    out.push(`  ${u.danger('not:')}  ${u.cut(n, u.width - 10)}`);
  }
  return out;
}

function agentsBlock(u: Ui, all: readonly Resolved[], state: WatchViewState): string[] {
  // Registered only. An unregistered session is a real thing happening and
  // it has a pet and a FLEET row; what it does not have is a ledger row, so
  // this table -- which is a report of the ledger -- must not invent one.
  const pets = all.filter((p) => p.registered);
  if (pets.length === 0) return [];
  const rows = pets.map((p) => {
    const color = moodColor(p.mood, u.theme);
    const face = faceAt(speciesFor(p.speciesKey), p.mood, state.elapsed, p.seed);
    const busy =
      p.mood === 'working' || p.mood === 'booting' || p.mood === 'waiting'
        ? u.paint.fg(spinner(p.mood === 'booting' ? 'braille' : 'pulse', state.elapsed, u.caps, p.seed), color)
        : ' ';
    return [
      u.paint.fg(face, color),
      p.handle === null ? p.name : `${u.accent(p.handle)} ${p.name}`,
      `${busy} ${u.paint.fg(moodLabel(p.mood), color)}`,
      p.heldScopes > 0 ? u.ok(String(p.heldScopes)) : u.muted('0'),
      p.openIntents > 0 ? String(p.openIntents) : u.muted('0'),
      u.muted(`${formatDuration(state.now - p.lastSeenAt)} ago`),
    ];
  });
  // Six columns need about 70 columns of terminal before `table` has to
  // squeeze them below its six-column floor, at which point the row is wider
  // than the screen. Fewer columns beats a row that does not fit: the pet,
  // the name and the state are the three that carry the meaning.
  const narrow = u.width < 72;
  const headers = narrow
    ? ['', 'NAME', 'STATE']
    : ['', 'NAME', 'STATE', 'HELD', 'OPEN', 'LAST SEEN'];
  return [
    u.heading('agents', pets.length),
    ...u.table(headers, narrow ? rows.map((r) => r.slice(0, 3)) : rows, {
      align: narrow
        ? ['left', 'left', 'left']
        : ['left', 'left', 'left', 'right', 'right', 'right'],
    }),
  ];
}

function heldBlock(u: Ui, snap: WatchSnapshot, state: WatchViewState, limit: number): string[] {
  const held = snap.status.heldScopes;
  if (held.length === 0) {
    return [u.heading('held scopes', 0), `  ${u.muted('nothing claimed; every scope is free')}`];
  }
  const LEASE = 30 * 60_000;
  const rows = held.slice(0, limit).map((h) => {
    const left = h.expiresAt - state.now;
    const frac = Math.max(0, Math.min(1, left / LEASE));
    const color = left < 5 * 60_000 ? u.theme.danger : left < 15 * 60_000 ? u.theme.warn : u.theme.ok;
    return [
      u.accent(h.scope.normKey),
      h.scope.operation,
      h.agentName ?? h.agentId,
      `${u.paint.fg(bar(frac, 8, u.caps), color)} ${u.paint.fg(formatDuration(Math.max(0, left)), color)}`,
      h.intentSummary ?? u.muted('-'),
    ];
  });
  const out = [
    u.heading('held scopes', held.length),
    ...u.table(['SCOPE', 'OP', 'AGENT', 'LEASE', 'INTENT'], rows, {
      truncateFrom: ['start', 'end', 'end', 'end', 'end'],
    }),
  ];
  if (held.length > limit) out.push(`  ${u.muted(`+${held.length - limit} more`)}`);
  return out;
}

function conflictsBlock(
  u: Ui,
  snap: WatchSnapshot,
  state: WatchViewState,
  limit: number,
): string[] {
  const list = snap.status.openConflicts;
  if (list.length === 0) {
    return [u.heading('conflicts', 0), `  ${u.muted('none outstanding')}`];
  }
  const out = [u.heading('conflicts', list.length)];
  const names = new Map(snap.status.agents.map((a) => [a.id, a.name]));
  // Which scopes are still actually held. A conflict record stays open until
  // somebody arbitrates it, so once the holder announces done the board
  // keeps saying "agent-A holds MODIFY" about a lease that no longer
  // exists. The record is real; the present tense is not.
  const stillHeld = new Set(snap.status.heldScopes.map((h) => h.scope.normKey));

  list.slice(0, limit).forEach((c, i) => {
    const isSel = i === state.selected;
    const stale = !stillHeld.has(c.normKey);
    const color = stale
      ? u.theme.muted
      : c.verdict === 'block'
        ? u.theme.danger
        : u.theme.warn;
    const tag = u.paint.fg(
      stale ? 'STALE' : c.verdict === 'block' ? 'BLOCK' : 'WARN ',
      color,
      { bold: !stale },
    );
    // The selected row carries a bright caret rather than a reversed
    // background: reverse video collides unpredictably with user themes.
    const caret = isSel ? u.paint.fg(u.g.arrow, u.theme.brand, { bold: true }) : ' ';
    // The rule name used to be appended after the scope was cut to a fixed
    // budget, so a long rule pushed the line past the right edge. Measure
    // the parts that cannot shrink, then give the scope what is left.
    // Compose, then cut the whole line. Budgeting the scope alone left the
    // rule name free to overflow: at 40 columns "mutation-vs-destructive"
    // is most of the row on its own, and a per-part floor of 8 columns for
    // the scope put the line 5 columns past the edge.
    const rule = `  (${c.rule})`;
    const room = u.width - 11 - displayWidth(rule);
    const scope = u.cut(c.normKey, Math.max(8, room), 'start');
    out.push(u.cut(`  ${caret} ${tag} ${u.accent(scope)}${u.muted(rule)}`, u.width));
    const detail =
      `${names.get(c.incomingAgentId) ?? c.incomingAgentId} wants ${c.incomingOperation}, ` +
      `${names.get(c.holderAgentId) ?? c.holderAgentId} ` +
      `${stale ? 'held' : 'holds'} ${c.holderOperation}` +
      `  ${u.g.bullet} ${formatDuration(state.now - c.detectedAt)} ago` +
      (stale ? `  ${u.g.bullet} lease released` : '');
    out.push(u.cut(`      ${u.muted(detail)}`, u.width));
    if (isSel) {
      out.push(
        u.cut(
          `      ${u.bold('a')}${u.muted(' allow')}   ${u.bold('d')}${u.muted(' deny')}   ` +
            u.muted(`id ${c.id.slice(0, 8)}`),
          u.width,
        ),
      );
    }
  });
  if (list.length > limit) out.push(`  ${u.muted(`+${list.length - limit} more`)}`);
  return out;
}

function activityBlock(u: Ui, snap: WatchSnapshot, state: WatchViewState, limit: number): string[] {
  if (limit <= 0) return [];
  const names = new Map(snap.status.agents.map((a) => [a.id, a.name]));
  const recent = [...snap.events].sort((a, b) => b.seq - a.seq).slice(0, limit);
  if (recent.length === 0) {
    return [u.heading('activity'), `  ${u.muted('nothing yet')}`];
  }
  const out = [u.heading('activity')];
  for (const e of recent) {
    const label = EVENT_FACE[e.type] ?? e.type;
    const color =
      e.type === 'conflict.detected' || e.type === 'claim.denied'
        ? u.theme.danger
        : e.type === 'claim.expired' || e.type === 'process.reaped'
          ? u.theme.warn
          : e.type === 'intent.done' || e.type === 'conflict.resolved'
            ? u.theme.ok
            : u.theme.muted;
    const who = names.get(e.actor) ?? (e.actor === 'human' ? 'human' : e.actor.slice(0, 8));
    const when = formatDuration(state.now - e.at);
    out.push(
      `  ${u.muted(pad(when, 6, 'right'))}  ${u.paint.fg(pad(label, 9), color)} ${u.muted(who)}`,
    );
  }
  return out;
}

const HELP: ReadonlyArray<readonly [string, string]> = Object.freeze([
  ['P', 'start a project: brief -> orchestrator, which hires the rest'],
  ['n', 'add an Avise role or custom agent'],
  ['ctrl+s', 'save this project as a .psf scene file'],
  ['s', 'open saved provider setups from the agent menu'],
  ['1 - 9', 'open that agent'],
  ['Tab', 'next agent'],
  ['i / Enter', 'send it a prompt'],
  ['o / Esc', 'board <-> transcript'],
  ['x', 'stop the running turn'],
  ['X', 'stop the agent and close it'],
  ['', ''],
  ['↑ ↓ / j k', 'select a conflict, or scroll'],
  ['a', 'allow the selected conflict'],
  ['d', 'deny the selected conflict'],
  ['l', 'logs: agent comms, activity, hires, boundaries'],
  ['m', 'the full mission'],
  ['t', 'next theme'],
  ['p', 'pets on / off'],
  ['r', 'reread the ledger now'],
  ['?', 'this help'],
  ['q / Ctrl-C', 'quit (twice, if agents are running)'],
]);

function footer(u: Ui, state: WatchViewState): string[] {
  if (!u.caps.interactive) {
    // A still frame in a pipe or a log. Offering keystrokes there would be
    // telling the reader to press keys at a file.
    return [
      u.border(u.g.h.repeat(u.width)),
      u.cut(`  ${u.muted('a snapshot. Run \"avise watch\" in a terminal for the live view.')}`, u.width),
    ];
  }
  if (state.confirmQuit) {
    return [
      u.border(u.g.h.repeat(u.width)),
      u.cut(
        `  ${u.danger(u.bold('q again'))} ${u.muted('stops every agent and closes this view.')}  ${u.bold('s')} ${u.muted('saves a .psf scene first.')}  ${u.muted('Any other key cancels.')}`,
        u.width,
      ),
    ];
  }
  if (state.flash !== null) {
    // Bound, not pulled off the object: `const p = u.danger` loses its
    // receiver and throws on the next call. The type checker is happy with
    // it, so only running the line catches it.
    const paint =
      state.flashLevel === 'error'
        ? (t: string) => u.danger(t)
        : state.flashLevel === 'warn'
          ? (t: string) => u.warn(t)
          : (t: string) => u.ok(t);
    return [u.border(u.g.h.repeat(u.width)), u.cut(`  ${paint(state.flash)}`, u.width)];
  }
  // The arrows are spelled with the glyph set, not literal U+2191: on a
  // console without Unicode they would render as two replacement boxes in
  // the one line that is meant to teach the controls.
  const sel = u.caps.unicode ? '↑↓' : 'jk';
  // Ordered by what a reader needs first, because the tail is what gets
  // dropped in a narrow terminal. Launching and prompting come before the
  // cosmetics: a key nobody can discover is a feature nobody has.
  const keys = state.pane === 'agent'
    ? [
        `${u.bold('i')}${u.muted(' prompt')}`,
        `${u.bold('Esc')}${u.muted(' board')}`,
        `${u.bold(sel)}${u.muted(' scroll')}`,
        `${u.bold('x')}${u.muted(' stop turn')}`,
        `${u.bold('l')}${u.muted(' logs')}`,
        `${u.bold('Tab')}${u.muted(' next')}`,
        `${u.bold('t')}${u.muted(' theme')}`,
        `${u.bold('q')}${u.muted(' quit')}`,
        `${u.bold('?')}${u.muted(' help')}`,
      ]
    : [
        `${u.bold('n')}${u.muted(' new agent')}`,
        `${u.bold('P')}${u.muted(' new project')}`,
        `${u.bold('i')}${u.muted(' prompt')}`,
        `${u.bold('1-9')}${u.muted(' open')}`,
        `${u.bold(sel)}${u.muted(' select')}`,
        `${u.bold('a')}${u.muted('/')}${u.bold('d')}${u.muted(' arbitrate')}`,
        `${u.bold('l')}${u.muted(' logs')}`,
        `${u.bold('q')}${u.muted(' quit')}`,
        `${u.bold('m')}${u.muted(' mission')}`,
        `${u.bold('t')}${u.muted(' theme')}`,
        `${u.bold('p')}${u.muted(' pets')}`,
        `${u.bold('?')}${u.muted(' help')}`,
      ];
  let shown = [...keys];
  let line = '';
  for (;;) {
    line = `  ${shown.join(u.muted('   '))}`;
    if (displayWidth(line) <= u.width || shown.length <= 1) break;
    shown.pop();
  }
  return [u.border(u.g.h.repeat(u.width)), line];
}

/**
 * The whole screen, as lines.
 *
 * Pure: the same snapshot and state always produce the same frame. The height
 * is a parameter because the layout gives away the optional sections first
 * when the terminal is short, and that decision has to be testable.
 */
export function frame(
  u: Ui,
  snap: WatchSnapshot,
  state: WatchViewState,
  height: number,
  fleet: FleetSnapshot = EMPTY_FLEET,
): string[] {
  const pets = resolvePets(snap, fleet);

  // Overlays, in the order they outrank each other. The launcher is first
  // because it is modal in the strongest sense: a keystroke while it is
  // open is being typed into a prompt, and a frame that drew the board
  // underneath would invite the user to read it and act on it.
  // Above everything else it can coexist with: it was not asked for, so a
  // frame that drew it underneath another panel would be a question the
  // reader never sees and an agent that never starts.
  if (state.hire !== null) {
    const body = hirePanel(u, state.hire);
    return fit([...header(u, snap, state), ...pad1(body)], footer(u, state), height);
  }

  if (state.savedAgents !== null) {
    const body = savedAgentsPanel(u, state.savedAgents);
    return fit([...header(u, snap, state), ...pad1(body)], footer(u, state), height);
  }

  if (state.launcher !== null) {
    const body = launcherPanel(u, state.launcher);
    return fit(
      [...header(u, snap, state), ...pad1(body)],
      footer(u, state),
      height,
    );
  }

  // The logs, before mission and help: it is the only overlay here that
  // scrolls and holds a selection, so a key pressed while it is open has to
  // reach its handler rather than the generic "any key closes" path.
  if (state.logs !== null) {
    const top = [...header(u, snap, state), ''];
    const bottom = [
      u.border(u.g.h.repeat(u.width)),
      u.cut(
        `  ${u.bold('<- ->')}${u.muted(' / ')}${u.bold('Tab')}${u.muted(' log')}  ` +
          `${u.bold(u.caps.unicode ? '↑↓' : 'jk')}${u.muted(' scroll')}  ` +
          `${u.bold('g')}${u.muted(' newest')}  ` +
          `${u.bold('l')}${u.muted(' / ')}${u.bold('Esc')}${u.muted(' close')}`,
        u.width,
      ),
    ];
    // Minus two for the panel's own border rows, which are chrome the body
    // does not get to write in.
    const room = Math.max(3, height - top.length - bottom.length - 2);
    const body = logsPanel(u, snap.logs ?? EMPTY_LOGS, state.logs, state.now, room);
    return fit(
      [...top, ...u.panel(body, { title: 'logs', color: u.theme.brand })],
      bottom,
      height,
    );
  }

  if (state.showMission) {
    const f = missionFreshness(snap.status.mission, state.now);
    const m = f.kind === 'fresh' ? f.mission : null;
    const body = m
      ? [
          u.bold('Goal'),
          ...wrap(m.goal, u.width - 10).map((l) => `  ${l}`),
          ...(m.constraints.length > 0 ? ['', u.bold('Constraints')] : []),
          ...m.constraints.flatMap((c) => wrap(c, u.width - 12).map((l, i) => (i === 0 ? `  ${u.ok(u.g.bullet)} ${l}` : `    ${l}`))),
          ...(m.nonGoals.length > 0 ? ['', u.bold('Non-goals')] : []),
          ...m.nonGoals.flatMap((n) => wrap(n, u.width - 12).map((l, i) => (i === 0 ? `  ${u.danger(u.g.error)} ${l}` : `    ${l}`))),
          '',
          u.muted(`set by ${m.setBy}, ${formatDuration(state.now - m.setAt)} ago`),
        ]
      : [
          u.warn('No mission is set right now.'),
          '',
          // The stale branch names the old goal on purpose. Hiding it would
          // leave a reader who DID set it unable to tell the view is working.
          ...(f.kind === 'stale'
            ? [
                u.muted(
                  `The last one was set ${formatDuration(f.ageMs)} ago, so it is no longer shown as current:`,
                ),
                ...wrap(f.mission.goal, u.width - 10).map((l) => `  ${u.muted(l)}`),
                '',
              ]
            : []),
          u.muted('Agents have nothing telling them what is out of scope.'),
          u.muted('Set one, or ask the orchestrator to set it for you:'),
          '  avise mission set "<goal>" --non-goal "<out of scope>"',
        ];
    return fit(
      [
        ...header(u, snap, state),
        '',
        ...u.panel(body, { title: 'mission', color: u.theme.brand }),
      ],
      [`  ${u.muted('any key to close')}`],
      height,
    );
  }

  if (state.showHelp) {
    const body = [
      ...u.kv(HELP.map(([k, v]) => [k, v] as const)),
      '',
      `  ${u.muted(`themes: ${themeNames().join(', ')}`)}`,
      `  ${u.muted('set AVISE_THEME to start in one')}`,
    ];
    return fit(
      [
        ...header(u, snap, state),
        '',
        ...u.panel(body, { title: 'keys', color: u.theme.brand }),
      ],
      [`  ${u.muted('any key to close')}`],
      height,
    );
  }

  // One agent, full height.
  //
  // The global header stays on screen. Reading a transcript is exactly when
  // a block elsewhere is easiest to miss, and the header's conflict count is
  // the one thing that can interrupt a reader who has stopped watching the
  // board -- so it is not a row the pane is allowed to spend.
  if (state.pane === 'agent') {
    const card = fleet.cards[state.focus];
    if (card !== undefined) {
      const top = [...header(u, snap, state), ...agentPaneHeader(u, card, fleetState(state))];
      const bottom =
        state.compose !== null ? composerBar(u, state.compose) : footer(u, state);
      const room = Math.max(0, height - top.length - bottom.length);
      const rows = transcriptRows(u, card, room, state.scroll);
      const empty =
        rows.length === 0 && room > 0
          ? [`  ${u.muted('no output yet')}`]
          : rows;
      // Bottom-anchored inside its own room, then fitted: the newest line
      // sits just above the composer, which is where a reader is looking.
      return fit(
        [
          ...top,
          ...Array<string>(Math.max(0, room - empty.length)).fill(''),
          ...empty.slice(0, room),
        ],
        bottom,
        height,
      );
    }
    // Focused on an agent that has gone: fall through to the board rather
    // than draw an empty pane. The session was removed while it was open.
  }

  const top = header(u, snap, state);
  const bottom = state.compose !== null ? composerBar(u, state.compose) : footer(u, state);
  const petRows = state.showPets ? [...paddock(u, pets, state), ''] : [];

  // Budget the rows. The sections a supervisor is actually watching get the
  // space first; activity is what shrinks, because it is history and history
  // keeps. Each block is laid out in full and then given a trailing blank, so
  // the leftover is computed once from real heights rather than guessed at
  // per section -- guessing is what left three blank rows under a one-line
  // activity feed.
  const chrome = top.length + bottom.length + petRows.length + 1;
  // Conflicts first: that ordering is the difference between a dashboard and
  // a decoration. Held scopes and agents answer "who is doing what"; the feed
  // is history and goes last because history keeps.
  //
  // The fleet sits directly under the conflicts, above everything the
  // ledger knows. These are processes on this machine that avise started:
  // they are the rows a supervisor can actually act on with one keystroke,
  // and the only rows whose state can change because of something the
  // reader does in the next second.
  const priority = [
    conflictsBlock(u, snap, state, 4),
    fleetBlock(u, fleet, fleetState(state)),
    agentsBlock(u, pets, state),
    heldBlock(u, snap, state, 6),
    // The hint that teaches the feature, last: it is the only block here
    // that is advice rather than fact, so it is the right thing to lose.
    fleet.cards.length === 0 ? emptyFleet(u, state.elapsed, fleet.installed) : [],
  ].filter((b) => b.length > 0);

  const body: string[] = [];
  let left = Math.max(0, height - chrome);
  for (const block of priority) {
    if (left <= 1) break;
    // Reserve one row for the blank that follows, so a block never lands
    // flush against the next heading.
    const slice = block.slice(0, left - 1);
    // A heading with nothing under it is worse than no section: it claims
    // there is something to see and then shows an empty row.
    if (slice.length < 2) break;
    body.push(...slice, '');
    left -= slice.length + 1;
  }

  // Whatever survives goes to the feed, heading included.
  if (left > 2) {
    const feed = activityBlock(u, snap, state, left - 1);
    const slice = feed.slice(0, left);
    body.push(...slice);
    left -= slice.length;
  }

  return fit(
    [
      ...top,
      missionLine(u, snap),
      ...petRows,
      ...body,
      ...Array<string>(Math.max(0, left)).fill(''),
    ],
    bottom,
    height,
  );
}

export function stillFrame(
  u: Ui,
  snap: WatchSnapshot,
  now: number,
  fleet: FleetSnapshot = EMPTY_FLEET,
  projectName?: string,
): string[] {
  return frame(u, snap, baseState(now, { showPets: false, projectName }), 28, fleet);
}

/**
 * The rows the logs panel draws.
 *
 * Every read is best-effort. These three tables arrived in schema 3, and a
 * ledger file written by an older avise is a thing people will genuinely
 * have on disk tomorrow morning: a view that refuses to open because one
 * optional panel has nothing to show would be a worse bug than the missing
 * panel. The panel says "nothing yet", which is also true.
 *
 * Messages are filtered by the project roster for the same reason the event
 * feed is: two watch tabs on one ledger are two projects, and reading the
 * other project's conversation here would be a surprise at best.
 */
function readLogs(
  ledger: Ledger,
  status: LedgerStatus,
  visibleAgentIds?: ReadonlySet<string>,
): LogsData {
  const names = new Map(status.agents.map((a) => [a.id, a.name] as const));
  const mine = (id: string | null): boolean =>
    id === null || visibleAgentIds === undefined || visibleAgentIds.has(id);
  const safely = <T,>(read: () => readonly T[]): readonly T[] => {
    try {
      return read();
    } catch {
      return [];
    }
  };
  return {
    messages: safely(() => ledger.messages(0, 400)).filter(
      (m) => mine(m.fromAgentId) && mine(m.toAgentId),
    ),
    events: ledger.events(0).filter((e) => mine(e.actor === 'human' ? null : e.actor)).slice(-400),
    requests: safely(() => ledger.agentRequests()).filter((r) => mine(r.requestedBy)),
    boundaries: safely(() => ledger.boundaries()).filter((b) => mine(b.agentId)),
    names,
  };
}

function readSnapshot(ledger: Ledger, visibleAgentIds?: ReadonlySet<string>): WatchSnapshot {
  // Expire first: a view that shows a lapsed lease as held is lying, and the
  // expiry sweep is what the tools do on every call anyway.
  ledger.expireStaleLeases();
  const raw = ledger.status();
  const status = visibleAgentIds === undefined
    ? raw
    : {
        ...raw,
        agents: raw.agents.filter((agent) => visibleAgentIds.has(agent.id)),
        openIntents: raw.openIntents.filter((intent) => visibleAgentIds.has(intent.agentId)),
        heldScopes: raw.heldScopes.filter((scope) => visibleAgentIds.has(scope.agentId)),
        expiringSoon: raw.expiringSoon.filter((scope) => visibleAgentIds.has(scope.agentId)),
        openConflicts: raw.openConflicts.filter(
          (conflict) =>
            visibleAgentIds.has(conflict.incomingAgentId) && visibleAgentIds.has(conflict.holderAgentId),
        ),
      };
  const events = ledger
    .events(0)
    .filter((event) => visibleAgentIds === undefined || event.actor === 'human' || visibleAgentIds.has(event.actor))
    .slice(-40);
  const lastDoneAt = new Map<string, number>();
  for (const e of events) {
    if (e.type === 'intent.done') lastDoneAt.set(e.actor, e.at);
  }
  return { status, events, lastDoneAt, logs: readLogs(ledger, status, visibleAgentIds) };
}

export interface RunWatchOptions {
  readonly ledger: Ledger;
  /** Animation frame interval. */
  readonly frameMs?: number;
  /** How often the ledger is re-read. */
  readonly pollMs?: number;
  /** Stop after this many ms. For tests and for `--once`. */
  readonly durationMs?: number;
  readonly theme?: string;
  /** Where agents are launched. The repository root, normally. */
  readonly cwd?: string;
  /** Handed to launched agents so they get avise's own MCP tools. */
  readonly mcpConfig?: string | null;
  /** Human-readable project identity for the header and terminal title. */
  readonly projectName?: string;
  /** Open directly into the project brief flow. */
  readonly projectPage?: boolean;
  /** Sidecar roster containing only agents belonging to this project. */
  readonly projectRosterPath?: string;
  /**
   * Reopen a saved project instead of starting an empty one.
   *
   * The path to a `.psf`, which `avise open` resolves and this restores:
   * the agents come back with their roles, settings, boundaries and
   * transcripts, each reattached to the conversation it was having.
   */
  readonly scenePath?: string;
  /** Launch an agent as soon as the view opens. This is `avise run`. */
  readonly launch?: {
    readonly recipeId?: string;
    readonly command?: string;
    readonly commandArgs?: readonly string[];
    readonly prompt: string;
    readonly trust: Trust;
    readonly auth?: Auth;
    readonly model?: string | null;
    /** Remember this launch as a reusable setup under this name. */
    readonly saveAs?: string;
    /**
     * The id of the saved setup this launch came from, to record the use.
     *
     * Separate from `saveAs` because they are different acts. `saveAs`
     * writes the settings down; this only notes that the setup was used.
     * Conflating them would mean `--as backend --model sonnet` quietly
     * rewrote the saved model, turning a one-off override into a permanent
     * edit nobody asked for.
     */
    readonly fromSetupId?: string;
  };
}

/** An agent's name, or null if the row has gone. Never throws at a logger. */
function safeAgentName(ledger: Ledger, agentId: string): string | null {
  try {
    return ledger.getAgent(agentId)?.name ?? null;
  } catch {
    return null;
  }
}

function loadProjectRoster(path: string | undefined): Set<string> | undefined {
  if (path === undefined || !existsSync(path)) return path === undefined ? undefined : new Set<string>();
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(raw)) return new Set<string>();
    return new Set(raw.filter((id): id is string => typeof id === 'string' && id !== ''));
  } catch {
    return new Set<string>();
  }
}

function saveProjectRoster(path: string | undefined, ids: ReadonlySet<string>): void {
  if (path === undefined) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify([...ids].sort(), null, 2)}\n`, 'utf8');
}

/**
 * Open the live view and block until the user quits.
 *
 * Resolves rather than calling `process.exit`, so a caller can close the
 * ledger and let node exit on its own. A view that exits the process cannot
 * be composed and cannot be tested -- and now that it owns child processes,
 * one that exits the process would also orphan them.
 */
export async function runWatch(opts: RunWatchOptions): Promise<void> {
  const { ledger } = opts;
  const frameMs = opts.frameMs ?? 90;
  const pollMs = opts.pollMs ?? 400;
  const cwd = opts.cwd ?? process.cwd();
  const projectAgentIds = loadProjectRoster(opts.projectRosterPath);

  const caps = stdoutCapabilities();
  let theme: Theme = resolveTheme(opts.theme ?? process.env['AVISE_THEME']);
  let u = new Ui(caps, theme);

  // ---------------------------------------------------------------- the fleet
  //
  // Built before the liveness check, because `avise run` in a pipe still has
  // to do the work: a CI job that launches an agent and waits for it is a
  // reasonable thing to ask for, and refusing because stdout is not a
  // terminal would make the feature unavailable precisely where it is most
  // useful. The non-interactive path below runs the agent and prints the
  // transcript instead of drawing frames.
  let snap = readSnapshot(ledger, projectAgentIds);
  const { available, hint } = describeAvailable();

  let dirty = true;
  const fleet = new Fleet({
    cwd,
    mcpConfig: opts.mcpConfig ?? null,
    installed: available.length,
    onChange: () => {
      dirty = true;
    },
    onNotice: (text, level) => {
      pendingNotice = { text, level };
    },
  });
  let pendingNotice: { text: string; level: 'ok' | 'warn' | 'error' } | null = null;

  /** Start a session, and record the launch in the ledger's own log. */
  /**
   * The warning for the agent this launch will actually use.
   *
   * Resolving the recipe again here rather than threading a message out of
   * `launch` keeps the launcher returning errors only, and this is cheap:
   * both are lookups against a frozen list.
   */
  const launchAuthWarning = (req: {
    recipeId?: string;
    command?: string;
    auth?: Auth;
  }): string | null => {
    if (req.command !== undefined && req.command !== '') return null;
    const chosen =
      req.recipeId === undefined
        ? available[0]
        : available.find((a) => a.recipe.id === req.recipeId);
    if (chosen === undefined) return null;
    return authWarning(chosen.recipe, req.auth ?? 'inherit');
  };

  // ------------------------------------------------------------ saved setups
  //
  // Declared above `launch`, which writes to it. Order matters here in a way
  // the type checker cannot see: these are `const`, so a reference from a
  // closure that runs before this line is a ReferenceError at runtime and
  // nothing at build time -- and the path that would hit it first is
  // `avise run --save-as` in a pipe, which has no screen to report it on.
  const profileFile = profilesPath(join(cwd, '.avise'));
  let profiles: AgentProfile[] = loadProfiles(profileFile);

  /**
   * Persist the list, and hand back the reason if the disk refuses.
   *
   * Returns rather than reports, because its two callers have different
   * places to put a message: the live view has a flash line, and the
   * non-interactive path has stderr. Reaching for `flash` from here would
   * also tie this to the live view, which is exactly the coupling that put
   * the declaration in the wrong place to begin with.
   */
  const persistProfiles = (next: AgentProfile[]): string | null => {
    profiles = next;
    return saveProfiles(profileFile, profiles);
  };

  const launch = (req: {
    recipeId?: string;
    command?: string;
    commandArgs?: readonly string[];
    prompt: string;
    trust: Trust;
    auth?: Auth;
    model?: string | null;
    saveAs?: string;
    fromSetupId?: string;
    roleId?: AgentRoleId;
    /** Reuse an existing agent name. Only a restore does this. */
    name?: string;
  }): string | null => {
    let recipe: Recipe | null = null;
    let bin: string | null = null;

    if (req.command !== undefined && req.command !== '') {
      // Tokenised, so `--cmd "node ./my-agent.mjs"` works. A bare script
      // path cannot be spawned on any platform, and that is what people
      // type first.
      const split = splitCommand(req.command);
      if (split.bin === '') return '--cmd needs a command to run.';
      recipe = customRecipe(split.bin, [...split.args, ...(req.commandArgs ?? [])]);
      bin = findOnPath(split.bin);
      if (bin === null) {
        return `"${split.bin}" is not on PATH, and is not a file that exists.`;
      }
    } else {
      const chosen =
        req.recipeId === undefined
          ? available[0]
          : available.find((a) => a.recipe.id === req.recipeId);
      if (chosen === undefined) {
        return req.recipeId === undefined
          ? (hint ?? 'No agent CLI was found on PATH.')
          : `No "${req.recipeId}" on PATH.`;
      }
      recipe = chosen.recipe;
      bin = chosen.bin;
    }

    // Refused rather than ignored. avise knows which variables outrank
    // claude's and codex's own logins; for an arbitrary --cmd it does not,
    // and unsetting a guess could remove the only credential it has.
    if (req.auth === 'subscription' && recipe.subscriptionLogin === null) {
      return (
        `--auth subscription is not supported for ${recipe.label}: avise does not ` +
        'know which environment variables override its login. Unset them yourself.'
      );
    }

    const role = req.roleId === undefined ? null : builtInAgentRole(req.roleId);
    const result = fleet.spawn({
      recipe,
      role,
      bin,
      trust: req.trust,
      auth: req.auth ?? 'inherit',
      model: req.model ?? null,
      prompt: role === null || req.prompt.trim() === '' ? req.prompt : `${role.prompt}\n\nProject brief / task:\n${req.prompt}`,
      ...(req.name !== undefined ? { name: req.name } : {}),
    });
    if (!result.ok) return result.error;
    const session = result.session;

    // Logged against the agent's name rather than an id, because the id does
    // not exist yet: the process has to register itself before the ledger has
    // a row for it. The launch is still worth recording at the moment it
    // happens -- an agent that never registers leaves this as the only trace
    // that it ever ran.
    try {
      ledger.appendEvent(session.name, 'process.started', {
        handle: session.handle,
        agent: role?.label ?? recipe.label,
        role: role?.id ?? null,
        trust: req.trust,
        model: req.model ?? null,
        cwd,
      });
    } catch {
      // A failed audit write must not stop a launch that already happened.
    }

    // Remembered only once the process is actually up. A setup saved for a
    // launch that failed is a row in the list that has never worked, and
    // the list is read as "things I have run before".
    const saveAs = req.saveAs?.trim() ?? '';
    if (saveAs !== '') {
      const failed = persistProfiles(
        rememberProfile(profiles, {
          name: saveAs,
          recipeId: recipe.id === 'custom' ? null : recipe.id,
          command: recipe.id === 'custom' ? (req.command ?? null) : null,
          model: req.model ?? null,
          trust: req.trust,
          auth: req.auth ?? 'inherit',
          note: noteFromPrompt(req.prompt),
        }),
      );
      // The agent is already running, so this is a warning about the
      // bookmark, not a failed launch. Saying nothing would leave someone
      // expecting a setup that is not there.
      if (failed !== null) pendingNotice = { text: failed, level: 'warn' };
    } else if (req.fromSetupId !== undefined) {
      // Used, not changed: the list is ordered by what you reach for most,
      // and a setup launched from the shell is reached for just as much as
      // one launched from the panel.
      persistProfiles(touchProfile(profiles, req.fromSetupId));
    }
    return null;
  };

  // -------------------------------------------------- the non-interactive path
  if (!canRunLive(caps)) {
    if (opts.launch === undefined) {
      process.stdout.write(
        stillFrame(u, snap, Date.now(), projectFleet(fleet), opts.projectName ?? basename(cwd)).join('\n') + '\n',
      );
      return;
    }
    const err = launch(opts.launch);
    if (err !== null) {
      process.stderr.write(`avise: ${err}\n`);
      return;
    }
    await streamToStdout(fleet, ledger, u, opts.durationMs);
    return;
  }

  // ------------------------------------------------------------- the live view
  const screen = new Screen();
  const started = Date.now();
  let state: WatchViewState = baseState(started, {
    projectName: opts.projectName ?? basename(cwd),
    selected: snap.status.openConflicts.length > 0 ? 0 : -1,
  });
  let flashUntil = 0;

  /** The composer's text, owned here so the frame can stay pure. */
  const editor = new LineEditor();
  /** Which agent the composer is addressed to. */
  let composeTarget: string | null = null;
  /**
   * The launcher's own fields.
   *
   * Held here rather than in `WatchViewState` for the same reason the
   * composer's text is: the frame is a pure function of its state, and a
   * caret that lives in the state object has to be copied on every
   * keystroke. These are the source; `syncOverlays` projects them.
   */
  let launchRecipe = 0;
  let launchTrust: Trust = 'edits';
  let launchAuth: Auth = 'inherit';
  let launchField: LaunchField = 'prompt';
  /**
   * One editor per text field.
   *
   * `editor` stays the prompt's, so the launcher and the composer share a
   * prompt history -- re-sending something you typed at another agent is a
   * normal thing to want. The other three are their own, because a model
   * name has no business in a prompt history.
   */
  const modelEditor = new LineEditor();
  const commandEditor = new LineEditor();
  const saveEditor = new LineEditor();

  /** Which saved setup the list has selected; the last row is "new agent". */
  let savedCursor = 0;
  let launcherMode: 'agent' | 'project' = 'agent';
  let launchProvider = 0;

  /**
   * What the launcher offers, with "a command of your own" last.
   *
   * The custom entry is always there, including when nothing is installed,
   * because it is the answer to "any other AI agent": anything that reads a
   * prompt on stdin can be driven from this view, and an agent avise has no
   * recipe for is still an agent.
   */
  const providerOptions: LauncherProvider[] = available.map((a) => ({
    id: a.recipe.id,
    label: a.recipe.label,
    modelHints: a.recipe.modelHints,
    canUseSubscription: a.recipe.subscriptionLogin !== null,
  }));
  const selectedProvider = (): (typeof available)[number] | null => available[launchProvider] ?? null;
  const launchOptions: LauncherOption[] = [
    ...BUILT_IN_AGENT_ROLES.map((role) => ({
      id: role.id,
      label: role.label,
      fidelity: role.description,
      custom: false,
      canUseSubscription: true,
      modelHints: [],
      roleId: role.id,
    })),
    {
      id: '',
      label: 'a command of your own',
      fidelity: 'plain: output verbatim, one turn per run',
      custom: true,
      canUseSubscription: false,
      modelHints: [] as readonly string[],
    },
  ];

  const chosenOption = (): (typeof launchOptions)[number] =>
    launchOptions[Math.max(0, Math.min(launchOptions.length - 1, launchRecipe))] as (typeof launchOptions)[number];

  /**
   * What the credential setting will actually do, here, now.
   *
   * Three different sentences, because there are three different situations
   * and the useless one is the generic sentence that covers all of them.
   * The one that matters is the middle case: `inherit` with an API key in
   * the environment is the setup that bills an account nobody meant to bill
   * and dies on "Invalid API key" when the key has expired, and it is
   * invisible unless something says so at the moment of launching.
   */
  const authNoteFor = (): string | null => {
    const option = chosenOption();
    if (option.custom) {
      return 'avise does not know which variables override a custom command\'s login, so it changes nothing. Unset them yourself.';
    }
    const recipe = selectedProvider()?.recipe ?? null;
    if (recipe === null) return null;
    if (launchAuth === 'subscription') {
      const login = recipe.subscriptionLogin;
      const cleared = overridingAuthVars(recipe);
      const head =
        cleared.length > 0
          ? `ignores ${cleared.join(', ')} for this run; ${login?.loginHint ?? 'use the agent\'s own login'}`
          : `uses ${recipe.label}'s own login (${login?.loginHint ?? 'log in first'})`;
      return login?.blindSpot != null ? `${head}. Note: ${login.blindSpot}.` : head;
    }
    return authWarning(recipe, launchAuth) ?? describeAuth(launchAuth);
  };

  let done!: () => void;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });

  const flash = (text: string, level: 'ok' | 'warn' | 'error'): void => {
    state = { ...state, flash: text, flashLevel: level };
    flashUntil = Date.now() + 4000;
    dirty = true;
  };

  const cards = (): readonly AgentCard[] => projectFleet(fleet).cards;

  const focused = (): AgentCard | null => {
    const list = cards();
    return list[state.focus] ?? null;
  };

  /** Rebuild the compose and launcher view data from the editor. */
  const syncOverlays = (): void => {
    if (composeTarget !== null) {
      const session = fleet.byHandle(composeTarget);
      if (session === null) {
        composeTarget = null;
        state = { ...state, compose: null };
      } else {
        // The width the field gets is the same one `composerBar` will give it,
        // so the caret the editor reports is the caret that gets drawn.
        state = {
          ...state,
          compose: {
            handle: session.handle,
            name: session.name,
            view: editor.view(Math.max(12, u.width - 28)),
            queued: session.queued,
            busy: session.busy,
          },
        };
      }
    } else if (state.compose !== null) {
      state = { ...state, compose: null };
    }

    if (state.launcher !== null) {
      const w = Math.max(12, u.width - 20);
      state = {
        ...state,
        launcher: {
          options: launchOptions,
          providers: providerOptions,
          providerSelected: launchProvider,
          selected: launchRecipe,
          field: launchField,
          trust: launchTrust,
          auth: launchAuth,
          model: modelEditor.view(w),
          command: commandEditor.view(w),
          prompt: editor.view(w),
          save: saveEditor.view(w),
          authNote: authNoteFor(),
          saved: profiles.length,
          hint,
          mode: launcherMode,
        },
      };
    }

    if (state.savedAgents !== null) {
      state = { ...state, savedAgents: savedAgentsView() };
    }
  };

  /**
   * The saved list, flattened for drawing, with "new agent" pinned last.
   *
   * `missing` is resolved against what is installed *now* rather than
   * against what was installed when the setup was saved, because that is
   * the question being asked: a setup is offered to be launched, and one
   * naming an agent that is not here would fail at the moment of Enter with
   * nothing on screen having warned about it.
   */
  const savedAgentsView = (): SavedAgentsState => {
    const now = Date.now();
    const rows = profiles.map((profile) => {
      const installed =
        profile.command !== null ||
        available.some((a) => a.recipe.id === profile.recipeId);
      const uses = `${profile.uses} launch${profile.uses === 1 ? '' : 'es'}`;
      return {
        id: profile.id,
        name: profile.name,
        detail: describeProfile(profile, (id) => recipeById(id)?.label ?? null),
        note: profile.note,
        used: `${uses} ${u.g.bullet} last used ${formatDuration(Math.max(0, now - profile.lastUsedAt))} ago`,
        missing: !installed,
      };
    });
    rows.push({
      id: '',
      name: `${u.caps.unicode ? '+' : '+'} a new agent${u.caps.unicode ? '\u2026' : '...'}`,
      detail: '',
      note: null,
      used: '',
      missing: false,
    });
    return { rows, selected: Math.max(0, Math.min(rows.length - 1, savedCursor)) };
  };

  const openCompose = (card: AgentCard | null): void => {
    if (card === null) {
      flash('No agent is focused. Press n to launch one, or 1-9 to pick one.', 'warn');
      return;
    }
    composeTarget = card.handle;
    editor.clear();
    state = { ...state, confirmQuit: false };
    syncOverlays();
    dirty = true;
  };

  const closeCompose = (): void => {
    composeTarget = null;
    editor.clear();
    state = { ...state, compose: null };
    dirty = true;
  };

  /**
   * Open the launcher, optionally filled in from a saved setup.
   *
   * The prompt is always empty, even when a setup is reused. A saved setup
   * is a configuration, not a recorded instruction: re-sending last week's
   * prompt at a repository that has moved on is how an agent confidently
   * undoes work, and no keystroke should be one Enter away from it.
   */
  const openLauncher = (from: AgentProfile | null = null, mode: 'agent' | 'project' = 'agent'): void => {
    editor.clear();
    modelEditor.clear();
    commandEditor.clear();
    saveEditor.clear();
    launchRecipe = 0;
    launchTrust = 'edits';
    launchAuth = 'inherit';
    launchField = 'prompt';
    launcherMode = mode;
    launchProvider = 0;

    if (from !== null) {
      if (from.command !== null) {
        launchRecipe = launchOptions.findIndex((o) => o.custom);
        commandEditor.set(from.command);
      } else {
        const at = available.findIndex((a) => a.recipe.id === from.recipeId);
        if (at >= 0) launchProvider = at;
        if (from.model !== null) modelEditor.set(from.model);
      }
      launchTrust = from.trust;
      launchAuth = from.auth;
      saveEditor.set(from.name);
    }

    state = {
      ...state,
      launcher: {} as LauncherState,
      savedAgents: null,
      compose: null,
      hire: null,
      confirmQuit: false,
    };
    composeTarget = null;
    syncOverlays();
    dirty = true;
  };

  /**
   * Start a project with one agent.
   *
   * It used to start with three, plus a coder for every keyword the brief
   * happened to contain. That is a staffing decision made by a regular
   * expression, taken before anyone knows what is being built, and paid for
   * per token: the idea agent and the planner both opened by reading the
   * same vague sentence the orchestrator was reading, and a brief with the
   * word "database" in it bought a backend engineer sight unseen.
   *
   * So: the orchestrator, alone. It talks to the developer until the brief
   * is real, hands it to a planner it asks for by name, reads the plan, and
   * then hires against the plan rather than against the sentence. Growing
   * the fleet is `request_agent`, and the pump below is what answers it.
   *
   * No mission is set here either. The mission used to be the raw brief with
   * two boilerplate constraints bolted on, written before anyone had thought
   * about it, and every agent then read it as if it were considered. The
   * planner sets a real one once there is something to say.
   */
  const startProject = (brief: string): string | null => {
    const provider = selectedProvider();
    if (provider === null) return hint ?? 'Install Codex, Claude Code, or another supported agent CLI first.';
    const roles = projectRoles();
    for (const role of roles) {
      const err = launch({
        recipeId: provider.recipe.id,
        roleId: role.id,
        prompt: brief,
        trust: role.defaultTrust,
        auth: launchAuth,
      });
      if (err !== null) return `${role.label}: ${err}`;
    }
    return null;
  };

  /**
   * Launch the agents the fleet has asked for.
   *
   * The orchestrator cannot start a process — giving an agent that power is
   * how a fleet grows without bound in the one dimension that costs real
   * money — so it writes a request to the ledger and this answers it. Every
   * hire is therefore a row with a reason attached, and "why are there five
   * agents" has an answer that is not a guess.
   *
   * Refusals are recorded as decisions too, rather than left as a request
   * that silently never happened: an orchestrator waiting on a colleague
   * that was never launched would wait forever, so it is told.
   */
  /**
   * Tell the agent that asked for a colleague what became of the request.
   *
   * Writing the outcome to `agent_requests` records it; it does not deliver
   * it. The orchestrator has no reason to poll that table and no tool that
   * reads it, so a request that was declined used to look exactly like one
   * that had not been got to yet -- and an orchestrator that cannot tell
   * those apart waits forever, then reports to the developer that somebody
   * else must launch the agent. That was observed in the wild, and this is
   * the missing half of it.
   *
   * Sent as a 'tell', which obliges no reply. The recipient needs to know
   * and does not need to answer.
   */
  const tellRequester = (request: AgentRequestRow, subject: string, body: string): void => {
    const avise = ledger.agentsByName('avise')[0] ?? null;
    try {
      ledger.sendMessage({
        // Addressed from the requester to itself when avise has no agent row
        // of its own: a message with no sender cannot be stored, and the
        // alternative -- dropping it -- is the bug this exists to fix.
        fromAgentId: avise?.id ?? request.requestedBy,
        toAgentId: request.requestedBy,
        kind: 'tell',
        subject,
        body,
      });
    } catch {
      // A fleet that cannot be messaged is still a fleet that should run.
      // The notice below reaches the human either way.
    }
  };

  /**
   * Answer the fleet's requests for colleagues.
   *
   * It does not launch directly any more: it opens the hire panel and the
   * developer chooses which installed provider runs the agent. The
   * orchestrator decides that an agent is needed and what it is for -- which
   * it can reason about -- and the developer decides what it costs to run,
   * which the orchestrator cannot see and is not paying for.
   *
   * One at a time. Two overlapping confirmations would be two panels
   * competing for the same keystroke, and the queue is shown in the panel
   * so a developer hiring three agents knows how many are left.
   */
  const pumpAgentRequests = (): void => {
    // Something is already waiting on this keyboard. Asking twice is how a
    // keystroke meant for one panel lands in another.
    if (state.hire !== null || state.launcher !== null || state.savedAgents !== null) return;

    let pending;
    try {
      pending = ledger.pendingAgentRequests();
    } catch {
      return;
    }
    if (pending.length === 0) return;

    for (const request of pending) {
      const role: BuiltInAgentRole | null = builtInAgentRole(request.role);
      if (role === null) {
        const detail =
          `There is no "${request.role}" role. Ask for one of: ${BUILT_IN_AGENT_ROLES.map((r) => r.id).join(', ')}.`;
        ledger.decideAgentRequest(request.id, 'declined', detail);
        tellRequester(
          request,
          `Could not hire "${request.role}"`,
          `${detail}\n\nNothing is waiting on you and nobody else is going to launch it. Call request_agent again with one of those exact role ids.`,
        );
        pendingNotice = { text: `Declined a request for an unknown role "${request.role}".`, level: 'warn' };
        continue;
      }

      if (fleet.size >= MAX_SESSIONS) {
        // Left pending rather than declined: the ceiling is this view's, not
        // the plan's, and the request becomes launchable the moment somebody
        // closes an agent. Declining it would lose the orchestrator's
        // reasoning for a reason that is temporary.
        pendingNotice = {
          text: `${role.label} was requested but ${MAX_SESSIONS} agents is the limit. Close one with X.`,
          level: 'warn',
        };
        return;
      }

      const options: HireOption[] = available.map((a) => ({
        id: a.recipe.id,
        label: a.recipe.label,
        bin: a.bin,
      }));
      const requester = ledger.getAgent(request.requestedBy);
      const preferred = options.findIndex((o) => o.id === selectedProvider()?.recipe.id);

      state = {
        ...state,
        hire: {
          requestId: request.id,
          roleLabel: role.label,
          requestedBy: requester?.name ?? request.requestedBy.slice(0, 8),
          reason: request.reason,
          options,
          selected: preferred >= 0 ? preferred : 0,
          queued: pending.length - 1,
        },
      };
      dirty = true;
      return;
    }
  };

  /**
   * The developer answered the hire panel.
   *
   * `recipeId` null is a decline. Either way the requester is told, which is
   * the whole point of routing this through one function: the three ways a
   * hire can end -- started, declined, failed to start -- all have to reach
   * the agent that asked, or it waits on a colleague that is never coming.
   */
  const resolveHire = (recipeId: string | null): void => {
    const hire = state.hire;
    if (hire === null) return;
    state = { ...state, hire: null };
    dirty = true;

    let request: AgentRequestRow | undefined;
    try {
      request = ledger.pendingAgentRequests().find((r) => r.id === hire.requestId);
    } catch {
      return;
    }
    if (request === undefined) return;
    const role = builtInAgentRole(request.role);
    if (role === null) return;

    if (recipeId === null) {
      const detail = 'The developer declined this hire.';
      ledger.decideAgentRequest(request.id, 'declined', detail);
      tellRequester(
        request,
        `${role.label} was not hired`,
        `${detail}\n\nDo not ask again for the same agent without a new reason -- the developer has seen this one. Carry on with the fleet you have, and if the plan genuinely cannot proceed without it, say so to the developer in plain language and explain what will not get done.`,
      );
      pendingNotice = { text: `Declined: ${role.label}.`, level: 'warn' };
      return;
    }

    const err = launch({
      recipeId,
      roleId: role.id,
      prompt: request.prompt,
      trust: role.defaultTrust,
      auth: launchAuth,
    });
    if (err !== null) {
      ledger.decideAgentRequest(request.id, 'failed', err);
      tellRequester(
        request,
        `${role.label} could not be started`,
        `${err}\n\nThis is an environment problem, not a decision. Tell the developer what you were trying to hire and why, and carry on with the fleet you have.`,
      );
      pendingNotice = { text: `Could not hire ${role.label}: ${err}`, level: 'error' };
      return;
    }

    ledger.decideAgentRequest(request.id, 'launched', request.reason);
    pendingNotice = { text: `Hired ${role.label}: ${request.reason}`, level: 'ok' };
  };

  // ------------------------------------------------------------ scene files
  //
  // Two mechanisms, because they answer two different fears.
  //
  // `ctrl+s` is the deliberate one: you have a fleet you like and you want a
  // file you can keep, commit, or mail. It writes where you ask.
  //
  // The autosave is the undeliberate one, and it is the one that actually
  // saves the evening. Nobody closes a terminal having first thought "I
  // should preserve this"; they close it because it is midnight. So a scene
  // is written continuously, next to the ledger, and the question on the way
  // out is only where to *keep* it — never whether it still exists.

  // ------------------------------------------------------------- comms log
  //
  // The ledger already holds every message, and it is the authoritative
  // record. This is the other thing people mean by "logged": a file you can
  // `tail -f` in a second window while the fleet works, without a database
  // client and without the live view stealing your terminal.
  //
  // JSON lines, one message per line, append-only. Append-only matters more
  // than it looks: a log that is rewritten is a log whose history you cannot
  // trust, and the point of watching agents talk is to be able to go back
  // afterwards and find the sentence where it went wrong.
  const commsLogPath = join(cwd, '.avise', 'logs', 'comms.jsonl');
  /** The newest message already written, so a poll appends only what is new. */
  let lastLoggedMessageAt = 0;

  const appendCommsLog = (): void => {
    let fresh;
    try {
      fresh = ledger.messages(lastLoggedMessageAt, 200).filter((m) => m.sentAt > lastLoggedMessageAt);
    } catch {
      return;
    }
    if (fresh.length === 0) return;
    const nameOf = (id: string | null): string =>
      id === null ? '*' : (safeAgentName(ledger, id) ?? id.slice(0, 8));
    const lines = fresh
      .map((m) =>
        JSON.stringify({
          at: new Date(m.sentAt).toISOString(),
          from: nameOf(m.fromAgentId),
          to: nameOf(m.toAgentId),
          kind: m.kind,
          subject: m.subject,
          body: m.body,
        }),
      )
      .join('\n');
    try {
      mkdirSync(dirname(commsLogPath), { recursive: true });
      appendFileSync(commsLogPath, `${lines}\n`, 'utf8');
      lastLoggedMessageAt = fresh[fresh.length - 1]?.sentAt ?? lastLoggedMessageAt;
    } catch {
      // A log that cannot be written must not stop the fleet that is being
      // logged. The ledger still has every message.
    }
  };

  let lastAutosave = 0;
  let sceneDirty = true;
  /** Where the last explicit save went, so a second ctrl+s does not re-ask. */
  let savedScenePath: string | null = null;

  const buildScene = (): Scene =>
    captureScene({
      projectName: state.projectName ?? opts.projectName ?? basename(cwd),
      cwd,
      fleet,
      ledger,
      version: AVISE_VERSION,
    });

  /**
   * Write the rolling autosave, at most every few seconds.
   *
   * Throttled because capturing a scene walks every transcript, and doing
   * that at the poll rate would spend more time serialising the work than
   * the agents spend doing it. Throttled rather than event-driven because
   * the thing it is guarding against is an exit nobody announced: a save
   * that only happens on a clean quit is a save that does not happen.
   */
  const autosave = (force = false): void => {
    if (ledger.path === ':memory:') return;
    const now = Date.now();
    if (!force && (now - lastAutosave < 5000 || !sceneDirty)) return;
    lastAutosave = now;
    sceneDirty = false;
    try {
      saveScene(autosavePath(ledger.path), buildScene());
    } catch {
      // Autosaving is a courtesy. It must never be the reason the view dies,
      // and it must never be the reason a quit hangs.
    }
  };

  /** Write a scene where the user asked, and say so plainly. */
  const saveSceneTo = (path: string): void => {
    try {
      saveScene(path, buildScene());
      savedScenePath = path;
      flash(`Saved to ${path}. Reopen it with: avise open "${path}"`, 'ok');
    } catch (err) {
      flash(`Could not save: ${(err as Error).message}`, 'error');
    }
  };

  const closeLauncher = (): void => {
    editor.clear();
    modelEditor.clear();
    commandEditor.clear();
    saveEditor.clear();
    state = { ...state, launcher: null };
    dirty = true;
  };

  const openSavedAgents = (): void => {
    if (profiles.length === 0) {
      openLauncher();
      return;
    }
    savedCursor = 0;
    state = {
      ...state,
      hire: null,
      savedAgents: savedAgentsView(),
      launcher: null,
      compose: null,
      confirmQuit: false,
    };
    composeTarget = null;
    dirty = true;
  };

  const closeSavedAgents = (): void => {
    state = { ...state, savedAgents: null };
    dirty = true;
  };

  const openProjectTab = (): boolean => {
    if (process.platform !== 'win32') return false;
    // findOnPath applies PATHEXT itself; passing `wt.exe` would make it look
    // for `wt.exe.exe` and silently force the same-tab fallback.
    const wt = findOnPath('wt');
    if (wt === null || process.argv[1] === undefined) return false;
    const projectDir = join(cwd, '.avise', 'projects', `new-${Date.now()}`);
    const projectDb = join(projectDir, 'ledger.db');
    mkdirSync(projectDir, { recursive: true });
    const child = spawn(
      wt,
      [
        'new-tab',
        '--title',
        'Avise · new project',
        '--startingDirectory',
        cwd,
        '--',
        process.execPath,
        process.argv[1],
        'watch',
        '--project-page',
        '--project-name',
        'new project',
        '--db',
        projectDb,
      ],
      { detached: true, stdio: 'ignore', windowsHide: true },
    );
    child.unref();
    return true;
  };

  /**
   * Bring a saved project back.
   *
   * Each agent is launched with an empty prompt, which creates the session
   * without starting a turn, and then reattached to its old conversation.
   * Nothing is sent to any model until the developer sends something: a
   * restore that woke four agents up and spent four turns reorienting them
   * would charge for the privilege of opening a file.
   *
   * Agents that cannot be rebuilt are reported rather than skipped. "Three
   * of your four agents came back" is something the developer has to know
   * before they start giving instructions to a team that is missing someone.
   */
  const restoreScene = (scene: Scene): void => {
    const problems: string[] = [];
    let restored = 0;

    for (const saved of scene.agents) {
      const role = saved.roleId === null ? null : builtInAgentRole(saved.roleId);
      const chosen = available.find((a) => a.recipe.id === saved.recipeId);
      if (chosen === undefined && saved.command === null) {
        problems.push(`${saved.name}: "${saved.recipeId}" is not on PATH here.`);
        continue;
      }

      const err = launch({
        ...(chosen !== undefined
          ? { recipeId: chosen.recipe.id }
          : { command: saved.command ?? '' }),
        ...(role !== null ? { roleId: role.id } : {}),
        // Empty: the session is created, no turn is started, and the first
        // prompt the developer types resumes the real conversation.
        prompt: '',
        trust: saved.trust,
        auth: saved.auth,
        model: saved.model,
        name: saved.name,
      });
      if (err !== null) {
        problems.push(`${saved.name}: ${err}`);
        continue;
      }

      const session = fleet.sessions()[fleet.size - 1];
      session?.restore({
        conversationId: saved.conversationId,
        transcript: saved.transcript.map((l) => ({
          kind: l.kind as TranscriptLine['kind'],
          text: l.text,
          at: l.at,
          ...(l.label !== undefined ? { label: l.label } : {}),
        })),
        stats: { turns: saved.turns, costUsd: saved.costUsd, startedAt: saved.startedAt },
      });
      restored++;
    }

    if (scene.project.cwd !== cwd) {
      problems.push(
        `This scene was saved in ${scene.project.cwd}, and you have opened it in ${cwd}. ` +
          'The agents will work on the files here, not the ones they remember.',
      );
    }

    state = { ...state, projectName: scene.project.name };
    if (problems.length > 0) {
      flash(`Reopened ${restored} of ${scene.agents.length} agents. ${problems[0]}`, 'warn');
      for (const p of problems.slice(1)) {
        fleet.sessions()[0]?.note(p);
      }
    } else {
      flash(
        `Reopened ${describeScene(scene)} Send a prompt and each agent picks up where it left off.`,
        'ok',
      );
    }
    if (restored > 0) focusAgent(0, false);
  };



  const focusAgent = (index: number, open: boolean): void => {
    const list = cards();
    if (list.length === 0) {
      flash('No agents are running. Press n to launch one.', 'warn');
      return;
    }
    const next = ((index % list.length) + list.length) % list.length;
    state = {
      ...state,
      focus: next,
      scroll: 0,
      ...(open ? { pane: 'agent' as const } : {}),
      confirmQuit: false,
    };
    dirty = true;
  };

  const arbitrate = (decision: 'allow' | 'deny'): void => {
    const list = snap.status.openConflicts;
    const c = list[state.selected];
    if (!c) {
      flash('No conflict selected.', 'warn');
      return;
    }
    try {
      ledger.resolveConflict(c.id, decision, 'human');
      snap = readSnapshot(ledger, projectAgentIds);
      const max = snap.status.openConflicts.length - 1;
      state = { ...state, selected: Math.min(state.selected, max) };
      flash(
        `${decision === 'allow' ? 'Allowed' : 'Denied'} ${c.normKey}.`,
        decision === 'allow' ? 'ok' : 'warn',
      );
    } catch (err) {
      flash(`Could not resolve: ${(err as Error).message}`, 'error');
    }
  };

  // Declared before the key handler is installed, not after. `screen.start()`
  // begins delivering keystrokes immediately, and the timers below are
  // created a few statements later: a 'q' arriving in that window reached a
  // `clearInterval(tick)` whose binding was still uninitialised, and the
  // ReferenceError escaped before teardown ran -- leaving the terminal in raw
  // mode with no cursor, which is the one outcome this whole module exists to
  // avoid.
  let tick: NodeJS.Timeout | undefined;
  let poll: NodeJS.Timeout | undefined;
  let stopAt: NodeJS.Timeout | undefined;
  let quitting = false;

  /**
   * Tear down, then resolve.
   *
   * The screen is restored *before* the fleet is stopped, and the order is
   * deliberate: shutting the fleet down takes up to three seconds while
   * processes die, and three seconds of a frozen full-screen view is
   * indistinguishable from a hang. The terminal comes back first, the
   * stopping is reported as ordinary text, and the process exits when the
   * children are actually gone.
   */
  const quit = (): void => {
    if (quitting) return;
    quitting = true;
    if (tick) clearInterval(tick);
    if (poll) clearInterval(poll);
    if (stopAt) clearTimeout(stopAt);
    screen.stop();

    const live = fleet.sessions().filter((s) => s.busy).length;
    if (live > 0) {
      process.stdout.write(
        `avise: stopping ${live} running agent${live === 1 ? '' : 's'} and releasing what they held...\n`,
      );
    }
    void fleet.shutdown(ledger).then(
      () => done(),
      () => done(),
    );
  };

  /**
   * One keystroke.
   *
   * Written as an explicit cascade of modes rather than a table, because the
   * precedence *is* the behaviour: while a prompt is being typed, `q` is the
   * letter q. Getting that ordering wrong in a view that owns live processes
   * does not produce a cosmetic bug -- it kills three agents mid-task because
   * somebody typed the word "quick".
   */
  screen.onKey((k: Key) => {
    // 0. The hire confirmation, above everything. It is the only overlay
    //    here the developer did not open, so it is the only one that can be
    //    on screen while they believed they were doing something else -- and
    //    the keys underneath it start and stop paid processes. Nothing may
    //    reach past it.
    if (state.hire !== null) {
      const options = state.hire.options;
      if (k.name === 'escape' || k.name === 'ctrl-c' || (k.name === 'char' && k.ch === 'q')) {
        resolveHire(null);
        return;
      }
      if (options.length === 0) return;
      if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) {
        state = {
          ...state,
          hire: {
            ...state.hire,
            selected: (state.hire.selected - 1 + options.length) % options.length,
          },
        };
        dirty = true;
        return;
      }
      if (k.name === 'down' || k.name === 'tab' || (k.name === 'char' && k.ch === 'j')) {
        state = {
          ...state,
          hire: { ...state.hire, selected: (state.hire.selected + 1) % options.length },
        };
        dirty = true;
        return;
      }
      if (k.name === 'enter') {
        resolveHire(options[state.hire.selected]?.id ?? null);
        return;
      }
      return;
    }

    // 1. The saved-agents list. Above the launcher because it is what
    //    opens the launcher, and because its keys are a strict subset.
    if (state.savedAgents !== null) {
      const rows = state.savedAgents.rows;
      if (k.name === 'escape' || k.name === 'ctrl-c' || (k.name === 'char' && k.ch === 'q')) {
        closeSavedAgents();
        return;
      }
      if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) {
        savedCursor = (savedCursor - 1 + rows.length) % rows.length;
        syncOverlays();
        dirty = true;
        return;
      }
      if (k.name === 'down' || k.name === 'tab' || (k.name === 'char' && k.ch === 'j')) {
        savedCursor = (savedCursor + 1) % rows.length;
        syncOverlays();
        dirty = true;
        return;
      }
      if (k.name === 'char' && k.ch === 'd') {
        const row = rows[savedCursor];
        if (row === undefined || row.id === '') return;
        const failed = persistProfiles(forgetProfile(profiles, row.id));
        if (failed !== null) flash(failed, 'error');
        if (profiles.length === 0) {
          closeSavedAgents();
          openLauncher();
          flash(`Forgot "${row.name}".`, 'ok');
          return;
        }
        savedCursor = Math.min(savedCursor, profiles.length);
        syncOverlays();
        flash(`Forgot "${row.name}".`, 'ok');
        return;
      }
      if (k.name === 'enter') {
        const row = rows[savedCursor];
        const profile = row === undefined || row.id === '' ? null : findProfile(profiles, row.id);
        closeSavedAgents();
        openLauncher(profile);
        return;
      }
      return;
    }

    // 1. The launcher owns the keyboard, except for the keys that are its
    //    own controls.
    if (state.launcher !== null) {
      // Ctrl-C closes the panel rather than the view, the way Escape does.
      // Nothing here is worth quitting over, and a key that kills three
      // running agents must not be one a half-filled form can reach.
      if (k.name === 'escape' || k.name === 'ctrl-c') {
        closeLauncher();
        return;
      }
      if (launchOptions.length === 0) {
        // Nothing to launch: any key closes it. Leaving it open with a field
        // that cannot do anything is a dead end.
        closeLauncher();
        return;
      }

      const fields = launchFields({ options: launchOptions, selected: launchRecipe, providers: providerOptions });
      // A field can leave the cycle underneath the cursor -- switching to a
      // custom command retires `model` -- so the cursor is re-seated rather
      // than trusted.
      if (!fields.includes(launchField)) launchField = 'prompt';
      const textField =
        launchField === 'model' ||
        launchField === 'command' ||
        launchField === 'prompt' ||
        launchField === 'save';
      const activeEditor =
        launchField === 'model'
          ? modelEditor
          : launchField === 'command'
            ? commandEditor
            : launchField === 'save'
              ? saveEditor
              : editor;

      const moveField = (delta: number): void => {
        const at = fields.indexOf(launchField);
        launchField = fields[(at + delta + fields.length) % fields.length] as LaunchField;
        syncOverlays();
        dirty = true;
      };

      if (k.name === 'tab') {
        moveField(1);
        return;
      }
      // Up and down walk the fields, including inside a text field: in a
      // form this tall, arrows that mean "history" in one row and "move"
      // in the next are arrows nobody can use. The exception is the agent
      // row, where all four arrows change the agent -- it is a horizontal
      // control with no caret to move, so there is nothing else for them
      // to mean, and Tab still leaves it.
      if (k.name === 'up' && launchField !== 'agent') {
        moveField(-1);
        return;
      }
      if (k.name === 'down' && launchField !== 'agent') {
        moveField(1);
        return;
      }

      if (k.name === 'left' || k.name === 'right' || (k.name === 'up' || k.name === 'down')) {
        const delta = k.name === 'left' || k.name === 'up' ? -1 : 1;
        if (launchField === 'agent') {
          launchRecipe = (launchRecipe + delta + launchOptions.length) % launchOptions.length;
          // A custom command cannot be told to use a subscription, so the
          // setting is reset rather than left reading as something it is
          // not. Refusing to honour it silently is the one option that is
          // worse than both.
          if (chosenOption().custom && launchAuth === 'subscription') launchAuth = 'inherit';
          syncOverlays();
          dirty = true;
          return;
        }
        if (launchField === 'provider') {
          if (providerOptions.length > 0) {
            launchProvider = (launchProvider + delta + providerOptions.length) % providerOptions.length;
            modelEditor.clear();
            launchAuth = 'inherit';
          }
          syncOverlays();
          dirty = true;
          return;
        }
        if (launchField === 'trust') {
          const at = TRUST_LEVELS.indexOf(launchTrust);
          launchTrust = TRUST_LEVELS[
            (at + delta + TRUST_LEVELS.length) % TRUST_LEVELS.length
          ] as Trust;
          syncOverlays();
          dirty = true;
          return;
        }
        if (launchField === 'auth') {
          if (chosenOption().custom) {
            flash(
              'avise does not know which variables override a custom command\'s login, ' +
                'so it will not pretend to change it.',
              'warn',
            );
            return;
          }
          const at = AUTH_MODES.indexOf(launchAuth);
          launchAuth = AUTH_MODES[(at + delta + AUTH_MODES.length) % AUTH_MODES.length] as Auth;
          syncOverlays();
          dirty = true;
          return;
        }
        // A text field: the arrows are the caret's.
        activeEditor.handle(k);
        syncOverlays();
        dirty = true;
        return;
      }

      // `s` opens the saved list, but only from a field where it is not a
      // letter somebody is typing.
      if (!textField && k.name === 'char' && k.ch === 's' && profiles.length > 0) {
        closeLauncher();
        openSavedAgents();
        return;
      }

      if (k.name === 'enter') {
        const option = chosenOption();
        const prompt = editor.value;
        if (prompt.trim() === '') {
          launchField = 'prompt';
          flash('Give the agent something to do first.', 'warn');
          syncOverlays();
          dirty = true;
          return;
        }
        const command = commandEditor.value.trim();
        if (option.custom && command === '') {
          launchField = 'command';
          flash('Name the command to run, e.g. "node ./my-agent.mjs".', 'warn');
          syncOverlays();
          dirty = true;
          return;
        }
        const model = modelEditor.value.trim();
        if (launcherMode === 'project') {
          const projectError = startProject(prompt);
          if (projectError !== null) {
            flash(projectError, 'error');
            syncOverlays();
            dirty = true;
            return;
          }
          editor.commit();
          closeLauncher();
          focusAgent(0, true);
          flash(
            'Orchestrator started. It will ask you what it needs to know, then hire the rest of the team itself.',
            'ok',
          );
          return;
        }

        const err = launch({
          ...(option.custom
            ? { command }
            : { recipeId: selectedProvider()?.recipe.id }),
          ...(option.roleId !== undefined ? { roleId: option.roleId } : {}),
          prompt,
          trust: launchTrust,
          auth: launchAuth,
          ...(model !== '' ? { model } : {}),
        });
        if (err !== null) {
          // The panel stays open with everything still in it: a failed
          // launch is almost always one field away from a working one, and
          // retyping the prompt to fix a model name is a tax.
          flash(err, 'error');
          syncOverlays();
          dirty = true;
          return;
        }

        const saveName = saveEditor.value.trim();
        if (saveName !== '') {
          const failed = persistProfiles(
            rememberProfile(profiles, {
              name: saveName,
              recipeId: option.custom ? null : (selectedProvider()?.recipe.id ?? null),
              command: option.custom ? command : null,
              model: model === '' ? null : model,
              trust: launchTrust,
              auth: launchAuth,
              note: noteFromPrompt(prompt),
            }),
          );
          if (failed !== null) flash(failed, 'error');
        }

        editor.commit();
        closeLauncher();
        // Straight into the new agent's pane. The thing a person wants to see
        // after launching an agent is the agent.
        focusAgent(fleet.size - 1, true);
        const saved = saveName === '' ? '' : ` Saved as "${saveName}".`;
        flash(
          `Launched ${option.label} with trust: ${launchTrust}, auth: ${launchAuth}.${saved}`,
          launchTrust === 'all' ? 'warn' : 'ok',
        );
        return;
      }

      if (textField) {
        activeEditor.handle(k);
        syncOverlays();
        dirty = true;
      }
      return;
    }

    // 2. The composer owns the keyboard. Everything is a character.
    if (state.compose !== null && composeTarget !== null) {
      const verdict = editor.handle(k);
      if (verdict === 'cancel') {
        closeCompose();
        return;
      }
      if (verdict === 'submit') {
        const prompt = editor.commit();
        const session = fleet.byHandle(composeTarget);
        if (prompt.trim() === '') {
          closeCompose();
          return;
        }
        if (session === null) {
          flash('That agent is gone.', 'error');
          closeCompose();
          return;
        }
        session.send(prompt);
        flash(
          session.busy && session.queued > 0
            ? `Queued for ${session.handle}: it is mid-turn.`
            : `Sent to ${session.handle}.`,
          'ok',
        );
        // The composer stays open. Supervising several agents is a
        // conversation, and closing the field after every line would make a
        // follow-up cost two keystrokes more than it should.
        syncOverlays();
        return;
      }
      syncOverlays();
      dirty = true;
      return;
    }

    // 2b. The logs panel, which has keys of its own.
    //
    // Ahead of the generic overlay handler below, because this is the one
    // overlay where a keystroke means something: closing it on j would make
    // a scrollable log unscrollable.
    if (state.logs !== null) {
      const logs = state.logs;
      // The same arithmetic the renderer does, so a clamp here and a slice
      // there agree about where the bottom is.
      const room = Math.max(3, screen.rows - header(u, snap, state).length - 1 - 2 - 2);
      const atMost = maxLogScroll(u, snap.logs ?? EMPTY_LOGS, logs, state.now, room);
      const retab = (tab: LogTabId): void => {
        // Scroll resets with the tab. Carrying row 60 of the event log into
        // a comms log with four rows in it lands the reader on an empty
        // screen and reads as a panel that is broken rather than scrolled.
        state = { ...state, logs: { tab, scroll: 0 } };
        dirty = true;
      };
      // `q` closes the panel here rather than the view, the way it does in
      // the saved-agents list: in an overlay it is the key people reach for
      // to back out, and quitting a fleet by backing out of a log would be
      // an expensive surprise.
      if (
        k.name === 'escape' ||
        k.name === 'ctrl-c' ||
        (k.name === 'char' && (k.ch === 'l' || k.ch === 'q'))
      ) {
        state = { ...state, logs: null };
        dirty = true;
        return;
      }
      if (k.name === 'right' || k.name === 'tab') {
        retab(nextTab(logs.tab, 1));
        return;
      }
      if (k.name === 'left') {
        retab(nextTab(logs.tab, -1));
        return;
      }
      if (k.name === 'char' && k.ch >= '1' && k.ch <= '4') {
        retab(LOG_TABS[Number(k.ch) - 1]!.id);
        return;
      }
      if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) {
        state = { ...state, logs: { ...logs, scroll: Math.min(atMost, logs.scroll + 1) } };
        dirty = true;
        return;
      }
      if (k.name === 'down' || (k.name === 'char' && k.ch === 'j')) {
        state = { ...state, logs: { ...logs, scroll: Math.max(0, logs.scroll - 1) } };
        dirty = true;
        return;
      }
      if (k.name === 'char' && k.ch === 'g') {
        state = { ...state, logs: { ...logs, scroll: 0 } };
        dirty = true;
        return;
      }
      if (k.name === 'char' && k.ch === 'G') {
        state = { ...state, logs: { ...logs, scroll: atMost } };
        dirty = true;
        return;
      }
      // Ctrl-S still saves from anywhere, so it falls through. Everything
      // else is swallowed: a stray letter should not close a log somebody
      // is reading.
      if (!(k.name === 'char' && k.ch === 's' && k.ctrl)) return;
    }

    // 3. An overlay panel: any key closes it.
    if (state.showHelp || state.showMission) {
      state = { ...state, showHelp: false, showMission: false };
      dirty = true;
      return;
    }

    // 3b. Save the project, from anywhere.
    //
    // Bound before the quit handler, so it works while the quit prompt is
    // up: "wait, let me keep this first" is exactly when people reach for
    // it, and a shortcut that stops working at that moment is the one that
    // loses the work.
    if (k.name === 'char' && k.ch === 's' && k.ctrl) {
      saveSceneTo(savedScenePath ?? defaultScenePath(cwd, state.projectName ?? basename(cwd)));
      return;
    }

    // 4. Quitting, which needs confirming when it would kill something.
    if (k.name === 'ctrl-c' || (k.name === 'char' && k.ch === 'q')) {
      const live = fleet.sessions().filter((s) => s.busy).length;
      if (live === 0 || state.confirmQuit) {
        // Written unconditionally on the way out, whether or not anybody
        // asked. This is the autosave, not the named scene: it costs a few
        // milliseconds and it is the difference between closing a terminal
        // and losing an evening.
        autosave(true);
        quit();
        return;
      }
      state = { ...state, confirmQuit: true };
      dirty = true;
      return;
    }
    // At the quit prompt, `s` saves a named scene and then goes.
    if (state.confirmQuit && k.name === 'char' && k.ch === 's' && !k.ctrl) {
      saveSceneTo(savedScenePath ?? defaultScenePath(cwd, state.projectName ?? basename(cwd)));
      autosave(true);
      quit();
      return;
    }
    if (state.confirmQuit) {
      state = { ...state, confirmQuit: false };
      dirty = true;
      // Fall through: the key the user pressed instead of q still does its job.
    }

    // 5. Fleet controls, in both panes.
    if (k.name === 'char' && k.ch >= '1' && k.ch <= '9') {
      focusAgent(Number(k.ch) - 1, true);
      return;
    }
    if (k.name === 'tab') {
      focusAgent(state.focus < 0 ? 0 : state.focus + 1, state.pane === 'agent');
      return;
    }
    // Logs, from the board and from a transcript both. Reading an agent's
    // output is exactly when you want to know what it was told by another
    // agent, so needing to go back to the board first would be a step in
    // the wrong direction.
    if (k.name === 'char' && k.ch === 'l') {
      state = { ...state, logs: { tab: 'comms', scroll: 0 } };
      dirty = true;
      return;
    }
    if (k.name === 'char' && k.ch === 'n') {
      openLauncher();
      return;
    }
    if (k.name === 'char' && k.ch === 'N') {
      openSavedAgents();
      return;
    }
    if (k.name === 'char' && k.ch === 'P') {
      if (openProjectTab()) {
        flash('Opened a separate project tab.', 'ok');
      } else {
        openLauncher(null, 'project');
      }
      return;
    }
    if (k.name === 'char' && (k.ch === 'i' || k.ch === 'c')) {
      openCompose(focused() ?? cards()[0] ?? null);
      return;
    }
    if (k.name === 'char' && k.ch === 'o') {
      if (state.pane === 'agent') {
        state = { ...state, pane: 'board' };
      } else if (cards().length > 0) {
        state = { ...state, pane: 'agent', focus: Math.max(0, state.focus), scroll: 0 };
      } else {
        flash('No agents are running. Press n to launch one.', 'warn');
        return;
      }
      dirty = true;
      return;
    }
    if (k.name === 'char' && k.ch === 'x') {
      const card = focused();
      const session = card === null ? null : fleet.byHandle(card.handle);
      if (session === null) {
        flash('No agent is focused.', 'warn');
        return;
      }
      if (!session.busy) {
        const dropped = session.clearQueue();
        flash(
          dropped > 0 ? `Cleared ${session.handle}'s queue.` : `${session.handle} is not running a turn.`,
          'warn',
        );
        return;
      }
      session.interrupt();
      flash(`Stopping ${session.handle}'s turn.`, 'warn');
      return;
    }
    if (k.name === 'char' && k.ch === 'X') {
      const card = focused();
      const session = card === null ? null : fleet.byHandle(card.handle);
      if (session === null) {
        flash('No agent is focused.', 'warn');
        return;
      }
      // Reaped before it is forgotten. Dropping the session without releasing
      // its claims would leave the ledger holding scopes for a process that
      // no longer exists and that avise is no longer watching -- which is the
      // exact state the fleet exists to prevent, caused by the fleet.
      const agentId = session.ledgerAgentId;
      fleet.remove(session);
      if (agentId !== null) fleet.reapAgent(ledger, agentId, session.name, 'stopped');
      const remaining = cards().length;
      state = {
        ...state,
        focus: remaining === 0 ? -1 : Math.min(state.focus, remaining - 1),
        pane: remaining === 0 ? 'board' : state.pane,
      };
      flash(`Closed ${session.handle}.`, 'warn');
      return;
    }

    // 6. The agent pane's own keys.
    if (state.pane === 'agent') {
      if (k.name === 'escape') {
        state = { ...state, pane: 'board' };
        dirty = true;
        return;
      }
      if (k.name === 'enter') {
        openCompose(focused());
        return;
      }
      if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) {
        const card = focused();
        const max = card === null ? 0 : card.lines.length;
        state = { ...state, scroll: Math.min(max, state.scroll + 3) };
        dirty = true;
        return;
      }
      if (k.name === 'down' || (k.name === 'char' && k.ch === 'j')) {
        state = { ...state, scroll: Math.max(0, state.scroll - 3) };
        dirty = true;
        return;
      }
      if (k.name === 'char' && k.ch === 'g') {
        state = { ...state, scroll: 0 };
        dirty = true;
        return;
      }
    } else {
      // 7. The board's conflict selection.
      const count = snap.status.openConflicts.length;
      const move = (d: number): void => {
        if (count === 0) return;
        const next = state.selected < 0 ? 0 : (state.selected + d + count) % count;
        state = { ...state, selected: next };
        dirty = true;
      };
      if (k.name === 'up' || (k.name === 'char' && k.ch === 'k')) {
        move(-1);
        return;
      }
      if (k.name === 'down' || (k.name === 'char' && k.ch === 'j')) {
        move(1);
        return;
      }
      if (k.name === 'enter') {
        openCompose(focused() ?? cards()[0] ?? null);
        return;
      }
      if (k.name === 'char' && k.ch === 'a') {
        arbitrate('allow');
        return;
      }
      if (k.name === 'char' && k.ch === 'd') {
        arbitrate('deny');
        return;
      }
    }

    // 8. Everything else.
    if (k.name === 'char' && k.ch === 'P') {
      openLauncher(null, 'project');
      return;
    }
    if (k.name === 'char' && k.ch === 'p') {
      state = { ...state, showPets: !state.showPets };
      dirty = true;
    } else if (k.name === 'char' && k.ch === '?') {
      state = { ...state, showHelp: true };
      dirty = true;
    } else if (k.name === 'char' && k.ch === 'm') {
      state = { ...state, showMission: true };
      dirty = true;
    } else if (k.name === 'char' && k.ch === 'r') {
      snap = readSnapshot(ledger, projectAgentIds);
      flash('Reread the ledger.', 'ok');
    } else if (k.name === 'char' && k.ch === 't') {
      const names = themeNames();
      const next = names[(names.indexOf(theme.name) + 1) % names.length] as string;
      theme = resolveTheme(next);
      u = new Ui(caps, theme);
      syncOverlays();
      flash(`Theme: ${next}`, 'ok');
    }
  });

  screen.onResized(() => {
    // The Ui caches the width it was built with, so a resize needs a new one.
    u = new Ui({ ...caps, width: Math.max(40, Math.min(200, screen.columns)) }, theme);
    // And the overlays cache a field width measured from the old one, so a
    // resize that is not followed by this leaves a caret in the wrong column.
    syncOverlays();
    dirty = true;
  });

  screen.start();

  const draw = (): void => {
    const now = Date.now();
    if (pendingNotice !== null) {
      flash(pendingNotice.text, pendingNotice.level);
      pendingNotice = null;
    }
    if (state.flash !== null && now > flashUntil) state = { ...state, flash: null };
    state = { ...state, elapsed: now - started, now };
    const projected = projectFleet(fleet);
    // A focus index that outlived its session. Fixed here rather than in every
    // handler that can remove one, because this is the single place that sees
    // the roster and the state together on every frame.
    if (state.focus >= projected.cards.length) {
      state = {
        ...state,
        focus: projected.cards.length - 1,
        pane: projected.cards.length === 0 ? 'board' : state.pane,
      };
    }
    if (state.compose !== null) syncOverlays();
    screen.render(frame(u, snap, state, screen.rows, projected));
    dirty = false;
  };

  /**
   * Save on the way out, however the way out happened.
   *
   * The clean quit is the easy case and it is not the one that loses work.
   * These are the others: a Ctrl-Break, a `kill`, and — the one this is
   * really for — closing the terminal window, which on Windows arrives as
   * SIGHUP with a short budget before the process is killed regardless.
   * There is no time to ask anything there, so nothing is asked: the scene
   * is already on disk and this flushes the last few seconds of it.
   *
   * Deliberately not SIGINT: the view already handles Ctrl-C as a key, and
   * a second handler would quit out from under the confirmation prompt.
   */
  const saveOnSignal = (): void => {
    autosave(true);
  };
  process.once('SIGHUP', saveOnSignal);
  process.once('SIGTERM', saveOnSignal);
  if (process.platform === 'win32') process.once('SIGBREAK', saveOnSignal);

  tick = setInterval(draw, frameMs);
  poll = setInterval(() => {
    fleet.reconcile(ledger);
    pumpAgentRequests();
    appendCommsLog();
    sceneDirty = true;
    autosave();
    if (projectAgentIds !== undefined) {
      let changed = false;
      const diskRoster = loadProjectRoster(opts.projectRosterPath);
      if (diskRoster !== undefined) {
        for (const agentId of diskRoster) {
          if (!projectAgentIds.has(agentId)) {
            projectAgentIds.add(agentId);
            changed = true;
          }
        }
      }
      for (const session of fleet.sessions()) {
        if (session.ledgerAgentId !== null && !projectAgentIds.has(session.ledgerAgentId)) {
          projectAgentIds.add(session.ledgerAgentId);
          changed = true;
        }
      }
      if (changed) saveProjectRoster(opts.projectRosterPath, projectAgentIds);
    }
    snap = readSnapshot(ledger, projectAgentIds);
    if (state.selected >= snap.status.openConflicts.length) {
      state = { ...state, selected: snap.status.openConflicts.length - 1 };
    }
  }, pollMs);
  if (opts.durationMs !== undefined) stopAt = setTimeout(quit, opts.durationMs);

  if (opts.scenePath !== undefined) {
    const loaded = loadScene(opts.scenePath);
    if (loaded.ok) {
      restoreScene(loaded.scene);
      savedScenePath = opts.scenePath;
    } else {
      flash(loaded.error, 'error');
    }
  } else if (opts.projectPage) {
    openLauncher(null, 'project');
  }

  if (opts.launch !== undefined) {
    const err = launch(opts.launch);
    if (err !== null) flash(err, 'error');
    else {
      focusAgent(0, true);
      if (opts.launch.trust === 'all') {
        flash('Trust: all. This agent may run shell commands without asking.', 'warn');
      }
      // Said once, at the moment it matters, because the failure it predicts
      // is otherwise unreadable: the agent dies on "Invalid API key" while
      // the same CLI works by hand in the same terminal.
      const authNote = launchAuthWarning(opts.launch);
      if (authNote !== null) flash(authNote, 'warn');
    }
  }

  draw();
  await finished;
}

/**
 * `avise run` in a pipe: run the agents, print the transcript, exit.
 *
 * Not a fallback that does less -- a different and equally real mode. In CI,
 * in a script, or piped into a file, what is wanted is the agent's work and a
 * truthful exit status, and that is exactly what frames would destroy. The
 * reaping still happens, which is the part that matters: a CI job killed
 * mid-run must not leave claims behind in a shared ledger.
 */
async function streamToStdout(
  fleet: Fleet,
  ledger: Ledger,
  u: Ui,
  durationMs?: number,
): Promise<void> {
  const deadline = durationMs === undefined ? null : Date.now() + durationMs;
  const seen = new Map<string, number>();

  const drain = (): void => {
    for (const session of fleet.sessions()) {
      const from = seen.get(session.handle) ?? 0;
      const lines = session.transcript.all().filter((l) => l.seq > from);
      if (lines.length === 0) continue;
      seen.set(session.handle, lines[lines.length - 1]!.seq);
      for (const line of lines) {
        const tag = line.kind === 'tool' ? `${line.label ?? 'tool'}: ` : '';
        process.stdout.write(`${session.handle}  ${tag}${line.text}\n`);
      }
    }
  };

  for (;;) {
    await new Promise((r) => setTimeout(r, 120));
    drain();
    // Reconciled here too, and the comment above is only true because of this
    // line. Without it nothing ever binds a session to the ledger row it
    // registered as, so `shutdown` finds no agent id to reap and the claims
    // outlive the run -- which is the whole bug this module exists to
    // prevent, reintroduced in the mode that most needs it. A piped run is
    // usually CI, and a CI job that leaks claims into a shared ledger blocks
    // every other agent until the lease lapses.
    fleet.reconcile(ledger);
    const live = fleet.sessions().some((s) => s.busy);
    if (!live) break;
    if (deadline !== null && Date.now() > deadline) {
      process.stdout.write('avise: time limit reached; stopping the agents\n');
      break;
    }
  }

  await fleet.shutdown(ledger);
  drain();

  const failed = fleet.sessions().filter((s) => s.error !== null);
  if (failed.length > 0) {
    for (const s of failed) process.stderr.write(`avise: ${s.handle} ${s.error}\n`);
    // A non-zero code, because a script that cannot tell a failed agent from a
    // successful one will treat every run as a success.
    process.exitCode = 1;
  }
  void u;
}
