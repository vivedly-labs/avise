import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test } from 'node:test';
import type { DashSnapshot } from './project.js';
import { hostIsLoopback, newDashToken, startDash, tokenMatches } from './serve.js';

/**
 * Sends a hand-written request so the `Host` header can be chosen.
 *
 * `fetch` cannot do this: undici treats `Host` as a forbidden header name and
 * drops an override silently, so a rebinding test written with `fetch` passes
 * against a server with no guard at all. That near-miss is the reason this
 * helper exists rather than a one-line `headers: { host }`.
 */
async function rawRequest(
  port: number,
  path: string,
  headers: Readonly<Record<string, string>>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      const lines = [`GET ${path} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      lines.push('connection: close', '', '');
      socket.write(lines.join('\r\n'));
    });
    let raw = '';
    socket.setEncoding('utf8');
    socket.on('data', (c) => {
      raw += c;
    });
    socket.on('error', reject);
    socket.on('end', () => {
      const status = Number(raw.split(' ')[1] ?? 0);
      const split = raw.indexOf('\r\n\r\n');
      resolve({ status, body: split === -1 ? '' : raw.slice(split + 4) });
    });
  });
}

const TOKEN = 'test-token-aaaaaaaaaaaaaaaaaaaaaa';

function snapshot(patch: Partial<DashSnapshot> = {}): DashSnapshot {
  return {
    now: 1_700_000_000_000,
    repoRoot: '/repo',
    health: 'clear',
    mission: null,
    agents: [],
    claims: [],
    conflicts: [],
    intents: [],
    decisions: [],
    events: [],
    counts: { agents: 0, live: 0, claims: 0, conflicts: 0, blocks: 0, expiring: 0 },
    ...patch,
  };
}

const ASSETS = Object.freeze({
  '/': { body: '<!DOCTYPE html><p>token=__AVISE_TOKEN__</p>', type: 'text/html; charset=utf-8' },
  '/app.js': { body: 'export const x = 1;', type: 'text/javascript; charset=utf-8' },
});

interface Harness {
  readonly url: string;
  readonly port: number;
  readonly resolved: Array<[string, string, string]>;
  get(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

async function harness(
  opts: { snapshot?: DashSnapshot; throwOnResolve?: string } = {},
): Promise<Harness> {
  const resolved: Array<[string, string, string]> = [];
  const handle = await startDash({
    port: 0,
    pollMs: 100,
    token: TOKEN,
    assets: ASSETS,
    readSnapshot: () => opts.snapshot ?? snapshot(),
    resolveConflict: (id, resolution, by) => {
      if (opts.throwOnResolve !== undefined) throw new Error(opts.throwOnResolve);
      resolved.push([id, resolution, by]);
    },
  });
  const base = `http://127.0.0.1:${handle.port}`;
  return {
    url: base,
    port: handle.port,
    resolved,
    get: (path, init = {}) =>
      fetch(`${base}${path}`, {
        ...init,
        headers: { 'x-avise-token': TOKEN, ...(init.headers ?? {}) },
      }),
    close: () => handle.close(),
  };
}

// --------------------------------------------------------------------- units

test('hostIsLoopback accepts every loopback spelling and nothing else', () => {
  for (const ok of [
    'localhost',
    'localhost:7390',
    '127.0.0.1',
    '127.0.0.1:7390',
    // The whole 127/8 block is loopback, not only .0.1.
    '127.1.2.3:80',
    '[::1]:7390',
    'LOCALHOST:7390',
  ]) {
    assert.equal(hostIsLoopback(ok), true, `expected loopback: ${ok}`);
  }
  for (const bad of [
    undefined,
    '',
    'evil.com',
    'evil.com:7390',
    // The DNS-rebinding case: a hostname that resolves to 127.0.0.1 is still
    // not a loopback *name*, and that is the only thing we can check here.
    'avise.evil.com',
    '0.0.0.0',
    '10.0.0.1',
    '192.168.1.5:7390',
    '[::ffff:127.0.0.1]:80',
    '127.0.0.999',
  ]) {
    assert.equal(hostIsLoopback(bad), false, `expected refusal: ${String(bad)}`);
  }
});

test('tokenMatches is total on length mismatch and rejects undefined', () => {
  assert.equal(tokenMatches('abc', 'abc'), true);
  assert.equal(tokenMatches('abc', 'abd'), false);
  // timingSafeEqual throws on unequal lengths; the guard has to come first.
  assert.doesNotThrow(() => tokenMatches('abc', 'abcdef'));
  assert.equal(tokenMatches('abc', 'abcdef'), false);
  assert.equal(tokenMatches('abc', undefined), false);
  assert.equal(tokenMatches('abc', ''), false);
});

test('newDashToken is long and URL-safe', () => {
  const t = newDashToken();
  assert.ok(t.length >= 32, `token too short: ${t.length}`);
  assert.match(t, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(newDashToken(), newDashToken());
});

// ------------------------------------------------------------------ the server

test('the page is served with the token substituted into the body', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes(`token=${TOKEN}`));
  assert.ok(!body.includes('__AVISE_TOKEN__'));
  // The page itself needs no token: it is the thing that carries it.
  const anon = await fetch(`${h.url}/`);
  assert.equal(anon.status, 200);
});

test('every response carries the hardening headers', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  // No CORS header anywhere: a foreign page must not be able to read a body.
  assert.equal(res.headers.get('access-control-allow-origin'), null);
});

test('a non-loopback Host is refused, which is the DNS-rebinding defence', async (t) => {
  const h = await harness({ snapshot: snapshot({ repoRoot: '/secret/path' }) });
  t.after(() => h.close());
  // The request really does arrive on the loopback socket; only the Host
  // header claims otherwise, exactly as it would after `evil.com` rebound
  // itself to 127.0.0.1.
  const res = await rawRequest(h.port, '/api/snapshot', {
    host: 'evil.com',
    'x-avise-token': TOKEN,
  });
  assert.equal(res.status, 421);
  assert.match(res.body, /loopback only/);
  // And the refusal must not have leaked the thing being protected.
  assert.ok(!res.body.includes('secret'));
});

test('the rebinding guard runs before the token check, and before the page', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  // A correct token must not buy a foreign Host anything.
  assert.equal(
    (await rawRequest(h.port, '/api/snapshot', { host: 'evil.com', 'x-avise-token': TOKEN })).status,
    421,
  );
  // Nor may the page itself be served to one: the page carries the token in
  // its body, so handing it to a rebound origin would hand over the token.
  const page = await rawRequest(h.port, '/', { host: 'evil.com' });
  assert.equal(page.status, 421);
  assert.ok(!page.body.includes(TOKEN));
  // The same request with a loopback Host is fine, which proves the raw
  // helper itself is not what produced the 421.
  assert.equal((await rawRequest(h.port, '/', { host: '127.0.0.1' })).status, 200);
});

test('a request with no Host at all is refused', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  // HTTP/1.1 requires Host, but nothing stops a client omitting it, and
  // `hostIsLoopback(undefined)` must not be the one case that falls through.
  const res = await rawRequest(h.port, '/api/snapshot', { 'x-avise-token': TOKEN });
  assert.equal(res.status, 400, 'node rejects a HTTP/1.1 request with no Host');
});

test('/api without a token is 401, and with a wrong one too', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  assert.equal((await fetch(`${h.url}/api/snapshot`)).status, 401);
  const wrong = await fetch(`${h.url}/api/snapshot`, {
    headers: { 'x-avise-token': 'x'.repeat(TOKEN.length) },
  });
  assert.equal(wrong.status, 401);
});

test('a cross-origin caller is refused even with the right token', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/api/snapshot', { headers: { origin: 'https://evil.com' } });
  assert.equal(res.status, 403);
  // A loopback origin is our own page and is allowed through.
  const ours = await h.get('/api/snapshot', { headers: { origin: `http://127.0.0.1:1234` } });
  assert.equal(ours.status, 200);
});

test('a malformed Origin is treated as foreign, not as absent', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/api/snapshot', { headers: { origin: 'not a url' } });
  assert.equal(res.status, 403);
});

test('the snapshot round-trips as JSON', async (t) => {
  const h = await harness({
    snapshot: snapshot({ health: 'blocked', counts: { agents: 2, live: 2, claims: 3, conflicts: 1, blocks: 1, expiring: 0 } }),
  });
  t.after(() => h.close());
  const res = await h.get('/api/snapshot');
  assert.equal(res.status, 200);
  const body = (await res.json()) as DashSnapshot;
  assert.equal(body.health, 'blocked');
  assert.equal(body.counts.blocks, 1);
});

test('/healthz needs no token and discloses nothing', async (t) => {
  const h = await harness({ snapshot: snapshot({ repoRoot: '/secret/path' }) });
  t.after(() => h.close());
  const res = await fetch(`${h.url}/healthz`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { ok: true });
  assert.ok(!text.includes('secret'));
});

test('arbitrate records the resolution verbatim and attributes it', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/api/arbitrate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'cf1', resolution: '  agent_b takes the file  ' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(h.resolved, [['cf1', 'agent_b takes the file', 'dashboard']]);
});

test('arbitrate refuses an empty resolution', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  for (const body of [
    {},
    { conflictId: 'cf1' },
    { conflictId: 'cf1', resolution: '   ' },
    { resolution: 'something' },
    { conflictId: 5, resolution: 7 },
  ]) {
    const res = await h.get('/api/arbitrate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
  }
  assert.deepEqual(h.resolved, []);
});

test('a ledger refusal surfaces as 409 with its own message', async (t) => {
  const h = await harness({ throwOnResolve: 'conflict cf9 is already resolved' });
  t.after(() => h.close());
  const res = await h.get('/api/arbitrate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conflictId: 'cf9', resolution: 'done' }),
  });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /already resolved/);
});

test('an oversized body is refused rather than buffered', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  const res = await h.get('/api/arbitrate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Just over the 64 KiB limit. Sending megabytes would prove the same
    // thing and spend seconds being reset mid-upload.
    body: JSON.stringify({ conflictId: 'c', resolution: 'x'.repeat(70_000) }),
  });
  assert.equal(res.status, 400);
  assert.deepEqual(h.resolved, []);
});

test('unknown routes and wrong methods answer rather than hang', async (t) => {
  const h = await harness();
  t.after(() => h.close());
  assert.equal((await h.get('/nope')).status, 404);
  assert.equal((await h.get('/api/nope')).status, 404);
  assert.equal((await h.get('/api/snapshot', { method: 'POST' })).status, 404);
  assert.equal((await h.get('/', { method: 'DELETE' })).status, 405);
});

test('the stream sends the current state immediately, then only on change', async (t) => {
  let health: DashSnapshot['health'] = 'clear';
  const handle = await startDash({
    port: 0,
    pollMs: 100,
    token: TOKEN,
    assets: ASSETS,
    readSnapshot: () => snapshot({ health }),
    resolveConflict: () => {},
  });
  t.after(() => handle.close());

  const res = await fetch(`http://127.0.0.1:${handle.port}/api/stream`, {
    headers: { 'x-avise-token': TOKEN },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);

  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const frames: DashSnapshot[] = [];

  async function readFrames(upTo: number, budgetMs: number): Promise<void> {
    const deadline = Date.now() + budgetMs;
    let buf = '';
    while (frames.length < upTo && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        for (const line of frame.split('\n')) {
          if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6)) as DashSnapshot);
        }
      }
    }
  }

  // The first frame must not wait for a change: a dashboard that opened empty
  // and stayed empty until something happened would read as a broken ledger.
  await readFrames(1, 3_000);
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.health, 'clear');

  health = 'blocked';
  await readFrames(2, 3_000);
  assert.equal(frames.length, 2);
  assert.equal(frames[1]?.health, 'blocked');

  await reader.cancel();
});

test('closing the handle ends open streams, so the process can exit', async (t) => {
  const handle = await startDash({
    port: 0,
    pollMs: 100,
    token: TOKEN,
    assets: ASSETS,
    readSnapshot: () => snapshot(),
    resolveConflict: () => {},
  });
  const res = await fetch(`http://127.0.0.1:${handle.port}/api/stream`, {
    headers: { 'x-avise-token': TOKEN },
  });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  await reader.read(); // the initial frame
  await handle.close();
  // `close()` returning at all is the assertion: node's http server does not
  // call back until every connection is gone, so a leaked SSE response would
  // hang this test instead of failing it.
  const after = await reader.read().catch(() => ({ done: true, value: undefined }));
  assert.equal(after.done, true);
  t.diagnostic('server closed with a stream open');
});

test('a readSnapshot that throws does not take down the stream', async (t) => {
  let fail = false;
  let health: DashSnapshot['health'] = 'clear';
  const handle = await startDash({
    port: 0,
    pollMs: 100,
    token: TOKEN,
    assets: ASSETS,
    readSnapshot: () => {
      if (fail) throw new Error('ledger is locked');
      return snapshot({ health });
    },
    resolveConflict: () => {},
  });
  t.after(() => handle.close());

  const res = await fetch(`http://127.0.0.1:${handle.port}/api/stream`, {
    headers: { 'x-avise-token': TOKEN },
  });
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  await reader.read();

  // A transient read failure must be skipped, not fatal: the browser would
  // reconnect straight back into the same failure.
  fail = true;
  await new Promise((r) => setTimeout(r, 300));
  fail = false;
  health = 'warn';

  const deadline = Date.now() + 3_000;
  let seen = '';
  while (!seen.includes('"warn"') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += decoder.decode(value, { stream: true });
  }
  assert.match(seen, /"warn"/);
  await reader.cancel();
});
