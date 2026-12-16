import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { requireArgs, toolNames } from './dispatch.js';
import { DEFAULT_POLICY, loadPolicy, parsePolicyToml } from './policy.js';
import { resolvePaths } from './paths.js';

test('parsePolicyToml reads the documented keys', () => {
  const policy = parsePolicyToml(`
lease_seconds    = 900
first_claim_wins = true
on_block         = "warn"   # advisory-soft
escalate_after   = 3

[overrides]
"file:package-lock.json" = "warn"
"file:dist/bundle.js"    = "ok"
`);

  assert.equal(policy.leaseSeconds, 900);
  assert.equal(policy.firstClaimWins, true);
  assert.equal(policy.onBlock, 'warn');
  assert.equal(policy.escalateAfter, 3);
  assert.deepEqual(policy.overrides, {
    'file:package-lock.json': 'warn',
    'file:dist/bundle.js': 'ok',
  });
  assert.deepEqual(policy.warnings, []);
});

test('an absent policy file yields the documented defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-policy-'));
  try {
    const policy = loadPolicy(dir);
    assert.equal(policy.leaseSeconds, 1800);
    assert.equal(policy.firstClaimWins, true);
    assert.equal(policy.onBlock, 'refuse');
    assert.equal(policy.escalateAfter, 2);
    assert.deepEqual(policy.overrides, {});
    assert.equal(policy.source, null);
    assert.equal(DEFAULT_POLICY.leaseSeconds, 1800);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadPolicy reads policy.toml, and policy.json as an alternative', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-policy-'));
  try {
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ lease_seconds: 60, on_block: 'warn' }));
    const fromJson = loadPolicy(dir);
    assert.equal(fromJson.leaseSeconds, 60);
    assert.equal(fromJson.onBlock, 'warn');
    assert.match(fromJson.source!, /policy\.json$/);

    // policy.toml wins when both exist.
    writeFileSync(join(dir, 'policy.toml'), 'lease_seconds = 120\n');
    const fromToml = loadPolicy(dir);
    assert.equal(fromToml.leaseSeconds, 120);
    assert.match(fromToml.source!, /policy\.toml$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a bad policy value is reported as a warning and falls back to the default', () => {
  const policy = parsePolicyToml(
    ['lease_seconds = nope', 'on_block = "explode"', 'nonsense', 'wat = 1', '[other]'].join('\n'),
    'policy.toml',
  );
  assert.equal(policy.leaseSeconds, 1800, 'a bad value never breaks the server');
  assert.equal(policy.onBlock, 'refuse');
  assert.equal(policy.warnings.length, 5);
  assert.ok(policy.warnings.every((w) => w.startsWith('policy.toml:')));
  assert.ok(policy.warnings.some((w) => /lease_seconds must be a positive number/.test(w)));
  assert.ok(policy.warnings.some((w) => /on_block must be/.test(w)));
});

test('an override that is not a verdict is ignored with a warning', () => {
  const policy = parsePolicyToml('[overrides]\n"file:a.ts" = "maybe"\n', 'policy.toml');
  assert.deepEqual(policy.overrides, {});
  assert.equal(policy.warnings.length, 1);
  assert.match(policy.warnings[0]!, /is not a verdict/);
});

test('ledger path resolution follows flag, then env, then git root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-paths-'));
  try {
    const byFlag = resolvePaths({ db: join(dir, 'custom.db'), cwd: dir, env: {} });
    assert.equal(byFlag.dbPath, join(dir, 'custom.db'));
    assert.equal(byFlag.dbSource, 'flag');

    const byEnv = resolvePaths({ cwd: dir, env: { AVISE_DB: join(dir, 'env.db') } });
    assert.equal(byEnv.dbPath, join(dir, 'env.db'));
    assert.equal(byEnv.dbSource, 'env');

    // The flag beats the environment.
    const both = resolvePaths({
      db: join(dir, 'flag.db'),
      cwd: dir,
      env: { AVISE_DB: join(dir, 'env.db') },
    });
    assert.equal(both.dbPath, join(dir, 'flag.db'));

    const fallback = resolvePaths({ cwd: dir, env: {} });
    assert.equal(fallback.dbPath, join(fallback.repoRoot, '.avise', 'ledger.db'));
    assert.equal(fallback.aviseDir, join(fallback.repoRoot, '.avise'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exactly the thirteen referee operations are reachable by name', () => {
  // The MCP tool schemas used to carry this list, and the assertions that went
  // with them -- description length, `additionalProperties: false` -- were
  // about how one client was told to call avise. The list itself is not: an
  // operation that stops being reachable by name is unreachable, whatever
  // transport is in front of it.
  assert.deepEqual(toolNames(), [
    'register_agent',
    'declare_intent',
    'claim_scope',
    'query_scope',
    'check_conflicts',
    'announce_done',
    'set_mission',
    'get_mission',
    'declare_boundary',
    'get_boundary',
    'send_message',
    'read_messages',
    'request_agent',
  ]);
});

test('every operation states which arguments it cannot proceed without', () => {
  // A missing required argument used to reach SQLite as `undefined`, where the
  // bind was rejected and the caller was told "This is an avise bug" over a
  // field they had simply not sent.
  for (const name of toolNames()) {
    if (name === 'get_mission') continue;
    assert.throws(
      () => requireArgs(name, {}),
      /missing required argument/,
      `${name} accepts an empty call`,
    );
  }
  // `get_mission` genuinely takes nothing, and must not be made to demand it.
  assert.doesNotThrow(() => requireArgs('get_mission', {}));
});
