import { COUNTERS, openLedger, type Ledger } from '@avise/ledger';
import {
  AviseTools,
  DEFAULT_POLICY,
  LocalBackend,
  loadPolicy,
  type Policy,
} from '@avise/server';
import { GUARD_EXIT } from '@avise/core';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { doctor } from './commands.js';
import { explain, guard } from './guard.js';
import { init } from './init.js';

/**
 * Strict enforcement, and the asymmetry at the centre of it.
 *
 * The two tests that matter most are the last pair: an unreachable referee
 * must block a write and must allow a commit. They are the inverse of each
 * other, it is easy to get them backwards, and nothing else in the suite
 * would notice if they were.
 */

const BIN = join(dirname(fileURLToPath(import.meta.url)), 'bin.js');

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, paths: [], warnings: [], ...over };
}

function repo(opts: { agents?: string[] } = {}): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-strict-'));
  execFileSync('git', ['init', '--quiet'], { cwd: dir, stdio: 'ignore' });
  for (const marker of opts.agents ?? []) {
    if (marker.endsWith('/')) mkdirSync(join(dir, marker), { recursive: true });
    else writeFileSync(join(dir, marker), `# ${marker}\n`, 'utf8');
  }
  return {
    dir,
    dispose: () => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows keeps a handle on a just-closed SQLite file; a temp dir that
        // outlives the run is harmless and must never fail a test.
      }
    },
  };
}

function ledgerIn(dir: string): Ledger {
  mkdirSync(join(dir, '.avise'), { recursive: true });
  return openLedger(join(dir, '.avise', 'ledger.db'));
}

/** Registers an agent and gives it a held claim over `scope`. */
async function agentHolding(
  ledger: Ledger,
  name: string,
  scope?: string,
): Promise<string> {
  const tools = new AviseTools(new LocalBackend(ledger), policy());
  const id = (await tools.registerAgent({ name })).data.agent_id;
  if (scope !== undefined) {
    const intent = await tools.declareIntent({
      agent_id: id,
      summary: `work on ${scope}`,
      scopes: [scope],
    });
    await tools.claimScope({
      agent_id: id,
      intent_id: intent.data.intent_id,
      scopes: [scope],
    });
  }
  return id;
}

// ------------------------------------------------- claimed and unclaimed writes

test('a claimed write passes', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a', 'file:src/pay.ts=MODIFY');

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'pay.ts'),
      repoRoot: r.dir,
      policy: policy(),
    });
    assert.equal(out.code, GUARD_EXIT.allowed);
    assert.match(out.text, /^ALLOWED {2}src\/pay\.ts/);

    // The allowance is observed, so the override rate has a denominator.
    assert.equal(ledger.counter(COUNTERS.writeAllowed), 1);
    assert.equal(ledger.counter(COUNTERS.writeBlocked), 0);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('an unclaimed write is refused — the referee will not approve what it could not check', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a', 'file:src/pay.ts=MODIFY');

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'other.ts'),
      repoRoot: r.dir,
      policy: policy(),
    });
    assert.equal(out.code, GUARD_EXIT.refused, 'a write with no claim fails CLOSED');
    assert.match(out.text, /^DENIED {2}src\/other\.ts/);
    assert.match(out.text, /declare_intent/, 'a refusal always says how to get unstuck');

    assert.equal(ledger.counter(COUNTERS.writeBlocked), 1);
    const events = ledger.events().filter((e) => e.type === 'write.blocked');
    assert.equal(events.length, 1);
    assert.equal((events[0]!.payload as { normKey: string }).normKey, 'file:src/other.ts');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('a directory claim covers the files under it', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a', 'file:src/payments=MODIFY');

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'payments', 'charge.ts'),
      repoRoot: r.dir,
      policy: policy(),
    });
    assert.equal(out.code, GUARD_EXIT.allowed);
    assert.match(out.text, /via file:src\/payments/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ----------------------------------------------------------------- overrides

test('an override is recorded: it is allowed, and counted as a rejection of the verdict', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'pay.ts'),
      repoRoot: r.dir,
      policy: policy(),
      override: true,
    });
    assert.equal(out.code, GUARD_EXIT.allowed, 'an override allows the write');
    assert.match(out.text, /^OVERRIDDEN {2}src\/pay\.ts/);
    assert.match(out.text, /avise doctor/, 'it says where the rate is reported');

    assert.equal(ledger.counter(COUNTERS.overrideSkip), 1);
    assert.equal(ledger.counter(COUNTERS.writeBlocked), 0, 'an override is not also a block');
    const ev = ledger.events().filter((e) => e.type === 'write.override');
    assert.equal(ev.length, 1);
    assert.equal((ev[0]!.payload as { override: string }).override, 'skip');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('a policy-overridden path is allowed with a warning', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');
    const p = policy({
      paths: [{ pattern: 'package-lock.json', rule: 'allow' }],
      source: '.avise/policy.toml',
    });

    const out = guard(ledger, {
      agent: a,
      file: join(r.dir, 'package-lock.json'),
      repoRoot: r.dir,
      policy: p,
    });
    assert.equal(out.code, GUARD_EXIT.allowed);
    assert.match(out.text, /^ALLOWED {2}package-lock\.json {2}\(policy\)/);
    // Never silently: an over-broad pattern has to be discoverable from the
    // output rather than from an incident.
    assert.match(out.text, /"package-lock\.json" in \.avise\/policy\.toml/);
    assert.match(out.text, /too broad/);

    // Counted on its own line, not in the override rate.
    assert.equal(ledger.counter(COUNTERS.overridePolicy), 1);
    assert.equal(ledger.counter(COUNTERS.overrideSkip), 0);

    // And a path just outside the pattern is still refused.
    const outside = guard(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'package-lock.json'),
      repoRoot: r.dir,
      policy: p,
    });
    assert.equal(outside.code, GUARD_EXIT.refused);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ------------------------------------------------------- THE ASYMMETRY

test('an unreachable referee BLOCKS a write', () => {
  // The referee must not approve what it could not check. Exit 3, not 1:
  // "I could not decide" is not "nothing covers this file", and the hooks
  // read the two differently.
  const r = repo();
  try {
    const db = join(r.dir, 'broken.db');
    writeFileSync(db, 'this is not a sqlite database', 'utf8');

    const res = spawnSync(
      process.execPath,
      [BIN, 'guard', '--db', db, '--agent', 'whoever', '--file', 'src/pay.ts'],
      { cwd: r.dir, encoding: 'utf8' },
    );
    assert.equal(res.status, GUARD_EXIT.undecided, 'an undecided verdict has its own code');
    const text = `${res.stdout}${res.stderr}`;
    assert.match(text, /UNDECIDED/);
    assert.match(
      text,
      /NOT "no claim covers this file"/,
      'a wrong reason is worse than no reason',
    );

    // And the write hook turns every non-zero code into a block.
    const shim = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'dist', 'templates.js'),
      'utf8',
    );
    assert.match(shim, /FAILS CLOSED/);
  } finally {
    r.dispose();
  }
});

test('an unreachable referee ALLOWS a commit', () => {
  // The inverse, and deliberately so: a broken referee must never stop a
  // person from saving their work. The pre-commit hook treats everything that
  // is not a definite refusal as an allowance.
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home'), strict: true });
    const hook = readFileSync(join(r.dir, '.git', 'hooks', 'pre-commit'), 'utf8');

    assert.match(hook, /FAILS OPEN/);
    // The catch-all arm is what makes the commit fail open. If this ever
    // becomes `exit 1`, the asymmetry is gone and this test is the only thing
    // that would say so.
    assert.match(hook, /allowing the commit/);
    const catchAll = /\*\)\n([\s\S]*?)\n\s*esac/.exec(hook);
    assert.ok(catchAll, 'the catch-all arm exists');
    assert.ok(
      !/exit 1/.test(catchAll[1]!),
      'a code other than 1 must never fail the commit',
    );

    // Exit 1 — a definite refusal — does fail it, for both hooks.
    assert.match(hook, /not covered by a claim you hold/);
  } finally {
    r.dispose();
  }
});

test('the write hook refuses when the guard cannot run at all', () => {
  // The shim's own failure is an undecided verdict too, and must block. This
  // is the line that used to read `process.exit(0)`.
  const templates = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'dist', 'templates.js'),
    'utf8',
  );
  const shim = /CLAUDE_GUARD_SHIM = `([\s\S]*?)\n`;/.exec(templates);
  assert.ok(shim, 'the shim template is there to be read');
  const body = shim[1]!;
  assert.match(body, /if \(result\.error \|\| result\.signal !== null/);
  assert.match(body, /could not be checked/);
  assert.ok(
    !/fail open/i.test(body),
    'the write hook must not claim to fail open anywhere in its own text',
  );
});

// ------------------------------------------------------------------- explain

test('guard --explain names the holder and the intent, and records nothing', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    await agentHolding(ledger, 'agent_a', 'file:src/pay.ts=MODIFY');
    const b = await agentHolding(ledger, 'agent_b');
    const before = ledger.events().length;

    const out = explain(ledger, {
      agent: b,
      file: join(r.dir, 'src', 'pay.ts'),
      repoRoot: r.dir,
      policy: policy(),
    });
    assert.equal(out.code, 0, 'asking is not writing, so it always exits 0');
    assert.match(out.text, /Scope key {5}file:src\/pay\.ts/);
    assert.match(out.text, /agent_a/);
    assert.match(out.text, /work on file:src\/pay\.ts/);
    assert.match(out.text, /write {2}\(PreToolUse\): {2}REFUSED/);
    assert.match(out.text, /Nothing was recorded/);

    assert.equal(ledger.events().length, before, 'explain appends no event');
    assert.deepEqual(ledger.counters(), {}, 'and moves no counter');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('guard --explain on a free file says what would be needed', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');

    const out = explain(ledger, {
      agent: a,
      file: join(r.dir, 'src', 'free.ts'),
      repoRoot: r.dir,
      policy: policy(),
    });
    assert.match(out.text, /none — nobody holds this file/);
    assert.match(out.text, /claim_scope\(\{ agent_id, intent_id, scopes: \["file:src\/free\.ts=MODIFY"\] \}\)/);
    assert.match(out.text, /that is a policy gap/, 'it offers the policy remedy, not uninstalling');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('guard --explain on a policy-allowed path names the pattern', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');

    const out = explain(ledger, {
      agent: a,
      file: join(r.dir, 'dist', 'bundle.js'),
      repoRoot: r.dir,
      policy: policy({ paths: [{ pattern: 'dist/**', rule: 'allow' }], source: 'policy.toml' }),
    });
    assert.match(out.text, /exempt: "dist\/\*\*" in policy\.toml/);
    assert.match(out.text, /write {2}\(PreToolUse\): {2}ALLOWED/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('guard --explain reaches the ledger through the real binary', () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const res = spawnSync(process.execPath, [BIN, 'guard', '--explain', 'src/pay.ts'], {
      cwd: r.dir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /avise guard --explain {2}src\/pay\.ts/);
    assert.match(res.stdout, /nobody in particular/);
  } finally {
    r.dispose();
  }
});

// -------------------------------------------------------------------- doctor

test('doctor says the override rate is not measured before any write is checked', () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const out = doctor(ledger, null, { cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.match(out.text, /override rate: not measured/);
    assert.doesNotMatch(out.text, /override rate 0%/, 'zero observations is not 0% compliance');
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('doctor reports the override rate, and calls a high one what it is', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');
    const p = policy();

    // Four refusals, one of them overridden: 20%, which is on the line and
    // not yet an emergency.
    for (const file of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
      guard(ledger, { agent: a, file: join(r.dir, file), repoRoot: r.dir, policy: p });
    }
    guard(ledger, {
      agent: a,
      file: join(r.dir, 'e.ts'),
      repoRoot: r.dir,
      policy: p,
      override: true,
    });

    const healthy = doctor(ledger, null, { cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.match(healthy.text, /ok {4}override rate 20% \(1 override of 5 refusals\)/);

    // Two more overrides pushes it over.
    for (const file of ['f.ts', 'g.ts']) {
      guard(ledger, {
        agent: a,
        file: join(r.dir, file),
        repoRoot: r.dir,
        policy: p,
        override: true,
      });
    }
    const broken = doctor(ledger, null, { cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.match(broken.text, /warn {2}override rate 43%/);
    assert.match(broken.text, /the matrix is wrong, not that people are careless/);
    assert.match(broken.text, /guard --explain/);
    assert.match(
      broken.text,
      /Do not answer this by removing the hooks/,
      'the fix must not be to turn enforcement off',
    );
    ledger.close();
  } finally {
    r.dispose();
  }
});

test('doctor keeps policy allowances out of the rate and on their own line', async () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: join(r.dir, 'no-home') });
    const ledger = ledgerIn(r.dir);
    const a = await agentHolding(ledger, 'agent_a');
    // On disk, because `doctor` reads the policy itself rather than being
    // handed one: the exemption it reports has to be the one in force.
    writeFileSync(
      join(r.dir, '.avise', 'policy.toml'),
      ['[paths]', '"*.lock" = "allow"', ''].join('\n'),
      'utf8',
    );
    const p = loadPolicy(join(r.dir, '.avise'));

    for (const file of ['a.lock', 'b.lock', 'c.lock']) {
      guard(ledger, { agent: a, file: join(r.dir, file), repoRoot: r.dir, policy: p });
    }
    guard(ledger, { agent: a, file: join(r.dir, 'src.ts'), repoRoot: r.dir, policy: p });

    const out = doctor(ledger, null, { cwd: r.dir, home: join(r.dir, 'no-home') });
    assert.match(out.text, /override rate 0% \(0 overrides of 1 refusal\)/);
    assert.match(out.text, /3 writes allowed by a \[paths\] exemption, not counted in the rate/);
    assert.match(out.text, /1 path exemption needs no claim: \*\.lock/);
    ledger.close();
  } finally {
    r.dispose();
  }
});

// ---------------------------------------------------------------- init --strict

test('init --strict installs both hooks and seeds the noisy-path exemptions', () => {
  // With the agent markers present up front: `--strict` creates `.claude/`
  // for its own hook settings, and a repo that had none would be detected as
  // a Claude Code repo only on the second run, which is a different test.
  const r = repo({ agents: ['.claude/', 'CLAUDE.md'] });
  try {
    const result = init({ cwd: r.dir, home: r.dir, strict: true });
    assert.ok(result.changes.some((c) => /PreToolUse/.test(c.detail)));
    assert.ok(result.changes.some((c) => /pre-commit/.test(c.detail)));
    assert.ok(result.changes.some((c) => /path exemptions/.test(c.detail)));

    const loaded = loadPolicy(join(r.dir, '.avise'));
    const patterns = loaded.paths.filter((p) => p.rule === 'allow').map((p) => p.pattern);
    for (const expected of ['package-lock.json', 'dist/**', 'vendor/**']) {
      assert.ok(patterns.includes(expected), `${expected} is exempt out of the box`);
    }
    assert.deepEqual(loaded.warnings, [], 'the seeded policy parses cleanly');

    // Idempotent, and it never edits a policy the human wrote.
    const second = init({ cwd: r.dir, home: r.dir, strict: true });
    assert.ok(second.noop, 'a second --strict run changes nothing');
  } finally {
    r.dispose();
  }
});

test('init --strict leaves an existing policy alone', () => {
  const r = repo();
  try {
    mkdirSync(join(r.dir, '.avise'), { recursive: true });
    const mine = 'lease_seconds = 42\n';
    writeFileSync(join(r.dir, '.avise', 'policy.toml'), mine, 'utf8');

    init({ cwd: r.dir, home: r.dir, strict: true });
    assert.equal(
      readFileSync(join(r.dir, '.avise', 'policy.toml'), 'utf8'),
      mine,
      "a policy file is a human's statement about this repo; --strict does not edit it",
    );
  } finally {
    r.dispose();
  }
});

test('doctor warns when the write hook is installed without the commit hook', () => {
  const r = repo();
  try {
    init({ cwd: r.dir, home: r.dir, strict: true });
    rmSync(join(r.dir, '.git', 'hooks', 'pre-commit'), { force: true });
    const ledger = ledgerIn(r.dir);
    const out = doctor(ledger, null, { cwd: r.dir, home: r.dir });
    assert.match(out.text, /write hook is installed but the git pre-commit hook is not/);
    ledger.close();
  } finally {
    r.dispose();
  }
});
