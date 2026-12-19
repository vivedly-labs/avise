/**
 * The logs panel, rendered.
 *
 * Read as text, for the reason fleetview.test.ts gives: a row that is one
 * column too wide wraps inside a full-screen diffed view and shifts every
 * row under it, so the evidence of the bug destroys itself and what is left
 * is "the logs look broken sometimes". The same frame in an array is an
 * assertion.
 *
 * The tests that matter most here are the ones about what is *not* cut: the
 * whole reason this panel exists is that a message body is the content, and
 * a log of agent conversation that clips bodies to the row is a log of the
 * fact that agents talked.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentBoundary, AgentRequestRow, EventRow, MessageRow } from '@avise/ledger';

import {
  EMPTY_LOGS,
  LOG_TABS,
  logRows,
  logTabBar,
  logsPanel,
  maxLogScroll,
  nextTab,
  tabOf,
  type LogsData,
} from './logsview.js';
import { Ui } from './ui/components.js';
import { stripAnsi } from './ui/style.js';
import { resolveTheme } from './ui/theme.js';
import type { Capabilities } from './ui/capabilities.js';

const NOW = 1_700_000_000_000;

function caps(over: Partial<Capabilities> = {}): Capabilities {
  return { level: 3, unicode: true, interactive: true, width: 100, tty: true, ...over };
}

const ui = (over: Partial<Capabilities> = {}, theme = 'aurora'): Ui =>
  new Ui(caps(over), resolveTheme(theme));

const plain = (lines: readonly string[]): string => lines.map((l) => stripAnsi(l)).join('\n');

function message(over: Partial<MessageRow> = {}): MessageRow {
  return {
    id: 'm1',
    threadId: 't1',
    fromAgentId: 'orc',
    toAgentId: 'plan',
    kind: 'ask',
    subject: 'the brief',
    body: 'Here is what the developer asked for.',
    sentAt: NOW - 30_000,
    deliveredAt: null,
    readAt: null,
    blockedAt: null,
    blockedWhy: null,
    ...over,
  };
}

function request(over: Partial<AgentRequestRow> = {}): AgentRequestRow {
  return {
    id: 'r1',
    requestedBy: 'orc',
    role: 'planner',
    reason: 'the brief is clear enough to plan against',
    prompt: 'plan it',
    status: 'launched',
    fulfilledBy: 'human',
    detail: 'launched as planner-1',
    requestedAt: NOW - 60_000,
    decidedAt: NOW - 59_000,
    ...over,
  };
}

function boundary(over: Partial<AgentBoundary> = {}): AgentBoundary {
  return {
    agentId: 'orc',
    role: 'orchestrator',
    summary: 'plans and hires; never writes code',
    allow: ['*=READ'],
    deny: ['file:.github/**'],
    actions: ['read', 'spawn-agents', 'message'],
    source: 'seeded',
    createdAt: NOW - 90_000,
    updatedAt: NOW - 90_000,
    ...over,
  };
}

function data(over: Partial<LogsData> = {}): LogsData {
  return {
    messages: [message()],
    events: [
      { seq: 2, at: NOW - 10_000, actor: 'orc', type: 'message.sent', payload: { subject: 'the brief' } },
      { seq: 1, at: NOW - 20_000, actor: 'orc', type: 'agent.registered', payload: {} },
    ] as readonly EventRow[],
    requests: [request()],
    boundaries: [boundary()],
    names: new Map([
      ['orc', 'orchestrator'],
      ['plan', 'planner'],
    ]),
    ...over,
  };
}

test('the tab bar names every log and marks the open one', () => {
  const bar = stripAnsi(logTabBar(ui(), 'activity'));
  // Case-insensitively: the open tab is upper-cased inside its badge.
  const lower = bar.toLowerCase();
  for (const tab of LOG_TABS) assert.ok(lower.includes(tab.label), `missing ${tab.label}`);
  // Without colour the badge falls back to brackets, which is what makes the
  // bar readable in a pipe. With colour it is a filled pill, so the test
  // asserts the position through the no-colour path.
  const mono = stripAnsi(logTabBar(new Ui(caps({ level: 0 }), resolveTheme('aurora')), 'activity'));
  assert.ok(mono.includes('[ACTIVITY]'), mono);
  assert.ok(!mono.includes('[AGENT COMMS]'), mono);
});

test('tabs cycle in both directions and wrap', () => {
  assert.equal(nextTab('comms', 1), 'activity');
  assert.equal(nextTab('comms', -1), LOG_TABS[LOG_TABS.length - 1]!.id);
  assert.equal(nextTab(LOG_TABS[LOG_TABS.length - 1]!.id, 1), 'comms');
  assert.equal(tabOf('hires').label, 'hires');
});

test('a comms row says who, to whom, and the whole body', () => {
  const body = ['First paragraph of the handover.', '', 'Second paragraph, which matters as much.'].join('\n');
  const rows = plain(logRows(ui(), data({ messages: [message({ body })] }), 'comms', NOW));
  assert.ok(rows.includes('orchestrator'), rows);
  assert.ok(rows.includes('planner'), rows);
  assert.ok(rows.includes('the brief'), rows);
  // Both paragraphs, and the blank between them: prose that loses its
  // paragraphs is the same bug as prose that loses its tail.
  assert.ok(rows.includes('First paragraph of the handover.'), rows);
  assert.ok(rows.includes('Second paragraph, which matters as much.'), rows);
  assert.match(rows, /handover\.\n\s*\n/);
});

test('a long body is wrapped, never truncated', () => {
  const sentence = 'The planner must decide the database before anything else is written. ';
  const body = sentence.repeat(12).trim();
  const rows = logRows(ui(), data({ messages: [message({ body })] }), 'comms', NOW);
  const text = plain(rows).replace(/\s+/g, ' ');
  // Every word survives, and nothing anywhere claims a cut.
  assert.equal(text.includes('...'), false);
  assert.equal(text.includes('…'), false);
  const words = body.split(' ').length;
  assert.ok(text.split('decide').length - 1 === 12, `expected 12 copies, got ${text}`);
  assert.ok(words > 50);
});

test('an undelivered message is marked queued, a blocked one says why', () => {
  const queued = plain(logRows(ui(), data(), 'comms', NOW));
  assert.ok(queued.includes('queued'), queued);

  const blocked = plain(
    logRows(
      ui(),
      data({
        messages: [message({ blockedAt: NOW - 1_000, blockedWhy: 'outside the sender boundary' })],
      }),
      'comms',
      NOW,
    ),
  );
  assert.ok(blocked.includes('blocked: outside the sender boundary'), blocked);
});

test('each log reads its own rows and an empty one explains itself', () => {
  const u = ui();
  const d = data();
  assert.ok(plain(logRows(u, d, 'activity', NOW)).includes('joined'));
  assert.ok(plain(logRows(u, d, 'hires', NOW)).includes('planner'));
  assert.ok(plain(logRows(u, d, 'boundaries', NOW)).includes('orchestrator'));

  // An empty log never just says "nothing": the panel is where someone
  // looks when they expected a message, so it says how messages get there.
  for (const tab of LOG_TABS) {
    const body = plain(logsPanel(u, EMPTY_LOGS, { tab: tab.id, scroll: 0 }, NOW, 20));
    assert.ok(body.length > 40, `${tab.id} said almost nothing`);
    assert.equal(logRows(u, EMPTY_LOGS, tab.id, NOW).length, 0);
  }
});

test('a boundary row shows what the agent can do, and deny after allow', () => {
  const rows = plain(logRows(ui(), data(), 'boundaries', NOW));
  assert.ok(rows.includes('read-only'), rows);
  assert.ok(rows.includes('spawn-agents'), rows);
  assert.ok(rows.indexOf('allow') < rows.indexOf('deny'), rows);

  const writer = plain(
    logRows(ui(), data({ boundaries: [boundary({ actions: ['read', 'write', 'message'] })] }), 'boundaries', NOW),
  );
  assert.ok(writer.includes('can write'), writer);
});

test('the panel fits the room it is given and reports what is off screen', () => {
  const u = ui();
  const many: MessageRow[] = [];
  for (let i = 0; i < 40; i += 1) {
    many.push(message({ id: `m${i}`, subject: `subject ${i}`, sentAt: NOW - i * 1_000 }));
  }
  const d = data({ messages: many });
  const room = 16;
  const lines = logsPanel(u, d, { tab: 'comms', scroll: 0 }, NOW, room);
  assert.equal(lines.length, room, `${lines.length} lines in ${room} rows`);
  assert.ok(plain(lines).includes('older below'), plain(lines));

  // Scrolling past the bottom is clamped to the same place the renderer
  // stops, so the panel can never show a screen of blank rows.
  const atMost = maxLogScroll(u, d, { tab: 'comms', scroll: 0 }, NOW, room);
  assert.ok(atMost > 0);
  const bottom = plain(logsPanel(u, d, { tab: 'comms', scroll: 9_999 }, NOW, room));
  assert.ok(bottom.includes('newer above'), bottom);
  assert.ok(bottom.includes('oldest'), bottom);
});

test('newest first, in every log', () => {
  const u = ui();
  const d = data({
    messages: [
      message({ id: 'old', subject: 'older subject', sentAt: NOW - 90_000 }),
      message({ id: 'new', subject: 'newer subject', sentAt: NOW - 1_000 }),
    ],
  });
  const rows = plain(logRows(u, d, 'comms', NOW));
  assert.ok(rows.indexOf('newer subject') < rows.indexOf('older subject'), rows);
});

test('a broadcast is addressed to everyone, not to a blank', () => {
  const rows = plain(logRows(ui(), data({ messages: [message({ toAgentId: null, kind: 'broadcast' })] }), 'comms', NOW));
  assert.ok(rows.includes('everyone'), rows);
});

test('an unnamed agent still renders, as a short id', () => {
  const rows = plain(
    logRows(
      ui(),
      data({ messages: [message({ fromAgentId: 'ffffffff-1111-2222-3333-444444444444' })], names: new Map() }),
      'comms',
      NOW,
    ),
  );
  assert.ok(rows.includes('ffffffff'), rows);
  assert.equal(rows.includes('ffffffff-1111'), false);
});
