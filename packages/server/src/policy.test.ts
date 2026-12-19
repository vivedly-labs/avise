import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TOOL_SPECS } from './descriptions.js';
import { toolNames } from './dispatch.js';
import {
  DEFAULT_POLICY,
  allowedPathPatterns,
  loadPolicy,
  parsePolicyToml,
} from './policy.js';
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

test('the thirteen referee operations are reachable by name and advertised to clients', () => {
  // Two lists used to be asserted separately: the operations `dispatch` can
  // reach by name, and the tools `tools/list` advertises. Asserting them
  // against each other instead is what catches the failure that actually
  // happens -- an operation added to one and not the other, which is reachable
  // but undiscoverable, or advertised but not callable.
  const operations = [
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
  ];
  assert.deepEqual(toolNames(), operations);
  assert.deepEqual([...TOOL_SPECS.map((t) => t.name)].sort(), [...operations].sort());

  for (const spec of TOOL_SPECS) {
    assert.ok(spec.description.length > 120, `${spec.name} needs a description an agent can act on`);
    assert.equal(spec.inputSchema.type, 'object');
    assert.equal(spec.inputSchema.additionalProperties, false);
  }

  // The tools that must never write. read_messages is deliberately absent:
  // reading your mail marks it delivered, so it writes.
  assert.deepEqual(
    TOOL_SPECS.filter((t) => t.readOnly).map((t) => t.name),
    ['query_scope', 'check_conflicts', 'get_mission', 'get_boundary'],
  );
});

// ------------------------------------------------------------------- [paths]

test('[paths] is read in order, and only allow or claim are accepted', () => {
  const p = parsePolicyToml(
    `
[paths]
"package-lock.json" = "allow"
"dist/**"           = "allow"
"src/**"            = "claim"
`,
    'policy.toml',
  );
  assert.deepEqual(p.paths, [
    { pattern: 'package-lock.json', rule: 'allow' },
    { pattern: 'dist/**', rule: 'allow' },
    { pattern: 'src/**', rule: 'claim' },
  ]);
  assert.deepEqual(allowedPathPatterns(p), ['package-lock.json', 'dist/**']);
  assert.deepEqual(p.warnings, []);
});

test('a misspelled path rule is a warning, and the path still needs a claim', () => {
  // The unsafe reading of an unreadable rule would be to widen the exemption.
  // A typo must never be able to do that silently.
  const p = parsePolicyToml('[paths]\n"dist/**" = "alow"\n', 'policy.toml');
  assert.deepEqual(p.paths, []);
  assert.deepEqual(allowedPathPatterns(p), []);
  assert.equal(p.warnings.length, 1);
  assert.match(p.warnings[0]!, /still needs a claim/);
});

test('[paths] and [overrides] stay separate, because they answer different questions', () => {
  const p = parsePolicyToml(
    '[overrides]\n"file:src/gen.ts" = "warn"\n\n[paths]\n"vendor/**" = "allow"\n',
    'policy.toml',
  );
  assert.deepEqual(p.overrides, { 'file:src/gen.ts': 'warn' });
  assert.deepEqual(allowedPathPatterns(p), ['vendor/**']);
});

test('[paths] is read from JSON too', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-policy-'));
  try {
    writeFileSync(
      join(dir, 'policy.json'),
      JSON.stringify({ paths: { 'dist/**': 'allow', 'src/**': 'claim' } }),
    );
    assert.deepEqual(allowedPathPatterns(loadPolicy(dir)), ['dist/**']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defaults exempt nothing: a repo with no policy enforces every path', () => {
  assert.deepEqual(allowedPathPatterns(parsePolicyToml('', null)), []);
  assert.deepEqual(DEFAULT_POLICY.paths, []);
});
