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

/**
 * The seam between the avise tools and whatever stores the ledger.
 *
 * This is a consumer-defined interface: it covers exactly the surface
 * `AviseTools` already calls and nothing more, so the tools can be driven by a
 * local SQLite ledger or by a remote relay without touching a line of tool
 * logic. `backend/local.ts` and `backend/remote.ts` are the two
 * implementations, and the shared suite in `tools.shared.ts` holds them to
 * byte-identical verdicts.
 *
 * **Why every method returns a promise.** The first version of this interface
 * was synchronous, which admitted exactly one implementation: a backend that
 * reaches a relay over the network returns a promise or it returns nothing.
 * The alternatives were worse. Blocking on the request serialises every agent
 * behind every round trip. Returning `T | Promise<T>` compiles for a caller
 * who forgets to await — it works against SQLite and breaks against the
 * relay, which is the failure a compiler should be catching rather than a
 * reviewer. So: promises everywhere, and `LocalBackend` resolves them
 * immediately. One consequence, accepted: a raw `Ledger` no longer satisfies
 * this interface structurally, so callers wrap it in `LocalBackend`, which is
 * what `LocalBackend` is for.
 *
 * Note on imports: the row shapes come from `@avise/ledger` as **type-only**
 * imports, which `verbatimModuleSyntax` erases, so nothing here pulls the
 * ledger — or SQLite — in at runtime. They are the domain's row shapes, which
 * every backend speaks, not an implementation detail of one. `@avise/ledger`
 * does not import the server, so there is no cycle in either direction.
 */
export interface LedgerBackend {
  /**
   * The authoritative clock for this backend, in epoch ms.
   *
   * Every verdict, duration and lease-expiry check in one tool call reads a
   * single instant from here, rather than calling `Date.now()` at each site.
   * For `LocalBackend` that is `Date.now()` and the change is cosmetic. For
   * `RemoteBackend` it is the relay's clock, and it is the whole point: the
   * lease rows were stamped by the relay, so a client that timed them by its
   * own clock would disagree with the relay about whether a lease had expired
   * — and two machines with skewed clocks would disagree with each other.
   * There is one clock, and it belongs to whoever holds the ledger.
   */
  now(): Promise<number>;

  // --- agents
  registerAgent(input: {
    name: string;
    model?: string;
    worktreePath?: string;
  }): Promise<Agent>;
  touchAgent(agentId: string): Promise<void>;
  getAgent(agentId: string): Promise<Agent | null>;
  /** Registrations under one name, newest first. For addressing a message. */
  agentsByName(name: string): Promise<Agent[]>;

  /**
   * Issues this agent's bearer token and returns the plaintext, once.
   *
   * Generation lives behind the seam rather than in the tools because the two
   * backends must do it in different places. `LocalBackend` generates and
   * hashes in-process. `RemoteBackend` has the relay generate and hash, and
   * returns what the relay sends back: the plaintext crosses the authenticated
   * boundary exactly once, as the `register_agent` response already does, and
   * no token hash is ever a wire argument. That last property is what keeps
   * `setAgentTokenHash` off the relay's RPC surface — see `backend/wire.ts`.
   *
   * Only the hash is persisted, by either backend. A relay refuses to issue a
   * second credential for an agent that already has one, so a token cannot be
   * rebound; an agent that loses its token registers again, which the ledger
   * answers with a new agent row and a new id.
   */
  issueAgentToken(agentId: string): Promise<string>;

  // --- credentials
  //
  // Hashes only. A backend never sees a plaintext token except as an argument
  // it hashes away: that is auth.ts's job, and these are auth.ts's store.
  //
  // These four are relay-local by definition. `checkAuth` and
  // `establishJoinToken` call them in the process that holds the ledger, and
  // `backend/wire.ts` marks every one of them as never exposed over HTTP:
  // `setAgentTokenHash(someoneElse, sha256(myToken))` from a client would make
  // a valid credential resolve to another agent, which is precisely the
  // property `auth.ts` exists to guarantee against. `RemoteBackend` therefore
  // refuses them rather than inventing a wire call.
  setAgentTokenHash(agentId: string, tokenSha256: string): Promise<void>;
  agentIdForTokenHash(tokenSha256: string): Promise<string | null>;
  hasAgentToken(agentId: string): Promise<boolean>;
  setServerSecretHash(name: string, secretSha256: string): Promise<void>;
  serverSecretHash(name: string): Promise<string | null>;

  // --- intents
  createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Promise<Intent>;
  setIntentStatus(intentId: string, status: IntentStatus): Promise<void>;
  getIntent(intentId: string): Promise<Intent | null>;
  pendingIntentsFor(normKey: string): Promise<Intent[]>;

  // --- claims
  grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): Promise<GrantResult>;
  releaseClaims(intentId: string): Promise<string[]>;

  // --- reads that bear on a verdict
  //
  // `now` is passed by the tools and honoured by a local backend. A remote one
  // MUST drop it and let the relay stamp its own clock; see `now()` above.
  activeScopes(opts?: { excludeAgentId?: string; now?: number }): Promise<HeldScope[]>;
  scopeHolders(normKey: string, now?: number): Promise<HeldScope[]>;

  // --- conflicts
  recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): Promise<string>;

  // --- decisions
  decisionsFor(normKeys: readonly string[]): Promise<Decision[]>;
  addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Promise<Decision>;

  // --- mission
  setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Promise<Decision>;
  getMission(): Promise<Mission | null>;

  // --- the agent network
  //
  // Messaging, boundaries and fleet requests sit behind the same seam as
  // everything else, for the same reason: a backend that is reached over a
  // network has to be able to carry them, and a tool that reached past the
  // seam for one of them would work locally and fail there.

  sendMessage(input: {
    fromAgentId: string;
    toAgentId?: string | null;
    kind?: MessageRow['kind'];
    subject: string;
    body: string;
    threadId?: string;
  }): Promise<MessageRow>;
  undeliveredFor(agentId: string): Promise<MessageRow[]>;
  messages(sinceMs?: number, limit?: number): Promise<MessageRow[]>;
  markDelivered(messageId: string, toAgentId: string): Promise<void>;

  setBoundary(input: {
    agentId: string;
    role?: string | null;
    summary: string;
    allow?: readonly string[];
    deny?: readonly string[];
    actions?: readonly string[];
    source: AgentBoundary['source'];
  }): Promise<AgentBoundary>;
  getBoundary(agentId: string): Promise<AgentBoundary | null>;

  requestAgent(input: {
    requestedBy: string;
    role: string;
    reason: string;
    prompt: string;
  }): Promise<AgentRequestRow>;
  pendingAgentRequests(): Promise<AgentRequestRow[]>;

  // --- the work ledger
  //
  // On the seam for the same reason the network is: the planner that posts
  // the plan and the coding agent that advances a step may be on different
  // machines, and a plan only one of them can read is not a plan.

  postPlan(input: {
    postedBy: string;
    items: ReadonlyArray<{
      step: number;
      title: string;
      detail?: string;
      role?: string | null;
      scopes?: readonly string[];
      dependsOn?: readonly number[];
    }>;
  }): Promise<WorkItem[]>;
  workItems(): Promise<WorkItem[]>;
  workItemsSince(sinceMs: number): Promise<WorkItem[]>;
  updateWorkItem(input: {
    id: string;
    state?: WorkState;
    assignee?: string | null;
    result?: string | null;
    blocker?: string | null;
    actor: string;
  }): Promise<WorkItem | null>;

  // --- the reads the loop gate gets its answers from
  openAsksFor(agentId: string): Promise<MessageRow[]>;
  threadAnswered(threadId: string): Promise<boolean>;
  threadSendCount(threadId: string, agentId: string): Promise<number>;
  hasProgressSinceLastMessage(agentId: string): Promise<boolean>;

  // --- audit
  appendEvent(actor: string, type: string, payload: unknown): Promise<number>;

  close(): Promise<void>;
}

/**
 * Which backend to build.
 *
 * `--db <path>` yields `local`; `--relay <url> --token <tok>` yields `remote`.
 * The tagged union keeps `createBackend`'s switch exhaustive, so a third kind
 * makes the compiler point at every place that has to learn about it.
 */
export type BackendConfig =
  | { kind: 'local'; dbPath: string }
  | {
      kind: 'remote';
      /** The relay's base URL, e.g. `http://relay.internal:7391`. */
      url: string;
      /**
       * The relay's join token. Enrolment presents this; the per-agent token
       * that `issueAgentToken` returns is adopted for every later call.
       */
      token: string;
    };
