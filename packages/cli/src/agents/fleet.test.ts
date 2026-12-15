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

import { Fleet } from './fleet.js';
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
