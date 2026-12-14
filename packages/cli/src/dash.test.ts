/**
 * `avise dash`, end to end over a real ledger and a real socket.
 *
 * What is being tested here is the wiring, which is the part `packages/dash`'s
 * own suite cannot reach: that the view is driven by the `LedgerBackend` seam,
 * that the timeline comes from `core`'s replay rather than a second
 * implementation, and that arbitration goes through the existing tool and
 * lands in the ledger.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { openLedger, type Ledger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend } from '@avise/server';
import { runDash, type DashRunning } from './dash.js';

interface Read {
  now: number;
  seq: number;
  events: Array<{ seq: number; at: number; actor: string; type: string; payload: unknown }>;
  entries: Array<{ seq: number; actorName: string; headline: string; type: string }>;
  gaps: Array<{ kind: string; atSeq: number; what: string }>;
  writesInstrumented: boolean;
}

const temps: string[] = [];
const running: DashRunning[] = [];

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'avise-dash-'));
  temps.push(dir);
  return join(dir, 'ledger.db');
}

after(async () => {
  for (const handle of running) await handle.close();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

async function start(dbPath: string): Promise<DashRunning> {
  const handle = await runDash({ db: dbPath, port: 0 });
  running.push(handle);
  return handle;
}

function tools(ledger: Ledger): AviseTools {
  return new AviseTools(new LocalBackend(ledger), {
    ...DEFAULT_POLICY,
    overrides: {},
    warnings: [],
  });
}

/** A ledger with one agent working and one blocked behind it. */
async function seedConflict(dbPath: string): Promise<{ ledger: Ledger; conflictId: string }> {
  const ledger = openLedger(dbPath);
  const t = tools(ledger);
  const holder = await t.registerAgent({ name: 'implementer' });
  const blocked = await t.registerAgent({ name: 'rewriter' });
  const intent = await t.declareIntent({
    agent_id: holder.data.agent_id,
    summary: 'add idempotency keys to the charge path',
    scopes: ['file:src/pay.ts=MODIFY'],
  });
  await t.claimScope({
    agent_id: holder.data.agent_id,
    intent_id: intent.data.intent_id,
    scopes: ['file:src/pay.ts=MODIFY'],
  });
  const refused = await t.declareIntent({
    agent_id: blocked.data.agent_id,
    summary: 'replace the charge path with a state machine',
    scopes: ['file:src/pay.ts=REPLACE'],
  });
  assert.equal(refused.data.verdict, 'blocked');
  const open = ledger.openConflicts();
  assert.equal(open.length, 1);
  return { ledger, conflictId: open[0]!.id };
}

// ------------------------------------------------------------------- startup

test('avise dash serves the page, and names the ledger it is showing', async () => {
  const dbPath = freshDb();
  const dash = await start(dbPath);

  assert.match(dash.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  // The banner names the ledger, because two dashes on one machine showing
  // two worktrees' ledgers is the normal case, not an exotic one.
  assert.ok(dash.banner.includes(dbPath), 'the banner should name the ledger');
  assert.match(dash.banner, /read-only, except arbitration/);

  const res = await fetch(dash.url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /^<!DOCTYPE html>/);
  assert.ok(html.includes(dbPath), 'the page should name the ledger too');
});

test('a brand new ledger is served as an empty log, not as an error', async () => {
  // The first run of this command is always against an empty ledger.
  const dash = await start(freshDb());
  const read = (await (await fetch(`${dash.url}/v1/events?since=0`)).json()) as Read;
  assert.deepEqual(read.events, []);
  assert.equal(read.seq, 0);
  assert.deepEqual(read.gaps, []);
  assert.equal(typeof read.now, 'number');
});

// -------------------------------------------------------------- the ledger

test('the dash reads the real ledger through the seam, including the derived facts', async () => {
  const dbPath = freshDb();
  const { ledger } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const read = (await (await fetch(`${dash.url}/v1/events?since=0`)).json()) as Read;

  const types = read.events.map((e) => e.type);
  assert.ok(types.includes('agent.registered'));
  assert.ok(types.includes('claim.granted'));
  assert.ok(types.includes('conflict.detected'));
  assert.equal(read.seq, read.events[read.events.length - 1]!.seq);

  // Payloads arrive as objects, not as JSON strings: the page reduces them.
  const granted = read.events.find((e) => e.type === 'claim.granted')!;
  assert.equal(typeof granted.payload, 'object');
});

test('the timeline comes from core replay, not from a second implementation', async () => {
  const dbPath = freshDb();
  const { ledger } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const read = (await (await fetch(`${dash.url}/v1/events?since=0`)).json()) as Read;

  assert.equal(read.entries.length, read.events.length);
  // These exact headlines are `core`'s. If this ever fails because the
  // wording changed, the fix is to update `core` — not to write a headline
  // here, which would give the dash and `avise replay` two voices.
  const headlines = read.entries.map((e) => e.headline);
  assert.ok(
    headlines.some((h) => /^declared "add idempotency keys to the charge path"/.test(h)),
    `expected a core-worded declaration headline, got:\n${headlines.join('\n')}`,
  );
  assert.ok(headlines.some((h) => /^BLOCK file:src\/pay\.ts \(mutation-vs-destructive\)/.test(h)));

  // And the names are resolved the way replay resolves them.
  assert.ok(read.entries.every((e) => e.actorName !== ''));
  assert.ok(read.entries.some((e) => e.actorName === 'implementer'));

  // An un-instrumented repository must say so rather than report a clean
  // enforcement record it has no evidence for.
  assert.equal(read.writesInstrumented, false);
});

test('a poll from the cursor returns only what is new, at both hops', async () => {
  const dbPath = freshDb();
  const { ledger, conflictId } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const first = (await (await fetch(`${dash.url}/v1/events?since=0`)).json()) as Read;
  const caught = (await (
    await fetch(`${dash.url}/v1/events?since=${first.seq}`)
  ).json()) as Read;
  assert.deepEqual(caught.events, []);
  assert.deepEqual(caught.entries, []);
  // The cursor still comes back, so a tab that polls forever keeps its place.
  assert.equal(caught.seq, first.seq);

  // Something happens. Only the new rows are sent.
  await fetch(`${dash.url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId, decision: 'deny', note: 'the holder was first' }),
  });
  const delta = (await (await fetch(`${dash.url}/v1/events?since=${first.seq}`)).json()) as Read;
  assert.equal(delta.events.length, 1);
  assert.equal(delta.events[0]!.type, 'conflict.resolved');
  assert.ok(delta.seq > first.seq);
});

// ----------------------------------------------------------- the one write

test('arbitration goes through the existing tool and lands in the ledger', async () => {
  const dbPath = freshDb();
  const { ledger, conflictId } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const res = await fetch(`${dash.url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId, decision: 'deny', note: 'the holder was first' }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; text: string };
  assert.equal(body.ok, true);

  // The CLI's own words, verbatim — the page and the terminal must not be
  // able to disagree about what a ruling did.
  assert.match(body.text, /^DENIED {2}file:src\/pay\.ts/);
  assert.match(body.text, /is closed/);
  assert.match(body.text, /Note: the holder was first/);
  assert.match(body.text, /narrow its scope or pick different work/);

  // And it is in the ledger, closed, by a human.
  const after = openLedger(dbPath);
  try {
    assert.deepEqual(after.openConflicts(), []);
    const conflict = after.getConflict(conflictId)!;
    assert.ok(conflict.resolvedAt !== null);
    assert.equal(conflict.resolution, 'deny: the holder was first');
    // `human`, exactly: the actor field is a closed vocabulary that `core`'s
    // replay resolves by exact match, so anything else would show up in every
    // later audit timeline as `(unregistered)`.
    assert.equal(conflict.resolvedBy, 'human');
    const resolved = after.events().filter((e) => e.type === 'conflict.resolved');
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]!.actor, 'human');
  } finally {
    after.close();
  }
});

test('the ruling is readable in the timeline as a human decision', async () => {
  const dbPath = freshDb();
  const { ledger, conflictId } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  await fetch(`${dash.url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId, decision: 'allow', note: 'the rewrite is the priority' }),
  });

  const read = (await (await fetch(`${dash.url}/v1/events?since=0`)).json()) as Read;
  const entry = read.entries.find((e) => e.type === 'conflict.resolved')!;
  assert.equal(entry.actorName, 'human', 'a human ruling must not read as an unregistered agent');
  assert.match(entry.headline, /arbitrated: allow: the rewrite is the priority/);
});

test('arbitrating a conflict twice is refused, by the tool and not by the view', async () => {
  const dbPath = freshDb();
  const { ledger, conflictId } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const body = JSON.stringify({ conflictId, decision: 'deny' });
  const headers = { 'content-type': 'application/json' };

  const first = await fetch(`${dash.url}/v1/arbitrate`, { method: 'POST', headers, body });
  assert.equal(first.status, 200);

  const second = await fetch(`${dash.url}/v1/arbitrate`, { method: 'POST', headers, body });
  assert.equal(second.status, 409);
  const text = ((await second.json()) as { text: string }).text;
  // `arbitrate`'s own refusal, not a reworded one.
  assert.match(text, /was already resolved/);
});

test('an unknown conflict id is refused rather than invented', async () => {
  const dbPath = freshDb();
  const { ledger } = await seedConflict(dbPath);
  ledger.close();

  const dash = await start(dbPath);
  const res = await fetch(`${dash.url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'no-such-conflict', decision: 'allow' }),
  });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { text: string }).text, /no conflict with id/);
});

// ---------------------------------------------------------------- read-only

test('polling the dash never writes to the ledger it is reporting on', async () => {
  // The hazard this closes: `Ledger.status`, `activeScopes` and `scopeHolders`
  // all reap lapsed leases and append `claim.expired` on their way to the
  // rows. A dash wired to one of those would be writing to the ledger every
  // two seconds, and would then draw its own writes back as history.
  const dbPath = freshDb();
  const { ledger } = await seedConflict(dbPath);
  const before = ledger.events().length;
  ledger.close();

  const dash = await start(dbPath);
  for (let i = 0; i < 5; i += 1) {
    await fetch(`${dash.url}/v1/events?since=0`);
    await fetch(`${dash.url}/v1/events?since=3`);
    await fetch(dash.url);
  }

  const after = openLedger(dbPath);
  try {
    assert.equal(after.events().length, before, 'reading the dash must append nothing');
  } finally {
    after.close();
  }
});

// -------------------------------------------------------------- the relay

test('a relay-backed dash offers no arbitration, and says why', async () => {
  // No ledger file is opened: this process holds none, exactly as
  // `avise mcp --relay` does. The relay itself is never contacted here —
  // what is asserted is the posture the dash takes before any call.
  const dash = await runDash({
    relay: { url: 'http://relay.invalid:7391', token: 'join-token' },
    port: 0,
  });
  running.push(dash);

  const showingLine = dash.banner
    .split('\n')
    .find((line) => line.trimStart().startsWith('showing '));
  assert.ok(showingLine, 'the banner should identify the displayed relay');
  assert.equal(
    new URL(showingLine.trim().slice('showing '.length)).origin,
    'http://relay.invalid:7391',
  );
  assert.match(dash.banner, /Arbitration is not offered against a relay/);
  assert.match(dash.banner, /avise arbitrate/);

  const html = await (await fetch(dash.url)).text();
  assert.match(html, /"canArbitrate":false/);
  assert.match(html, /Arbitration is not available from a relay-backed dash/);

  // And the route refuses rather than pretending to rule.
  const res = await fetch(`${dash.url}/v1/arbitrate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'anything', decision: 'allow' }),
  });
  assert.equal(res.status, 501);
});

test('an unreachable relay makes the dash fail the read, never report a clear fleet', async () => {
  // The same rule the MCP relay client follows: a referee that could not be
  // consulted has approved nothing. A dash that drew an empty, happy fleet
  // because it could not reach the ledger would be the worst failure this
  // view could have.
  const dash = await runDash({
    relay: { url: 'http://127.0.0.1:1/', token: 'join-token' },
    port: 0,
  });
  running.push(dash);

  const res = await fetch(`${dash.url}/v1/events?since=0`);
  assert.equal(res.status, 500);
  const body = (await res.json()) as { error?: string };
  assert.ok(body.error !== undefined, 'the failure must be reported, not swallowed');
  assert.doesNotMatch(JSON.stringify(body), /"events":\s*\[\]/);
});

// --------------------------------------------------------------- the bind

test('binding off loopback warns, in the relay server\'s own words', async () => {
  const dash = await runDash({ db: freshDb(), port: 0, host: '0.0.0.0' });
  running.push(dash);

  assert.match(dash.banner, /WARNING {2}avise is listening on every network interface/);
  assert.match(dash.banner, /the whole event log/);
  // And the one thing that is true of the dash and not of the relay: it has
  // no credential at all, so there is nothing between a stranger and the log.
  assert.match(dash.banner, /no authentication of its own/);
});
