import { createContext, serveStdio, type AviseContext } from '@avise/server';

/**
 * Relay-client mode: a stdio MCP server that proxies to a relay.
 *
 * Several MCP clients can only launch a local command and talk to it over a
 * pipe. For those agents "team mode is HTTP" would mean "no team mode", so
 * this gives them the same relay through the transport they do speak.
 *
 * It is a proxy, and the constraints are what keep it one:
 *
 *   - **No ledger.** Nothing is opened, created or written locally. The
 *     `RemoteBackend` behind it holds no state, and `createContext` skips
 *     creating `.avise/` entirely when a relay is given.
 *   - **No cache.** Every tool call is round trips to the relay. Each one sits
 *     beside an LLM call that takes seconds, so the latency is free; a cache
 *     would buy speed with correctness, and a cached "nobody holds this" is a
 *     licence to write over somebody.
 *   - **No clock of its own.** The verdict is timed by the relay, which is
 *     what stamped the leases. A skewed laptop cannot talk itself into a write.
 *   - **One retry on a connection error, and no more.** No backoff ladder: a
 *     referee that retries for thirty seconds has already failed the agent
 *     waiting on it.
 *   - **Unreachable relay fails closed.** The agent gets a refusal naming the
 *     relay, never a `clear` verdict. A write must not be approved by a
 *     referee that could not be consulted.
 *
 * Policy is still read from the local `.avise/policy.toml`, because the lease
 * length and `on_block` posture a repository agrees on are a property of the
 * working copy and the relay has no view of it.
 */

export interface McpRelayOptions {
  url: string;
  token: string;
  /** Passed through so policy is read from the right repository. */
  cwd?: string;
}

/** Validates `--relay`, returning the normalized origin or an error message. */
export function parseRelayUrl(raw: string): { url: string } | { error: string; hint: string } {
  const text = (raw ?? '').trim();
  if (text === '') {
    return {
      error: '--relay needs a URL',
      hint: 'avise mcp --relay http://relay.internal:7391 --token <tok>',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return {
      error: `--relay "${text}" is not a URL`,
      hint: 'Give the scheme and host, e.g. http://relay.internal:7391',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      error: `--relay "${text}" must be http or https, not ${parsed.protocol.replace(':', '')}`,
      hint: 'The relay speaks HTTP. Point this at an `avise-server --http` instance.',
    };
  }
  // The MCP endpoint and the relay RPC paths are appended by the client, so
  // take the origin and discard any path somebody pasted in.
  return { url: parsed.origin };
}

/**
 * Builds the proxy's context. Separated from `runMcpRelay` so a test can
 * inspect it without attaching a transport to this process's stdio.
 */
export function relayContext(opts: McpRelayOptions): AviseContext {
  return createContext({
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    relay: { url: opts.url, token: opts.token },
  });
}

/**
 * Serves MCP over stdio, backed by the relay.
 *
 * stdio carries no credential here for the same reason `avise-server` does
 * not: the server is a child process of the one agent driving it, and the
 * process boundary is the credential. The token this takes is the *relay's*,
 * and it guards the network hop, which is the boundary an untrusted peer can
 * actually reach.
 */
export async function runMcpRelay(opts: McpRelayOptions): Promise<void> {
  const ctx = relayContext(opts);
  const server = await serveStdio(ctx);

  // stdout belongs to the protocol; diagnostics go to stderr only. The token
  // is deliberately not echoed: it was given on a command line that is
  // already visible to whoever started this, and printing it again only adds
  // a place for it to be captured.
  process.stderr.write(
    `avise: ready over stdio, coordinating through ${opts.url}` +
      '\n' +
      '  No ledger and no cache are kept here: every call is a round trip, and' +
      '\n' +
      '  the relay decides. If it cannot be reached, tools refuse rather than' +
      '\n' +
      '  report "clear" — a write is never approved by a referee that was not asked.' +
      '\n',
  );

  const shutdown = (): void => {
    void server
      .close()
      .finally(() => ctx.backend.close())
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * Local mode: a stdio MCP server backed by this repository's own ledger.
 *
 * This is `avise mcp` with no `--relay`, and it is the common case. It was
 * previously an error, which made the first thing a reader tries after the
 * help text fail:
 *
 *     $ avise mcp
 *     avise: mcp needs --relay <url>
 *
 * The capability was always there -- `avise-server` does exactly this -- but
 * it was only reachable under a second binary that nothing pointed them to.
 * Demanding a relay for the single-machine case asked people to stand up team
 * infrastructure to coordinate agents on one laptop.
 *
 * Identical to the relay path except for the backend: same tools, same
 * verdicts, same stdio contract. A relay turns this into a proxy; its absence
 * means the ledger is local.
 *
 * `localContext` is split out for the same reason `relayContext` is: a test
 * can inspect the context without attaching a transport to this process's
 * stdio.
 */
export function localContext(opts: { db?: string; cwd?: string } = {}): AviseContext {
  return createContext({
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    ...(opts.db !== undefined ? { db: opts.db } : {}),
  });
}

export async function runMcpLocal(opts: { db?: string; cwd?: string } = {}): Promise<void> {
  const ctx = localContext(opts);
  const server = await serveStdio(ctx);

  // stdout belongs to the protocol; diagnostics go to stderr only.
  process.stderr.write(
    `avise: ready over stdio (ledger: ${ctx.paths.dbPath})` +
      '\n' +
      '  Local ledger. Agents sharing this repository see each other; to' +
      '\n' +
      '  coordinate across machines, run a relay and pass --relay.' +
      '\n',
  );

  const shutdown = (): void => {
    void server
      .close()
      .finally(() => ctx.backend.close())
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
