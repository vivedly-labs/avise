import { readFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { createBackend } from './backend/index.js';
import {
  RelayError,
  RelayMethodUnavailableError,
  RelayUnreachableError,
} from './backend/remote.js';
import type { BackendConfig, LedgerBackend } from './backend/types.js';
import { SERVER_INSTRUCTIONS, TOOL_SPECS } from './descriptions.js';
import { ensureDbDir, resolvePaths, type ResolvedPaths } from './paths.js';
import { loadPolicy, type Policy } from './policy.js';
import { AviseTools, ToolError, type ToolResult } from './tools.js';

export const SERVER_NAME = 'avise';
/**
 * Read from this package's own package.json, never kept in a constant here.
 *
 * A constant is a second place for the version to live, and nothing keeps the
 * two in step: the release workflow's guard refuses to publish when a tag
 * disagrees with the five packages' package.json files, and it has no idea
 * this file exists. A constant drifts silently -- and it already had, sitting
 * at 0.1.0 while the package said 0.1.1.
 *
 * This version is what the MCP handshake reports, so every connected agent
 * believed the wrong thing about which build it was talking to.
 *
 * `../package.json` resolves the same way in both layouts that matter: from a
 * clone it is packages/server/package.json, and from an install it is the
 * installed package's own manifest, since npm always ships package.json
 * whatever `files` says.
 */
function readVersion(): string {
  const manifest = new URL('../package.json', import.meta.url);
  const raw = readFileSync(manifest, 'utf8');
  const version = (JSON.parse(raw) as { version?: unknown }).version;
  // Thrown rather than guessed at. A placeholder reads as a real answer, and
  // it is the answer somebody pastes into a bug report.
  if (typeof version !== 'string' || version.trim() === '') {
    throw new Error(`@avise/server: no version field in ${manifest.pathname}`);
  }
  return version;
}

export const SERVER_VERSION = readVersion();

export interface AviseContext {
  /** The ledger, behind the backend seam. */
  backend: LedgerBackend;
  tools: AviseTools;
  policy: Policy;
  paths: ResolvedPaths;
}

/** A relay to coordinate through, instead of a local ledger file. */
export interface RelayOptions {
  /** The relay's base URL, from `--relay`. */
  url: string;
  /** The relay's join token, from `--token`. */
  token: string;
}

/**
 * Chooses the backend for these options. `--db <path>` — and the `$AVISE_DB`
 * and git-root fallbacks that `resolvePaths` applies to it — select the local
 * SQLite ledger. `--relay <url> --token <tok>` selects the relay, and nothing
 * else in the server has to know which it got.
 */
export function backendConfigFor(paths: ResolvedPaths, relay?: RelayOptions): BackendConfig {
  if (relay !== undefined) return { kind: 'remote', url: relay.url, token: relay.token };
  return { kind: 'local', dbPath: paths.dbPath };
}

/**
 * Opens the backend and loads policy, creating `.avise/` if it is missing.
 *
 * With `relay` set, no ledger file is opened or created: this process holds no
 * ledger at all, and the relay is the only record. Policy is still read
 * locally, because the lease length and `on_block` posture a team agrees on
 * are a repository's business and the relay has no view of its working copy.
 */
export function createContext(
  opts: { db?: string; cwd?: string; relay?: RelayOptions } = {},
): AviseContext {
  const paths = resolvePaths(opts);
  const policy = loadPolicy(paths.aviseDir);
  if (opts.relay === undefined) ensureDbDir(paths.dbPath);
  const backend = createBackend(backendConfigFor(paths, opts.relay));
  return { backend, tools: new AviseTools(backend, policy), policy, paths };
}

type Args = Record<string, unknown>;

/**
 * Refuses a call that is missing a required argument, naming the argument.
 *
 * Every tool body takes `args as never`, so nothing between the wire and the
 * ledger checks that the fields the schema advertises as required actually
 * arrived. They reach SQLite as `undefined` and node:sqlite rejects the bind
 * with "Provided value cannot be bound to SQLite parameter 1" -- which the
 * catch-all then dresses up as "This is an avise bug, not a conflict."
 *
 * It was never a bug in avise. It was a caller that forgot `intent_id`, told
 * to go read the ledger instead of being told which field to add. Agents are
 * the callers here, and an agent cannot act on a diagnosis that points at the
 * wrong component.
 *
 * Driven off TOOL_SPECS so this cannot drift from the advertised schema: a
 * tool that adds a required field gets the check for free.
 */
function requireArgs(name: string, args: Args): void {
  const spec = TOOL_SPECS.find((t) => t.name === name);
  if (spec === undefined) return;
  const required = spec.inputSchema.required ?? [];
  const missing: string[] = [];
  for (const key of required) {
    const value = (args as Record<string, unknown>)[key];
    if (value === undefined || value === null) {
      missing.push(key);
      continue;
    }
    // An empty string is absent for every argument avise takes: no scope, no
    // summary and no id means anything blank, and storing one would put a row
    // in the ledger that no later call can match.
    if (typeof value === 'string' && value.trim() === '') missing.push(key);
    if (Array.isArray(value) && value.length === 0) missing.push(key);
  }
  if (missing.length === 0) return;
  const plural = missing.length === 1 ? 'argument' : 'arguments';
  throw new ToolError(
    `${name} is missing required ${plural}: ${missing.join(', ')}`,
    `Call ${name} again with ${missing.length === 1 ? 'that field' : 'those fields'} set. This is a malformed call, not a conflict -- it does not mean the scope is free.`,
  );
}

async function dispatch(
  tools: AviseTools,
  name: string,
  args: Args,
): Promise<ToolResult<unknown>> {
  requireArgs(name, args);
  switch (name) {
    case 'register_agent':
      return tools.registerAgent(args as never);
    case 'declare_intent':
      return tools.declareIntent(args as never);
    case 'claim_scope':
      return tools.claimScope(args as never);
    case 'query_scope':
      return tools.queryScope(args as never);
    case 'check_conflicts':
      return tools.checkConflicts(args as never);
    case 'announce_done':
      return tools.announceDone(args as never);
    case 'set_mission':
      return tools.setMission(args as never);
    case 'get_mission':
      return tools.getMission();
    default:
      throw new ToolError(
        `unknown tool "${name}"`,
        `avise exposes: ${TOOL_SPECS.map((t) => t.name).join(', ')}`,
      );
  }
}

/**
 * Runs one tool call and shapes it as an MCP result. Both transports go
 * through here, so neither can drift from the other.
 *
 * A refusal is still a successful call with `isError: true` and a legible
 * body: an agent that gets an opaque protocol error cannot resolve a conflict.
 */
export async function callTool(
  tools: AviseTools,
  name: string,
  args: Args = {},
): Promise<CallToolResult> {
  try {
    const result = await dispatch(tools, name, args ?? {});
    return {
      content: [{ type: 'text', text: result.text }],
      structuredContent: { result: result.data } as Record<string, unknown>,
    };
  } catch (err) {
    if (err instanceof ToolError) {
      return {
        content: [{ type: 'text', text: err.toText() }],
        structuredContent: { error: err.message, hint: err.hint } as Record<string, unknown>,
        isError: true,
      };
    }

    // An unreachable relay. This branch exists because the obvious thing to
    // do here is the catastrophic one: "no conflicts were found" is literally
    // true when the referee was never asked, and returning `clear` would tell
    // the agent it had been checked. It had not. So this says so, names the
    // relay, and refuses — never a verdict, never an empty conflict list.
    //
    // Note the asymmetry with the pre-commit hook in `packages/hooks`, which
    // correctly fails OPEN. The two gates sit at different points in time. A
    // commit must not be blocked by a broken referee: the work already exists,
    // and the cost of a false block is a developer locked out of their own
    // repository. A write must not be approved by one: the work does not exist
    // yet, and the cost of a false pass is a silent overwrite of another
    // agent's changes that nobody will ever attribute to avise.
    if (err instanceof RelayUnreachableError) {
      return {
        content: [
          {
            type: 'text',
            text: `UNAVAILABLE  ${err.message}

  ${err.hint}`,
          },
        ],
        structuredContent: {
          error: err.message,
          hint: err.hint,
          relay_url: err.url,
          coordination: 'unavailable',
        } as Record<string, unknown>,
        isError: true,
      };
    }

    // The relay answered, and said no. Its text is reproduced as it arrived:
    // it has already rendered any conflict with the one formatter, and a
    // second rendering here would drift from the golden tests.
    if (err instanceof RelayError || err instanceof RelayMethodUnavailableError) {
      return {
        content: [{ type: 'text', text: `ERROR  ${err.message}

  ${err.hint}` }],
        structuredContent: { error: err.message, hint: err.hint } as Record<string, unknown>,
        isError: true,
      };
    }

    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: 'text',
          text:
            `ERROR  ${name} failed: ${message}\n\n` +
            '  This is an avise bug, not a conflict. Run `avise doctor` to check the ledger, ' +
            'and do not treat this as permission to write.',
        },
      ],
      structuredContent: { error: message } as Record<string, unknown>,
      isError: true,
    };
  }
}

/** Builds the MCP server. Transport is attached by the caller. */
export function createServer(ctx: AviseContext): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: TOOL_SPECS.map((spec) => ({
      name: spec.name,
      title: spec.title,
      description: spec.description,
      inputSchema: spec.inputSchema,
      annotations: {
        title: spec.title,
        readOnlyHint: spec.readOnly,
        destructiveHint: false,
        idempotentHint: spec.readOnly,
        openWorldHint: false,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(ctx.tools, request.params.name, (request.params.arguments ?? {}) as Args),
  );

  return server;
}

/**
 * Builds the MCP server and attaches the stdio transport.
 *
 * Factored out of `bin.ts` so that `avise mcp` can serve the same server over
 * the same transport without `packages/cli` taking on the MCP SDK itself, and
 * so there is one place where stdio is wired rather than two that can drift.
 *
 * stdio carries no credential, by decision rather than omission: the server is
 * a child process of the one agent driving it, speaking down a pipe no other
 * process can address, so the OS process boundary IS the credential. See
 * `STDIO_TRUST_NOTE` in `auth.ts`.
 */
export async function serveStdio(ctx: AviseContext): Promise<Server> {
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  return server;
}
