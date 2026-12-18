import { RemoteBackend } from '@avise/server';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localContext, parseRelayUrl, relayContext } from './mcp.js';

/**
 * Relay-client mode.
 *
 * The transport itself is exercised in `@avise/server`'s `relay.test.ts`,
 * against a real socket. What is left here is what the CLI adds: that
 * `--relay` is validated before anything starts, that the proxy opens no
 * ledger, and that it still reads the repository's policy.
 */

function repo(): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-mcp-'));
  mkdirSync(join(dir, '.git'), { recursive: true });
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

test('parseRelayUrl accepts an http origin and discards a pasted path', () => {
  assert.deepEqual(parseRelayUrl('http://relay.internal:7391'), {
    url: 'http://relay.internal:7391',
  });
  assert.deepEqual(parseRelayUrl('  https://relay.example.com  '), {
    url: 'https://relay.example.com',
  });
  // The client appends /mcp and /backend/<method>, so a pasted endpoint must
  // not end up doubled.
  assert.deepEqual(parseRelayUrl('http://relay.internal:7391/mcp'), {
    url: 'http://relay.internal:7391',
  });
});

test('parseRelayUrl refuses what is not a reachable relay, with a hint', () => {
  for (const bad of ['', '   ', 'relay.internal:7391', 'ws://relay.internal', 'file:///ledger.db']) {
    const result = parseRelayUrl(bad);
    assert.ok('error' in result, `${JSON.stringify(bad)} should be refused`);
    assert.ok(result.hint.length > 0, 'a refusal always says what to do instead');
  }
  const scheme = parseRelayUrl('ws://relay.internal');
  assert.ok('error' in scheme);
  assert.match(scheme.error, /must be http or https/);
});

test('the proxy opens no ledger, and creates no .avise directory', () => {
  const r = repo();
  try {
    const ctx = relayContext({
      url: 'http://relay.invalid:7391',
      token: 'a'.repeat(64),
      cwd: r.dir,
    });

    assert.ok(ctx.backend instanceof RemoteBackend, 'the backend is the relay client');
    assert.equal((ctx.backend as RemoteBackend).url, 'http://relay.invalid:7391');

    // Nothing local was written. A proxy that quietly created a ledger would
    // give an agent a private record nobody else can see, which is the exact
    // failure team mode exists to remove.
    assert.equal(
      existsSync(join(r.dir, '.avise')),
      false,
      'relay-client mode must not create .avise/',
    );
    assert.equal(existsSync(join(r.dir, '.avise', 'ledger.db')), false);
  } finally {
    r.dispose();
  }
});

test('the proxy still reads the repository policy, which the relay cannot see', () => {
  const r = repo();
  try {
    mkdirSync(join(r.dir, '.avise'), { recursive: true });
    writeFileSync(
      join(r.dir, '.avise', 'policy.toml'),
      'lease_seconds = 900\non_block = "warn"\n',
      'utf8',
    );

    const ctx = relayContext({
      url: 'http://relay.invalid:7391',
      token: 'a'.repeat(64),
      cwd: r.dir,
    });

    // The lease length and on_block posture are a property of the working
    // copy, and the relay has no view of it.
    assert.equal(ctx.policy.leaseSeconds, 900);
    assert.equal(ctx.policy.onBlock, 'warn');
    assert.equal(existsSync(join(r.dir, '.avise', 'ledger.db')), false, 'still no ledger');
  } finally {
    r.dispose();
  }
});

// `avise mcp` with no --relay used to exit 2 with "mcp needs --relay <url>",
// so the first command a reader tries after the help text failed, and the
// single-machine case looked like it required a relay server. It does not.
test('mcp with no relay serves the local ledger rather than refusing', async () => {
  const r = repo();
  let ctx;
  try {
    ctx = localContext({ cwd: r.dir });

    assert.ok(
      !(ctx.backend instanceof RemoteBackend),
      'with no relay the backend is local, not a proxy',
    );
    // The ledger is this repository's, so two agents launched here see each
    // other -- which is the whole point of the local mode.
    assert.equal(existsSync(join(r.dir, '.avise')), true);
    assert.match(ctx.paths.dbPath, /ledger.db$/);
  } finally {
    // Close before dispose: an open SQLite handle makes the temp directory
    // undeletable on Windows, which fails the test for a reason unrelated to
    // what it asserts.
    if (ctx !== undefined) await ctx.backend.close();
    r.dispose();
  }
});
