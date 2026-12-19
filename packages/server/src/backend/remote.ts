import type {
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Scope,
} from '@avise/core';
import type {
  Agent,
  AgentBoundary,
  AgentRequestRow,
  GrantResult,
  Intent,
  MessageRow,
  WorkItem,
  WorkState,
} from '@avise/ledger';
import type { LedgerBackend } from './types.js';
import { RELAY_RPC_PREFIX, wireMethod, type RelayResponse } from './wire.js';

/**
 * The remote backend: a `LedgerBackend` that calls a relay over HTTP.
 *
 * It holds no ledger state and no cache. Every call is a round trip, and that
 * is deliberate rather than unfinished. Every avise call sits beside an LLM
 * call that takes seconds, so a 20 ms round trip is free; a cache would buy
 * speed with correctness, and correctness is the product. A cached "nobody
 * holds this" is not a stale read, it is a licence to write over somebody.
 *
 * It never sends a timestamp. `activeScopes({ now })` and
 * `scopeHolders(normKey, now)` take `now` in the local interface and this
 * implementation drops it, so lease expiry is decided by the clock that
 * stamped the lease rows. `now()` asks the relay for that clock, and the tools
 * time the whole verdict by it, which is why two machines with skewed clocks
 * reach the same verdict instead of disagreeing about who may write.
 *
 * The one piece of mutable state is a credential, not ledger data: the
 * per-agent token adopted at enrolment. See `#credentialFor`.
 */

/** How long one relay call may take before it counts as unreachable. */
const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Connection failures that cannot have reached the relay, so retrying one
 * cannot double-apply a write. Anything else — a socket reset mid-flight, a
 * timeout — may have arrived, and is retried only for a read.
 */
const PRE_SEND_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * The relay could not be reached at all.
 *
 * Kept distinct from `RelayError` because the two mean opposite things to an
 * agent. A `RelayError` is an answer: the relay considered the call and said
 * no. This is the absence of an answer, and the one thing it must never be
 * turned into is a `clear` verdict — see `callTool` in `server.ts`.
 */
export class RelayUnreachableError extends Error {
  readonly url: string;
  readonly hint: string;
  readonly attempts: number;
  constructor(url: string, detail: string, attempts: number) {
    super(`the avise relay at ${url} could not be reached: ${detail}`);
    this.name = 'RelayUnreachableError';
    this.url = url;
    this.attempts = attempts;
    this.hint =
      `Coordination is UNAVAILABLE. This is not a clear verdict: no other agent's claims were read, ` +
      `so nothing here says the scopes you asked about are free. Do NOT write.\n` +
      `  Check that the relay is running and reachable at ${url}, then call again.`;
  }
}

/**
 * The relay refused the call, and this carries its own words.
 *
 * The relay has already rendered any conflict with `formatConflict`, so the
 * message is reproduced verbatim and never reformatted: a second formatter
 * would drift from the one the golden tests guard, and the agent would read a
 * different block depending on which backend answered it.
 */
export class RelayError extends Error {
  readonly status: number;
  readonly hint: string;
  constructor(status: number, message: string, hint: string) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
    this.hint = hint;
  }
}

/** A method the relay deliberately does not expose. See `backend/wire.ts`. */
export class RelayMethodUnavailableError extends Error {
  readonly hint: string;
  constructor(method: string, why: string) {
    super(`${method} is not available over a relay: ${why}`);
    this.name = 'RelayMethodUnavailableError';
    this.hint =
      'This is a local-only operation. Run the server against a local ledger with --db if you need it.';
  }
}

export interface RemoteBackendOptions {
  /** The relay's base URL. A trailing slash is tolerated. */
  url: string;
  /**
   * The relay's join token. Enrolment presents this, and the per-agent token
   * returned by `issueAgentToken` is adopted for every later call.
   */
  token: string;
  /** Per-call timeout in ms. Default 10s. */
  timeoutMs?: number;
  /** Injected in tests. Defaults to the global `fetch`. */
  fetch?: typeof globalThis.fetch;
}

/**
 * Strips trailing slashes from the relay URL, without a regular expression.
 *
 * `/\/+$/` is quadratic on a string of many slashes, which CodeQL reports as
 * polynomial ReDoS. The URL here comes from an operator's own `--relay` flag
 * rather than from an agent, so it is not reachable by an attacker — but the
 * pattern is genuinely quadratic, and a loop is linear and needs no argument
 * about who controls the input. 0x2f is '/'.
 */
export function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 0x2f) end -= 1;
  return url.slice(0, end);
}

export class RemoteBackend implements LedgerBackend {
  readonly url: string;
  readonly #joinToken: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof globalThis.fetch;

  /**
   * The per-agent token, once enrolment has produced one.
   *
   * This is the only mutable field, and it is a credential rather than ledger
   * state: holding the token you authenticate with is not a cache of anything
   * a verdict depends on. The flow mirrors what `avise-server --http` already
   * documents — the join token enrols, and the token `register_agent` returned
   * carries every later call.
   */
  #agentToken: string | null = null;

  constructor(opts: RemoteBackendOptions) {
    this.url = withoutTrailingSlashes(opts.url);
    this.#joinToken = opts.token;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  /**
   * The token to present for `exposure`.
   *
   * Enrolment always presents the join token. Everything else presents the
   * agent's own once there is one, and falls back to the join token before
   * enrolment — which the relay accepts only for `any` methods, so a call that
   * needs an identity still fails with the relay's own message rather than a
   * silent downgrade.
   */
  #credentialFor(exposure: 'join' | 'agent' | 'any'): string {
    if (exposure === 'join') return this.#joinToken;
    return this.#agentToken ?? this.#joinToken;
  }

  /** One relay call: `POST <url>/backend/<method>` with positional arguments. */
  async #call<T>(method: string, ...args: unknown[]): Promise<T> {
    const spec = wireMethod(method);
    if (spec === undefined) {
      throw new RelayMethodUnavailableError(method, 'the relay protocol has no such method');
    }
    if (spec.exposure === 'never') {
      throw new RelayMethodUnavailableError(method, spec.whyNever ?? 'it is not exposed');
    }

    const target = `${this.url}${RELAY_RPC_PREFIX}${method}`;
    const body = JSON.stringify({ args });
    const authorization = `Bearer ${this.#credentialFor(spec.exposure)}`;

    // One retry on a connection error, and no more. No backoff ladder: a
    // referee that retries for thirty seconds has already failed the agent
    // waiting on it. A write is retried only when the failure cannot have
    // reached the relay, because a retried createIntent records it twice.
    let attempt = 0;
    let lastDetail = 'unknown error';
    for (;;) {
      attempt += 1;
      let response: Response;
      try {
        response = await this.#fetch(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization },
          body,
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (err) {
        const code = causeCode(err);
        lastDetail = code ?? (err instanceof Error ? err.message : String(err));
        const retryable = attempt === 1 && (PRE_SEND_CODES.has(code ?? '') || spec.readOnly);
        if (retryable) continue;
        throw new RelayUnreachableError(this.url, lastDetail, attempt);
      }

      return await readResult<T>(response, method);
    }
  }

  // --- clock

  /**
   * The relay's clock. Asked for rather than assumed, because the relay is
   * what stamped every lease row the verdict is about.
   */
  async now(): Promise<number> {
    return this.#call<number>('now');
  }

  // --- agents

  async registerAgent(input: {
    name: string;
    model?: string;
    worktreePath?: string;
  }): Promise<Agent> {
    return this.#call<Agent>('registerAgent', input);
  }

  async touchAgent(agentId: string): Promise<void> {
    await this.#call<null>('touchAgent', agentId);
  }

  async getAgent(agentId: string): Promise<Agent | null> {
    return this.#call<Agent | null>('getAgent', agentId);
  }

  /**
   * Has the relay generate the credential, and adopts it for every later call.
   *
   * No hash crosses the wire in either direction: the relay generates, hashes,
   * stores the hash and returns the plaintext once — the same thing the HTTP
   * `register_agent` response does. Adopting it here is what lets the proxy
   * stop presenting the join token, which an enrolled agent must not keep
   * using.
   */
  async issueAgentToken(agentId: string): Promise<string> {
    const token = await this.#call<string>('issueAgentToken', agentId);
    this.#agentToken = token;
    return token;
  }

  // --- credentials
  //
  // The relay's own authentication store. Never on the wire; see
  // `backend/wire.ts` for why exposing the writer among them would be a
  // privilege escalation rather than a feature. Each of these throws.

  async setAgentTokenHash(agentId: string, tokenSha256: string): Promise<void> {
    await this.#call<null>('setAgentTokenHash', agentId, tokenSha256);
  }

  async agentIdForTokenHash(tokenSha256: string): Promise<string | null> {
    return this.#call<string | null>('agentIdForTokenHash', tokenSha256);
  }

  async hasAgentToken(agentId: string): Promise<boolean> {
    return this.#call<boolean>('hasAgentToken', agentId);
  }

  async setServerSecretHash(name: string, secretSha256: string): Promise<void> {
    await this.#call<null>('setServerSecretHash', name, secretSha256);
  }

  async serverSecretHash(name: string): Promise<string | null> {
    return this.#call<string | null>('serverSecretHash', name);
  }

  // --- intents

  async createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Promise<Intent> {
    return this.#call<Intent>('createIntent', input);
  }

  async setIntentStatus(intentId: string, status: IntentStatus): Promise<void> {
    await this.#call<null>('setIntentStatus', intentId, status);
  }

  async getIntent(intentId: string): Promise<Intent | null> {
    return this.#call<Intent | null>('getIntent', intentId);
  }

  async pendingIntentsFor(normKey: string): Promise<Intent[]> {
    return this.#call<Intent[]>('pendingIntentsFor', normKey);
  }

  // --- claims

  async grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): Promise<GrantResult> {
    return this.#call<GrantResult>('grantClaims', input);
  }

  async releaseClaims(intentId: string): Promise<string[]> {
    return this.#call<string[]>('releaseClaims', intentId);
  }

  // --- reads that bear on a verdict
  //
  // `now` is dropped on purpose. These two are the only methods where a client
  // could substitute its own clock for the relay's, and the whole point of
  // this backend is that it cannot.

  async activeScopes(opts?: { excludeAgentId?: string; now?: number }): Promise<HeldScope[]> {
    const forwarded =
      opts?.excludeAgentId !== undefined ? { excludeAgentId: opts.excludeAgentId } : {};
    return this.#call<HeldScope[]>('activeScopes', forwarded);
  }

  async scopeHolders(normKey: string, _now?: number): Promise<HeldScope[]> {
    return this.#call<HeldScope[]>('scopeHolders', normKey);
  }

  // --- conflicts

  async recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): Promise<string> {
    return this.#call<string>('recordConflict', conflict, incomingAgentId, incomingIntentId);
  }

  // --- decisions

  async decisionsFor(normKeys: readonly string[]): Promise<Decision[]> {
    return this.#call<Decision[]>('decisionsFor', normKeys);
  }

  async addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Promise<Decision> {
    return this.#call<Decision>('addDecision', input);
  }

  // --- mission

  async setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Promise<Decision> {
    return this.#call<Decision>('setMission', input);
  }

  async getMission(): Promise<Mission | null> {
    return this.#call<Mission | null>('getMission');
  }

  // --- the agent network
  //
  // Each of these is one `#call`, like everything above it. The identity rule
  // that keeps an agent from sending mail as somebody else is declared in
  // `wire.ts` and enforced by the relay, not re-checked here: a client cannot
  // be the thing that decides whether to trust itself.

  async agentsByName(name: string): Promise<Agent[]> {
    return this.#call<Agent[]>('agentsByName', name);
  }

  async sendMessage(input: {
    fromAgentId: string;
    toAgentId?: string | null;
    kind?: MessageRow['kind'];
    subject: string;
    body: string;
    threadId?: string;
  }): Promise<MessageRow> {
    return this.#call<MessageRow>('sendMessage', input);
  }

  async undeliveredFor(agentId: string): Promise<MessageRow[]> {
    return this.#call<MessageRow[]>('undeliveredFor', agentId);
  }

  async messages(sinceMs?: number, limit?: number): Promise<MessageRow[]> {
    return this.#call<MessageRow[]>('messages', sinceMs, limit);
  }

  async markDelivered(messageId: string, toAgentId: string): Promise<void> {
    await this.#call<null>('markDelivered', messageId, toAgentId);
  }

  async setBoundary(input: {
    agentId: string;
    role?: string | null;
    summary: string;
    allow?: readonly string[];
    deny?: readonly string[];
    actions?: readonly string[];
    source: AgentBoundary['source'];
  }): Promise<AgentBoundary> {
    return this.#call<AgentBoundary>('setBoundary', input);
  }

  async getBoundary(agentId: string): Promise<AgentBoundary | null> {
    return this.#call<AgentBoundary | null>('getBoundary', agentId);
  }

  async requestAgent(input: {
    requestedBy: string;
    role: string;
    reason: string;
    prompt: string;
  }): Promise<AgentRequestRow> {
    return this.#call<AgentRequestRow>('requestAgent', input);
  }

  async pendingAgentRequests(): Promise<AgentRequestRow[]> {
    return this.#call<AgentRequestRow[]>('pendingAgentRequests');
  }

  async postPlan(input: {
    postedBy: string;
    items: ReadonlyArray<{
      step: number;
      title: string;
      detail?: string;
      role?: string | null;
      scopes?: readonly string[];
      dependsOn?: readonly number[];
    }>;
  }): Promise<WorkItem[]> {
    return this.#call<WorkItem[]>('postPlan', input);
  }

  async workItems(): Promise<WorkItem[]> {
    return this.#call<WorkItem[]>('workItems');
  }

  async workItemsSince(sinceMs: number): Promise<WorkItem[]> {
    return this.#call<WorkItem[]>('workItemsSince', sinceMs);
  }

  async updateWorkItem(input: {
    id: string;
    state?: WorkState;
    assignee?: string | null;
    result?: string | null;
    blocker?: string | null;
    actor: string;
  }): Promise<WorkItem | null> {
    return this.#call<WorkItem | null>('updateWorkItem', input);
  }

  async openAsksFor(agentId: string): Promise<MessageRow[]> {
    return this.#call<MessageRow[]>('openAsksFor', agentId);
  }

  async threadAnswered(threadId: string): Promise<boolean> {
    return this.#call<boolean>('threadAnswered', threadId);
  }

  async threadSendCount(threadId: string, agentId: string): Promise<number> {
    return this.#call<number>('threadSendCount', threadId, agentId);
  }

  async hasProgressSinceLastMessage(agentId: string): Promise<boolean> {
    return this.#call<boolean>('hasProgressSinceLastMessage', agentId);
  }

  // --- audit

  async appendEvent(actor: string, type: string, payload: unknown): Promise<number> {
    return this.#call<number>('appendEvent', actor, type, payload);
  }

  /**
   * Nothing to close. There is no connection pool and no local state, which is
   * the same reason there is no cache to flush.
   */
  async close(): Promise<void> {
    /* no-op */
  }
}

/** Walks an error's `cause` chain for a system error code. */
function causeCode(err: unknown): string | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const name = (current as { name?: unknown }).name;
    if (name === 'TimeoutError' || name === 'AbortError') return 'ETIMEDOUT';
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Turns one relay response into a value or an error.
 *
 * A non-2xx throws a `RelayError` carrying the relay's own `error` and `hint`
 * verbatim, so the formatted conflict text the relay produced reaches the
 * agent intact.
 */
async function readResult<T>(response: Response, method: string): Promise<T> {
  let payload: RelayResponse | null = null;
  try {
    payload = (await response.json()) as RelayResponse;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const message =
      typeof payload?.error === 'string' && payload.error !== ''
        ? payload.error
        : `the relay refused ${method} with HTTP ${response.status}`;
    const hint =
      typeof payload?.hint === 'string' && payload.hint !== ''
        ? payload.hint
        : 'The relay reported no further detail. Check the relay log.';
    throw new RelayError(response.status, message, hint);
  }

  if (payload === null) {
    throw new RelayError(
      response.status,
      `the relay answered ${method} with a body that is not JSON`,
      'The URL may not be an avise relay. Check --relay.',
    );
  }
  if (typeof payload.error === 'string' && payload.error !== '') {
    throw new RelayError(
      response.status,
      payload.error,
      typeof payload.hint === 'string' ? payload.hint : 'The relay reported no further detail.',
    );
  }
  return payload.result as T;
}
