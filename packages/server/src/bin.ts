#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer as createHttpServer } from 'node:http';
import { parseArgs } from 'node:util';
import { STDIO_TRUST_NOTE } from './auth.js';
import { exposureWarning } from './bind.js';
import { createRequestHandler, establishJoinToken } from './http.js';
import { createContext, createServer, SERVER_VERSION } from './server.js';

const USAGE = `avise-server — the avise MCP server

Usage:
  avise-server [--db <path>]            run over stdio (default; this is what agents use)
  avise-server --http [--port 7391]     run over HTTP, for team mode
  avise-server --help

An --http server is also a relay. Agents whose MCP client cannot speak the
HTTP transport reach it with \`avise mcp --relay <url> --token <tok>\`, which
proxies stdio to this server and keeps no ledger and no cache of its own.

Options:
  --db <path>    ledger database. Default: $AVISE_DB, else <git-root>/.avise/ledger.db
  --http         serve over HTTP instead of stdio
  --port <n>     HTTP port (default 7391)
  --host <addr>  HTTP bind address (default 127.0.0.1). Anything other than
                 loopback is reachable from other machines; the server says so
                 at startup and docs/cross-machine.md covers it.
  --join-token <value>
                 the token an agent must present to register over HTTP.
                 Omitted, one is generated and printed on startup. Only its
                 hash is stored, so a restart without this flag rotates it.

Authentication:
  Over HTTP every request carries "Authorization: Bearer <token>".
  register_agent presents the join token; every other call presents the
  per-agent token register_agent returned. A token identifies one agent and
  cannot be used to act as another.

  Over stdio there is no authentication: the process boundary is the
  credential. See --help on the project's SECURITY.md for the reasoning.
`;

const { values } = parseArgs({
  options: {
    db: { type: 'string' },
    http: { type: 'boolean', default: false },
    port: { type: 'string', default: '7391' },
    host: { type: 'string', default: '127.0.0.1' },
    'join-token': { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
    version: { type: 'boolean', short: 'v', default: false },
  },
  allowPositionals: false,
});

if (values.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (values.version) {
  process.stdout.write(`${SERVER_VERSION}\n`);
  process.exit(0);
}

const ctx = createContext(values.db !== undefined ? { db: values.db } : {});

async function runHttp(): Promise<void> {
  const port = Number(values.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    process.stderr.write(`avise: --port must be a valid port number, got "${values.port}"` + '\n');
    process.exit(2);
  }

  // Establish the join token before the socket opens, so there is no window in
  // which the server is listening and anyone can enrol.
  const joinToken = await establishJoinToken(
    ctx,
    values['join-token'] !== undefined ? values['join-token'] : undefined,
  );

  // Before the socket opens, so the warning is read as a precondition of
  // what follows rather than as a complaint about it.
  const warning = exposureWarning(values.host, port);
  if (warning !== null) process.stderr.write(`${warning}\n\n`);

  const http = createHttpServer(createRequestHandler(ctx));

  await new Promise<void>((resolveListen) => {
    http.listen(port, values.host, () => resolveListen());
  });

  // stderr, never stdout: stdout belongs to the protocol. Printed once, and
  // only the hash is on disk, so this is the only time the value is visible.
  process.stderr.write(
    `avise: listening on http://${values.host}:${port}/mcp (ledger: ${ctx.paths.dbPath})` + '\n' +
      '\n' +
      `  join token: ${joinToken}` + '\n' +
      '  An agent registers with: Authorization: Bearer <join token>' + '\n' +
      '  register_agent then returns the token for that agent, used on' + '\n' +
      '  every later call. Only hashes are stored; this value is not recoverable.' + '\n' +
      '\n' +
      '  An agent whose MCP client cannot speak the HTTP transport reaches this' + '\n' +
      '  server through the relay client, which keeps no ledger of its own:' + '\n' +
      `    avise mcp --relay http://${values.host}:${port} --token ${joinToken}` + '\n' +
      '\n',
  );

  const shutdown = (): void => {
    http.close(() => {
      void ctx.backend.close().finally(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

/**
 * stdio. Deliberately unauthenticated.
 *
 * The server is a child process of the one agent driving it, speaking down a
 * pipe no other process can address. The OS process boundary IS the
 * credential: to send a request you must already be the parent, and anything
 * able to forge traffic on that pipe could equally read a token handed out
 * here, or just open the ledger file. A credential would add a setup step and
 * no security.
 *
 * Authentication begins where the trust boundary does, at the network. That is
 * runHttp above.
 */
async function runStdio(): Promise<void> {
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stdout belongs to the protocol; diagnostics go to stderr only.
  process.stderr.write(
    `avise: ready over stdio (ledger: ${ctx.paths.dbPath})` + '\n' +
      `  ${STDIO_TRUST_NOTE}` + '\n',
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

try {
  await (values.http ? runHttp() : runStdio());
} catch (err) {
  process.stderr.write(`avise: failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
