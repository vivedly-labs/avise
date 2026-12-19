import type {
  Conflict,
  Decision,
  HeldScope,
  IntentStatus,
  Mission,
  Scope,
} from '@avise/core';
import {
  openLedger,
  type Agent,
  type AgentBoundary,
  type AgentRequestRow,
  type GrantResult,
  type Intent,
  type Ledger,
  type MessageRow,
  type WorkItem,
  type WorkState,
} from '@avise/ledger';
import { hashToken, newToken } from '../auth.js';
import type { LedgerBackend } from './types.js';

/**
 * The local backend: a `LedgerBackend` backed by the SQLite ledger in this
 * repository.
 *
 * This is the only file in `packages/server` that imports `@avise/ledger` as a
 * value. Everything else — the tools, the MCP wiring, the transports — depends
 * on the `LedgerBackend` interface alone.
 *
 * Every method delegates without adding behaviour. A backend that interprets
 * calls differently from the ledger would be a behaviour change dressed up as
 * an abstraction. The methods are `async` only because the seam is (a remote
 * implementation cannot be synchronous); the ledger calls inside them are the
 * same synchronous SQLite calls as before, so a promise here resolves in a
 * microtask and never waits on anything.
 */
export class LocalBackend implements LedgerBackend {
  /** The underlying ledger. Exposed for `avise doctor` and tests, not for tools. */
  readonly ledger: Ledger;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  /** Opens the SQLite ledger at `dbPath`. `:memory:` is accepted. */
  static open(dbPath: string): LocalBackend {
    return new LocalBackend(openLedger(dbPath));
  }

  // --- clock

  /** This process's clock, which is also the one that stamps the lease rows. */
  async now(): Promise<number> {
    return Date.now();
  }

  // --- agents

  async registerAgent(input: {
    name: string;
    model?: string;
    worktreePath?: string;
  }): Promise<Agent> {
    return this.ledger.registerAgent(input);
  }

  async touchAgent(agentId: string): Promise<void> {
    this.ledger.touchAgent(agentId);
  }

  async getAgent(agentId: string): Promise<Agent | null> {
    return this.ledger.getAgent(agentId);
  }

  async agentsByName(name: string): Promise<Agent[]> {
    return this.ledger.agentsByName(name);
  }

  /**
   * Generates the token here and stores only its hash, so the plaintext never
   * leaves this process except in the `register_agent` response.
   */
  async issueAgentToken(agentId: string): Promise<string> {
    const token = newToken();
    this.ledger.setAgentTokenHash(agentId, hashToken(token));
    return token;
  }

  // --- credentials

  async setAgentTokenHash(agentId: string, tokenSha256: string): Promise<void> {
    this.ledger.setAgentTokenHash(agentId, tokenSha256);
  }

  async agentIdForTokenHash(tokenSha256: string): Promise<string | null> {
    return this.ledger.agentIdForTokenHash(tokenSha256);
  }

  async hasAgentToken(agentId: string): Promise<boolean> {
    return this.ledger.hasAgentToken(agentId);
  }

  async setServerSecretHash(name: string, secretSha256: string): Promise<void> {
    this.ledger.setServerSecretHash(name, secretSha256);
  }

  async serverSecretHash(name: string): Promise<string | null> {
    return this.ledger.serverSecretHash(name);
  }

  // --- intents

  async createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Promise<Intent> {
    return this.ledger.createIntent(input);
  }

  async setIntentStatus(intentId: string, status: IntentStatus): Promise<void> {
    this.ledger.setIntentStatus(intentId, status);
  }

  async getIntent(intentId: string): Promise<Intent | null> {
    return this.ledger.getIntent(intentId);
  }

  async pendingIntentsFor(normKey: string): Promise<Intent[]> {
    return this.ledger.pendingIntentsFor(normKey);
  }

  // --- claims

  async grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): Promise<GrantResult> {
    return this.ledger.grantClaims(input);
  }

  async releaseClaims(intentId: string): Promise<string[]> {
    return this.ledger.releaseClaims(intentId);
  }

  // --- reads that bear on a verdict

  async activeScopes(opts?: { excludeAgentId?: string; now?: number }): Promise<HeldScope[]> {
    return this.ledger.activeScopes(opts);
  }

  async scopeHolders(normKey: string, now?: number): Promise<HeldScope[]> {
    return this.ledger.scopeHolders(normKey, now);
  }

  // --- conflicts

  async recordConflict(
    conflict: Conflict,
    incomingAgentId: string,
    incomingIntentId: string | null,
  ): Promise<string> {
    return this.ledger.recordConflict(conflict, incomingAgentId, incomingIntentId);
  }

  // --- decisions

  async decisionsFor(normKeys: readonly string[]): Promise<Decision[]> {
    return this.ledger.decisionsFor(normKeys);
  }

  async addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Promise<Decision> {
    return this.ledger.addDecision(input);
  }

  // --- mission

  async setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Promise<Decision> {
    return this.ledger.setMission(input);
  }

  async getMission(): Promise<Mission | null> {
    return this.ledger.getMission();
  }
  // --- the agent network

  async sendMessage(input: {
    fromAgentId: string;
    toAgentId?: string | null;
    kind?: MessageRow['kind'];
    subject: string;
    body: string;
    threadId?: string;
  }): Promise<MessageRow> {
    return this.ledger.sendMessage(input);
  }

  async undeliveredFor(agentId: string): Promise<MessageRow[]> {
    return this.ledger.undeliveredFor(agentId);
  }

  async messages(sinceMs = 0, limit = 500): Promise<MessageRow[]> {
    return this.ledger.messages(sinceMs, limit);
  }

  async markDelivered(messageId: string, toAgentId: string): Promise<void> {
    this.ledger.markDelivered(messageId, toAgentId);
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
    return this.ledger.setBoundary(input);
  }

  async getBoundary(agentId: string): Promise<AgentBoundary | null> {
    return this.ledger.getBoundary(agentId);
  }

  async requestAgent(input: {
    requestedBy: string;
    role: string;
    reason: string;
    prompt: string;
  }): Promise<AgentRequestRow> {
    return this.ledger.requestAgent(input);
  }

  async pendingAgentRequests(): Promise<AgentRequestRow[]> {
    return this.ledger.pendingAgentRequests();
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
    return this.ledger.postPlan(input);
  }

  async workItems(): Promise<WorkItem[]> {
    return this.ledger.workItems();
  }

  async workItemsSince(sinceMs: number): Promise<WorkItem[]> {
    return this.ledger.workItemsSince(sinceMs);
  }

  async updateWorkItem(input: {
    id: string;
    state?: WorkState;
    assignee?: string | null;
    result?: string | null;
    blocker?: string | null;
    actor: string;
  }): Promise<WorkItem | null> {
    return this.ledger.updateWorkItem(input);
  }

  async openAsksFor(agentId: string): Promise<MessageRow[]> {
    return this.ledger.openAsksFor(agentId);
  }

  async threadAnswered(threadId: string): Promise<boolean> {
    return this.ledger.threadAnswered(threadId);
  }

  async threadSendCount(threadId: string, agentId: string): Promise<number> {
    return this.ledger.threadSendCount(threadId, agentId);
  }

  async hasProgressSinceLastMessage(agentId: string): Promise<boolean> {
    return this.ledger.hasProgressSinceLastMessage(agentId);
  }

  async appendEvent(actor: string, type: string, payload: unknown): Promise<number> {
    return this.ledger.appendEvent(actor, type, payload);
  }

  async close(): Promise<void> {
    this.ledger.close();
  }
}
