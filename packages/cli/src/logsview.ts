/**
 * The logs panel: every record avise keeps, on one screen, under `l`.
 *
 * The board already shows a short activity feed, but a feed of nine rows is
 * a notification area, not a log. The questions people actually bring to a
 * running fleet -- "what did the orchestrator tell the planner", "why is
 * there a fifth agent", "what is this agent allowed to touch" -- are all
 * answered by rows that were previously only readable by opening the SQLite
 * file or tailing `.avise/logs/comms.jsonl` in a second terminal.
 *
 * The panel is a horizontal menu of sources rather than one merged stream.
 * Merging them reads well for about thirty seconds: a message body is many
 * lines of prose and an event is one line of fact, and interleaving the two
 * buries whichever you came to read. Each tab therefore keeps its own shape
 * and its own column layout, and the tab bar makes the other sources
 * discoverable without a second key to memorise.
 *
 * Rendering is pure, like `frame()`: rows in, lines out. The panel is the
 * part of the view most likely to be read closely and least likely to be
 * exercised by hand, so it is the part that most needs to be testable
 * without a terminal.
 */

import { formatDuration } from '@avise/core';
import type { AgentBoundary, AgentRequestRow, EventRow, MessageRow } from '@avise/ledger';

import type { Ui } from './ui/components.js';
import { pad, wrap } from './ui/style.js';

/** Which log is on screen. */
export type LogTabId = 'comms' | 'activity' | 'hires' | 'boundaries';

export interface LogTab {
  readonly id: LogTabId;
  /** What the tab bar shows. */
  readonly label: string;
  /** One line under the bar, saying what this log is for. */
  readonly blurb: string;
}

/**
 * The tabs, in the order they appear.
 *
 * Comms first because it is the reason the panel exists, and because it is
 * the only one of the four whose contents nothing else in the view shows.
 */
export const LOG_TABS: readonly LogTab[] = Object.freeze([
  Object.freeze({
    id: 'comms' as const,
    label: 'agent comms',
    blurb: 'every message one agent sent another. Queued here before it is delivered.',
  }),
  Object.freeze({
    id: 'activity' as const,
    label: 'activity',
    blurb: 'the ledger event log: intents, claims, conflicts, decisions.',
  }),
  Object.freeze({
    id: 'hires' as const,
    label: 'hires',
    blurb: 'agents asking for colleagues, and what the supervisor did about it.',
  }),
  Object.freeze({
    id: 'boundaries' as const,
    label: 'boundaries',
    blurb: 'the held scope each agent runs under. It can narrow this, never widen it.',
  }),
]);

/** Everything the panel can draw, read in one pass so the frame is coherent. */
export interface LogsData {
  readonly messages: readonly MessageRow[];
  readonly events: readonly EventRow[];
  readonly requests: readonly AgentRequestRow[];
  readonly boundaries: readonly AgentBoundary[];
  /** agent id -> the name other agents address it by. */
  readonly names: ReadonlyMap<string, string>;
  /** Where the tailable copy of the comms log lives, shown as a footer. */
  readonly commsLogPath?: string;
}

export const EMPTY_LOGS: LogsData = Object.freeze({
  messages: [],
  events: [],
  requests: [],
  boundaries: [],
  names: new Map<string, string>(),
});

export interface LogsState {
  readonly tab: LogTabId;
  /** Rows scrolled past, counted from the newest. */
  readonly scroll: number;
}

/** Move `step` tabs along, wrapping, so one key can cycle the whole menu. */
export function nextTab(current: LogTabId, step: number): LogTabId {
  const i = LOG_TABS.findIndex((t) => t.id === current);
  const from = i < 0 ? 0 : i;
  const n = LOG_TABS.length;
  return LOG_TABS[(((from + step) % n) + n) % n]!.id;
}

export function tabOf(id: LogTabId): LogTab {
  return LOG_TABS.find((t) => t.id === id) ?? LOG_TABS[0]!;
}

/**
 * The horizontal menu.
 *
 * The active tab is a filled badge and the rest are muted, so the bar reads
 * as a position indicator even in a theme where every accent colour is close
 * together. Without colour, `badge` falls back to `[AGENT COMMS]`, which is
 * still unambiguous in a pipe.
 */
export function logTabBar(u: Ui, active: LogTabId): string {
  const cells = LOG_TABS.map((t) =>
    t.id === active ? u.badge(t.label.toUpperCase(), u.theme.brand) : u.muted(t.label),
  );
  return `  ${cells.join(u.muted('   '))}`;
}

/** A short name for an agent id, falling back to a readable prefix. */
function who(data: LogsData, id: string): string {
  if (id === 'human') return 'human';
  return data.names.get(id) ?? id.slice(0, 8);
}

const KIND_FACE: Readonly<Record<MessageRow['kind'], string>> = Object.freeze({
  ask: 'ask',
  tell: 'tell',
  answer: 'answer',
  handoff: 'handoff',
  broadcast: 'all',
});

/**
 * One message, as a header line plus its body.
 *
 * The body is shown in full rather than clipped to the row. A log of agent
 * conversation whose bodies are cut at one line is a log of the fact that
 * agents talked, which is the part nobody needed -- the instruction is the
 * content, and the instruction is what explains the next twenty minutes of
 * an agent's behaviour.
 */
function commsRows(u: Ui, data: LogsData, now: number, width: number): string[] {
  const out: string[] = [];
  const ordered = [...data.messages].sort((a, b) => b.sentAt - a.sentAt);
  for (const m of ordered) {
    // Spelled from the glyph set's rule rather than hard-coded: on a console
    // without Unicode an arrow renders as a replacement box in the one place
    // the row says who is talking to whom.
    const arrow = u.caps.unicode ? '→' : '->';
    const to = m.toAgentId === null ? 'everyone' : who(data, m.toAgentId);
    const state =
      m.blockedAt !== null
        ? u.danger('blocked')
        : m.readAt !== null
          ? u.muted('read')
          : m.deliveredAt !== null
            ? u.ok('delivered')
            : u.warn('queued');
    out.push(
      `  ${u.muted(pad(formatDuration(now - m.sentAt), 6, 'right'))}  ` +
        `${u.paint.fg(pad(KIND_FACE[m.kind], 7), u.theme.accent)} ` +
        `${u.bold(who(data, m.fromAgentId))} ${u.muted(arrow)} ${u.bold(to)}  ${state}`,
    );
    if (m.subject !== '') out.push(`          ${u.active(m.subject)}`);
    for (const line of m.body.split('\n')) {
      // A blank line in the body is a paragraph break the agent wrote; it is
      // kept, because prose that loses its paragraphs is the same bug as
      // prose that loses its tail.
      if (line.trim() === '') {
        out.push('');
        continue;
      }
      for (const w of wrap(line, Math.max(20, width - 12))) out.push(`          ${w}`);
    }
    if (m.blockedWhy !== null && m.blockedWhy !== '') {
      out.push(`          ${u.danger(`blocked: ${m.blockedWhy}`)}`);
    }
    out.push('');
  }
  return out;
}

/**
 * A short face for each event type.
 *
 * Exported and shared with the board's activity feed: two copies of this map
 * is how the board ends up printing a raw `message.blocked` next to a panel
 * that calls the same event BLOCKED.
 */
export const EVENT_FACE: Readonly<Record<string, string>> = Object.freeze({
  'agent.registered': 'joined',
  'agent.token.issued': 'token',
  'intent.status': 'status',
  'intent.declared': 'declared',
  'claim.granted': 'claimed',
  'claim.denied': 'DENIED',
  'claim.released': 'released',
  'claim.expired': 'expired',
  'conflict.detected': 'CONFLICT',
  'conflict.resolved': 'resolved',
  'decision.added': 'decided',
  'intent.done': 'done',
  'mission.set': 'mission',
  'process.started': 'launched',
  'process.exited': 'exited',
  'process.reaped': 'REAPED',
  'message.sent': 'sent',
  'message.delivered': 'carried',
  'message.blocked': 'BLOCKED',
  'boundary.set': 'boundary',
  'boundary.refused': 'REFUSED',
  'agent.requested': 'asked for',
  'agent.request.decided': 'hiring',
});

function eventColor(u: Ui, type: string) {
  if (type === 'conflict.detected' || type === 'claim.denied' || type === 'boundary.refused' || type === 'message.blocked') {
    return u.theme.danger;
  }
  if (type === 'claim.expired' || type === 'process.reaped') return u.theme.warn;
  if (type === 'intent.done' || type === 'conflict.resolved') return u.theme.ok;
  return u.theme.muted;
}

function activityRows(u: Ui, data: LogsData, now: number, width: number): string[] {
  const out: string[] = [];
  const ordered = [...data.events].sort((a, b) => b.seq - a.seq);
  for (const e of ordered) {
    const label = EVENT_FACE[e.type] ?? e.type;
    const head =
      `  ${u.muted(pad(formatDuration(now - e.at), 6, 'right'))}  ` +
      `${u.paint.fg(pad(label, 10), eventColor(u, e.type))} ` +
      `${u.bold(pad(who(data, e.actor), 14))}`;
    // The detail is the payload summary the ledger already renders for
    // `avise status`; it is the difference between "claimed" and knowing
    // what was claimed.
    const detail = eventDetail(e);
    out.push(u.cut(detail === '' ? head : `${head} ${u.muted(detail)}`, width));
  }
  return out;
}

/**
 * A one-line gloss of an event's payload.
 *
 * Defensive about shape on purpose: `payload` is JSON the ledger stored, and
 * a panel that throws on an unexpected key would take the whole view down
 * mid-session to save one line of text.
 */
function eventDetail(e: EventRow): string {
  const p = e.payload as Record<string, unknown> | null | undefined;
  if (p === null || p === undefined || typeof p !== 'object') return '';
  const pick = (k: string): string => {
    const v = p[k];
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v)) return v.filter((x) => typeof x === 'string').join(', ');
    return '';
  };
  for (const key of ['summary', 'subject', 'scope', 'scopes', 'reason', 'role', 'goal', 'title', 'why']) {
    const v = pick(key);
    if (v !== '') return v;
  }
  return '';
}

const STATUS_FACE: Readonly<Record<AgentRequestRow['status'], string>> = Object.freeze({
  pending: 'pending',
  launched: 'launched',
  declined: 'declined',
  failed: 'FAILED',
});

function hireRows(u: Ui, data: LogsData, now: number, width: number): string[] {
  const out: string[] = [];
  const ordered = [...data.requests].sort((a, b) => b.requestedAt - a.requestedAt);
  for (const r of ordered) {
    const color =
      r.status === 'failed'
        ? u.theme.danger
        : r.status === 'launched'
          ? u.theme.ok
          : r.status === 'pending'
            ? u.theme.warn
            : u.theme.muted;
    out.push(
      u.cut(
        `  ${u.muted(pad(formatDuration(now - r.requestedAt), 6, 'right'))}  ` +
          `${u.paint.fg(pad(STATUS_FACE[r.status], 9), color)} ` +
          `${u.bold(pad(r.role, 14))} ${u.muted(`asked for by ${who(data, r.requestedBy)}`)}`,
        width,
      ),
    );
    for (const w of wrap(r.reason, Math.max(20, width - 12))) out.push(`          ${u.muted(w)}`);
    if (r.detail !== null && r.detail !== '') {
      out.push(`          ${u.paint.fg(r.detail, color)}`);
    }
    out.push('');
  }
  return out;
}

function boundaryRows(u: Ui, data: LogsData, now: number, width: number): string[] {
  const out: string[] = [];
  const ordered = [...data.boundaries].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const b of ordered) {
    const writes = b.actions.includes('write');
    out.push(
      u.cut(
        `  ${u.bold(pad(who(data, b.agentId), 16))} ` +
          `${u.muted(pad(b.role ?? 'custom', 14))} ` +
          `${writes ? u.warn('can write') : u.ok('read-only')}  ` +
          `${u.muted(`${b.source}, ${formatDuration(now - b.updatedAt)} ago`)}`,
        width,
      ),
    );
    if (b.summary !== '') {
      for (const w of wrap(b.summary, Math.max(20, width - 8))) out.push(`      ${u.muted(w)}`);
    }
    out.push(`      ${u.muted('can')}    ${b.actions.join(' ')}`);
    if (b.allow.length > 0) out.push(`      ${u.ok('allow')}  ${b.allow.join('  ')}`);
    // Deny is listed after allow and in the danger colour: it is the line
    // that explains a refusal, which is the only reason anyone opens this
    // tab in anger.
    if (b.deny.length > 0) out.push(`      ${u.danger('deny')}   ${b.deny.join('  ')}`);
    out.push('');
  }
  return out;
}

/** Every row of one log, newest first. */
export function logRows(u: Ui, data: LogsData, tab: LogTabId, now: number, width?: number): string[] {
  const w = width ?? u.width;
  const rows =
    tab === 'comms'
      ? commsRows(u, data, now, w)
      : tab === 'activity'
        ? activityRows(u, data, now, w)
        : tab === 'hires'
          ? hireRows(u, data, now, w)
          : boundaryRows(u, data, now, w);
  // A trailing blank from the per-record separator is a row the panel would
  // otherwise spend on nothing.
  while (rows.length > 0 && rows[rows.length - 1] === '') rows.pop();
  return rows;
}

/** What to say when a log is empty: never just "nothing". */
function emptyNote(u: Ui, tab: LogTabId): string[] {
  const lines: Record<LogTabId, readonly string[]> = {
    comms: [
      u.muted('No agent has messaged another yet.'),
      u.muted('They talk with send_message; avise carries it between turns, and every'),
      u.muted('message lands here before it is delivered.'),
    ],
    activity: [u.muted('The ledger has no events yet. Register an agent and declare an intent.')],
    hires: [
      u.muted('No agent has asked for a colleague.'),
      u.muted('The orchestrator does this with request_agent once it has read the plan.'),
    ],
    boundaries: [
      u.muted('No boundaries are recorded.'),
      u.muted('Each agent gets one the moment it registers, from its role in the catalog.'),
    ],
  };
  return lines[tab].map((l) => `  ${l}`);
}

/**
 * The panel body: tab bar, what this log is, then the rows.
 *
 * `room` is how many rows the caller has. The bar and the blurb are charged
 * against it rather than drawn outside it, because the alternative is a
 * panel that renders two rows taller than it was given and loses the footer
 * off the bottom of a short terminal.
 */
export function logsPanel(
  u: Ui,
  data: LogsData,
  state: LogsState,
  now: number,
  room: number,
): string[] {
  const tab = tabOf(state.tab);
  const rows = logRows(u, data, state.tab, now);
  const head = [logTabBar(u, state.tab), `  ${u.muted(tab.blurb)}`, ''];
  const body = rows.length === 0 ? emptyNote(u, state.tab) : rows;

  // Two rows go to the "older below" line and its blank, but only when
  // there is something off screen to say that about. Reserving them
  // unconditionally would lose two rows of every log that fits.
  const loose = Math.max(1, room - head.length);
  const space = body.length > loose ? Math.max(1, loose - 2) : loose;
  const maxScroll = Math.max(0, body.length - space);
  const start = Math.min(Math.max(0, state.scroll), maxScroll);
  const shown = body.slice(start, start + space);

  const more =
    maxScroll > 0
      ? [
          '',
          u.muted(
            `  ${start > 0 ? `${start} newer above  ` : ''}` +
              `${start < maxScroll ? `${body.length - start - shown.length} older below` : 'oldest'}`,
          ),
        ]
      : [];

  // Padded out to the full room, so the panel's bottom border sits where it
  // sat a second ago. A box that changes height with the number of rows in
  // it means every new message moves the key legend, and a legend that
  // moves while you are reading is one you stop trusting.
  const used = head.length + shown.length + more.length;
  const fill = Array<string>(Math.max(0, room - used)).fill('');
  return [...head, ...shown, ...fill, ...more];
}

/**
 * How far this tab can scroll, for the key handler.
 *
 * Exported so the handler clamps against the same number the renderer uses.
 * Two independent ideas of the bottom is how a log ends up scrolling into
 * twenty blank rows.
 */
export function maxLogScroll(
  u: Ui,
  data: LogsData,
  state: LogsState,
  now: number,
  room: number,
): number {
  const rows = logRows(u, data, state.tab, now);
  const loose = Math.max(1, room - 3);
  return Math.max(0, rows.length - (rows.length > loose ? Math.max(1, loose - 2) : loose));
}
