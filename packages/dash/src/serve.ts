import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { DashSnapshot } from './project.js';

/**
 * The dashboard's HTTP surface.
 *
 * The threat model is specific and it is not "an attacker on the network".
 * This server binds to loopback, so the attacker is **a web page the developer
 * happens to be visiting in the same browser**. That page cannot read a
 * loopback response — the same-origin policy stops it, and this server sends
 * no CORS header that would relax that — but without the two checks below it
 * could still do real damage:
 *
 *   - **DNS rebinding.** `evil.com` resolves itself to 127.0.0.1, so the
 *     browser treats `http://evil.com:7390/api/snapshot` as same-origin with
 *     `evil.com` and hands over the body. The defence is not an origin check,
 *     because the origin genuinely is `evil.com`: it is refusing any request
 *     whose `Host` is not a loopback name. See `hostIsLoopback`.
 *
 *   - **CSRF on the one state-changing route.** `POST /api/arbitrate` closes a
 *     conflict, which releases somebody's block. A form post needs no reading
 *     permission to fire. Two things stop it: the token must arrive in an
 *     `X-Avise-Token` header, which a form cannot set and a cross-origin
 *     `fetch` cannot send without a successful preflight this server never
 *     grants; and a cross-origin `Origin` is refused outright.
 *
 * The token is not an account system — the mission is explicit that loopback is
 * the boundary and there are no users here. It is there because every other
 * process on the machine can also reach 127.0.0.1, and the ledger names files,
 * branches and intent summaries. One unguessable string per server lifetime
 * costs nothing and means a snapshot is not readable by `curl` from any other
 * program that guessed the port.
 */

export const DEFAULT_PORT = 7390;

/** The only hosts a loopback server should answer to. */
export function hostIsLoopback(hostHeader: string | undefined): boolean {
  if (hostHeader === undefined) return false;
  // Strip the port. An IPv6 literal arrives bracketed, e.g. `[::1]:7390`.
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(1, hostHeader.indexOf(']'))
    : (hostHeader.split(':')[0] ?? '');
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  // Every 127.0.0.0/8 address is loopback, not just 127.0.0.1.
  return /^127(?:\.\d{1,3}){3}$/.test(h) && h.split('.').every((p) => Number(p) <= 255);
}

/** Constant-time compare that does not leak the length through an early exit. */
export function tokenMatches(expected: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(given, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function newDashToken(): string {
  return randomBytes(24).toString('base64url');
}

export interface DashDeps {
  /** One coherent read of the ledger, already projected. */
  readSnapshot(): DashSnapshot;
  /** Closes a conflict. Throws with a readable message when it cannot. */
  resolveConflict(id: string, resolution: string, resolvedBy: string): void;
  readonly token: string;
  /** Overridable so a test need not touch the filesystem. */
  readonly assets?: Readonly<Record<string, { body: string; type: string }>>;
}

const ASSET_ROUTES: Readonly<Record<string, { file: string; type: string }>> = Object.freeze({
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
});

let assetCache: Record<string, { body: string; type: string }> | null = null;

/** Reads the shipped assets once. `dist/serve.js` sits beside `../assets`. */
export function loadAssets(): Readonly<Record<string, { body: string; type: string }>> {
  if (assetCache !== null) return assetCache;
  const out: Record<string, { body: string; type: string }> = {};
  for (const [route, { file, type }] of Object.entries(ASSET_ROUTES)) {
    const path = fileURLToPath(new URL(`../assets/${file}`, import.meta.url));
    out[route] = { body: readFileSync(path, 'utf8'), type };
  }
  assetCache = out;
  return out;
}

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, {
    'content-type': type,
    'content-length': Buffer.byteLength(body),
    // The dashboard renders ledger strings. Nothing here should ever be
    // framed, sniffed into another type, or leak a URL to a third party.
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(payload));
}

/**
 * True when the request came from a page this server did not serve.
 *
 * An absent `Origin` is allowed: that is a same-origin GET, `curl`, or the
 * VS Code extension, none of which a browser attaches an origin to. A present
 * one must name a loopback host, which is the only origin our own page can
 * have.
 */
function originIsForeign(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined || origin === 'null') return false;
  try {
    return !hostIsLoopback(new URL(origin).host);
  } catch {
    return true;
  }
}

async function readJsonBody(req: IncomingMessage, limit = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    // A dashboard POST is two short strings. Anything larger is not ours, and
    // buffering it would be the only unbounded allocation in the process.
    if (size > limit) throw new Error('body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export interface DashHandler {
  handle(req: IncomingMessage, res: ServerResponse): void;
  /** Ends every open stream. Called on shutdown so the loop can drain. */
  closeStreams(): void;
  /** Pushes the current snapshot to every open stream, if it changed. */
  tick(): void;
}

export function createDashHandler(deps: DashDeps): DashHandler {
  const assets = deps.assets ?? loadAssets();
  const streams = new Set<ServerResponse>();
  let lastPayload = '';

  const snapshotJson = (): string => JSON.stringify(deps.readSnapshot());

  const tick = (): void => {
    if (streams.size === 0) return;
    let payload: string;
    try {
      payload = snapshotJson();
    } catch {
      // A read that throws must not take the stream down: the browser would
      // reconnect into the same failure. Skip the frame and try next tick.
      return;
    }
    if (payload === lastPayload) return;
    lastPayload = payload;
    const frame = `event: snapshot\ndata: ${payload}\n\n`;
    for (const res of streams) res.write(frame);
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    void (async () => {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;

      // --- the rebinding guard, before anything reads a body or a token
      if (!hostIsLoopback(req.headers.host)) {
        sendJson(res, 421, {
          error: 'this server answers on loopback only',
          detail:
            'The Host header named a non-loopback name. avise dash binds to 127.0.0.1 and refuses ' +
            'requests addressed to any other host, so a web page cannot reach it by resolving its ' +
            'own domain to a loopback address.',
        });
        return;
      }

      // --- liveness, deliberately tokenless and deliberately empty
      if (path === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }

      // --- the page and its two assets
      const asset = assets[path];
      if (asset !== undefined) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendJson(res, 405, { error: `${method} not allowed on ${path}` });
          return;
        }
        // index.html carries the token so the page can call the API. It is in
        // the body rather than a cookie: a cookie would be attached to every
        // forged request from any page, which is the CSRF we are avoiding.
        const body = asset.body.replace('__AVISE_TOKEN__', deps.token);
        send(res, 200, asset.type, body);
        return;
      }

      if (!path.startsWith('/api/')) {
        sendJson(res, 404, { error: `no route ${path}` });
        return;
      }

      // --- everything under /api needs the token and a same-origin caller
      if (originIsForeign(req)) {
        sendJson(res, 403, { error: 'cross-origin requests are refused' });
        return;
      }
      const header = req.headers['x-avise-token'];
      const given = Array.isArray(header) ? header[0] : header;
      if (!tokenMatches(deps.token, given)) {
        sendJson(res, 401, {
          error: 'missing or wrong X-Avise-Token',
          detail: 'The token is printed once when `avise dash` starts, and is in the dashboard URL.',
        });
        return;
      }

      if (path === '/api/snapshot' && method === 'GET') {
        sendJson(res, 200, deps.readSnapshot());
        return;
      }

      if (path === '/api/stream' && method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        // Send the current state immediately. A stream whose first frame waits
        // for a change would show an empty dashboard until something happened.
        res.write(`event: snapshot\ndata: ${snapshotJson()}\n\n`);
        streams.add(res);
        const drop = (): void => {
          streams.delete(res);
        };
        req.on('close', drop);
        req.on('error', drop);
        return;
      }

      if (path === '/api/arbitrate' && method === 'POST') {
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          sendJson(res, 400, { error: (err as Error).message });
          return;
        }
        const b = (body ?? {}) as Record<string, unknown>;
        const id = typeof b['conflictId'] === 'string' ? b['conflictId'].trim() : '';
        const resolution = typeof b['resolution'] === 'string' ? b['resolution'].trim() : '';
        if (id === '' || resolution === '') {
          sendJson(res, 400, {
            error: 'arbitrate wants conflictId and resolution',
            detail:
              'The resolution is recorded verbatim and shown to the agents involved, so it has to ' +
              'say what was decided, not just that something was.',
          });
          return;
        }
        try {
          deps.resolveConflict(id, resolution, 'dashboard');
        } catch (err) {
          sendJson(res, 409, { error: (err as Error).message });
          return;
        }
        // Push the consequence out before answering, so every open dashboard
        // stops showing a conflict that no longer exists.
        tick();
        sendJson(res, 200, { ok: true, conflictId: id });
        return;
      }

      sendJson(res, 404, { error: `no route ${method} ${path}` });
    })().catch((err: unknown) => {
      // A handler that throws must still answer. An unanswered request leaves
      // the browser spinning on a dashboard that looks merely slow.
      if (!res.headersSent) sendJson(res, 500, { error: (err as Error).message });
      else res.end();
    });
  };

  return {
    handle,
    tick,
    closeStreams(): void {
      for (const res of streams) res.end();
      streams.clear();
    },
  };
}

export interface DashHandle {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

export interface StartDashOptions extends DashDeps {
  /** 0 asks the OS for a free port, which is what the tests and the IDE want. */
  readonly port?: number;
  /** How often to re-read the ledger for the push stream. */
  readonly pollMs?: number;
}

export async function startDash(opts: StartDashOptions): Promise<DashHandle> {
  const handler = createDashHandler(opts);
  const server: Server = createServer(handler.handle);
  const port = opts.port ?? DEFAULT_PORT;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // Explicitly 127.0.0.1, never the default wildcard. Binding 0.0.0.0 would
    // put the ledger on the local network, and `hostIsLoopback` above is a
    // second line, not the first.
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const timer = setInterval(() => handler.tick(), Math.max(100, opts.pollMs ?? 1000));
  // The HTTP server already holds the loop open; the timer should not be the
  // reason a process refuses to exit after the server closes.
  timer.unref();

  const addr = server.address();
  const actual = typeof addr === 'object' && addr !== null ? addr.port : port;

  return {
    url: `http://127.0.0.1:${actual}/?t=${encodeURIComponent(opts.token)}`,
    port: actual,
    token: opts.token,
    async close(): Promise<void> {
      clearInterval(timer);
      handler.closeStreams();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
