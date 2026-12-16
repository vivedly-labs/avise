import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { blame, blameKeyFor, replay, resolveSinceWindow } from './replay.js';

/** A real git repo in a temp dir, so ref and path resolution behave as in the wild. */
function repo(): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-replay-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  return {
    dir,
    dispose: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows holds a handle on a just-closed SQLite file for a moment.
        // A temp dir that outlives the run is harmless.
      }
    },
  };
}

function commit(dir: string, message: string): string {
  writeFileSync(join(dir, `${message.replace(/\W+/g, '-')}.txt`), message, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', message, '--quiet'], { cwd: dir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
}

function ledgerIn(dir: string): Ledger {
  mkdirSync(join(dir, '.avise'), { recursive: true });
  return openLedger(join(dir, '.avise', 'ledger.db'));
}

/**
 * Alice declares, claims, and releases one file; Bob is blocked on it and a
 * human arbitrates. Enough of a story that every column has something in it.
 */
function session(ledger: Ledger): { conflictId: string; aliceId: string; bobId: string } {
  const alice = ledger.registerAgent({ name: 'alice', model: 'model-x' });
  const bob = ledger.registerAgent({ name: 'bob', model: 'model-y' });

  const scope = {
    raw: 'file:src/pay.ts=MODIFY',
    kind: 'file' as const,
    key: 'src/pay.ts',
    normKey: 'file:src/pay.ts',
    operation: 'MODIFY' as const,
  };
  const intent = ledger.createIntent({
    agentId: alice.id,
    summary: 'refactor payments to the new gateway',
    scopes: [scope],
  });
  ledger.grantClaims({ agentId: alice.id, intentId: intent.id, scopes: [scope] });

  const bobScope = { ...scope, raw: 'file:src/pay.ts=DELETE', operation: 'DELETE' as const };
  const bobIntent = ledger.createIntent({
    agentId: bob.id,
    summary: 'remove the legacy payment path',
    scopes: [bobScope],
  });
  const conflictId = ledger.recordConflict(
    {
      verdict: 'block',
      rule: 'mutation-vs-destructive',
      reason: 'one agent is changing this file while another wants it gone',
      normKey: scope.normKey,
      incoming: bobScope,
      holder: {
        agentId: alice.id,
        agentName: alice.name,
        intentId: intent.id,
        intentSummary: intent.summary,
        scope,
        status: 'held',
        grantedAt: Date.now(),
        expiresAt: Date.now() + 1_800_000,
      },
      leaseExpired: false,
    },
    bob.id,
    bobIntent.id,
  );
  ledger.resolveConflict(conflictId, 'deny: alice got there first', 'human');
  ledger.releaseClaims(intent.id);

  return { conflictId, aliceId: alice.id, bobId: bob.id };
}

// -------------------------------------------------------------- reads only

test('replay never writes to the ledger it is replaying', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    // A lease that lapsed an hour ago: exactly the case where any of
    // status(), activeScopes(), scopeHolders() or heldFor() would fire
    // expireStaleLeases() and append claim.expired rows to the log.
    const agent = ledger.registerAgent({ name: 'alice' });
    const scope = {
      raw: 'file:a.ts=MODIFY',
      kind: 'file' as const,
      key: 'a.ts',
      normKey: 'file:a.ts',
      operation: 'MODIFY' as const,
    };
    const intent = ledger.createIntent({ agentId: agent.id, summary: 's', scopes: [scope] });
    ledger.grantClaims({
      agentId: agent.id,
      intentId: intent.id,
      scopes: [scope],
      leaseSeconds: -3600,
    });

    const snapshot = (): string =>
      JSON.stringify({
        events: ledger.events(0),
        claims: ledger.db.prepare('SELECT * FROM claims ORDER BY id').all(),
      });

    const before = snapshot();
    replay(ledger, {});
    replay(ledger, { json: true });
    blame(ledger, { target: 'a.ts', repoRoot: r.dir, cwd: r.dir });
    blame(ledger, { target: 'a.ts', repoRoot: r.dir, cwd: r.dir, json: true });
    assert.equal(snapshot(), before, 'replay and blame appended nothing and changed nothing');

    // And the lease really was ripe for expiry, so the test is not vacuous.
    ledger.expireStaleLeases();
    assert.notEqual(snapshot(), before, 'the lease was stale: a coordination read would have fired');
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------ replay

test('an empty ledger says there is nothing to replay, and exits 0', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const out = replay(ledger, {});
    assert.equal(out.code, 0);
    assert.match(out.text, /holds no events yet/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('replay renders the story in order, with durations', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = replay(ledger, {});
    assert.equal(out.code, 0);

    const lines = out.text.split('\n');
    const order = ['agent.registered', 'intent.declared', 'claim.granted', 'conflict.detected',
      'conflict.resolved', 'claim.released'];
    let cursor = -1;
    for (const type of order) {
      const found = lines.findIndex((l, i) => i > cursor && l.includes(type));
      assert.ok(found > cursor, `${type} appears after the one before it`);
      cursor = found;
    }

    assert.match(out.text, /alice/);
    assert.match(out.text, /bob/);
    assert.match(out.text, /mutation-vs-destructive/);
    assert.match(out.text, /refactor payments to the new gateway/);
    assert.match(out.text, /\(held \d+s\)/, 'a release says how long the lease was held');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('replay warns that no write was measured when the guard was never installed', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = replay(ledger, {});
    assert.match(out.text, /NOT MEASURED/);
    assert.match(out.text, /never "did not happen"/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('replay --json round-trips the timeline', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = replay(ledger, { json: true });
    const parsed = JSON.parse(out.text) as {
      schemaVersion: number;
      entries: Array<{ seq: number; type: string }>;
      gaps: unknown[];
    };
    assert.equal(parsed.schemaVersion, 1);
    assert.ok(parsed.entries.length > 5);
    assert.deepEqual(
      parsed.entries.map((e) => e.seq),
      [...parsed.entries.map((e) => e.seq)].sort((a, b) => a - b),
    );
    assert.deepEqual(parsed.gaps, []);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('a log with a hole is printed as incomplete, above the timeline', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    // Model a restored backup: the rows are gone, the sequence is not. The
    // append-only triggers forbid DELETE, so this is done the only way a real
    // gap ever appears — by the table being written to from outside.
    ledger.db.exec('DROP TRIGGER events_no_delete');
    ledger.db.exec('DELETE FROM events WHERE seq IN (3, 4)');

    const out = replay(ledger, {});
    const gapAt = out.text.indexOf('INCOMPLETE LOG');
    const tableAt = out.text.indexOf('SEQ');
    assert.ok(gapAt !== -1, 'the finding is printed');
    assert.ok(gapAt < tableAt, 'and it is printed above the timeline, not below it');
    assert.match(out.text, /events-missing/);
    assert.match(out.text, /2 event rows provably absent/);
    assert.match(out.text, /fragment, not as the whole story/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------ --since

test('--since scopes the timeline to a ref, and says the window is by commit time', () => {
  const r = repo();
  try {
    commit(r.dir, 'first');
    const ledger = ledgerIn(r.dir);
    session(ledger);

    const since = resolveSinceWindow('HEAD', r.dir);
    assert.ok(!('error' in since));
    const out = replay(ledger, { since });
    assert.match(out.text, /SCOPED/);
    assert.match(out.text, /by commit time, not by content/);
    assert.match(out.text, /Run without --since for the whole log/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('--since with a window that selects nothing says so, rather than looking empty', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    // An hour in the future. A real git commit cannot be used here: commit
    // times have second granularity, and the whole session lands inside one.
    const since = {
      fromAt: Date.now() + 3_600_000,
      describe: 'events at or after an hour from now',
    };
    const out = replay(ledger, { since });
    assert.equal(out.code, 0);
    assert.match(out.text, /No event falls inside this window/);
    assert.match(out.text, /not "the wrong ref"/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('--since resolves a range, both ends', () => {
  const r = repo();
  try {
    const first = commit(r.dir, 'first');
    const second = commit(r.dir, 'second');
    const window = resolveSinceWindow(`${first}..${second}`, r.dir);
    assert.ok(!('error' in window));
    assert.ok(typeof window.fromAt === 'number' && typeof window.toAt === 'number');
    assert.ok(window.fromAt <= window.toAt);
    assert.match(window.describe, /commit times of/);
  } finally {
    r.dispose();
  }
});

test('an unresolvable ref is an error carrying git\'s own message', () => {
  const r = repo();
  try {
    commit(r.dir, 'first');
    const result = resolveSinceWindow('no-such-ref', r.dir);
    assert.ok('error' in result);
    assert.match(result.error, /could not resolve "no-such-ref"/);
    assert.match(result.hint, /ref this repository knows/);
  } finally {
    r.dispose();
  }
});

test('a backwards range is refused with the swap spelled out', () => {
  const r = repo();
  try {
    const first = commit(r.dir, 'first');
    // Two commits a clear second apart, so the ordering is unambiguous.
    execFileSync('git', ['commit', '--allow-empty', '-m', 'second', '--quiet', '--date', 'now +60'], {
      cwd: r.dir,
      stdio: 'ignore',
      env: { ...process.env, GIT_COMMITTER_DATE: `${Math.floor(Date.now() / 1000) + 600}` },
    });
    const second = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: r.dir,
      encoding: 'utf8',
    }).trim();
    const result = resolveSinceWindow(`${second}..${first}`, r.dir);
    assert.ok('error' in result, 'a range whose start is newer than its end is empty');
    assert.match(result.hint, /Swap them/);
  } finally {
    r.dispose();
  }
});

test('--since with an empty ref refuses rather than silently showing everything', () => {
  const r = repo();
  try {
    const result = resolveSinceWindow('   ', r.dir);
    assert.ok('error' in result);
    assert.match(result.error, /needs a git ref/);
  } finally {
    r.dispose();
  }
});

// --------------------------------------------------------------- --conflict

test('--conflict prints both declarations, the rule and the ruling', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const { conflictId } = session(ledger);
    const out = replay(ledger, { conflict: conflictId });
    assert.equal(out.code, 0);
    assert.match(out.text, new RegExp(`CONFLICT\\s+${conflictId}`));
    assert.match(out.text, /BLOCK\s+file:src\/pay\.ts\s+\(rule: mutation-vs-destructive\)/);
    assert.match(out.text, /file:src\/pay\.ts=DELETE/, "bob's scope, as bob wrote it");
    assert.match(out.text, /file:src\/pay\.ts=MODIFY/, "alice's scope, as alice wrote it");
    assert.match(out.text, /remove the legacy payment path/);
    assert.match(out.text, /refactor payments to the new gateway/);
    assert.match(out.text, /RULING\s+deny: alice got there first/);
    assert.match(out.text, /never moves a lease/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('an unresolved conflict says it is open and how to rule on it', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const agent = ledger.registerAgent({ name: 'alice' });
    const scope = {
      raw: 'file:a.ts=MODIFY',
      kind: 'file' as const,
      key: 'a.ts',
      normKey: 'file:a.ts',
      operation: 'MODIFY' as const,
    };
    const id = ledger.recordConflict(
      {
        verdict: 'block',
        rule: 'a-rule',
        reason: 'because',
        normKey: scope.normKey,
        incoming: scope,
        holder: {
          agentId: 'other',
          intentId: 'i0',
          scope,
          status: 'held',
          grantedAt: Date.now(),
          expiresAt: Date.now() + 1000,
        },
        leaseExpired: false,
      },
      agent.id,
      null,
    );
    const out = replay(ledger, { conflict: id });
    assert.match(out.text, /RULING\s+none: this conflict is still open/);
    assert.match(out.text, new RegExp(`avise arbitrate ${id} --allow`));
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('an unknown conflict id is an error pointing at replay, not an empty block', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = replay(ledger, { conflict: 'not-a-conflict' });
    assert.equal(out.code, 1);
    assert.match(out.text, /no conflict with id not-a-conflict/);
    assert.match(out.text, /avise replay/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------------------- blame

test('blame normalizes a path the same way the guard hook does', () => {
  const r = repo();
  try {
    assert.equal(blameKeyFor('src/pay.ts', r.dir, r.dir), 'file:src/pay.ts');
    assert.equal(blameKeyFor(join(r.dir, 'src', 'pay.ts'), r.dir, r.dir), 'file:src/pay.ts');
    assert.equal(blameKeyFor('./src/pay.ts', r.dir, r.dir), 'file:src/pay.ts');
    // A relative path is relative to where the user is standing, not to the
    // repository root: `avise blame pay.ts` inside src/ means src/pay.ts.
    assert.equal(blameKeyFor('pay.ts', r.dir, join(r.dir, 'src')), 'file:src/pay.ts');
  } finally {
    r.dispose();
  }
});

test('blame takes a full scope key as written, for the kinds that are not files', () => {
  const r = repo();
  try {
    assert.equal(blameKeyFor('symbol:Payment.charge', r.dir, r.dir), 'symbol:Payment.charge');
    assert.equal(blameKeyFor('route:/v1/pay=MODIFY', r.dir, r.dir), 'route:/v1/pay');
  } finally {
    r.dispose();
  }
});

test('blame names the agent, the intent and the declared scope', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = blame(ledger, { target: 'src/pay.ts', repoRoot: r.dir, cwd: r.dir });
    assert.equal(out.code, 0);
    assert.match(out.text, /BLAME\s+file:src\/pay\.ts/);
    assert.match(out.text, /alice/);
    assert.match(out.text, /file:src\/pay\.ts=MODIFY/);
    assert.match(out.text, /refactor payments to the new gateway/);
    assert.match(out.text, /released/);
    // Bob declared and was never granted a lease, which must not read as a claim.
    assert.match(out.text, /DECLARED BUT NEVER CLAIMED\s+1/);
    assert.match(out.text, /remove the legacy payment path/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('a path nobody claimed says nothing was recorded, not that nothing happened', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = blame(ledger, { target: 'src/untouched.ts', repoRoot: r.dir, cwd: r.dir });
    assert.equal(out.code, 0, '"nothing recorded" is an answer, not a failure');
    assert.match(out.text, /No claim and no declaration over this scope/);
    assert.match(out.text, /not that the file was never written/);
    assert.match(out.text, /avise init --strict/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('blame --json round-trips the report', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    session(ledger);
    const out = blame(ledger, { target: 'src/pay.ts', repoRoot: r.dir, cwd: r.dir, json: true });
    const parsed = JSON.parse(out.text) as {
      key: string;
      claims: Array<{ agentName: string; match: string }>;
      declarationsWithoutClaims: unknown[];
    };
    assert.equal(parsed.key, 'file:src/pay.ts');
    assert.equal(parsed.claims.length, 1);
    assert.equal(parsed.claims[0]!.agentName, 'alice');
    assert.equal(parsed.claims[0]!.match, 'exact');
    assert.equal(parsed.declarationsWithoutClaims.length, 1);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('an ancestor claim is labelled, and the label is explained', () => {
  const r = repo();
  try {
    const ledger = ledgerIn(r.dir);
    const agent = ledger.registerAgent({ name: 'alice' });
    const scope = {
      raw: 'file:src=MODIFY',
      kind: 'file' as const,
      key: 'src',
      normKey: 'file:src',
      operation: 'MODIFY' as const,
    };
    const intent = ledger.createIntent({
      agentId: agent.id,
      summary: 'rewrite the directory',
      scopes: [scope],
    });
    ledger.grantClaims({ agentId: agent.id, intentId: intent.id, scopes: [scope] });

    const out = blame(ledger, { target: 'src/pay.ts', repoRoot: r.dir, cwd: r.dir });
    assert.match(out.text, /ancestor file:src/);
    assert.match(out.text, /never named this key/);
    ledger.close();
  } finally {
    r.dispose();
  }
});
