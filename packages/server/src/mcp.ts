import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { dispatch, toolNames, type Args } from './dispatch.js';
import { createContext, type AviseContext } from './context.js';

// The schemas are intentionally kept beside the transport, not in the
// coordination engine. The engine is the same for local and remote clients;
// this is only the MCP description agents need in order to call it.
const TOOLS = [
  { name: 'register_agent', description: 'Register this agent with avise before editing.', properties: { name: { type: 'string' }, model: { type: 'string' }, worktree_path: { type: 'string' } }, required: ['name'] },
  { name: 'declare_intent', description: 'Declare the task and scopes before changing files.', properties: { agent_id: { type: 'string' }, task: { type: 'string' }, summary: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } } }, required: ['agent_id', 'summary', 'scopes'] },
  { name: 'claim_scope', description: 'Claim declared scopes after checking conflicts.', properties: { agent_id: { type: 'string' }, intent_id: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } } }, required: ['agent_id', 'intent_id', 'scopes'] },
  { name: 'query_scope', description: 'See who holds a scope.', properties: { scope: { type: 'string' } }, required: ['scope'] },
  { name: 'check_conflicts', description: 'Check proposed scopes against other agents.', properties: { agent_id: { type: 'string' }, scopes: { type: 'array', items: { type: 'string' } } }, required: ['agent_id', 'scopes'] },
  { name: 'announce_done', description: 'Release claims after finishing an intent.', properties: { agent_id: { type: 'string' }, intent_id: { type: 'string' }, changeset_summary: { type: 'string' } }, required: ['agent_id', 'intent_id', 'changeset_summary'] },
  { name: 'set_mission', description: 'Set the repository mission.', properties: { goal: { type: 'string' }, constraints: { type: 'array', items: { type: 'string' } }, non_goals: { type: 'array', items: { type: 'string' } }, author: { type: 'string' } }, required: ['goal'] },
  { name: 'get_mission', description: 'Read the repository mission.', properties: {}, required: [] },
  { name: 'declare_boundary', description: 'Fix what your role may and may not do. Call this once, before your first task, after reading your own role description. You can narrow it later; you can never widen it.', properties: { agent_id: { type: 'string' }, summary: { type: 'string', description: 'One sentence: what your role does and does not do.' }, role: { type: 'string' }, allow: { type: 'array', items: { type: 'string' }, description: 'Scope patterns you may touch, e.g. [\'file:src/ui/**\', \'symbol:*\']. Empty means anything not denied.' }, deny: { type: 'array', items: { type: 'string' }, description: 'Scope patterns you must never touch, e.g. [\'file:.github/**\', \'config:*\'].' }, actions: { type: 'array', items: { type: 'string' }, description: 'Capabilities you may use: read, write, git-commit, git-push, open-pr, merge, deploy, install-deps, spawn-agents, message, set-mission. Anything not listed is refused.' } }, required: ['agent_id', 'summary'] },
  { name: 'get_boundary', description: 'Read your own boundary: what you may touch and what you may do.', properties: { agent_id: { type: 'string' } }, required: ['agent_id'] },
  { name: 'send_message', description: 'Say something to another agent by name, or omit \'to\' to tell the whole fleet. Use this to hand over results, ask a question, or report a blocker instead of waiting for the human to relay it. Every message is logged and a human can read it before it is delivered.', properties: { agent_id: { type: 'string' }, to: { type: 'string', description: 'The other agent\'s registered name. Omit to broadcast.' }, subject: { type: 'string' }, body: { type: 'string' }, kind: { type: 'string', description: 'ask | tell | answer | handoff | broadcast' }, thread_id: { type: 'string', description: 'Pass the thread_id of the message you are replying to.' } }, required: ['agent_id', 'subject', 'body'] },
  { name: 'read_messages', description: 'Read what other agents have sent you. Check this when you finish a step, when you are blocked, and before you assume nobody has answered. Returns the inbox and marks it delivered; pass all=true to re-read history without consuming it.', properties: { agent_id: { type: 'string' }, all: { type: 'boolean' } }, required: ['agent_id'] },
  { name: 'request_agent', description: 'Ask avise to add an agent to the fleet. Only orchestrating roles may call this. Say which role, why it is needed, and the brief it should start with; avise launches it and the new agent introduces itself by message.', properties: { agent_id: { type: 'string' }, role: { type: 'string', description: 'planner | frontend-coder | backend-coder | coding | github | security | idea | competitor | customer-sentiment' }, reason: { type: 'string' }, prompt: { type: 'string' } }, required: ['agent_id', 'role', 'reason', 'prompt'] },
] as const;

function makeServer(ctx: AviseContext): Server {
  const server = new Server({ name: 'avise', version: '0.1.2' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: { type: 'object', properties: tool.properties, required: [...tool.required] },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    if (!toolNames().includes(name)) {
      return { content: [{ type: 'text', text: `Unknown avise tool: ${name}` }], isError: true };
    }
    try {
      const result = await dispatch(ctx.tools, name, (request.params.arguments ?? {}) as Args);
      return {
        content: [{ type: 'text', text: result.text }],
        structuredContent: { result: result.data },
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return { content: [{ type: 'text', text }], isError: true };
    }
  });
  return server;
}

/** Run the local agent-facing bridge over stdio. Diagnostics never use stdout. */
export async function serveStdio(dbPath?: string): Promise<void> {
  const ctx = createContext(dbPath === undefined ? {} : { db: dbPath });
  const server = makeServer(ctx);
  await server.connect(new StdioServerTransport());
  process.stderr.write(`avise: MCP bridge ready (${ctx.paths.dbPath})\n`);
  const close = (): void => {
    void server.close().finally(() => ctx.backend.close()).finally(() => process.exit(0));
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

export interface HttpServerOptions {
  readonly dbPath?: string;
  readonly host?: string;
  readonly port?: number;
  readonly token: string;
}

/**
 * Run the same tool engine over authenticated Streamable HTTP.
 *
 * The bearer token is deliberately required by the API. Team deployment must
 * never accidentally become an unauthenticated localhost service exposed on
 * a non-loopback interface. Each MCP session gets its own protocol state;
 * every session shares the same authoritative backend and ledger.
 */
export async function serveHttp(opts: HttpServerOptions): Promise<void> {
  if (opts.token.trim() === '') throw new Error('an HTTP bearer token is required');
  const ctx = createContext(opts.dbPath === undefined ? {} : { db: opts.dbPath });
  const sessions = new Map<string, {
    server: Server;
    transport: StreamableHTTPServerTransport;
  }>();

  const readBody = async (req: IncomingMessage): Promise<unknown> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      if (Buffer.concat(chunks).length > 10 * 1024 * 1024) throw new Error('request body too large');
    }
    const text = Buffer.concat(chunks).toString('utf8');
    return text === '' ? undefined : JSON.parse(text);
  };

  const http = createHttpServer(async (req, res) => {
    try {
      const auth = req.headers.authorization;
      if (auth !== `Bearer ${opts.token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url !== '/mcp') {
        res.writeHead(404);
        res.end();
        return;
      }

      const requested = req.headers['mcp-session-id'];
      const sessionId = typeof requested === 'string' ? requested : null;
      let session = sessionId === null ? undefined : sessions.get(sessionId);
      if (sessionId !== null && session === undefined) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown MCP session' }));
        return;
      }
      if (session === undefined) {
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
        session = { transport, server: makeServer(ctx) };
        session.transport.onclose = () => {
          const id = session?.transport.sessionId;
          if (id !== undefined) sessions.delete(id);
        };
        await session.server.connect(session.transport);
      }

      await session.transport.handleRequest(req, res, await readBody(req));
      const assigned = session.transport.sessionId;
      if (assigned !== undefined) sessions.set(assigned, session);
    } catch (error) {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      if (!res.writableEnded) res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? 7391;
  await new Promise<void>((resolve) => http.listen(port, host, resolve));
  process.stderr.write(`avise: team MCP bridge listening on http://${host}:${port}/mcp\n`);
  await new Promise<void>((resolve) => {
    const close = (): void => {
      http.close(() => resolve());
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
  await ctx.backend.close();
}
