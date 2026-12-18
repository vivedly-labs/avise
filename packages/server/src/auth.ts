import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { RELAY_RPC_PREFIX, wireMethod } from './backend/wire.js';

/**
 * Authentication for the avise server.
 *
 * This file is the only place that handles secret material, and `checkAuth` is
 * the only path by which an HTTP request becomes an authenticated agent. Both
 * properties are deliberate: an auth check scattered across request handlers
 * cannot be audited, and one that can be bypassed by adding a route is not a
 * check at all.
 *
 * The model:
 *
 *   - Every agent gets a bearer token at `register_agent`, generated from
 *     32 bytes of `randomBytes`. Only its sha256 is stored.
 *   - Every HTTP request except the health endpoint must carry that token.
 *   - The token resolves to exactly one agent, and a request whose `agent_id`
 *     names a different agent is refused. An agent may only ever act as
 *     itself — this is the property the whole file exists to guarantee.
 *   - Enrolment itself needs a separate join token, so a stranger who can
 *     reach the port cannot mint themselves a legitimate identity.
 *
 * stdio is NOT authenticated, and that is a decision rather than an omission.
 * See `STDIO_TRUST_NOTE` below.
 */

/** Bytes of entropy in a token. 32 bytes is 256 bits, hex-encoded to 64 chars. */
const TOKEN_BYTES = 32;

/** The `server_secrets` row that holds the join token's hash. */
export const JOIN_SECRET_NAME = 'join';

/**
 * Why stdio carries no credential.
 *
 * Over stdio the server is a child process of the single agent driving it,
 * speaking down a pipe that no other process can address. The OS process
 * boundary IS the credential: to send a request you must already be the parent,
 * and anything that can forge traffic on that pipe can equally read the token a
 * credential scheme would hand out, or the ledger file itself. Adding a token
 * there would buy no security and would cost every local user a setup step.
 *
 * Authentication begins where the trust boundary does: at the network.
 */
export const STDIO_TRUST_NOTE =
  'stdio is unauthenticated by design: the process boundary is the credential. ' +
  'Bearer tokens guard the HTTP transport, which is the one an untrusted peer can reach.';

/** A fresh bearer token. Returned to the agent once and never stored. */
export function newToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/** The hex sha256 of a token. This, and only this, is what gets persisted. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Constant-time comparison of two hex hashes.
 *
 * Used for the join token, where we hold one expected hash and compare it to a
 * candidate. Per-agent tokens are resolved by indexed lookup instead, which
 * leaks nothing: the index is keyed by hash, and finding a hash requires
 * already knowing its preimage.
 */
export function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

/**
 * A bearer token, extracted from an `Authorization` header.
 *
 * Three outcomes, kept distinct because they mean different things to a caller:
 * absent (you forgot to authenticate), malformed (you sent something that is
 * not a bearer token), and present.
 */
export type BearerResult =
  | { kind: 'absent' }
  | { kind: 'malformed'; why: string }
  | { kind: 'present'; token: string };

/** A token is 64 lowercase hex characters, and nothing else is accepted. */
const TOKEN_SHAPE = /^[0-9a-f]{64}$/;

export function parseBearer(header: string | undefined | null): BearerResult {
  if (header === undefined || header === null || header.trim() === '') {
    return { kind: 'absent' };
  }
  const match = /^Bearer[ \t]+(\S+)$/.exec(header.trim());
  if (!match) {
    return { kind: 'malformed', why: 'the Authorization header is not of the form "Bearer <token>"' };
  }
  const token = match[1] ?? '';
  if (!TOKEN_SHAPE.test(token)) {
    return {
      kind: 'malformed',
      why: 'a bearer token is 64 lowercase hex characters; this is not one',
    };
  }
  return { kind: 'present', token };
}

/**
 * What `checkAuth` needs from the ledger. Narrow on purpose, so it is testable.
 *
 * Promise-returning because `LedgerBackend` is — see the note there. The
 * relay's own backend is always the local one, so in practice these resolve
 * without waiting; the signature exists so a `LedgerBackend` satisfies this
 * interface directly rather than through an adapter.
 */
export interface AuthStore {
  agentIdForTokenHash(tokenSha256: string): Promise<string | null>;
  serverSecretHash(name: string): Promise<string | null>;
}

/** One HTTP request, reduced to the three things authentication depends on. */
export interface AuthRequest {
  method: string;
  /** The URL path, already stripped of its query string. */
  path: string;
  authorization?: string | undefined;
  /**
   * The parsed JSON-RPC body, if there was one. `checkAuth` reads the tool
   * name and `agent_id` out of it; anything it cannot understand is treated as
   * "no agent named", which is the safe direction.
   */
  body?: unknown;
}

export type AuthOutcome =
  | {
      ok: true;
      /**
       * The authenticated agent, or null for a request that is allowed without
       * one: the health endpoint, or an enrolment authorised by the join token.
       */
      agentId: string | null;
      /** True when this request was admitted by the join token. */
      viaJoinToken: boolean;
    }
  | { ok: false; status: 401 | 403; error: string; hint: string };

/** Paths served without a credential. Health checks must work for a load balancer. */
const PUBLIC_PATHS = new Set(['/health', '/healthz']);

/**
 * Reads the tool name and claimed `agent_id` out of an MCP request body.
 *
 * Defensive by construction: any shape it does not recognise yields nulls, and
 * a null `agentId` never satisfies the binding check below.
 */
function inspectBody(body: unknown): { tool: string | null; agentId: string | null } {
  if (typeof body !== 'object' || body === null) return { tool: null, agentId: null };
  const params = (body as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null) return { tool: null, agentId: null };
  const name = (params as { name?: unknown }).name;
  const args = (params as { arguments?: unknown }).arguments;
  const claimed =
    typeof args === 'object' && args !== null
      ? (args as { agent_id?: unknown }).agent_id
      : undefined;
  return {
    tool: typeof name === 'string' ? name : null,
    agentId: typeof claimed === 'string' && claimed.trim() !== '' ? claimed.trim() : null,
  };
}

/**
 * The single authentication decision for an HTTP request.
 *
 * Every request reaches this function, including ones on public paths, so that
 * the list of what is exempt lives here and can be read in one place. A new
 * route is authenticated by default: you have to come here to change that.
 *
 * Status codes carry their usual meanings. 401 means "you did not
 * authenticate" and is the only case where a client should retry with a
 * credential. 403 means "you authenticated, and the answer is still no" —
 * a bad token, an unknown token, or, most importantly, a valid token being
 * used to act as somebody else.
 */
export async function checkAuth(req: AuthRequest, store: AuthStore): Promise<AuthOutcome> {
  // Health is reachable unauthenticated, for probes and for `avise doctor`.
  // It reports liveness and version only, never ledger contents.
  if (PUBLIC_PATHS.has(req.path) && req.method.toUpperCase() === 'GET') {
    return { ok: true, agentId: null, viaJoinToken: false };
  }

  const bearer = parseBearer(req.authorization);
  if (bearer.kind === 'absent') {
    return {
      ok: false,
      status: 401,
      error: 'no credential presented',
      hint:
        'Send "Authorization: Bearer <token>" with the token register_agent returned. ' +
        'To register, send the server\'s join token instead.',
    };
  }
  if (bearer.kind === 'malformed') {
    return {
      ok: false,
      status: 403,
      error: `credential rejected: ${bearer.why}`,
      hint: 'Use the token register_agent returned, verbatim and whole.',
    };
  }

  const presentedHash = hashToken(bearer.token);
  const { tool, agentId: claimedAgentId } = inspectBody(req.body);

  // The relay RPC surface, which `RemoteBackend` drives. Every method's
  // credential is fixed by the `exposure` column of `backend/wire.ts`, so a
  // new wire method cannot be added without choosing one — and a method
  // marked `never` is refused here, before any handler sees it, rather than
  // relying on the dispatcher's switch to omit it.
  const relayMethod = req.path.startsWith(RELAY_RPC_PREFIX)
    ? req.path.slice(RELAY_RPC_PREFIX.length)
    : null;
  if (relayMethod !== null) {
    const spec = relayMethod.includes('/') ? undefined : wireMethod(relayMethod);
    if (spec === undefined || spec.exposure === 'never') {
      return {
        ok: false,
        status: 403,
        error: `the relay does not expose ${relayMethod || '(no method)'}`,
        hint:
          spec?.whyNever ??
          'See backend/wire.ts for the methods a relay serves. This is not a tool surface.',
      };
    }
    if (spec.exposure === 'join') {
      const refusal = await refuseUnlessJoinToken(store, presentedHash, relayMethod);
      if (refusal !== null) return refusal;
      return { ok: true, agentId: null, viaJoinToken: true };
    }
    const owner = await store.agentIdForTokenHash(presentedHash);
    // `any`: either credential, provided it is a real one. Only the clock is
    // served this way, so that `avise doctor` can measure skew holding nothing
    // but the join token. It names no agent, so there is nothing to bind.
    //
    // The refusal is written for this case rather than borrowed from the
    // enrolment path: a token that is simply unknown must not be told it
    // "requires the join token", which sends the reader looking for the wrong
    // credential. `avise doctor` reports this message verbatim.
    if (spec.exposure === 'any') {
      if (owner !== null) return { ok: true, agentId: owner, viaJoinToken: false };
      const joinHash = await store.serverSecretHash(JOIN_SECRET_NAME);
      if (joinHash !== null && hashesEqual(presentedHash, joinHash)) {
        return { ok: true, agentId: null, viaJoinToken: true };
      }
      return {
        ok: false,
        status: 403,
        error: 'credential rejected: unknown token',
        hint:
          `${relayMethod} accepts either the server join token or an agent's own token, ` +
          'and this is neither. A relay restarted without --join-token rotates the join ' +
          'token, which invalidates the previous one.',
      };
    }
    if (owner === null) {
      return {
        ok: false,
        status: 403,
        error: 'credential rejected: unknown token',
        hint:
          `${relayMethod} needs the per-agent token register_agent returned. ` +
          'The join token enrols and nothing more.',
      };
    }
    // The identity-in-arguments check is `enforceActsAs` in relay.ts: it needs
    // the call's arguments and sometimes a ledger read, and this function
    // stays the credential gate.
    return { ok: true, agentId: owner, viaJoinToken: false };
  }

  // Enrolment. There is no agent yet, so the join token is the only credential
  // that can authorise this, and an agent token must NOT be accepted in its
  // place: an enrolled agent should not be able to mint further identities.
  if (tool === 'register_agent') {
    const refusal = await refuseUnlessJoinToken(store, presentedHash, 'register_agent');
    if (refusal !== null) return refusal;
    return { ok: true, agentId: null, viaJoinToken: true };
  }

  // Everything else needs a per-agent token that resolves to a real agent.
  const resolved = await store.agentIdForTokenHash(presentedHash);
  if (resolved === null) {
    return {
      ok: false,
      status: 403,
      error: 'credential rejected: unknown token',
      hint: 'Call register_agent to obtain a token, and send that token unchanged.',
    };
  }

  // The binding check, and the reason this file exists. A token identifies one
  // agent. If the request names a different one, it is an impersonation
  // attempt whether or not it was intended as one.
  if (claimedAgentId !== null && claimedAgentId !== resolved) {
    return {
      ok: false,
      status: 403,
      error: `credential belongs to agent ${resolved}, which may not act as ${claimedAgentId}`,
      hint:
        'An agent may only ever act as itself. Pass your own agent_id — the one ' +
        'register_agent returned alongside this token.',
    };
  }

  return { ok: true, agentId: resolved, viaJoinToken: false };
}


/**
 * The join-token check, shared by `register_agent` over MCP and by the
 * enrolment methods of the relay RPC surface.
 *
 * Returns null when the presented hash is the join token's, or the refusal to
 * send. An agent token is NOT accepted in its place: an enrolled agent must
 * not be able to mint further identities, and that is the one rule both
 * enrolment paths have to share rather than each implement.
 */
async function refuseUnlessJoinToken(
  store: AuthStore,
  presentedHash: string,
  what: string,
): Promise<Extract<AuthOutcome, { ok: false }> | null> {
  const joinHash = await store.serverSecretHash(JOIN_SECRET_NAME);
  if (joinHash === null) {
    return {
      ok: false,
      status: 403,
      error: 'this server has no join token configured, so no agent can enrol over HTTP',
      hint: 'Restart the server; it prints a join token on startup, or pass --join-token.',
    };
  }
  if (!hashesEqual(presentedHash, joinHash)) {
    return {
      ok: false,
      status: 403,
      error: `${what} requires the server join token`,
      hint:
        'The server printed a join token on startup. Send it as ' +
        '"Authorization: Bearer <join-token>" for enrolment only.',
    };
  }
  return null;
}
