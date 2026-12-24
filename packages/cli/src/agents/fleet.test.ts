/**
 * Supervision, against real child processes and a real ledger.
 *
 * These are not unit tests and they should not be. The behaviour being
 * checked is "what happens to the ledger when a process dies", and a mocked
 * process does not die — it returns whatever the mock was told to return. The
 * bugs worth catching here live in the gap between the two: an exit handler
 * that runs after the reaper, a session marked dead before its close event, a
 * kill that leaves the agent's own children running. So the sessions here
 * spawn `node` on a short script and the test waits for it.
 *
 * The central invariant is one line in `#reap`, and it has two halves which
 * are tested separately because getting either wrong is serious in a
 * different way:
 *
 *   - a **dead** agent's claims are released, or everyone else stays blocked
 *     on a corpse until its lease lapses;
 *   - an **idle** agent's claims are not, or avise hands a live agent's files
 *     to somebody else in the middle of its task.
 */

import { parseScopes } from '@avise/core';
import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { builtInAgentRole } from './catalog.js';
import { CHECK_IN_MS, Fleet, MAX_QUIET_NUDGES, NUDGE_DEBOUNCE_MS } from './fleet.js';
import { customRecipe } from './recipes.js';
import { Session } from './session.js';

// --------------------------------------------------------------------- fixtures

/** A directory holding throwaway agent scripts, cleaned up by each test. */
function scratch(): { dir: string; script: (name: string, body: string) => string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-fleet-'));
  return {
    dir,
    script: (name, body) => {
      const path = join(dir, name);
      writeFileSync(path, body, 'utf8');
      return path;
    },
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Reads the prompt, prints it, exits 0. The shortest well-behaved agent. */
const ECHO = `
import { readFileSync } from 'node:fs';
const prompt = readFileSync(0, 'utf8').trim();
process.stdout.write('saw: ' + prompt + '\\n');
`;

/** Dies without finishing, the way a crashing agent does. */
const CRASH = `
process.stdout.write('starting\\n');
process.stderr.write('fatal: not logged in\\n');
process.exit(7);
`;

/** Never exits, the way a hung agent does. */
const HANG = `
process.stdout.write('working\\n');
setInterval(() => {}, 1000);
`;

function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = setInterval(() => {
      let ok = false;
      try {
        ok = predicate();
      } catch (err) {
        clearInterval(poll);
        reject(err);
        return;
      }
      if (ok) {
        clearInterval(poll);
        resolve();
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(poll);
        reject(new Error('timed out waiting for the condition'));
      }
    }, 20);
  });
}

function session(path: string, over: Partial<Parameters<typeof makeSession>[1]> = {}) {
  return makeSession(path, over);
}

function makeSession(
  path: string,
  over: {
    onChange?: () => void;
    name?: string;
    trust?: 'read' | 'edits' | 'all';
  } = {},
): Session {
  return new Session({
    handle: 'a1',
    name: over.name ?? 'test-agent',
    recipe: customRecipe(process.execPath, [path]),
    bin: process.execPath,
    trust: over.trust ?? 'read',
    auth: 'inherit',
    model: null,
    cwd: process.cwd(),
    mcpConfig: null,
    onChange: over.onChange ?? ((): void => {}),
  });
}

/** An agent registered in the ledger, holding one scope. */
function holder(ledger: Ledger, name: string, scope: string) {
  const agent = ledger.registerAgent({ name });
  const { scopes } = parseScopes([scope]);
  const intent = ledger.createIntent({
    agentId: agent.id,
    summary: `work on ${scope}`,
    scopes,
  });
  const grant = ledger.grantClaims({
    agentId: agent.id,
    intentId: intent.id,
    scopes: intent.scopes,
    leaseSeconds: 1800,
  });
  assert.equal(grant.claimed.length, 1, 'the fixture must actually hold the scope');
  return { agent, intent };
}

// ----------------------------------------------------------------- the session

test('a turn runs, reports what it saw, and leaves the session idle', async () => {
  const s = scratch();
  try {
    const sess = session(s.script('echo.mjs', ECHO));
    sess.send('hello there');
    await waitFor(() => sess.state === 'idle' || sess.state === 'failed');
    assert.equal(sess.state, 'idle', sess.error ?? '');
    const text = sess.transcript
      .all()
      .map((l) => l.text)
      .join('\n');
    assert.match(text, /saw: hello there/, 'the prompt reached the child on stdin');
  } finally {
    s.done();
  }
});

test('an exit without a turn boundary is a failure, whatever the exit code', async () => {
  // The honest classification. A plain command that prints and exits 0 has
  // not "completed a turn" in any sense avise can report, and "done" is the
  // one word a supervisor acts on without looking closer. The custom recipe
  // is the case where avise genuinely cannot see turn boundaries, so it says
  // what it can see: the process ended.
  const s = scratch();
  try {
    const sess = session(s.script('crash.mjs', CRASH));
    sess.send('go');
    await waitFor(() => sess.state === 'failed');
    assert.equal(sess.state, 'failed');
    assert.match(sess.error ?? '', /exited 7/);
    const text = sess.transcript.all().map((l) => l.text).join('\n');
    assert.match(text, /not logged in/, 'stderr is kept: it holds the diagnosis');
  } finally {
    s.done();
  }
});

test('a failed turn clears the queue instead of running it', async () => {
  // Prompt three landing in a conversation that never received prompt two
  // produces confident work on a false premise, which is worse than a stall.
  const s = scratch();
  try {
    const sess = session(s.script('crash.mjs', CRASH));
    sess.send('first');
    sess.send('second');
    sess.send('third');
    await waitFor(() => sess.state === 'failed');
    assert.equal(sess.queued, 0, 'nothing was left queued behind the failure');
    const text = sess.transcript.all().map((l) => l.text).join('\n');
    assert.match(text, /queue was cleared/);
  } finally {
    s.done();
  }
});

test('prompts sent during a turn are queued, not refused', async () => {
  const s = scratch();
  try {
    const sess = session(s.script('echo.mjs', ECHO));
    sess.send('one');
    sess.send('two');
    assert.ok(sess.queued >= 1, 'the second prompt waits its turn');
    await waitFor(() => sess.state === 'idle' && sess.queued === 0);
    const text = sess.transcript.all().map((l) => l.text).join('\n');
    assert.match(text, /saw: one/);
    assert.match(text, /saw: two/, 'and then it runs');
  } finally {
    s.done();
  }
});

test('a hung turn can be interrupted, and the session survives it', async () => {
  const s = scratch();
  try {
    const sess = session(s.script('hang.mjs', HANG));
    sess.send('go');
    await waitFor(() => sess.pid !== null);
    sess.interrupt(500);
    await waitFor(() => !sess.busy);
    assert.equal(sess.state, 'failed', 'a stopped turn is not a finished one');
    assert.ok(!sess.disposed, 'and the session can still take another prompt');
  } finally {
    s.done();
  }
});

test('dispose stops the process and refuses further prompts', async () => {
  const s = scratch();
  try {
    const sess = session(s.script('hang.mjs', HANG));
    sess.send('go');
    await waitFor(() => sess.pid !== null);
    sess.dispose();
    sess.send('ignored');
    await waitFor(() => sess.state === 'exited' || !sess.busy);
    const text = sess.transcript.all().map((l) => l.text).join('\n');
    assert.ok(!text.includes('ignored'), 'a disposed session takes nothing more');
  } finally {
    s.done();
  }
});

test('an empty prompt is not a turn', () => {
  const s = scratch();
  try {
    const sess = session(s.script('echo.mjs', ECHO));
    sess.send('   ');
    assert.equal(sess.queued, 0);
    assert.equal(sess.state, 'idle');
  } finally {
    s.done();
  }
});

test('a binary that does not exist fails the session rather than the process', async () => {
  // An unhandled 'error' event on a child takes the whole view down, which in
  // a full-screen app means a terminal left in raw mode.
  const sess = new Session({
    handle: 'a1',
    name: 'ghost',
    recipe: customRecipe('definitely-not-real'),
    bin: join(tmpdir(), 'definitely-not-a-real-binary-xyz'),
    trust: 'read',
    auth: 'inherit',
    model: null,
    cwd: process.cwd(),
    mcpConfig: null,
    onChange: (): void => {},
  });
  sess.send('go');
  await waitFor(() => sess.state === 'failed');
  assert.match(sess.error ?? '', /failed to run|could not start/);
  assert.doesNotMatch(
    sess.error ?? '',
    /^exited -?d+$/,
    'the sentence must survive the exit code that follows it',
  );
});

// ------------------------------------------------------------------- the fleet

test('the fleet hands out handles and caps itself', () => {
  const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
  const recipe = customRecipe(process.execPath, ['-e', '0']);
  const handles: string[] = [];
  for (let i = 0; i < 12; i++) {
    const r = fleet.spawn({ recipe, bin: process.execPath, trust: 'read', model: null, prompt: '' });
    if (r.ok) handles.push(r.session.handle);
  }
  assert.deepEqual(handles, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9']);
  const refused = fleet.spawn({ recipe, bin: process.execPath, trust: 'read', model: null, prompt: '' });
  assert.equal(refused.ok, false);
  assert.match(refused.ok === false ? refused.error : '', /limit of this view/);
  for (const s of fleet.sessions()) s.dispose();
});

test('each session gets a distinct name, so conflict messages name someone findable', () => {
  const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
  const recipe = customRecipe(process.execPath, ['-e', '0']);
  const names = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const r = fleet.spawn({ recipe, bin: process.execPath, trust: 'read', model: null, prompt: '' });
    if (r.ok) names.add(r.session.name);
  }
  assert.equal(names.size, 5, 'two sessions of one agent must not share a name');
  for (const s of fleet.sessions()) s.dispose();
});

test('a session binds to the ledger row that registered under its name', () => {
  const ledger = openLedger(':memory:');
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, ['-e', '0']),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: '',
      name: 'agent-known',
    });
    assert.ok(r.ok);
    const sess = r.ok ? r.session : null;
    assert.equal(sess?.ledgerAgentId, null, 'nothing to bind to yet');

    fleet.reconcile(ledger);
    assert.equal(sess?.ledgerAgentId, null, 'and it is not invented');

    const agent = ledger.registerAgent({ name: 'agent-known' });
    fleet.reconcile(ledger);
    assert.equal(sess?.ledgerAgentId, agent.id);

    fleet.reconcile(ledger);
    assert.equal(sess?.ledgerAgentId, agent.id, 'binding is idempotent');
    sess?.dispose();
  } finally {
    ledger.close();
  }
});

test('two sessions sharing a name do not both bind to one ledger row', () => {
  const ledger = openLedger(':memory:');
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const recipe = customRecipe(process.execPath, ['-e', '0']);
    const a = fleet.spawn({ recipe, bin: process.execPath, trust: 'read', model: null, prompt: '', name: 'dup' });
    const b = fleet.spawn({ recipe, bin: process.execPath, trust: 'read', model: null, prompt: '', name: 'dup' });
    const first = ledger.registerAgent({ name: 'dup' });
    fleet.reconcile(ledger);
    const ids = [a.ok ? a.session.ledgerAgentId : null, b.ok ? b.session.ledgerAgentId : null];
    assert.deepEqual(ids.filter((i) => i === first.id).length, 1, 'exactly one claims the row');
    for (const s of fleet.sessions()) s.dispose();
  } finally {
    ledger.close();
  }
});

// ------------------------------------------------------------------ the reaping

test('an agent that dies holding a lease has it released within a poll', async () => {
  // The whole reason to launch agents through avise rather than beside it.
  // Without this, an agent killed at minute two of a thirty-minute lease
  // blocks everyone else for twenty-eight minutes, waiting on a process that
  // does not exist.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const { agent } = holder(ledger, 'dying-agent', 'file:src/a.ts=MODIFY');
    assert.equal(ledger.status().heldScopes.length, 1);

    const notices: string[] = [];
    const fleet = new Fleet({
      cwd: process.cwd(),
      mcpConfig: null,
      onChange: (): void => {},
      onNotice: (text) => notices.push(text),
    });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('crash.mjs', CRASH)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
      name: 'dying-agent',
    });
    assert.ok(r.ok);
    const sess = r.ok ? r.session : null;

    fleet.reconcile(ledger);
    assert.equal(sess?.ledgerAgentId, agent.id);

    await waitFor(() => sess?.state === 'failed');
    assert.equal(ledger.status().heldScopes.length, 1, 'still held until avise reconciles');

    fleet.reconcile(ledger);
    assert.equal(ledger.status().heldScopes.length, 0, 'and now it is free');
    assert.equal(
      ledger.getIntent(holderIntentId(ledger, agent.id))?.status,
      'abandoned',
      'abandoned, not done: the work did not finish',
    );
    assert.ok(
      notices.some((n) => /freed 1 scope/.test(n)),
      `the reap is announced, not silent: ${JSON.stringify(notices)}`,
    );

    const reaped = ledger.events(0).filter((e) => e.type === 'process.reaped');
    assert.equal(reaped.length, 1, 'and recorded in the audit log');

    fleet.reconcile(ledger);
    assert.equal(
      ledger.events(0).filter((e) => e.type === 'process.reaped').length,
      1,
      'reaping is reported once, not on every poll',
    );
  } finally {
    s.done();
    ledger.close();
  }
});

/** The id of the one open-or-abandoned intent an agent has. */
function holderIntentId(ledger: Ledger, agentId: string): string {
  const fromEvents = ledger
    .events(0)
    .find((e) => e.type === 'intent.declared' && e.actor === agentId);
  const payload = fromEvents?.payload as { intentId?: string } | undefined;
  return payload?.intentId ?? '';
}

test('an idle agent keeps its claims: being between turns is not being dead', async () => {
  // The correctness condition for reaping at all. An agent that has finished
  // a turn is alive and its claims are real; releasing them because no
  // process happens to be running at this instant would hand its files to
  // somebody else in the middle of its task.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const { agent } = holder(ledger, 'resting-agent', 'file:src/b.ts=MODIFY');
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('echo.mjs', ECHO)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
      name: 'resting-agent',
    });
    assert.ok(r.ok);
    const sess = r.ok ? r.session : null;
    fleet.reconcile(ledger);
    assert.equal(sess?.ledgerAgentId, agent.id);

    await waitFor(() => sess?.state === 'idle' || sess?.state === 'failed');
    assert.equal(sess?.state, 'idle', `the turn must succeed: ${sess?.error ?? ''}`);

    // The invariant. Reconciled repeatedly, because the reaper runs on every
    // poll and the bug this guards against would fire on one of them.
    for (let i = 0; i < 5; i++) fleet.reconcile(ledger);
    assert.equal(
      ledger.status().heldScopes.length,
      1,
      'an agent between turns still holds what it claimed',
    );
    assert.equal(
      ledger.events(0).filter((e) => e.type === 'process.reaped').length,
      0,
      'and nothing was reaped',
    );

    // And when it does die, the same fleet frees it. The two halves of the
    // condition are one line apart in the reaper, so they are one test apart
    // here.
    sess?.dispose();
    await waitFor(() => sess?.state === 'exited' || sess?.state === 'failed');
    fleet.reconcile(ledger);
    assert.equal(ledger.status().heldScopes.length, 0, 'stopped is dead, and dead is reaped');
  } finally {
    s.done();
    ledger.close();
  }
});

test('reapAgent leaves a live agent alone and frees only the one it is given', () => {
  const ledger = openLedger(':memory:');
  try {
    const dead = holder(ledger, 'dead-one', 'file:src/x.ts=MODIFY');
    holder(ledger, 'live-one', 'file:src/y.ts=MODIFY');
    assert.equal(ledger.status().heldScopes.length, 2);

    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const freed = fleet.reapAgent(ledger, dead.agent.id, 'dead-one', 'died');

    assert.equal(freed, 1);
    const left = ledger.status().heldScopes;
    assert.equal(left.length, 1);
    assert.equal(left[0]?.agentName ?? left[0]?.agentId, 'live-one');
  } finally {
    ledger.close();
  }
});

test('reaping an agent with nothing held is a no-op, not an error', () => {
  const ledger = openLedger(':memory:');
  try {
    const agent = ledger.registerAgent({ name: 'empty-handed' });
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    assert.equal(fleet.reapAgent(ledger, agent.id, 'empty-handed', 'died'), 0);
    assert.equal(ledger.events(0).filter((e) => e.type === 'process.reaped').length, 0);
  } finally {
    ledger.close();
  }
});

test("reaping closes the conflicts the corpse was causing", () => {
  // Otherwise the board offers an arbitration decision over a holder that no
  // longer exists, and the agent it blocked waits for a human who has nothing
  // left to decide.
  const ledger = openLedger(':memory:');
  try {
    const dead = holder(ledger, 'dead-holder', 'file:src/z.ts=MODIFY');
    const other = ledger.registerAgent({ name: 'waiting-agent' });
    const { scopes } = parseScopes(['file:src/z.ts=REPLACE']);
    const incoming = ledger.createIntent({
      agentId: other.id,
      summary: 'rewrite z',
      scopes,
    });
    const held = ledger.scopeHolders('file:src/z.ts');
    assert.equal(held.length, 1);
    ledger.recordConflict(
      {
        verdict: 'block',
        rule: 'mutation-vs-destructive',
        reason: 'a rewrite would discard an in-flight edit',
        normKey: 'file:src/z.ts',
        incoming: scopes[0]!,
        holder: held[0]!,
        leaseExpired: false,
      },
      other.id,
      incoming.id,
    );
    assert.equal(ledger.openConflicts().length, 1);

    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    fleet.reapAgent(ledger, dead.agent.id, 'dead-holder', 'died');

    assert.equal(ledger.openConflicts().length, 0, 'the conflict is closed with the holder');
    const resolved = ledger.events(0).find((e) => e.type === 'conflict.resolved');
    assert.ok(resolved !== undefined);
    assert.equal(resolved?.actor, 'avise', 'and attributed to avise, not to a human');
  } finally {
    ledger.close();
  }
});

test('shutdown stops every session and reaps what they held', async () => {
  // Disposing without waiting leaves the exit handlers unrun, so the reap
  // sees sessions that have not been marked dead yet and frees nothing — the
  // exact bug this module prevents, reintroduced on the shutdown path.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    holder(ledger, 'shutdown-agent', 'file:src/s.ts=MODIFY');
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('hang.mjs', HANG)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
      name: 'shutdown-agent',
    });
    assert.ok(r.ok);
    await waitFor(() => (r.ok ? r.session.pid !== null : false));
    fleet.reconcile(ledger);

    await fleet.shutdown(ledger, 4000);

    assert.equal(fleet.size, 0);
    assert.equal(ledger.status().heldScopes.length, 0, 'nothing is left held');
  } finally {
    s.done();
    ledger.close();
  }
});

test('shutdown reaps even if nobody ever called reconcile', async () => {
  // The regression for a real leak. `avise run` in a pipe never reconciled,
  // so no session was ever bound to its ledger row, so shutdown found no
  // agent id and released nothing — and a thirty-minute lease outlived a run
  // that had already printed its output and exited. Any new caller of this
  // class could reintroduce it by not knowing `reconcile` exists, so the
  // binding is unconditional here rather than a caller's responsibility.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    holder(ledger, 'never-reconciled', 'file:src/n.ts=MODIFY');
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('hang.mjs', HANG)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
      name: 'never-reconciled',
    });
    assert.ok(r.ok);
    await waitFor(() => (r.ok ? r.session.pid !== null : false));
    assert.equal(r.ok ? r.session.ledgerAgentId : 'x', null, 'deliberately never bound');

    await fleet.shutdown(ledger, 4000);

    assert.equal(ledger.status().heldScopes.length, 0, 'and it is still released');
  } finally {
    s.done();
    ledger.close();
  }
});

test('shutdown with no ledger still stops the processes', async () => {
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('hang.mjs', HANG)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
    });
    assert.ok(r.ok);
    await waitFor(() => (r.ok ? r.session.pid !== null : false));
    await fleet.shutdown(null, 4000);
    assert.equal(fleet.size, 0);
  } finally {
    s.done();
  }
});

// -------------------------------------------------- the registration watchdog
//
// The failure these cover is the most expensive one in the whole supervisor
// and it used to be entirely silent. An agent that never registers holds no
// claims, so the referee hands its files to somebody else; has no boundary
// row, so nothing is enforced; and works perfectly throughout, reporting
// success to the developer. This repository's own ledger carried eleven of
// them — every agent launched at `read` trust, over four days — and the only
// trace was a `process.started` event with no `agent.registered` beside it.
//
// Two properties are tested rather than one, and the second matters as much
// as the first: the chase happens, and the chase is *bounded*. A supervisor
// that keeps asking is the acknowledgement loop again with a different
// subject line.

/** Prints, exits 0, and never registers. What the eleven did. */
const SILENT = `
import { readFileSync } from 'node:fs';
readFileSync(0, 'utf8');
process.stdout.write('working, and not registering\\n');
`;

test('an agent that runs a turn without registering is asked exactly once more', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const notices: string[] = [];
    const fleet = new Fleet({
      cwd: process.cwd(),
      mcpConfig: '/repo/.avise/mcp.json',
      onChange: (): void => {},
      onNotice: (text) => notices.push(text),
    });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('silent.mjs', SILENT)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
    });
    assert.ok(r.ok);
    const sess = r.session;

    await waitFor(() => sess.state === 'idle' && sess.ranATurn);

    // First reconcile: the turn is over and the agent is unbound, so it is
    // asked. Reconcile is called at the poll rate, so calling it repeatedly
    // is exactly what production does.
    fleet.reconcile(ledger);
    await waitFor(() => sess.transcript.all().some((l) => /Call register_agent now/.test(l.text)));
    const asks = sess.transcript
      .all()
      .filter((l) => /Call register_agent now/.test(l.text)).length;
    assert.equal(asks, 1, 'the agent is told once, with the name avise is waiting for');

    // The ask put the session back to work, and a chase while it is mid-turn
    // would interrupt the very call it is waiting for. So the second branch
    // cannot fire until that turn is over, which is what production's poll
    // loop also waits for.
    await waitFor(() => !sess.busy);

    // Now avise stops asking and says so -- once, however many times the
    // poll loop calls in.
    for (let i = 0; i < 20; i++) fleet.reconcile(ledger);

    const stillAsks = sess.transcript
      .all()
      .filter((l) => /Call register_agent now/.test(l.text)).length;
    assert.equal(stillAsks, 1, 'twenty polls must not become twenty prompts');

    const unrefereed = notices.filter((n) => /running unrefereed/.test(n));
    assert.equal(unrefereed.length, 1, 'the developer is told once, not on every poll');

    const events = ledger.events(0).filter((e) => e.type === 'process.unregistered');
    assert.equal(events.length, 1, 'the gap is recorded, so it is visible after the fact');
    assert.equal(events[0]?.actor, sess.name);

    sess.dispose();
  } finally {
    s.done();
    ledger.close();
  }
});

test('an agent that does register is never chased', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({
      cwd: process.cwd(),
      mcpConfig: '/repo/.avise/mcp.json',
      onChange: (): void => {},
    });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('silent2.mjs', SILENT)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
    });
    assert.ok(r.ok);
    const sess = r.session;
    // It registered during its turn, the way a working agent does.
    ledger.registerAgent({ name: sess.name });
    await waitFor(() => sess.state === 'idle' && sess.ranATurn);

    for (let i = 0; i < 10; i++) fleet.reconcile(ledger);
    assert.notEqual(sess.ledgerAgentId, null, 'it should have bound to its row');
    const asks = sess.transcript
      .all()
      .filter((l) => /Call register_agent now/.test(l.text)).length;
    assert.equal(asks, 0);
    assert.equal(ledger.events(0).filter((e) => e.type === 'process.unregistered').length, 0);
    sess.dispose();
  } finally {
    s.done();
    ledger.close();
  }
});

test('an agent whose turn failed is not blamed for the environment', async () => {
  // A crashed turn has its own error in the pane, and the agent never got far
  // enough to register. Asking it to register would replace a useful message
  // ("not logged in") with a misleading one.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const notices: string[] = [];
    const fleet = new Fleet({
      cwd: process.cwd(),
      mcpConfig: '/repo/.avise/mcp.json',
      onChange: (): void => {},
      onNotice: (text) => notices.push(text),
    });
    const r = fleet.spawn({
      recipe: customRecipe(process.execPath, [s.script('crash.mjs', CRASH)]),
      bin: process.execPath,
      trust: 'read',
      model: null,
      prompt: 'go',
    });
    assert.ok(r.ok);
    const sess = r.session;
    await waitFor(() => sess.state === 'failed');

    for (let i = 0; i < 10; i++) fleet.reconcile(ledger);
    const asks = sess.transcript
      .all()
      .filter((l) => /Call register_agent now/.test(l.text)).length;
    assert.equal(asks, 0, 'a failed turn is not a refusal to register');
    assert.equal(notices.filter((n) => /running unrefereed/.test(n)).length, 0);
    sess.dispose();
  } finally {
    s.done();
    ledger.close();
  }
});

// ------------------------------------------------------- waking a coordinator
//
// The bug: moving status out of messages and into `work_items` left nothing
// able to start a turn. An agent here is a sequence of short-lived processes,
// and a process exists only when something hands it a prompt; messages were
// the only thing that did. So the orchestrator asked for a planner, finished
// its turn, and went silent for good — while the planner posted a plan nobody
// read and the coders finished steps nobody acted on, every one of them
// behaving exactly as instructed.
//
// Two things are tested, and the second is the one that matters most. The
// nudge has to happen, and it has to be impossible for the nudge to become
// the loop that `work_items` replaced messages to prevent.

/** A session bound to a ledger row, hired into a role. */
function hired(
  fleet: Fleet,
  ledger: Ledger,
  script: string,
  roleId: 'orchestrator' | 'coding',
): Session {
  const role = builtInAgentRole(roleId);
  assert.ok(role !== null);
  const r = fleet.spawn({
    recipe: customRecipe(process.execPath, [script]),
    role,
    bin: process.execPath,
    trust: role.defaultTrust,
    model: null,
    prompt: '',
  });
  assert.ok(r.ok);
  ledger.registerAgent({ name: r.session.name });
  return r.session;
}

/** A planner's agent row, so its writes are somebody else's. */
function planner(ledger: Ledger): string {
  return ledger.registerAgent({ name: 'planner-1' }).id;
}

test('a posted plan wakes the orchestrator, which had nothing else to wake it', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);
    assert.notEqual(orchestrator.ledgerAgentId, null);

    // Nothing has moved: no turn.
    await waitFor(() => !orchestrator.busy);
    const before = orchestrator.transcript.all().length;
    fleet.reconcile(ledger);
    assert.equal(orchestrator.transcript.all().length, before, 'a quiet ledger wakes nobody');

    // The planner posts. This is the moment that used to reach nobody.
    const by = planner(ledger);
    ledger.postPlan({
      postedBy: by,
      items: [
        { step: 1, title: 'scaffold the project', role: 'coding' },
        { step: 2, title: 'add the API', role: 'coding', dependsOn: [1] },
      ],
    });

    fleet.reconcile(ledger);
    const text = orchestrator.transcript
      .all()
      .map((l) => l.text)
      .join('\n');
    assert.match(text, /work ledger moved/);
    assert.match(text, /posted a plan of 2 steps/);
    // And told to read the plan rather than to answer anybody.
    assert.match(text, /get_work/);
    assert.match(text, /NO REPLY IS EXPECTED/);
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('a finished step reaches the orchestrator with its result', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);

    const by = planner(ledger);
    const items = ledger.postPlan({ postedBy: by, items: [{ step: 1, title: 'scaffold' }] });
    fleet.reconcile(ledger);
    await waitFor(() => !orchestrator.busy);

    // A coder finishes it. Under the old design this was a ledger write that
    // reached nobody, which is the "it just goes quiet" report.
    const coder = ledger.registerAgent({ name: 'coder-1' });
    const step = items[0];
    assert.ok(step !== undefined);
    ledger.updateWorkItem({
      id: step.id,
      state: 'done',
      result: 'scaffolded with vite and typescript',
      actor: coder.id,
    });

    // Past the debounce window, which is what production's poll also waits
    // out before turning a burst of rows into one turn.
    fleet.reconcile(ledger, Date.now() + NUDGE_DEBOUNCE_MS + 1);
    const text = orchestrator.transcript
      .all()
      .map((l) => l.text)
      .join('\n');
    assert.match(text, /step 1 is now "done"/);
    assert.match(text, /scaffolded with vite and typescript/);
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('an agent is never woken by its own writes, or it would wake itself forever', async () => {
  // Property 2 of the loop argument, and the one that is a live cycle rather
  // than a theoretical one: an orchestrator resolving a blocker appends
  // `work.updated`. Woken by it, it would read the board, find the thing it
  // just did, change nothing, and be woken again — a non-terminating loop
  // built entirely out of correct behaviour.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);
    const agentId = orchestrator.ledgerAgentId;
    assert.ok(agentId !== null);

    const items = ledger.postPlan({
      postedBy: planner(ledger),
      items: [{ step: 1, title: 'scaffold' }],
    });
    fleet.reconcile(ledger);
    await waitFor(() => !orchestrator.busy);
    const movementTurns = (): number =>
      orchestrator.transcript
        .all()
        .filter((l) => l.kind === 'echo' && /work ledger moved/.test(l.text)).length;
    assert.equal(movementTurns(), 1, 'the planner posting is somebody else and does wake it');

    // The orchestrator itself moves the step.
    const step = items[0];
    assert.ok(step !== undefined);
    const coder = ledger.registerAgent({ name: 'coder-1' });
    ledger.updateWorkItem({ id: step.id, state: 'assigned', assignee: coder.id, actor: agentId });

    for (let i = 0; i < 50; i++) {
      fleet.reconcile(ledger, Date.now() + (i + 1) * 60_000);
      await waitFor(() => !orchestrator.busy);
    }
    assert.equal(
      movementTurns(),
      1,
      'fifty polls over fifty minutes must not produce a single self-inflicted turn',
    );
    // The bounded check-in is allowed to fire here and does: a step sitting in
    // `assigned` is exactly what it is for. What must never happen is a
    // *movement* turn, because the only movement is the agent's own.
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('one change is one turn, however many times the poll loop calls in', async () => {
  // Property 1: the watermark advances before the prompt is sent, so the
  // answer never depends on whether the agent has dealt with it yet.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);

    ledger.postPlan({ postedBy: planner(ledger), items: [{ step: 1, title: 'scaffold' }] });

    let moved = 0;
    for (let i = 0; i < 40; i++) {
      // Well past the debounce every time, so debouncing is not what is doing
      // the work here -- the watermark is.
      fleet.reconcile(ledger, Date.now() + (i + 1) * 60_000);
      await waitFor(() => !orchestrator.busy);
      // `echo` lines only: those are the prompts avise sent. The ECHO script
      // prints its own stdin back, so counting every line would count each
      // nudge twice -- once as the prompt and once as the agent repeating it.
      moved = orchestrator.transcript
        .all()
        .filter((l) => l.kind === 'echo' && /work ledger moved/.test(l.text)).length;
      if (moved > 1) break;
    }
    assert.equal(moved, 1, 'one posted plan is one turn, not forty');
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('a coding agent is not interrupted to read somebody else’s progress', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const coder = hired(fleet, ledger, s.script('coder.mjs', ECHO), 'coding');
    await waitFor(() => !coder.busy);
    fleet.reconcile(ledger);
    assert.notEqual(coder.ledgerAgentId, null);

    ledger.postPlan({ postedBy: planner(ledger), items: [{ step: 1, title: 'scaffold' }] });
    for (let i = 0; i < 20; i++) fleet.reconcile(ledger, Date.now() + (i + 1) * 60_000);

    const text = coder.transcript
      .all()
      .map((l) => l.text)
      .join('\n');
    assert.ok(!/work ledger moved/.test(text), 'it has its own step to finish');
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('the periodic check-in gives up rather than asking forever', async () => {
  // Property 4, and the explicit requirement: "check up on the fleet
  // regularly" must not become a machine that burns tokens describing a board
  // nobody has touched. A step stuck in `claimed` produces no event, so the
  // only way to notice is to look -- and after three looks that changed
  // nothing, a human is what is needed, not a fourth.
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const notices: string[] = [];
    const fleet = new Fleet({
      cwd: process.cwd(),
      mcpConfig: null,
      onChange: (): void => {},
      onNotice: (text) => notices.push(text),
    });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);

    // A step somebody took and never finished.
    const items = ledger.postPlan({
      postedBy: planner(ledger),
      items: [{ step: 1, title: 'scaffold' }],
    });
    const step = items[0];
    assert.ok(step !== undefined);
    const coder = ledger.registerAgent({ name: 'coder-1' });
    ledger.updateWorkItem({ id: step.id, state: 'claimed', assignee: coder.id, actor: coder.id });

    const start = Date.now();
    // The movement turn first, then hours of silence.
    for (let i = 0; i < 24; i++) {
      fleet.reconcile(ledger, start + i * CHECK_IN_MS);
      await waitFor(() => !orchestrator.busy);
    }

    const checkIns = orchestrator.transcript
      .all()
      .filter((l) => l.kind === 'echo' && /has not moved for a while/.test(l.text)).length;
    assert.equal(checkIns, MAX_QUIET_NUDGES, 'three looks, then stop');
    const stalled = notices.filter((n) => /nothing left to try/.test(n));
    assert.equal(stalled.length, 1, 'the developer is told once, and then left alone');
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});

test('nothing in flight means no check-in at all', async () => {
  const ledger = openLedger(':memory:');
  const s = scratch();
  try {
    const fleet = new Fleet({ cwd: process.cwd(), mcpConfig: null, onChange: (): void => {} });
    const orchestrator = hired(fleet, ledger, s.script('orch.mjs', ECHO), 'orchestrator');
    await waitFor(() => !orchestrator.busy);
    fleet.reconcile(ledger);

    // A plan with every step finished. There is nothing that could be stuck,
    // so a check-in would be a turn spent confirming that nothing is wrong.
    const items = ledger.postPlan({
      postedBy: planner(ledger),
      items: [{ step: 1, title: 'scaffold' }],
    });
    const step = items[0];
    assert.ok(step !== undefined);
    const coder = ledger.registerAgent({ name: 'coder-1' });
    ledger.updateWorkItem({ id: step.id, state: 'done', result: 'shipped', actor: coder.id });

    const start = Date.now();
    for (let i = 0; i < 20; i++) {
      fleet.reconcile(ledger, start + i * CHECK_IN_MS);
      await waitFor(() => !orchestrator.busy);
    }
    const checkIns = orchestrator.transcript
      .all()
      .filter((l) => l.kind === 'echo' && /has not moved for a while/.test(l.text)).length;
    assert.equal(checkIns, 0);
    fleet.sessions().forEach((x) => x.dispose());
  } finally {
    s.done();
    ledger.close();
  }
});
