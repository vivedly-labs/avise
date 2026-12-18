import assert from 'node:assert/strict';
import test from 'node:test';
import { doctor } from './commands.js';
import { checkRelay, type RelayDiagnosis } from './relay-doctor.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * `avise doctor` against a relay.
 *
 * The probes are driven with an injected `fetch` and an injected clock, so
 * each fault is exercised exactly rather than approximately — a skew test that
 * depends on real wall-clock timing is a flake, and a "relay is down" test
 * that depends on a port being free is worse.
 */

const TOKEN = 'a'.repeat(64);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function connectionError(code: string): Error {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(code), { code }),
  });
}

/**
 * A relay that answers /health and /backend/now.
 *
 * `relayNow` is what the relay claims the time is; `localNow` is this host's
 * clock. The gap between them is the skew the checks must report.
 */
function fakeRelay(opts: {
  relayNow?: number;
  localNow?: number;
  healthStatus?: number;
  healthBody?: unknown;
  nowStatus?: number;
  nowBody?: unknown;
  throwOn?: (path: string) => Error | null;
}): { fetch: typeof globalThis.fetch; clock: () => number; paths: string[] } {
  const paths: string[] = [];
  const localNow = opts.localNow ?? 1_700_000_000_000;
  const f: typeof globalThis.fetch = async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const thrown = opts.throwOn?.(path);
    if (thrown) throw thrown;
    if (path === '/health') {
      return jsonResponse(
        opts.healthStatus ?? 200,
        opts.healthBody ?? { ok: true, version: '0.1.0', ledger: '/srv/ledger.db' },
      );
    }
    return jsonResponse(
      opts.nowStatus ?? 200,
      opts.nowBody ?? { result: opts.relayNow ?? localNow },
    );
  };
  return { fetch: f, clock: () => localNow, paths };
}

function find(checks: RelayDiagnosis[], re: RegExp): RelayDiagnosis | undefined {
  return checks.find((c) => re.test(c.what));
}

// ---------------------------------------------------------------- reachable

test('a healthy relay with an aligned clock passes every check', async () => {
  const relay = fakeRelay({});
  const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

  assert.equal(
    checks.every((c) => c.level === 'ok'),
    true,
    JSON.stringify(checks, null, 2),
  );
  assert.ok(find(checks, /relay reachable at http:\/\/relay\.test:7391 \(avise 0\.1\.0\)/));
  assert.ok(find(checks, /token accepted/));
  assert.ok(find(checks, /clock skew \+0\.0s/));
  assert.deepEqual(relay.paths, ['/health', '/backend/now']);
});

test('a trailing slash on the URL does not produce a doubled path', async () => {
  const relay = fakeRelay({});
  await checkRelay({ url: 'http://relay.test:7391/', token: TOKEN, ...relay });
  assert.deepEqual(relay.paths, ['/health', '/backend/now']);
});

// -------------------------------------------------------------- unreachable

test('each connection failure gets a fix naming what to check', async () => {
  const cases: Array<[string, RegExp]> = [
    ['ECONNREFUSED', /Nothing is listening|avise-server --http/],
    ['ENOTFOUND', /does not resolve/],
    ['ETIMEDOUT', /firewall|--host 127\.0\.0\.1/],
    ['EHOSTUNREACH', /No route/],
  ];

  for (const [code, fixPattern] of cases) {
    const relay = fakeRelay({ throwOn: () => connectionError(code) });
    const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

    const unreachable = find(checks, /unreachable/);
    assert.ok(unreachable, `${code} should report unreachable`);
    assert.equal(unreachable.level, 'error');
    assert.match(unreachable.what, new RegExp(code));
    assert.match(unreachable.fix ?? '', fixPattern);

    // The later checks are reported as not run, never as passing. A doctor
    // that is quiet about what it could not test cannot be trusted quiet.
    const skipped = find(checks, /could not be run/);
    assert.ok(skipped, `${code} must say the remaining checks did not run`);
    assert.equal(skipped.level, 'error');
    assert.equal(
      checks.some((c) => c.level === 'ok'),
      false,
      'nothing passes when the relay is unreachable',
    );
  }
});

test('something listening that is not an avise relay is distinguished from nothing', async () => {
  // A proxy, the wrong port, or another service entirely: the symptom from the
  // agent's side is identical to "relay down" and the fix is not.
  const relay = fakeRelay({ healthStatus: 404, healthBody: { error: 'not found' } });
  const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

  const wrong = find(checks, /not an avise relay/);
  assert.ok(wrong);
  assert.equal(wrong.level, 'error');
  assert.match(wrong.what, /HTTP 404/);
  assert.match(wrong.fix ?? '', /Check --relay/);
  assert.doesNotMatch(wrong.what, /unreachable/, 'it is reachable; that is the point');
});

// ---------------------------------------------------------------------- auth

test('a rotated token is named as rotation, not reported as a generic 403', async () => {
  const relay = fakeRelay({
    nowStatus: 403,
    nowBody: { error: 'credential rejected: unknown token' },
  });
  const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

  // Reachability still passed, so the operator is not sent chasing the network.
  assert.ok(find(checks, /relay reachable/));
  const auth = find(checks, /rejected this token/);
  assert.ok(auth);
  assert.equal(auth.level, 'error');
  assert.match(auth.what, /unknown token/, 'the relay’s own words');
  assert.match(auth.fix ?? '', /rotation/);
  assert.match(auth.fix ?? '', /--join-token/);
  assert.match(auth.fix ?? '', /cannot be recovered/);
});

test('no credential at all is separated from a bad one', async () => {
  const relay = fakeRelay({ nowStatus: 401, nowBody: { error: 'no credential presented' } });
  const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });
  const auth = find(checks, /saw no token/);
  assert.ok(auth);
  assert.equal(auth.level, 'error');
  assert.match(auth.fix ?? '', /--token/);
});

// ---------------------------------------------------------------- clock skew

test('skew is reported in seconds, signed, with the direction spelled out', async () => {
  const local = 1_700_000_000_000;

  // The relay is 45 seconds ahead.
  const ahead = fakeRelay({ localNow: local, relayNow: local + 45_000 });
  const aheadChecks = await checkRelay({ url: 'http://relay.test', token: TOKEN, ...ahead });
  const aheadSkew = find(aheadChecks, /clock skew/)!;
  assert.equal(aheadSkew.level, 'warn');
  assert.match(aheadSkew.what, /\+45\.0s/);
  assert.match(aheadSkew.what, /the relay is ahead of this host/);

  // And 45 seconds behind, which must not read the same.
  const behind = fakeRelay({ localNow: local, relayNow: local - 45_000 });
  const behindChecks = await checkRelay({ url: 'http://relay.test', token: TOKEN, ...behind });
  const behindSkew = find(behindChecks, /clock skew/)!;
  assert.equal(behindSkew.level, 'warn');
  assert.match(behindSkew.what, /-45\.0s/);
  assert.match(behindSkew.what, /this host is ahead of the relay/);
});

test('a small skew passes, and the round trip it was measured over is stated', async () => {
  const local = 1_700_000_000_000;
  const relay = fakeRelay({ localNow: local, relayNow: local + 1_000 });
  const checks = await checkRelay({ url: 'http://relay.test', token: TOKEN, ...relay });
  const skew = find(checks, /clock skew/)!;
  assert.equal(skew.level, 'ok');
  assert.match(skew.what, /\+1\.0s/);
  assert.match(skew.what, /round trip/, 'the accuracy bound is stated, not implied');
});

test('a skew warning always says verdicts are unaffected', async () => {
  // The obvious reading of a clock warning in a tool that decides who may
  // write is "my verdicts may be wrong". That would be false, and frightening
  // someone into reconfiguring a correct setup is a real cost.
  const local = 1_700_000_000_000;
  for (const offset of [10_000, 600_000]) {
    const relay = fakeRelay({ localNow: local, relayNow: local + offset });
    const checks = await checkRelay({ url: 'http://relay.test', token: TOKEN, ...relay });
    const skew = find(checks, /clock skew/)!;
    assert.equal(skew.level, 'warn');
    assert.match(skew.fix ?? '', /Verdicts are unaffected/);
    assert.match(skew.fix ?? '', /relay stamps every lease/);
  }
});

test('skew large enough to mean something else is wrong says so', async () => {
  const local = 1_700_000_000_000;
  const relay = fakeRelay({ localNow: local, relayNow: local + 3 * 60 * 60 * 1000 });
  const checks = await checkRelay({ url: 'http://relay.test', token: TOKEN, ...relay });
  const skew = find(checks, /clock skew/)!;
  assert.equal(skew.level, 'warn');
  assert.match(skew.fix ?? '', /NTP/);
  assert.match(skew.fix ?? '', /something else is wrong/);
});

// --------------------------------------------------------- doctor, with them

function repo(): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-doctor-relay-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test('doctor in relay mode reports the relay instead of a missing ledger', async () => {
  const r = repo();
  try {
    const relay = fakeRelay({});
    const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

    const out = doctor(null, null, {
      cwd: r.dir,
      home: join(r.dir, 'no-home'),
      relay: { url: 'http://relay.test:7391', checks },
    });

    // The absence of a local ledger is correct here, not an error.
    assert.match(out.text, /no local ledger: coordinating through the relay at http:\/\/relay\.test:7391/);
    assert.doesNotMatch(out.text, /could not be opened/);
    assert.doesNotMatch(out.text, /avise init. to create it/);

    assert.match(out.text, /ok {4}relay reachable/);
    assert.match(out.text, /ok {4}token accepted/);
    assert.match(out.text, /clock skew/);
    assert.equal(out.code, 0);
  } finally {
    r.dispose();
  }
});

test('doctor exits non-zero when the relay cannot be reached, and prints the fix', async () => {
  const r = repo();
  try {
    const relay = fakeRelay({ throwOn: () => connectionError('ECONNREFUSED') });
    const checks = await checkRelay({ url: 'http://relay.test:7391', token: TOKEN, ...relay });

    const out = doctor(null, null, {
      cwd: r.dir,
      home: join(r.dir, 'no-home'),
      relay: { url: 'http://relay.test:7391', checks },
    });

    assert.equal(out.code, 1, 'an unreachable relay is an error, not a warning');
    assert.match(out.text, /ERROR relay at http:\/\/relay\.test:7391 is unreachable/);
    assert.match(out.text, /fix: /, 'every failure carries its fix');
  } finally {
    r.dispose();
  }
});
