/**
 * `avise doctor` for a relay.
 *
 * Without this, `doctor` answers for the wrong thing in relay-client mode: it
 * inspects a local ledger that does not exist and is not supposed to, while
 * everything that can actually be wrong is invisible to it. Three faults
 * produce the same symptom from the agent's side — tools refusing — and need
 * different fixes.
 *
 * Every check reports pass, warn or fail with the fix, which is the format the
 * rest of `doctor` already uses. A check that could not be run is reported as
 * exactly that, never as a pass: `doctor` is only worth anything if it can be
 * trusted when it is quiet.
 */

import { withoutTrailingSlashes } from '@avise/server';

export interface RelayDiagnosis {
  level: 'ok' | 'warn' | 'error';
  what: string;
  fix?: string;
}

export interface RelayProbeOptions {
  url: string;
  token: string;
  /** How long any one probe may take. Default 5s: this is a diagnostic. */
  timeoutMs?: number;
  /** Injected in tests. */
  fetch?: typeof globalThis.fetch;
  /** Injected in tests, so skew assertions are not a race. */
  clock?: () => number;
}

/**
 * Skew above this is reported.
 *
 * Deliberately small. It is not a correctness threshold — the relay stamps
 * every lease, so no amount of skew moves a verdict — it is the point at which
 * `claimed 12m ago` starts meaning different things in different terminals and
 * a cross-host event log stops being readable in order.
 */
const SKEW_WARN_SECONDS = 2;

/** Skew this large is usually a symptom of something else wrong with the host. */
const SKEW_LOUD_SECONDS = 120;

interface Probe {
  status: number;
  body: unknown;
  /** Round-trip time, for the skew interval. */
  startedAt: number;
  endedAt: number;
}

/** One relay call, with connection failures returned rather than thrown. */
async function probe(
  opts: Required<Pick<RelayProbeOptions, 'url' | 'token'>> & {
    path: string;
    method: 'GET' | 'POST';
    timeoutMs: number;
    fetch: typeof globalThis.fetch;
    clock: () => number;
    authenticated: boolean;
  },
): Promise<Probe | { unreachable: string }> {
  const startedAt = opts.clock();
  try {
    const response = await opts.fetch(`${opts.url}${opts.path}`, {
      method: opts.method,
      ...(opts.method === 'POST'
        ? { body: JSON.stringify({ args: [] }), headers: headers(opts) }
        : { headers: headers(opts) }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    const endedAt = opts.clock();
    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { status: response.status, body, startedAt, endedAt };
  } catch (err) {
    return { unreachable: detailOf(err) };
  }
}

function headers(opts: {
  token: string;
  authenticated: boolean;
  method: string;
}): Record<string, string> {
  const h: Record<string, string> = {};
  if (opts.method === 'POST') h['content-type'] = 'application/json';
  if (opts.authenticated) h['authorization'] = `Bearer ${opts.token}`;
  return h;
}

/** A system error code where there is one, so the fix can be specific. */
function detailOf(err: unknown): string {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const name = (current as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return 'ETIMEDOUT';
    current = (current as { cause?: unknown }).cause;
  }
  return err instanceof Error ? err.message : String(err);
}

function errorOf(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  return typeof error === 'string' && error !== '' ? error : null;
}

/**
 * Probes a relay and returns one diagnosis per check.
 *
 * The checks run in order and stop short when a later one cannot mean
 * anything: there is no point reporting on a token against a host that is not
 * answering, and a guess would be worse than the gap.
 */
export async function checkRelay(opts: RelayProbeOptions): Promise<RelayDiagnosis[]> {
  // One definition, shared with RemoteBackend. The regex form was quadratic
  // on a run of slashes, which CodeQL reports as polynomial ReDoS.
  const url = withoutTrailingSlashes(opts.url);
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const doFetch = opts.fetch ?? globalThis.fetch;
  const clock = opts.clock ?? ((): number => Date.now());
  const found: RelayDiagnosis[] = [];

  // --- 1. reachability
  //
  // /health is unauthenticated and reads no ledger, so it separates "nothing
  // is listening" from "something is listening and it is not an avise relay"
  // — two faults with the same symptom and completely different fixes.
  const health = await probe({
    url,
    token: opts.token,
    path: '/health',
    method: 'GET',
    timeoutMs,
    fetch: doFetch,
    clock,
    authenticated: false,
  });

  if ('unreachable' in health) {
    found.push({
      level: 'error',
      what: `relay at ${url} is unreachable (${health.unreachable})`,
      fix: unreachableFix(health.unreachable, url),
    });
    found.push({
      level: 'error',
      what: 'the remaining relay checks could not be run',
      fix: 'Fix reachability first; a token and a clock cannot be checked against a host that is not answering.',
    });
    return found;
  }

  const healthBody = health.body as { ok?: unknown; version?: unknown } | null;
  if (health.status !== 200 || healthBody?.ok !== true) {
    found.push({
      level: 'error',
      what: `something is listening at ${url} but it is not an avise relay (HTTP ${health.status} from /health)`,
      fix: `Check --relay. An avise relay answers GET ${url}/health with {"ok":true}. A proxy, a different service, or the wrong port will all look like this.`,
    });
    return found;
  }

  const version = typeof healthBody.version === 'string' ? healthBody.version : 'unknown';
  found.push({ level: 'ok', what: `relay reachable at ${url} (avise ${version})` });

  // --- 2. auth, and 3. clock skew
  //
  // One call answers both: POST /backend/now takes either credential, and its
  // status says whether this token is real while its result gives the relay's
  // clock.
  const now = await probe({
    url,
    token: opts.token,
    path: '/backend/now',
    method: 'POST',
    timeoutMs,
    fetch: doFetch,
    clock,
    authenticated: true,
  });

  if ('unreachable' in now) {
    found.push({
      level: 'error',
      what: `the relay answered /health but not /backend/now (${now.unreachable})`,
      fix: 'A proxy in front of the relay may be routing /health only. Check that POST /backend/* reaches it.',
    });
    return found;
  }

  if (now.status === 401) {
    found.push({
      level: 'error',
      what: 'no credential was accepted: the relay saw no token',
      fix: 'Pass --token <tok>. The relay prints a join token on startup.',
    });
    return found;
  }

  if (now.status === 403) {
    found.push({
      level: 'error',
      what: `the relay rejected this token: ${errorOf(now.body) ?? 'forbidden'}`,
      fix:
        'The commonest cause is rotation: a relay restarted without --join-token replaces the ' +
        'stored hash, by design, so yesterday’s token is refused. Take the token from the ' +
        'relay’s current startup output. Only hashes are stored, so the old value cannot be recovered.',
    });
    return found;
  }

  if (now.status !== 200 || typeof (now.body as { result?: unknown })?.result !== 'number') {
    found.push({
      level: 'error',
      what: `the relay answered /backend/now with HTTP ${now.status} and no clock`,
      fix: `Check that ${url} is an avise relay of a compatible version.`,
    });
    return found;
  }

  found.push({ level: 'ok', what: 'token accepted by the relay' });
  found.push(...skewDiagnosis(now as Probe));

  return found;
}

/**
 * Skew between this host and the relay, in seconds.
 *
 * Measured against the midpoint of the round trip, so the latency of the probe
 * itself is not reported as skew. The round trip bounds the accuracy, so it is
 * stated: a reader who sees "+0.4s" should know whether that is a measurement
 * or a finding.
 */
function skewDiagnosis(now: Probe): RelayDiagnosis[] {
  const relayNow = (now.body as { result: number }).result;
  const roundTripMs = now.endedAt - now.startedAt;
  const localMidpoint = now.startedAt + roundTripMs / 2;
  const skewSeconds = (relayNow - localMidpoint) / 1000;

  const magnitude = Math.abs(skewSeconds);
  const signed = `${skewSeconds >= 0 ? '+' : '-'}${magnitude.toFixed(1)}s`;
  const direction = skewSeconds >= 0 ? 'the relay is ahead of this host' : 'this host is ahead of the relay';
  const measured = `measured over a ${roundTripMs}ms round trip`;

  if (magnitude <= SKEW_WARN_SECONDS) {
    return [{ level: 'ok', what: `clock skew ${signed} against the relay (${measured})` }];
  }

  // Said every time, because the obvious reading of a clock warning in a tool
  // that decides who may write is "my verdicts may be wrong", and that would
  // be false. The relay stamps every lease and the tools time every verdict by
  // the relay's clock; skew here is a legibility fault, not a correctness one.
  const harmless =
    'Verdicts are unaffected: the relay stamps every lease and every verdict is timed by the ' +
    'relay’s clock, so no amount of skew changes who may write.';

  if (magnitude >= SKEW_LOUD_SECONDS) {
    return [
      {
        level: 'warn',
        what: `clock skew ${signed} against the relay — ${direction} by over ${Math.round(magnitude)}s (${measured})`,
        fix:
          `${harmless} But skew this large usually means something else is wrong with one of the ` +
          'two hosts. Check that NTP is running and healthy on both, and that neither is suspended ' +
          'or running under a paused VM.',
      },
    ];
  }

  return [
    {
      level: 'warn',
      what: `clock skew ${signed} against the relay — ${direction} (${measured})`,
      fix:
        `${harmless} It does make a cross-host event log hard to read in order, and "claimed 12m ` +
        'ago" mean different things in different terminals. Enable NTP on both hosts.',
    },
  ];
}

function unreachableFix(code: string, url: string): string {
  switch (code) {
    case 'ECONNREFUSED':
      return `Nothing is listening there. Start the relay on that host: \`avise-server --http --port <port>\`, and check the port in ${url}.`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `The hostname in ${url} does not resolve from here. Check spelling and DNS, or use the host's address.`;
    case 'ETIMEDOUT':
      return `The address resolves but nothing answered before the timeout. A firewall dropping the connection looks exactly like this. Check that the relay binds an address reachable from here — \`--host 127.0.0.1\` is reachable only from its own machine.`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `No route to that host from here. Check the network, VPN, or container networking between the two.`;
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
      return `TLS to ${url} could not be verified. avise speaks plain HTTP; if a TLS proxy sits in front of the relay, its certificate has to be trusted by this host.`;
    default:
      return `Check that the relay is running and that ${url} is reachable from this host.`;
  }
}
