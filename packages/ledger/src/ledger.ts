import { MISSION_TITLE, type Conflict, type HeldScope, type IntentStatus, type Operation, type Scope, type ScopeKind } from '@avise/core';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EventType } from './events.js';
import type {
  Agent,
  AgentBoundary,
  AgentRequestRow,
  ClaimRow,
  ConflictRow,
  Decision,
  DeniedClaim,
  EventRow,
  GrantResult,
  Intent,
  LedgerStatus,
  MessageRow,
  Mission,
  WorkItem,
  WorkState,
} from './types.js';

/** Default lease length, in seconds. Overridden by `.avise/policy.toml`. */
export const DEFAULT_LEASE_SECONDS = 1800;

/**
 * How long a lapsed claim stays visible to `activeScopes`. Expired claims no
 * longer block, but an agent still needs to know someone was recently working
 * here — that is the difference between `clear` and `warn`.
 */
export const EXPIRED_GRACE_MS = 6 * 60 * 60 * 1000;

const EXPIRING_SOON_MS = 5 * 60 * 1000;

function schemaSql(): string {
  // packages/core ships schema.sql as a data asset; reading it here keeps all
  // filesystem access out of core.
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, '..', '..', 'core', 'dist', 'schema.sql'),
    join(here, '..', 'node_modules', '@avise', 'core', 'dist', 'schema.sql'),
    join(here, '..', '..', '..', 'node_modules', '@avise', 'core', 'dist', 'schema.sql'),
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate, 'utf8');
    } catch {
      // try the next layout
    }
  }
  throw new Error(
    `avise: could not locate @avise/core schema.sql. Looked in:\n  ${candidates.join('\n  ')}\n` +
      'Run `npm run build` at the repo root.',
  );
}

interface WorkItemRowRaw {
  id: string;
  step: number;
  title: string;
  detail: string;
  state: WorkState;
  role: string | null;
  assignee: string | null;
  scopes: string;
  depends_on: string;
  result: string | null;
  blocker: string | null;
  posted_by: string;
  created_at: number;
  updated_at: number;
}

interface AgentRowRaw {
  id: string;
  name: string;
  model: string | null;
  worktree_path: string | null;
  registered_at: number;
  last_seen_at: number;
}

interface IntentRowRaw {
  id: string;
  agent_id: string;
  task: string | null;
  summary: string;
  status: IntentStatus;
  created_at: number;
  updated_at: number;
}

interface ScopeRowRaw {
  raw: string;
  kind: string;
  key: string;
  norm_key: string;
  operation: string;
}

interface ClaimRowRaw extends ScopeRowRaw {
  id: string;
  agent_id: string;
  intent_id: string;
  status: 'held' | 'released' | 'expired';
  granted_at: number;
  expires_at: number;
  released_at: number | null;
}

interface HeldScopeRowRaw extends ClaimRowRaw {
  agent_name: string | null;
  intent_summary: string | null;
}

interface ConflictRowRaw {
  id: string;
  norm_key: string;
  verdict: 'warn' | 'block';
  rule: string;
  reason: string;
  incoming_agent_id: string;
  incoming_intent_id: string | null;
  incoming_raw: string;
  incoming_operation: string;
  holder_agent_id: string;
  holder_intent_id: string | null;
  holder_raw: string;
  holder_operation: string;
  detected_at: number;
  resolved_at: number | null;
  resolution: string | null;
  resolved_by: string | null;
}

interface DecisionRowRaw {
  id: string;
  title: string;
  body: string;
  scope_keys: string;
  author_agent: string | null;
  supersedes: string | null;
  created_at: number;
}

function toScope(row: ScopeRowRaw): Scope {
  return Object.freeze({
    raw: row.raw,
    kind: row.kind as ScopeKind,
    key: row.key,
    normKey: row.norm_key,
    operation: row.operation as Operation,
  });
}

function toAgent(row: AgentRowRaw): Agent {
  return {
    id: row.id,
    name: row.name,
    model: row.model,
    worktreePath: row.worktree_path,
    registeredAt: row.registered_at,
    lastSeenAt: row.last_seen_at,
  };
}

function toClaim(row: ClaimRowRaw): ClaimRow {
  return {
    id: row.id,
    agentId: row.agent_id,
    intentId: row.intent_id,
    raw: row.raw,
    kind: row.kind as ScopeKind,
    key: row.key,
    normKey: row.norm_key,
    operation: row.operation as Operation,
    status: row.status,
    grantedAt: row.granted_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
  };
}

function toHeldScope(row: HeldScopeRowRaw): HeldScope {
  return {
    claimId: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name ?? row.agent_id,
    intentId: row.intent_id,
    intentSummary: row.intent_summary ?? undefined,
    scope: toScope(row),
    status: row.status,
    grantedAt: row.granted_at,
    expiresAt: row.expires_at,
  };
}

function toConflictRow(row: ConflictRowRaw): ConflictRow {
  return {
    id: row.id,
    normKey: row.norm_key,
    verdict: row.verdict,
    rule: row.rule,
    reason: row.reason,
    incomingAgentId: row.incoming_agent_id,
    incomingIntentId: row.incoming_intent_id,
    incomingRaw: row.incoming_raw,
    incomingOperation: row.incoming_operation as Operation,
    holderAgentId: row.holder_agent_id,
    holderIntentId: row.holder_intent_id,
    holderRaw: row.holder_raw,
    holderOperation: row.holder_operation as Operation,
    detectedAt: row.detected_at,
    resolvedAt: row.resolved_at,
    resolution: row.resolution,
    resolvedBy: row.resolved_by,
  };
}

function toDecision(row: DecisionRowRaw): Decision {
  let scopeKeys: string[] = [];
  try {
    const parsed: unknown = JSON.parse(row.scope_keys);
    if (Array.isArray(parsed)) scopeKeys = parsed.map((k) => String(k));
  } catch {
    scopeKeys = [];
  }
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    scopeKeys,
    authorAgent: row.author_agent,
    supersedes: row.supersedes,
    createdAt: row.created_at,
  };
}

interface MessageRowRaw {
  id: string;
  thread_id: string;
  from_agent_id: string;
  to_agent_id: string | null;
  kind: string;
  subject: string;
  body: string;
  sent_at: number;
  delivered_at: number | null;
  read_at: number | null;
  blocked_at: number | null;
  blocked_why: string | null;
}

interface BoundaryRowRaw {
  agent_id: string;
  role: string | null;
  summary: string;
  allow: string;
  deny: string;
  actions: string;
  source: string;
  created_at: number;
  updated_at: number;
}

interface AgentRequestRowRaw {
  id: string;
  requested_by: string;
  role: string;
  reason: string;
  prompt: string;
  status: string;
  fulfilled_by: string | null;
  detail: string | null;
  requested_at: number;
  decided_at: number | null;
}

/**
 * A stored work item, with its two JSON columns parsed defensively.
 *
 * A scopes column that fails to parse yields an empty list rather than
 * throwing: one malformed row must not make the whole plan unreadable, and a
 * step with no scopes is merely unclaimable, which is visible and safe.
 */
function toWorkItem(row: WorkItemRowRaw): WorkItem {
  const list = (raw: string): string[] => {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
    } catch {
      return [];
    }
  };
  return {
    id: row.id,
    step: row.step,
    title: row.title,
    detail: row.detail,
    state: row.state,
    role: row.role,
    assignee: row.assignee,
    scopes: list(row.scopes),
    dependsOn: list(row.depends_on),
    result: row.result,
    blocker: row.blocker,
    postedBy: row.posted_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMessage(row: MessageRowRaw): MessageRow {
  return {
    id: row.id,
    threadId: row.thread_id,
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id,
    kind: row.kind as MessageRow['kind'],
    subject: row.subject,
    body: row.body,
    sentAt: row.sent_at,
    deliveredAt: row.delivered_at,
    readAt: row.read_at,
    blockedAt: row.blocked_at,
    blockedWhy: row.blocked_why,
  };
}

/**
 * A stored boundary, with its JSON columns parsed defensively.
 *
 * A boundary that fails to parse must not read as an empty allow-list: an
 * empty allow-list is itself a meaningful, very restrictive boundary, and
 * silently imposing one because of a corrupt row would look like the agent
 * being refused everything for no stated reason. A parse failure yields an
 * empty list for that column only, and the summary still says what the
 * boundary was meant to be.
 */
function jsonList(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function toBoundary(row: BoundaryRowRaw): AgentBoundary {
  return {
    agentId: row.agent_id,
    role: row.role,
    summary: row.summary,
    allow: jsonList(row.allow),
    deny: jsonList(row.deny),
    actions: jsonList(row.actions),
    source: row.source as AgentBoundary['source'],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toAgentRequest(row: AgentRequestRowRaw): AgentRequestRow {
  return {
    id: row.id,
    requestedBy: row.requested_by,
    role: row.role,
    reason: row.reason,
    prompt: row.prompt,
    status: row.status as AgentRequestRow['status'],
    fulfilledBy: row.fulfilled_by,
    detail: row.detail,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
  };
}

interface MissionBody {
  goal: string;
  constraints: string[];
  nonGoals: string[];
}

function parseMissionBody(body: string): MissionBody {
  try {
    const parsed = JSON.parse(body) as Partial<MissionBody>;
    return {
      goal: typeof parsed.goal === 'string' ? parsed.goal : '',
      constraints: Array.isArray(parsed.constraints) ? parsed.constraints.map(String) : [],
      nonGoals: Array.isArray(parsed.nonGoals) ? parsed.nonGoals.map(String) : [],
    };
  } catch {
    // A mission written by hand into the ledger: treat the whole body as goal.
    return { goal: body, constraints: [], nonGoals: [] };
  }
}

export class Ledger {
  readonly db: DatabaseSync;
  readonly path: string;
  #txDepth = 0;

  constructor(dbPath: string) {
    this.path = dbPath;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(schemaSql());
  }

  // ---------------------------------------------------------------- events

  /**
   * Appends to the audit log. The events table is append-only — the schema
   * carries triggers that abort any UPDATE or DELETE against it.
   */
  appendEvent(actor: string, type: EventType | string, payload: unknown): number {
    const info = this.db
      .prepare('INSERT INTO events (at, actor, type, payload) VALUES (?, ?, ?, ?)')
      .run(Date.now(), actor, type, JSON.stringify(payload ?? null));
    return Number(info.lastInsertRowid);
  }

  events(sinceSeq = 0): EventRow[] {
    const rows = this.db
      .prepare('SELECT seq, at, actor, type, payload FROM events WHERE seq > ? ORDER BY seq ASC')
      .all(sinceSeq) as Array<{
      seq: number;
      at: number;
      actor: string;
      type: string;
      payload: string;
    }>;
    return rows.map((r) => ({
      seq: r.seq,
      at: r.at,
      actor: r.actor,
      type: r.type,
      payload: parsePayload(r.payload),
    }));
  }

  // ---------------------------------------------------------------- agents

  registerAgent(input: { name: string; model?: string; worktreePath?: string }): Agent {
    const now = Date.now();
    const agent: Agent = {
      id: randomUUID(),
      name: input.name,
      model: input.model ?? null,
      worktreePath: input.worktreePath ?? null,
      registeredAt: now,
      lastSeenAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO agents (id, name, model, worktree_path, registered_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(agent.id, agent.name, agent.model, agent.worktreePath, now, now);
    this.appendEvent(agent.id, 'agent.registered', {
      name: agent.name,
      model: agent.model,
      worktreePath: agent.worktreePath,
    });
    return agent;
  }

  touchAgent(agentId: string): void {
    this.db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run(Date.now(), agentId);
  }

  // ------------------------------------------------------------ credentials
  //
  // The ledger stores credential HASHES and nothing else. It never generates a
  // token and never sees a plaintext one except as an argument it immediately
  // hashes away — generation lives in packages/server/src/auth.ts, which is the
  // single place that handles secret material.

  /**
   * Records the sha256 of an agent's bearer token, replacing any previous one.
   *
   * Takes the hash, not the token: a caller that cannot produce a hash has no
   * business issuing a credential, and this way no secret ever crosses into
   * the storage layer.
   */
  setAgentTokenHash(agentId: string, tokenSha256: string): void {
    this.db
      .prepare(
        `INSERT INTO agent_tokens (agent_id, token_sha256, issued_at, last_used_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(agent_id) DO UPDATE SET token_sha256 = excluded.token_sha256,
                                             issued_at    = excluded.issued_at,
                                             last_used_at = NULL`,
      )
      .run(agentId, tokenSha256, Date.now());
    // Deliberately records that a credential exists, never its value.
    this.appendEvent(agentId, 'agent.token.issued', { agentId });
  }

  /**
   * Resolves a token hash to the agent it belongs to, or null.
   *
   * One indexed probe on a UNIQUE index. Comparing hashes by equality is safe:
   * an attacker who can already supply a candidate hash has the preimage.
   */
  agentIdForTokenHash(tokenSha256: string): string | null {
    const row = this.db
      .prepare('SELECT agent_id FROM agent_tokens WHERE token_sha256 = ?')
      .get(tokenSha256) as { agent_id: string } | undefined;
    if (!row) return null;
    this.db
      .prepare('UPDATE agent_tokens SET last_used_at = ? WHERE agent_id = ?')
      .run(Date.now(), row.agent_id);
    return row.agent_id;
  }

  /** True if this agent has a credential on record. */
  hasAgentToken(agentId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS present FROM agent_tokens WHERE agent_id = ?')
      .get(agentId) as { present: number } | undefined;
    return row !== undefined;
  }

  /** Stores the sha256 of a server-wide secret, such as the join token. */
  setServerSecretHash(name: string, secretSha256: string): void {
    this.db
      .prepare(
        `INSERT INTO server_secrets (name, secret_sha256, created_at, rotated_at)
         VALUES (?, ?, ?, NULL)
         ON CONFLICT(name) DO UPDATE SET secret_sha256 = excluded.secret_sha256,
                                         rotated_at    = ?`,
      )
      .run(name, secretSha256, Date.now(), Date.now());
  }

  /** The stored hash of a server-wide secret, or null if none is set. */
  serverSecretHash(name: string): string | null {
    const row = this.db
      .prepare('SELECT secret_sha256 FROM server_secrets WHERE name = ?')
      .get(name) as { secret_sha256: string } | undefined;
    return row?.secret_sha256 ?? null;
  }

  getAgent(agentId: string): Agent | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as
      | AgentRowRaw
      | undefined;
    return row ? toAgent(row) : null;
  }

  /**
   * Every agent registered under one name, newest first.
   *
   * Names are not unique in the ledger and deliberately so: the same agent
   * relaunched is a new row, and collapsing them would lose the history. A
   * message addressed by name therefore goes to the most recent registration,
   * which is the live one.
   */
  agentsByName(name: string): Agent[] {
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE name = ? ORDER BY registered_at DESC')
      .all(name) as unknown as AgentRowRaw[];
    return rows.map(toAgent);
  }

  agents(): Agent[] {
    const rows = this.db
      .prepare('SELECT * FROM agents ORDER BY registered_at ASC')
      .all() as unknown as AgentRowRaw[];
    return rows.map(toAgent);
  }

  // -------------------------------------------------------- intents, scopes

  createIntent(input: {
    agentId: string;
    task?: string;
    summary: string;
    scopes: readonly Scope[];
    status?: IntentStatus;
  }): Intent {
    const now = Date.now();
    const id = randomUUID();
    const status: IntentStatus = input.status ?? 'open';

    const insertIntent = this.db.prepare(
      `INSERT INTO intents (id, agent_id, task, summary, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertScope = this.db.prepare(
      `INSERT INTO intent_scopes (id, intent_id, raw, kind, key, norm_key, operation, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    this.#tx(() => {
      insertIntent.run(id, input.agentId, input.task ?? null, input.summary, status, now, now);
      for (const scope of input.scopes) {
        insertScope.run(
          randomUUID(),
          id,
          scope.raw,
          scope.kind,
          scope.key,
          scope.normKey,
          scope.operation,
          now,
        );
      }
    });

    this.appendEvent(input.agentId, 'intent.declared', {
      intentId: id,
      task: input.task ?? null,
      summary: input.summary,
      status,
      scopes: input.scopes.map((s) => s.raw),
    });
    this.touchAgent(input.agentId);

    return {
      id,
      agentId: input.agentId,
      task: input.task ?? null,
      summary: input.summary,
      status,
      createdAt: now,
      updatedAt: now,
      scopes: input.scopes.map((s) => ({ ...s })),
    };
  }

  setIntentStatus(intentId: string, status: IntentStatus): void {
    const row = this.db.prepare('SELECT agent_id FROM intents WHERE id = ?').get(intentId) as
      | { agent_id: string }
      | undefined;
    this.db
      .prepare('UPDATE intents SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, Date.now(), intentId);
    this.appendEvent(row?.agent_id ?? 'system', status === 'done' ? 'intent.done' : 'intent.status', {
      intentId,
      status,
    });
  }

  getIntent(intentId: string): Intent | null {
    const row = this.db.prepare('SELECT * FROM intents WHERE id = ?').get(intentId) as
      | IntentRowRaw
      | undefined;
    if (!row) return null;
    return { ...this.#intentFromRow(row) };
  }

  #intentFromRow(row: IntentRowRaw): Intent {
    const scopes = (
      this.db
        .prepare(
          'SELECT raw, kind, key, norm_key, operation FROM intent_scopes WHERE intent_id = ? ORDER BY created_at ASC',
        )
        .all(row.id) as unknown as ScopeRowRaw[]
    ).map(toScope);
    return {
      id: row.id,
      agentId: row.agent_id,
      task: row.task,
      summary: row.summary,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      scopes: scopes.map((s) => ({ ...s })),
    };
  }

  openIntents(): Intent[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM intents WHERE status IN ('open', 'blocked', 'warned') ORDER BY created_at ASC",
      )
      .all() as unknown as IntentRowRaw[];
    return rows.map((r) => this.#intentFromRow(r));
  }

  /** Open intents that declared one of these scopes, whether claimed or not. */
  pendingIntentsFor(normKey: string): Intent[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT i.* FROM intents i
         JOIN intent_scopes s ON s.intent_id = i.id
         WHERE s.norm_key = ? AND i.status IN ('open', 'blocked', 'warned')
         ORDER BY i.created_at ASC`,
      )
      .all(normKey) as unknown as IntentRowRaw[];
    return rows.map((r) => this.#intentFromRow(r));
  }

  // ---------------------------------------------------------------- claims

  /**
   * Grants leases over `scopes`, atomically. Two agents racing for the same
   * scope: exactly one is told `claimed`, the other `denied`. Enforced by the
   * partial unique index on claims(norm_key) WHERE status = 'held', so the
   * guarantee holds across processes, not just within one.
   */
  grantClaims(input: {
    agentId: string;
    intentId: string;
    scopes: readonly Scope[];
    leaseSeconds?: number;
  }): GrantResult {
    const leaseSeconds = input.leaseSeconds ?? DEFAULT_LEASE_SECONDS;

    const result = this.#tx((): { claimed: ClaimRow[]; denied: DeniedClaim[] } => {
      const now = Date.now();
      // Reap inside the same transaction, so a lease that lapsed a moment ago
      // cannot deny a claim that is about to be granted.
      this.#expireStaleLeases(now);

      const expiresAt = now + leaseSeconds * 1000;
      const claimed: ClaimRow[] = [];
      const denied: DeniedClaim[] = [];

      const findHeld = this.db.prepare(
        `SELECT c.*, a.name AS agent_name FROM claims c
         LEFT JOIN agents a ON a.id = c.agent_id
         WHERE c.norm_key = ? AND c.status = 'held'`,
      );
      const refresh = this.db.prepare(
        'UPDATE claims SET expires_at = ?, operation = ?, raw = ? WHERE id = ?',
      );
      const insert = this.db.prepare(
        `INSERT INTO claims
           (id, agent_id, intent_id, raw, kind, key, norm_key, operation, status, granted_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'held', ?, ?)`,
      );

      for (const scope of input.scopes) {
        const existing = findHeld.get(scope.normKey) as
          | (ClaimRowRaw & { agent_name: string | null })
          | undefined;

        if (existing && existing.agent_id !== input.agentId) {
          denied.push({
            scope: scope.raw,
            holder: existing.agent_name ?? existing.agent_id,
            holderAgentId: existing.agent_id,
            expiresAt: existing.expires_at,
          });
          continue;
        }

        if (existing) {
          // Same agent re-claiming: extend rather than duplicate.
          refresh.run(expiresAt, scope.operation, scope.raw, existing.id);
          claimed.push(
            toClaim({ ...existing, expires_at: expiresAt, operation: scope.operation, raw: scope.raw }),
          );
          continue;
        }

        const id = randomUUID();
        try {
          insert.run(
            id,
            input.agentId,
            input.intentId,
            scope.raw,
            scope.kind,
            scope.key,
            scope.normKey,
            scope.operation,
            now,
            expiresAt,
          );
        } catch (err) {
          // Lost the race against another connection: the unique index fired.
          const winner = findHeld.get(scope.normKey) as
            | (ClaimRowRaw & { agent_name: string | null })
            | undefined;
          if (!winner) throw err;
          denied.push({
            scope: scope.raw,
            holder: winner.agent_name ?? winner.agent_id,
            holderAgentId: winner.agent_id,
            expiresAt: winner.expires_at,
          });
          continue;
        }

        claimed.push({
          id,
          agentId: input.agentId,
          intentId: input.intentId,
          raw: scope.raw,
          kind: scope.kind,
          key: scope.key,
          normKey: scope.normKey,
          operation: scope.operation,
          status: 'held',
          grantedAt: now,
          expiresAt,
          releasedAt: null,
        });
      }

      return { claimed, denied };
    });

    if (result.claimed.length > 0) {
      this.appendEvent(input.agentId, 'claim.granted', {
        intentId: input.intentId,
        leaseSeconds,
        scopes: result.claimed.map((c) => c.raw),
        expiresAt: result.claimed[0]?.expiresAt,
      });
    }
    if (result.denied.length > 0) {
      this.appendEvent(input.agentId, 'claim.denied', {
        intentId: input.intentId,
        denied: result.denied,
      });
    }
    this.touchAgent(input.agentId);

    return result;
  }

  /** Releases every held claim of an intent. Returns the raw scope strings. */
  releaseClaims(intentId: string): string[] {
    const released = this.#tx((): ClaimRowRaw[] => {
      const rows = this.db
        .prepare("SELECT * FROM claims WHERE intent_id = ? AND status = 'held'")
        .all(intentId) as unknown as ClaimRowRaw[];
      if (rows.length > 0) {
        this.db
          .prepare(
            "UPDATE claims SET status = 'released', released_at = ? WHERE intent_id = ? AND status = 'held'",
          )
          .run(Date.now(), intentId);
      }
      return rows;
    });

    if (released.length > 0) {
      this.appendEvent(released[0]!.agent_id, 'claim.released', {
        intentId,
        scopes: released.map((r) => r.raw),
      });
    }
    return released.map((r) => r.raw);
  }

  /**
   * Runs `fn` in a transaction. `node:sqlite` has no transaction helper, so
   * this is the replacement for better-sqlite3's `db.transaction(fn)()`.
   *
   * `BEGIN IMMEDIATE` rather than a deferred `BEGIN`: the writer takes its
   * lock up front, so two processes racing for one scope serialize instead of
   * one discovering mid-transaction that it cannot upgrade. The loser then
   * reads the committed row and hits the partial unique index, which is
   * exactly the clean `denied` path decision 6 describes.
   *
   * Nesting uses a savepoint, because `BEGIN` inside a transaction is an
   * error in SQLite. Nothing nests today; this is here so that a future
   * caller composing two ledger methods gets correct behaviour rather than a
   * confusing throw.
   */
  #tx<T>(fn: () => T): T {
    const nested = this.#txDepth > 0;
    const name = `avise_sp_${this.#txDepth}`;
    this.db.exec(nested ? `SAVEPOINT ${name}` : 'BEGIN IMMEDIATE');
    this.#txDepth += 1;
    try {
      const out = fn();
      this.db.exec(nested ? `RELEASE ${name}` : 'COMMIT');
      return out;
    } catch (err) {
      // A rollback that itself fails must not mask the original error.
      try {
        this.db.exec(nested ? `ROLLBACK TO ${name}` : 'ROLLBACK');
      } catch {
        /* the original error is the one worth reporting */
      }
      throw err;
    } finally {
      this.#txDepth -= 1;
    }
  }

  #expireStaleLeases(now: number): ClaimRowRaw[] {
    const stale = this.db
      .prepare("SELECT * FROM claims WHERE status = 'held' AND expires_at <= ?")
      .all(now) as unknown as ClaimRowRaw[];
    if (stale.length === 0) return stale;
    this.db
      .prepare("UPDATE claims SET status = 'expired' WHERE status = 'held' AND expires_at <= ?")
      .run(now);
    return stale;
  }

  /**
   * Flips lapsed leases from held to expired and records each one.
   * Called at the start of every read that affects a verdict, which is why
   * expiry needs no background timer — and why a crashed agent cannot wedge
   * the repository.
   */
  expireStaleLeases(now: number = Date.now()): number {
    const stale = this.#tx(() => this.#expireStaleLeases(now));
    for (const row of stale) {
      this.appendEvent(row.agent_id, 'claim.expired', {
        claimId: row.id,
        intentId: row.intent_id,
        scope: row.raw,
        grantedAt: row.granted_at,
        expiresAt: row.expires_at,
      });
    }
    return stale.length;
  }

  // ----------------------------------------------------------------- reads

  /**
   * Scopes that bear on a verdict: everything currently held, plus leases that
   * lapsed recently enough to be worth a warning.
   */
  activeScopes(opts: { excludeAgentId?: string; now?: number; graceMs?: number } = {}): HeldScope[] {
    const now = opts.now ?? Date.now();
    this.expireStaleLeases(now);
    const graceMs = opts.graceMs ?? EXPIRED_GRACE_MS;

    const rows = this.db
      .prepare(
        `SELECT c.*, a.name AS agent_name, i.summary AS intent_summary
         FROM claims c
         LEFT JOIN agents a ON a.id = c.agent_id
         LEFT JOIN intents i ON i.id = c.intent_id
         WHERE (c.status = 'held')
            OR (c.status = 'expired' AND c.expires_at >= ?)
         ORDER BY c.granted_at ASC`,
      )
      .all(now - graceMs) as unknown as HeldScopeRowRaw[];

    return rows
      .filter((r) => opts.excludeAgentId === undefined || r.agent_id !== opts.excludeAgentId)
      .map(toHeldScope);
  }

  /** Who holds this exact scope right now. */
  scopeHolders(normKey: string, now: number = Date.now()): HeldScope[] {
    this.expireStaleLeases(now);
    const rows = this.db
      .prepare(
        `SELECT c.*, a.name AS agent_name, i.summary AS intent_summary
         FROM claims c
         LEFT JOIN agents a ON a.id = c.agent_id
         LEFT JOIN intents i ON i.id = c.intent_id
         WHERE c.norm_key = ? AND c.status = 'held'
         ORDER BY c.granted_at ASC`,
      )
      .all(normKey) as unknown as HeldScopeRowRaw[];
    return rows.map(toHeldScope);
  }

  /** Every held claim covering any of these keys, for the guard hook. */
  heldFor(normKeys: readonly string[], now: number = Date.now()): HeldScope[] {
    if (normKeys.length === 0) return [];
    this.expireStaleLeases(now);
    const placeholders = normKeys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT c.*, a.name AS agent_name, i.summary AS intent_summary
         FROM claims c
         LEFT JOIN agents a ON a.id = c.agent_id
         LEFT JOIN intents i ON i.id = c.intent_id
         WHERE c.norm_key IN (${placeholders}) AND c.status = 'held'`,
      )
      .all(...normKeys) as unknown as HeldScopeRowRaw[];
    return rows.map(toHeldScope);
  }

  status(now: number = Date.now()): LedgerStatus {
    this.expireStaleLeases(now);
    const heldScopes = this.activeScopes({ now }).filter((s) => s.status === 'held');
    const openIntents = this.openIntents();
    const agents = this.agents().map((a) => ({
      ...a,
      heldScopes: heldScopes.filter((s) => s.agentId === a.id).length,
      openIntents: openIntents.filter((i) => i.agentId === a.id).length,
    }));

    return {
      agents,
      openIntents,
      heldScopes,
      openConflicts: this.openConflicts(),
      expiringSoon: heldScopes.filter((s) => s.expiresAt - now <= EXPIRING_SOON_MS),
      mission: this.getMission(),
      now,
    };
  }

  // ------------------------------------------------------------- conflicts

  recordConflict(c: Conflict, incomingAgentId: string, incomingIntentId: string | null): string {
    const id = randomUUID();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO conflicts
           (id, norm_key, verdict, rule, reason,
            incoming_agent_id, incoming_intent_id, incoming_raw, incoming_operation,
            holder_agent_id, holder_intent_id, holder_raw, holder_operation, detected_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        c.normKey,
        c.verdict,
        c.rule,
        c.reason,
        incomingAgentId,
        incomingIntentId,
        c.incoming.raw,
        c.incoming.operation,
        c.holder.agentId,
        c.holder.intentId,
        c.holder.scope.raw,
        c.holder.scope.operation,
        now,
      );
    this.appendEvent(incomingAgentId, 'conflict.detected', {
      conflictId: id,
      normKey: c.normKey,
      verdict: c.verdict,
      rule: c.rule,
      incoming: c.incoming.raw,
      holderAgentId: c.holder.agentId,
      holderScope: c.holder.scope.raw,
      intentId: incomingIntentId,
    });
    return id;
  }

  resolveConflict(id: string, resolution: string, resolvedBy: string): void {
    const info = this.db
      .prepare(
        'UPDATE conflicts SET resolved_at = ?, resolution = ?, resolved_by = ? WHERE id = ? AND resolved_at IS NULL',
      )
      .run(Date.now(), resolution, resolvedBy, id);
    if (info.changes === 0) {
      throw new Error(`avise: no open conflict with id ${id}`);
    }
    this.appendEvent(resolvedBy, 'conflict.resolved', { conflictId: id, resolution });
  }

  openConflicts(): ConflictRow[] {
    const rows = this.db
      .prepare('SELECT * FROM conflicts WHERE resolved_at IS NULL ORDER BY detected_at ASC')
      .all() as unknown as ConflictRowRaw[];
    return rows.map(toConflictRow);
  }

  getConflict(id: string): ConflictRow | null {
    const row = this.db.prepare('SELECT * FROM conflicts WHERE id = ?').get(id) as
      | ConflictRowRaw
      | undefined;
    return row ? toConflictRow(row) : null;
  }

  // ------------------------------------------------------------- decisions

  addDecision(input: {
    title: string;
    body: string;
    scopeKeys?: readonly string[];
    authorAgent?: string;
    supersedes?: string;
  }): Decision {
    const now = Date.now();
    const decision: Decision = {
      id: randomUUID(),
      title: input.title,
      body: input.body,
      scopeKeys: [...(input.scopeKeys ?? [])],
      authorAgent: input.authorAgent ?? null,
      supersedes: input.supersedes ?? null,
      createdAt: now,
    };
    this.db
      .prepare(
        `INSERT INTO decisions (id, title, body, scope_keys, author_agent, supersedes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        decision.id,
        decision.title,
        decision.body,
        JSON.stringify(decision.scopeKeys),
        decision.authorAgent,
        decision.supersedes,
        now,
      );
    this.appendEvent(decision.authorAgent ?? 'human', 'decision.added', {
      decisionId: decision.id,
      title: decision.title,
      scopeKeys: decision.scopeKeys,
      supersedes: decision.supersedes,
    });
    return decision;
  }

  /**
   * The decisions that govern these scopes: any whose `scope_keys` overlap,
   * excluding superseded rows and the reserved mission record.
   */
  decisionsFor(normKeys: readonly string[]): Decision[] {
    if (normKeys.length === 0) return [];
    const placeholders = normKeys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT DISTINCT d.* FROM decisions d, json_each(d.scope_keys) j
         WHERE j.value IN (${placeholders})
           AND d.title <> ?
           AND NOT EXISTS (SELECT 1 FROM decisions s WHERE s.supersedes = d.id)
         ORDER BY d.created_at DESC`,
      )
      .all(...normKeys, MISSION_TITLE) as unknown as DecisionRowRaw[];
    return rows.map(toDecision);
  }

  decisions(): Decision[] {
    const rows = this.db
      .prepare('SELECT * FROM decisions WHERE title <> ? ORDER BY created_at DESC')
      .all(MISSION_TITLE) as unknown as DecisionRowRaw[];
    return rows.map(toDecision);
  }

  // --------------------------------------------------------------- mission

  /**
   * Records the mission. Stored as a `decisions` row under the reserved title
   * `__mission__`; a new mission supersedes the old one rather than
   * overwriting it, so the history is always recoverable.
   *
   * avise only *holds* this. It never generates, decomposes or assigns work,
   * and no verdict may ever depend on the text — see docs/decisions.md.
   */
  setMission(input: {
    goal: string;
    constraints?: readonly string[];
    nonGoals?: readonly string[];
    author?: string;
  }): Decision {
    const previous = this.#missionRow();
    const body: MissionBody = {
      goal: input.goal,
      constraints: [...(input.constraints ?? [])],
      nonGoals: [...(input.nonGoals ?? [])],
    };
    const decision = this.addDecision({
      title: MISSION_TITLE,
      body: JSON.stringify(body),
      scopeKeys: [],
      ...(input.author !== undefined ? { authorAgent: input.author } : {}),
      ...(previous !== null ? { supersedes: previous.id } : {}),
    });
    this.appendEvent(input.author ?? 'human', 'mission.set', {
      missionId: decision.id,
      goal: body.goal,
      constraints: body.constraints,
      nonGoals: body.nonGoals,
      supersedes: previous?.id ?? null,
    });
    return decision;
  }

  #missionRow(): DecisionRowRaw | null {
    const row = this.db
      .prepare(
        `SELECT * FROM decisions d
         WHERE d.title = ?
           AND NOT EXISTS (SELECT 1 FROM decisions s WHERE s.supersedes = d.id)
         ORDER BY d.created_at DESC, d.rowid DESC
         LIMIT 1`,
      )
      .get(MISSION_TITLE) as DecisionRowRaw | undefined;
    return row ?? null;
  }

  getMission(): Mission | null {
    const row = this.#missionRow();
    if (!row) return null;
    const body = parseMissionBody(row.body);
    return {
      id: row.id,
      goal: body.goal,
      constraints: body.constraints,
      nonGoals: body.nonGoals,
      setBy: row.author_agent ?? 'human',
      setAt: row.created_at,
    };
  }

  /** Every mission ever set, newest first. History is never discarded. */
  missionHistory(): Decision[] {
    const rows = this.db
      .prepare('SELECT * FROM decisions WHERE title = ? ORDER BY created_at DESC, rowid DESC')
      .all(MISSION_TITLE) as unknown as DecisionRowRaw[];
    return rows.map(toDecision);
  }


  // ------------------------------------------------------- the agent network
  //
  // Three concerns that look separate and are one: a fleet that can talk to
  // itself, bounded so that talking cannot become doing, and able to ask for
  // help rather than silently doing someone else's job.

  /**
   * Send a message from one agent to another, or to the whole fleet.
   *
   * Written as a row *and* an event, deliberately. The row is the inbox: it
   * is mutable state that gets delivered and read and then stops mattering.
   * The event is the transcript: it is what somebody reads tomorrow to work
   * out why the backend agent rewrote the schema, and it survives the inbox
   * being drained. One without the other answers half the question.
   */
  sendMessage(input: {
    fromAgentId: string;
    toAgentId?: string | null;
    kind?: MessageRow['kind'];
    subject: string;
    body: string;
    threadId?: string;
  }): MessageRow {
    const now = Date.now();
    const id = randomUUID();
    const to = input.toAgentId ?? null;
    const kind: MessageRow['kind'] = input.kind ?? (to === null ? 'broadcast' : 'tell');
    const threadId = input.threadId ?? id;
    return this.#tx(() => {
      this.db
        .prepare(
          `INSERT INTO messages
             (id, thread_id, from_agent_id, to_agent_id, kind, subject, body, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, threadId, input.fromAgentId, to, kind, input.subject, input.body, now);
      this.appendEvent(input.fromAgentId, 'message.sent', {
        id,
        threadId,
        to,
        kind,
        subject: input.subject,
        // The body is in the log in full. A truncated audit trail of what one
        // agent told another is the one place a summary is worthless: the
        // detail *is* the instruction that the next agent acted on.
        body: input.body,
      });
      return {
        id,
        threadId,
        fromAgentId: input.fromAgentId,
        toAgentId: to,
        kind,
        subject: input.subject,
        body: input.body,
        sentAt: now,
        deliveredAt: null,
        readAt: null,
        blockedAt: null,
        blockedWhy: null,
      };
    });
  }

  /**
   * Messages waiting for one agent, oldest first.
   *
   * Broadcasts are included, and a broadcast an agent sent itself is not:
   * handing an agent its own announcement back is how a fleet talks itself
   * into a loop.
   */
  undeliveredFor(agentId: string): MessageRow[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
          WHERE delivered_at IS NULL
            AND blocked_at IS NULL
            AND (to_agent_id = ? OR (to_agent_id IS NULL AND from_agent_id <> ?))
          ORDER BY sent_at ASC, rowid ASC`,
      )
      .all(agentId, agentId) as unknown as MessageRowRaw[];
    return rows.map(toMessage);
  }

  /** The whole conversation, newest last. For the comms pane and the scene file. */
  messages(sinceMs = 0, limit = 500): MessageRow[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE sent_at >= ? ORDER BY sent_at ASC, rowid ASC LIMIT ?')
      .all(sinceMs, limit) as unknown as MessageRowRaw[];
    return rows.map(toMessage);
  }

  markDelivered(messageId: string, toAgentId: string): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL')
      .run(now, messageId);
    this.appendEvent(toAgentId, 'message.delivered', { id: messageId });
  }

  /**
   * Stop a message reaching its recipient, and say who stopped it.
   *
   * The row is kept rather than deleted. "The human paused the network and
   * these four messages never arrived" is the explanation for an agent that
   * then went quiet, and deleting the rows would delete the explanation.
   */
  blockMessage(messageId: string, why: string, by: string): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE messages SET blocked_at = ?, blocked_why = ? WHERE id = ? AND delivered_at IS NULL')
      .run(now, why, messageId);
    this.appendEvent(by, 'message.blocked', { id: messageId, why });
  }

  // --------------------------------------------------------------- boundaries

  /**
   * Fix what an agent may touch.
   *
   * Narrowing is always allowed; widening an `agreed` boundary from the agent
   * itself is not, and the caller is expected to pass `source: 'human'` when
   * a person genuinely decided to widen it. The ledger stores the decision
   * and the audit line; the refusal itself belongs in the tools, where there
   * is somebody to explain it to.
   */
  setBoundary(input: {
    agentId: string;
    role?: string | null;
    summary: string;
    allow?: readonly string[];
    deny?: readonly string[];
    actions?: readonly string[];
    source: AgentBoundary['source'];
  }): AgentBoundary {
    const now = Date.now();
    const allow = [...(input.allow ?? [])];
    const deny = [...(input.deny ?? [])];
    const actions = [...(input.actions ?? [])];
    const existing = this.getBoundary(input.agentId);
    this.db
      .prepare(
        `INSERT INTO agent_boundaries
           (agent_id, role, summary, allow, deny, actions, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           role = excluded.role,
           summary = excluded.summary,
           allow = excluded.allow,
           deny = excluded.deny,
           actions = excluded.actions,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.agentId,
        input.role ?? null,
        input.summary,
        JSON.stringify(allow),
        JSON.stringify(deny),
        JSON.stringify(actions),
        input.source,
        existing?.createdAt ?? now,
        now,
      );
    this.appendEvent(input.agentId, 'boundary.set', {
      role: input.role ?? null,
      summary: input.summary,
      allow,
      deny,
      actions,
      source: input.source,
    });
    return {
      agentId: input.agentId,
      role: input.role ?? null,
      summary: input.summary,
      allow,
      deny,
      actions,
      source: input.source,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
  }

  getBoundary(agentId: string): AgentBoundary | null {
    const row = this.db
      .prepare('SELECT * FROM agent_boundaries WHERE agent_id = ?')
      .get(agentId) as unknown as BoundaryRowRaw | undefined;
    return row === undefined ? null : toBoundary(row);
  }

  boundaries(): AgentBoundary[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_boundaries')
      .all() as unknown as BoundaryRowRaw[];
    return rows.map(toBoundary);
  }

  // ----------------------------------------------------------- fleet requests

  requestAgent(input: {
    requestedBy: string;
    role: string;
    reason: string;
    prompt: string;
  }): AgentRequestRow {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO agent_requests
           (id, requested_by, role, reason, prompt, status, requested_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(id, input.requestedBy, input.role, input.reason, input.prompt, now);
    this.appendEvent(input.requestedBy, 'agent.requested', {
      id,
      role: input.role,
      reason: input.reason,
    });
    return {
      id,
      requestedBy: input.requestedBy,
      role: input.role,
      reason: input.reason,
      prompt: input.prompt,
      status: 'pending',
      fulfilledBy: null,
      detail: null,
      requestedAt: now,
      decidedAt: null,
    };
  }

  pendingAgentRequests(): AgentRequestRow[] {
    const rows = this.db
      .prepare("SELECT * FROM agent_requests WHERE status = 'pending' ORDER BY requested_at ASC")
      .all() as unknown as AgentRequestRowRaw[];
    return rows.map(toAgentRequest);
  }

  agentRequests(): AgentRequestRow[] {
    const rows = this.db
      .prepare('SELECT * FROM agent_requests ORDER BY requested_at ASC')
      .all() as unknown as AgentRequestRowRaw[];
    return rows.map(toAgentRequest);
  }

  decideAgentRequest(
    id: string,
    status: Exclude<AgentRequestRow['status'], 'pending'>,
    detail: string,
    fulfilledBy: string | null = null,
  ): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE agent_requests SET status = ?, detail = ?, fulfilled_by = ?, decided_at = ? WHERE id = ?')
      .run(status, detail, fulfilledBy, now, id);
    this.appendEvent('avise', 'agent.request.decided', { id, status, detail, fulfilledBy });
  }

  // -------------------------------------------------------- the work ledger

  /**
   * Replace the plan with these steps.
   *
   * Idempotent by step number, which is the property the whole design rests
   * on: a planner that posts the same plan twice updates the same rows, so
   * there is never a second plan to reconcile against the first, and a
   * re-post is not an event anybody has to acknowledge.
   *
   * `depends_on` is given as step numbers by the caller and stored as work
   * item ids, because ids are what survive a re-post that renumbers nothing
   * but changes a title. Resolution happens here, inside the transaction,
   * where every step of the plan is visible at once.
   *
   * A step already in flight keeps its state, assignee, result and blocker.
   * The planner owns what the work *is*; it does not own how far along it
   * is, and a re-post that reset a coding agent's finished step to 'planned'
   * would be the plan quietly undoing the work.
   */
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
  }): WorkItem[] {
    const now = Date.now();
    const run = this.db.prepare(
      `INSERT INTO work_items
         (id, step, title, detail, state, role, assignee, scopes, depends_on,
          result, blocker, posted_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'planned', ?, NULL, ?, '[]', NULL, NULL, ?, ?, ?)
       ON CONFLICT(step) DO UPDATE SET
         title      = excluded.title,
         detail     = excluded.detail,
         role       = excluded.role,
         scopes     = excluded.scopes,
         posted_by  = excluded.posted_by,
         updated_at = excluded.updated_at`,
    );

    this.db.exec('BEGIN');
    try {
      for (const item of input.items) {
        run.run(
          randomUUID(),
          item.step,
          item.title,
          item.detail ?? '',
          item.role ?? null,
          JSON.stringify([...(item.scopes ?? [])]),
          input.postedBy,
          now,
          now,
        );
      }

      // Second pass: every step now has a row, so a dependency on a step
      // declared later in the same plan resolves the same as one declared
      // earlier. A one-pass version would silently drop forward references.
      const byStep = new Map<number, string>();
      for (const row of this.workItems()) byStep.set(row.step, row.id);
      const setDeps = this.db.prepare(
        'UPDATE work_items SET depends_on = ?, updated_at = ? WHERE step = ?',
      );
      for (const item of input.items) {
        const ids = (item.dependsOn ?? [])
          .map((step) => byStep.get(step))
          .filter((id): id is string => id !== undefined);
        setDeps.run(JSON.stringify(ids), now, item.step);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    this.appendEvent(input.postedBy, 'plan.posted', { steps: input.items.length });
    return this.workItems();
  }

  /** The whole plan, in step order. */
  workItems(): WorkItem[] {
    const rows = this.db
      .prepare('SELECT * FROM work_items ORDER BY step ASC')
      .all() as unknown as WorkItemRowRaw[];
    return rows.map(toWorkItem);
  }

  /** One step, by id or by its step number. */
  workItem(idOrStep: string | number): WorkItem | null {
    const row = (
      typeof idOrStep === 'number'
        ? this.db.prepare('SELECT * FROM work_items WHERE step = ?').get(idOrStep)
        : this.db.prepare('SELECT * FROM work_items WHERE id = ?').get(idOrStep)
    ) as unknown as WorkItemRowRaw | undefined;
    return row === undefined ? null : toWorkItem(row);
  }

  /**
   * Work items that changed since a given moment.
   *
   * This is what makes the work ledger cheap to read: an agent asks what has
   * moved since it last looked and is told nothing, rather than being handed
   * the plan again and spending a turn deciding that none of it is new.
   */
  workItemsSince(sinceMs: number): WorkItem[] {
    const rows = this.db
      .prepare('SELECT * FROM work_items WHERE updated_at > ? ORDER BY step ASC')
      .all(sinceMs) as unknown as WorkItemRowRaw[];
    return rows.map(toWorkItem);
  }

  /**
   * Advance one step.
   *
   * Returns null when the row does not exist. The caller decides whether a
   * transition is legal: policy belongs in the tools, not here -- the ledger
   * persists what it is told, which is what lets the rules change without
   * touching storage.
   */
  updateWorkItem(input: {
    id: string;
    state?: WorkState;
    assignee?: string | null;
    result?: string | null;
    blocker?: string | null;
    actor: string;
  }): WorkItem | null {
    const current = this.workItem(input.id);
    if (current === null) return null;
    const now = Date.now();
    const state = input.state ?? current.state;
    const assignee = input.assignee === undefined ? current.assignee : input.assignee;
    const result = input.result === undefined ? current.result : input.result;
    const blocker = input.blocker === undefined ? current.blocker : input.blocker;

    this.db
      .prepare(
        `UPDATE work_items
            SET state = ?, assignee = ?, result = ?, blocker = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(state, assignee, result, blocker, now, input.id);

    this.appendEvent(input.actor, 'work.updated', {
      id: input.id,
      step: current.step,
      from: current.state,
      to: state,
    });
    return this.workItem(input.id);
  }

  // ------------------------------------------------- the loop-breaking reads
  //
  // Neither of these enforces anything. They answer the two questions the
  // tools need in order to enforce, and they live here because both are one
  // indexed query that the tools would otherwise do by pulling whole tables
  // across the relay and filtering in JavaScript.

  /**
   * Questions this agent has been asked and has not answered.
   *
   * An obligation is not a column: it is an `ask` in a thread with no later
   * `answer`. Deriving it rather than storing it means there is no way for
   * the flag and the conversation to disagree, and no migration for a
   * ledger written before obligations existed.
   */
  openAsksFor(agentId: string): MessageRow[] {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM messages m
          WHERE m.kind = 'ask'
            AND m.to_agent_id = ?
            AND m.blocked_at IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM messages a
               WHERE a.thread_id = m.thread_id
                 AND a.kind = 'answer'
                 AND a.sent_at >= m.sent_at
            )
          ORDER BY m.sent_at ASC`,
      )
      .all(agentId) as unknown as MessageRowRaw[];
    return rows.map(toMessage);
  }

  /** True once any `answer` has been sent in this thread: it is closed. */
  threadAnswered(threadId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS hit FROM messages WHERE thread_id = ? AND kind = 'answer' LIMIT 1")
      .get(threadId) as unknown as { hit: number } | undefined;
    return row !== undefined;
  }

  /** How many messages this agent has sent into one thread. */
  threadSendCount(threadId: string, agentId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND from_agent_id = ?')
      .get(threadId, agentId) as unknown as { n: number };
    return row.n;
  }

  /**
   * Has this agent done anything but talk since it last spoke?
   *
   * The progress gate's whole question, answered in one query, and answered
   * with `events.seq` rather than with timestamps. Two timestamps are the
   * wrong instrument here: an agent that finishes a step and reports it
   * inside the same millisecond produces a tie, and a tie has to be read as
   * either "worked" or "did not" with no way to tell which. `seq` is a
   * strict order over exactly the same events, so there are no ties.
   *
   * `message.refused` is excluded along with the message events, and that
   * exclusion is load-bearing: a refusal appends an event authored by the
   * refused agent, so counting it as progress would mean being refused once
   * earned the right to send again -- a loop at half speed rather than no
   * loop. Every other event type counts, because every other event type is
   * the agent having changed something.
   *
   * True when the agent has never sent a message: nothing yet distinguishes
   * it from one with something to say.
   */
  hasProgressSinceLastMessage(agentId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT MAX(seq) FROM events
             WHERE actor = ? AND type = 'message.sent') AS last_message,
           (SELECT MAX(seq) FROM events
             WHERE actor = ?
               AND type NOT IN ('message.sent', 'message.delivered',
                                'message.blocked', 'message.refused')) AS last_work`,
      )
      .get(agentId, agentId) as unknown as {
      last_message: number | null;
      last_work: number | null;
    };
    if (row.last_message === null) return true;
    return (row.last_work ?? 0) > row.last_message;
  }

  /**
   * Work-ledger movement somebody else has made since a point in the log.
   *
   * The read behind waking an idle agent, and every part of its signature is
   * there to make that safe rather than convenient.
   *
   * **`sinceSeq`, not a timestamp.** The caller advances a watermark past
   * whatever it has already acted on, so one change can wake an agent exactly
   * once. A time window cannot promise that: two polls over an overlapping
   * window see the same row twice, and an agent woken twice for one event is
   * the beginning of a loop rather than a coordination feature.
   *
   * **`exceptAgentId`.** An agent's own writes must never wake it. Without
   * this, an orchestrator that resolves a blocker appends `work.updated`, is
   * woken by it, resolves nothing, and is woken again — a non-terminating
   * cycle built entirely out of correct behaviour, which is the same shape as
   * the acknowledgement loop that `work_items` replaced messages to prevent.
   *
   * Returns the highest seq it saw, so the caller can advance its watermark
   * to exactly what it was told about and no further.
   */
  workMovementSince(
    sinceSeq: number,
    exceptAgentId: string,
  ): { seq: number; events: EventRow[] } {
    const rows = this.db
      .prepare(
        `SELECT seq, at, actor, type, payload FROM events
          WHERE seq > ?
            AND actor <> ?
            AND type IN ('plan.posted', 'work.updated')
          ORDER BY seq ASC`,
      )
      .all(sinceSeq, exceptAgentId) as unknown as Array<{
      seq: number;
      at: number;
      actor: string;
      type: string;
      payload: string;
    }>;
    const events: EventRow[] = rows.map((r) => ({
      seq: r.seq,
      at: r.at,
      actor: r.actor,
      type: r.type,
      payload: parsePayload(r.payload),
    }));
    return { seq: events.at(-1)?.seq ?? sinceSeq, events };
  }

  /** The highest seq in the log, or 0. A starting watermark. */
  latestSeq(): number {
    const row = this.db.prepare('SELECT MAX(seq) AS seq FROM events').get() as unknown as {
      seq: number | null;
    };
    return row.seq ?? 0;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * An event payload as stored, or the raw string when it is not JSON.
 *
 * Never throws. A log row that cannot be parsed is still a row that
 * happened, and dropping it -- or taking a reader down over it -- would lose
 * the one record that says so.
 */
function parsePayload(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function openLedger(dbPath: string): Ledger {
  return new Ledger(dbPath);
}
