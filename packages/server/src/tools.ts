import {
  evaluate,
  formatConflict,
  formatDuration,
  missionFreshness,
  parseScope,
  parseScopes,
  ScopeParseError,
  type Conflict,
  type Decision,
  type HeldScope,
  type Mission,
  type Scope,
  type Verdict,
} from '@avise/core';
import { WORK_STATES, type AgentBoundary, type MessageRow, type WorkItem, type WorkState } from '@avise/ledger';
import type { LedgerBackend } from './backend/types.js';
import {
  BOUNDARY_ACTIONS,
  checkAction,
  checkScopes,
  isNarrowing,
  type BoundaryAction,
} from './boundary.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';

/** The verdict vocabulary the tools speak, which is not core's. */
export type ToolVerdict = 'clear' | 'warn' | 'blocked';

export interface ToolResult<T> {
  /** The structured payload named in the tool contract. */
  data: T;
  /**
   * The same thing rendered for an agent to read. Agents act on these strings,
   * so this is product surface: never a bare error code.
   */
  text: string;
}

export interface ConflictPayload {
  scope: string;
  verdict: 'warn' | 'block';
  rule: string;
  reason: string;
  your_operation: string;
  holder: string;
  holder_agent_id: string;
  holder_operation: string;
  holder_intent: string;
  holder_intent_id: string;
  claimed_ago: string;
  lease_expires_in: string | null;
  lease_expired: boolean;
  /** The full rendered block, exactly as `avise` would print it. */
  message: string;
}

export interface DecisionPayload {
  id: string;
  title: string;
  body: string;
  scope_keys: string[];
  author: string | null;
  created_at: number;
}

export interface MissionPayload {
  goal: string;
  constraints: string[];
  non_goals: string[];
  set_by: string;
  set_at: number;
}

export interface InvalidScopePayload {
  raw: string;
  error: string;
  hint: string;
}

export interface RegisterAgentResult {
  agent_id: string;
  name: string;
  /**
   * The agent's bearer token, returned exactly once and never recoverable.
   *
   * Only its sha256 is stored, so neither avise nor an attacker holding the
   * ledger file can reproduce this value. An agent that loses it registers
   * again.
   */
  token: string;
}

export interface DeclareIntentResult {
  intent_id: string;
  verdict: ToolVerdict;
  conflicts: ConflictPayload[];
  decisions: DecisionPayload[];
  mission: MissionPayload | null;
  invalid_scopes?: InvalidScopePayload[];
  declared_scopes: string[];
  next_step: string;
}

export interface ClaimScopeResult {
  claimed: string[];
  denied: Array<{ scope: string; holder: string; expires_at: number }>;
  lease_seconds: number;
  expires_at: number | null;
  /**
   * Scopes refused by this agent's own boundary rather than by another agent.
   *
   * Separate from `denied` on purpose: `denied` clears when a holder
   * finishes, and this never does.
   */
  out_of_bounds?: Array<{ scope: string; reason: string }>;
}

export interface QueryScopeResult {
  scope: string;
  holders: Array<{
    agent: string;
    agent_id: string;
    operation: string;
    intent: string;
    intent_id: string;
    claimed_ago: string;
    lease_expires_in: string;
    expires_at: number;
  }>;
  pending_intents: Array<{
    intent_id: string;
    agent: string;
    agent_id: string;
    summary: string;
    status: string;
    operations: string[];
  }>;
  recent_decisions: DecisionPayload[];
}

export interface CheckConflictsResult {
  verdict: ToolVerdict;
  conflicts: ConflictPayload[];
  invalid_scopes?: InvalidScopePayload[];
}

export interface AnnounceDoneResult {
  released: string[];
  notify: string[];
  decisions_recorded: string[];
}

export interface SetMissionResult {
  mission_id: string;
  superseded?: string;
}

export interface BoundaryPayload {
  summary: string;
  role: string | null;
  allow: string[];
  deny: string[];
  actions: string[];
  source: string;
}

export interface MessagePayload {
  id: string;
  thread_id: string;
  from: string;
  /** null means it went to the whole fleet. */
  to: string | null;
  kind: string;
  subject: string;
  body: string;
  sent_at: number;
}

export interface WorkItemPayload {
  id: string;
  step: number;
  title: string;
  detail: string;
  state: string;
  role: string | null;
  assignee: string | null;
  scopes: string[];
  depends_on: string[];
  result: string | null;
  blocker: string | null;
  updated_at: number;
}

/**
 * Where each work state may go next.
 *
 * No state lists itself, and that is the whole loop-proofing: `done -> done`
 * is not a transition, so "confirming" a completion is refused instead of
 * echoed. `done` lists nothing at all -- reopening finished work is a new
 * step in a new plan, not a state change, because a step that can be
 * un-finished makes every other step's dependency a guess.
 *
 * `blocked` can go almost anywhere, since what unblocks work is usually
 * found rather than planned, and a state machine that makes an agent lie
 * about where it is would be worse than no state machine.
 */
const WORK_TRANSITIONS: Readonly<Record<WorkState, readonly WorkState[]>> = Object.freeze({
  planned: ['assigned', 'claimed', 'blocked'],
  assigned: ['claimed', 'blocked', 'planned'],
  claimed: ['in_review', 'done', 'blocked'],
  in_review: ['done', 'claimed', 'blocked'],
  done: [],
  blocked: ['planned', 'assigned', 'claimed', 'in_review', 'done'],
});

function toWorkItemPayload(w: WorkItem): WorkItemPayload {
  return {
    id: w.id,
    step: w.step,
    title: w.title,
    detail: w.detail,
    state: w.state,
    role: w.role,
    assignee: w.assignee,
    scopes: w.scopes,
    depends_on: w.dependsOn,
    result: w.result,
    blocker: w.blocker,
    updated_at: w.updatedAt,
  };
}

export class ToolError extends Error {
  readonly hint: string;
  constructor(message: string, hint: string) {
    super(message);
    this.name = 'ToolError';
    this.hint = hint;
  }
  /** Rendered for an agent: what went wrong and what to do instead. */
  toText(): string {
    return `ERROR  ${this.message}\n\n  ${this.hint}`;
  }
}

function toMissionPayload(mission: Mission | null): MissionPayload | null {
  if (mission === null) return null;
  return {
    goal: mission.goal,
    constraints: [...mission.constraints],
    non_goals: [...mission.nonGoals],
    set_by: mission.setBy,
    set_at: mission.setAt,
  };
}

function toDecisionPayload(d: Decision): DecisionPayload {
  return {
    id: d.id,
    title: d.title,
    body: d.body,
    scope_keys: [...d.scopeKeys],
    author: d.authorAgent,
    created_at: d.createdAt,
  };
}

function toConflictPayload(c: Conflict, now: number): ConflictPayload {
  return {
    scope: c.normKey,
    verdict: c.verdict,
    rule: c.rule,
    reason: c.reason,
    your_operation: c.incoming.operation,
    holder: c.holder.agentName ?? c.holder.agentId,
    holder_agent_id: c.holder.agentId,
    holder_operation: c.holder.scope.operation,
    holder_intent: c.holder.intentSummary ?? '(no summary given)',
    holder_intent_id: c.holder.intentId,
    claimed_ago: formatDuration(now - c.holder.grantedAt),
    lease_expires_in: c.leaseExpired ? null : formatDuration(c.holder.expiresAt - now),
    lease_expired: c.leaseExpired,
    message: formatConflict(c, now),
  };
}

/**
 * The mission, as an agent is told it.
 *
 * A stale mission is still delivered here in full, which is the opposite of
 * what the human-facing views do. The asymmetry is deliberate. A human who
 * cannot tell an old brief from the current one acts on the wrong brief; an
 * agent that is handed no non-goals at all forms the colliding intent that
 * non-goals exist to prevent. Seven-day-old non-goals still beat none, so
 * the agent gets the text and gets told it is old -- and that it should ask
 * rather than assume.
 */
function renderMission(mission: MissionPayload | null, now: number = Date.now()): string {
  if (mission === null) {
    return 'MISSION  (none set)\n  No mission recorded, so nothing here tells you why this work exists.\n  Ask a human to set one with `avise mission set`.';
  }
  const lines = ['MISSION', `  Goal:  ${mission.goal}`];
  const freshness = missionFreshness({ setAt: mission.set_at }, now);
  if (freshness.kind === 'stale') {
    lines.push(
      `  STALE: set ${formatDuration(freshness.ageMs)} ago, so avise no longer shows it to the`,
    );
    lines.push(
      '         humans as the current mission. Treat it as background, not as orders,',
    );
    lines.push(
      '         and ask for a current one before you act on anything that depends on it.',
    );
  }
  if (mission.constraints.length > 0) {
    lines.push('  Constraints:');
    for (const c of mission.constraints) lines.push(`    - ${c}`);
  }
  if (mission.non_goals.length > 0) {
    lines.push('  Non-goals (do NOT do these):');
    for (const g of mission.non_goals) lines.push(`    - ${g}`);
  }
  return lines.join('\n');
}

function renderDecisions(decisions: DecisionPayload[]): string {
  if (decisions.length === 0) return '';
  const lines = ['DECISIONS governing the scopes you declared'];
  for (const d of decisions) {
    lines.push('');
    lines.push(`  ${d.title}`);
    for (const line of d.body.split('\n')) lines.push(`    ${line}`);
  }
  return lines.join('\n');
}

function renderInvalid(invalid: InvalidScopePayload[]): string {
  if (invalid.length === 0) return '';
  const lines = [
    `NOT PARSED  ${invalid.length} scope${invalid.length === 1 ? '' : 's'} could not be read and ${invalid.length === 1 ? 'was' : 'were'} not recorded`,
  ];
  for (const i of invalid) {
    lines.push('');
    lines.push(`  "${i.raw}"`);
    lines.push(`    problem: ${i.error}`);
    lines.push(`    fix:     ${i.hint}`);
  }
  return lines.join('\n');
}

function toBoundaryPayload(b: AgentBoundary): BoundaryPayload {
  return {
    summary: b.summary,
    role: b.role,
    allow: [...b.allow],
    deny: [...b.deny],
    actions: [...b.actions],
    source: b.source,
  };
}

function toMessagePayload(m: MessageRow, from: string, to: string | null): MessagePayload {
  return {
    id: m.id,
    thread_id: m.threadId,
    from,
    to,
    kind: m.kind,
    subject: m.subject,
    body: m.body,
    sent_at: m.sentAt,
  };
}

function renderBoundary(b: AgentBoundary): string {
  const lines = ['BOUNDARY', `  ${b.summary}`];
  lines.push(b.allow.length > 0 ? `  May touch:   ${b.allow.join(', ')}` : '  May touch:   anything not denied');
  if (b.deny.length > 0) lines.push(`  Never touch: ${b.deny.join(', ')}`);
  lines.push(`  May do:      ${b.actions.length > 0 ? b.actions.join(', ') : '(nothing)'}`);
  return lines.join('\n');
}

function join(...blocks: Array<string | undefined>): string {
  return blocks.filter((b): b is string => typeof b === 'string' && b !== '').join('\n\n');
}

/**
 * Every avise tool, with no transport attached. stdio and HTTP both drive this
 * same object, so neither path can drift from the other.
 */
export class AviseTools {
  /**
   * The ledger, reached only through the backend seam — `LocalBackend` over
   * SQLite, or `RemoteBackend` over a relay. Nothing in this class knows
   * which, which is what lets one test suite hold both to the same verdicts.
   */
  readonly ledger: LedgerBackend;
  readonly policy: Policy;

  constructor(
    ledger: LedgerBackend,
    policy: Policy = { ...DEFAULT_POLICY, overrides: {}, warnings: [] },
  ) {
    this.ledger = ledger;
    this.policy = policy;
  }

  async #requireAgent(agentId: string): Promise<{ id: string; name: string }> {
    const agent = await this.ledger.getAgent(agentId);
    if (!agent) {
      throw new ToolError(
        `no agent registered with id ${agentId}`,
        'Call register_agent first and use the agent_id it returns for every later call in this session.',
      );
    }
    await this.ledger.touchAgent(agentId);
    return { id: agent.id, name: agent.name };
  }

  /** Maps a core verdict to the tool vocabulary, honouring `on_block`. */
  #toolVerdict(verdict: Verdict): ToolVerdict {
    if (verdict === 'block') return this.policy.onBlock === 'warn' ? 'warn' : 'blocked';
    if (verdict === 'warn') return 'warn';
    return 'clear';
  }

  // -------------------------------------------------------- register_agent

  async registerAgent(input: {
    name: string;
    model?: string;
    worktree_path?: string;
  }): Promise<ToolResult<RegisterAgentResult>> {
    const name = (input.name ?? '').trim();
    if (name === '') {
      throw new ToolError(
        'name is required',
        'Pass a short stable name other agents will see in conflict messages, such as "agent_a" or "refactor-payments".',
      );
    }
    const agent = await this.ledger.registerAgent({
      name,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.worktree_path !== undefined ? { worktreePath: input.worktree_path } : {}),
    });

    // Issue the bearer credential. Generation lives behind the seam because
    // the two backends must do it in different places: locally, here in this
    // process; against a relay, on the relay, which hashes and stores it and
    // returns the plaintext once. Either way the plaintext exists only in this
    // scope and in the response, and only a hash is persisted.
    const token = await this.ledger.issueAgentToken(agent.id);

    const mission = toMissionPayload(await this.ledger.getMission());
    return {
      data: { agent_id: agent.id, name: agent.name, token },
      text: join(
        `REGISTERED  ${agent.name}\n\n  agent_id: ${agent.id}\n  Pass this agent_id to every other avise tool.`,
        `TOKEN  ${token}\n\n` +
          '  Send this on every later HTTP request as "Authorization: Bearer <token>".\n' +
          '  It is shown once and cannot be recovered: avise stores only its hash.\n' +
          '  It identifies you alone — a request naming another agent_id is refused.',
        renderMission(mission),
        'Next: call declare_intent with the scopes you are about to change, before you change them.',
      ),
    };
  }

  // -------------------------------------------------------- declare_intent

  async declareIntent(input: {
    agent_id: string;
    task?: string;
    summary: string;
    scopes: string[];
  }): Promise<ToolResult<DeclareIntentResult>> {
    const agent = await this.#requireAgent(input.agent_id);
    const summary = (input.summary ?? '').trim();
    if (summary === '') {
      throw new ToolError(
        'summary is required',
        'Describe in one sentence what you are about to do. Other agents read this verbatim when they collide with you, so write it for them.',
      );
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new ToolError(
        'scopes is required and must list at least one scope',
        'Declare what you are about to change as kind:key=OPERATION strings, for example ["file:src/pay.ts=MODIFY", "symbol:PaymentService=EXTEND"].',
      );
    }

    const { scopes, invalid } = parseScopes(input.scopes);
    const now = await this.ledger.now();
    const existing = await this.ledger.activeScopes({ now });
    const result = evaluate(scopes, existing, {
      now,
      selfAgentId: agent.id,
      overrides: this.policy.overrides,
    });

    const verdict = this.#toolVerdict(result.verdict);
    const status = verdict === 'blocked' ? 'blocked' : verdict === 'warn' ? 'warned' : 'open';

    // A blocked intent is still recorded: the collision belongs in the ledger
    // and the event log even though no claim was granted.
    const intent = await this.ledger.createIntent({
      agentId: agent.id,
      ...(input.task !== undefined ? { task: input.task } : {}),
      summary,
      scopes,
      status,
    });

    for (const conflict of result.conflicts) {
      await this.ledger.recordConflict(conflict, agent.id, intent.id);
    }

    const conflicts = result.conflicts.map((c) => toConflictPayload(c, now));
    const decisions = (await this.ledger.decisionsFor(scopes.map((s) => s.normKey))).map(
      toDecisionPayload,
    );
    const mission = toMissionPayload(await this.ledger.getMission());

    const nextStep =
      verdict === 'blocked'
        ? 'Do NOT write. Resolve the block above first, then declare again.'
        : verdict === 'warn'
          ? `Proceed with care. Call claim_scope({ agent_id, intent_id: "${intent.id}", scopes: [...] }) to take the lease, then write.`
          : `Call claim_scope({ agent_id, intent_id: "${intent.id}", scopes: [...] }) to take the lease, then write.`;

    const headline =
      verdict === 'blocked'
        ? `BLOCKED  ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'} on your declared scopes`
        : verdict === 'warn'
          ? `WARN  declared with ${conflicts.length} overlap${conflicts.length === 1 ? '' : 's'} — intent ${intent.id}`
          : `CLEAR  no agent holds anything you declared — intent ${intent.id}`;

    const scopeList = `  You declared:\n${scopes.map((s) => `    ${s.raw}`).join('\n')}`;

    // Said here as well as enforced at claim time, because an agent that
    // learns its plan is out of bounds while it is still a plan can replan.
    // One that learns it at claim_scope has already done the thinking.
    const outside = checkScopes(await this.ledger.getBoundary(agent.id), scopes).refused;
    const boundaryWarning =
      outside.length === 0
        ? ''
        : `OUTSIDE YOUR ROLE  ${outside.length} of the scopes you declared will not be granted\n\n` +
          outside.map((o) => `    ${o.scope.raw}\n      ${o.verdict.reason}`).join('\n') +
          '\n\n  Replan now rather than at claim_scope: this will not clear with time.';

    return {
      data: {
        intent_id: intent.id,
        verdict,
        conflicts,
        decisions,
        mission,
        ...(invalid.length > 0 ? { invalid_scopes: invalid.map((i) => ({ ...i })) } : {}),
        declared_scopes: scopes.map((s) => s.raw),
        next_step: nextStep,
      },
      text: join(
        `${headline}\n\n${scopeList}`,
        boundaryWarning,
        conflicts.map((c) => c.message).join('\n\n'),
        renderInvalid(invalid.map((i) => ({ ...i }))),
        renderDecisions(decisions),
        renderMission(mission),
        nextStep,
      ),
    };
  }

  // ------------------------------------------------------------ claim_scope

  async claimScope(input: {
    agent_id: string;
    intent_id: string;
    scopes: string[];
    lease_seconds?: number;
  }): Promise<ToolResult<ClaimScopeResult>> {
    const agent = await this.#requireAgent(input.agent_id);
    const intent = await this.ledger.getIntent(input.intent_id);
    if (!intent) {
      throw new ToolError(
        `no intent with id ${input.intent_id}`,
        'Call declare_intent first and pass back the intent_id it returns.',
      );
    }
    if (intent.agentId !== agent.id) {
      throw new ToolError(
        `intent ${input.intent_id} belongs to another agent`,
        'You may only claim scopes for an intent you declared yourself.',
      );
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new ToolError(
        'scopes is required and must list at least one scope',
        'Pass the same scope strings you declared, or a subset of them.',
      );
    }

    const { scopes, invalid } = parseScopes(input.scopes);
    if (scopes.length === 0) {
      throw new ToolError(
        'no scope could be parsed',
        invalid[0]?.hint ?? 'Write each scope as kind:key=OPERATION.',
      );
    }

    // The boundary is checked here, on the grant path, and not only when the
    // intent was declared. Declaring is cheap talk; this is the call that
    // hands out permission, so this is the call that has to be able to say
    // no. Checking only at declare_intent would leave claim_scope as a way
    // round it for anyone who declared before a boundary was set.
    const boundary = await this.ledger.getBoundary(agent.id);
    const { inside, refused } = checkScopes(boundary, scopes);
    if (refused.length > 0) {
      await this.ledger.appendEvent(agent.id, 'boundary.refused', {
        intentId: intent.id,
        scopes: refused.map((r) => r.scope.raw),
        rules: refused.map((r) => r.verdict.rule),
      });
    }
    const outOfBounds = refused.map((r) => ({ scope: r.scope.raw, reason: r.verdict.reason }));

    const leaseSeconds = input.lease_seconds ?? this.policy.leaseSeconds;
    const granted =
      inside.length === 0
        ? { claimed: [], denied: [] }
        : await this.ledger.grantClaims({
            agentId: agent.id,
            intentId: intent.id,
            scopes: inside,
            leaseSeconds,
          });

    const claimed = granted.claimed.map((c) => c.raw);
    const denied = granted.denied.map((d) => ({
      scope: d.scope,
      holder: d.holder,
      expires_at: d.expiresAt,
    }));
    const expiresAt = granted.claimed[0]?.expiresAt ?? null;
    const now = await this.ledger.now();

    const blocks: string[] = [];
    if (claimed.length > 0) {
      blocks.push(
        `CLAIMED  ${claimed.length} scope${claimed.length === 1 ? '' : 's'} for ${formatDuration(leaseSeconds * 1000)}\n\n` +
          claimed.map((s) => `    ${s}`).join('\n') +
          `\n\n  Lease expires in ${formatDuration(leaseSeconds * 1000)}. ` +
          'Call announce_done when you finish, or claim_scope again to extend.',
      );
    }
    if (denied.length > 0) {
      blocks.push(
        `DENIED  ${denied.length} scope${denied.length === 1 ? '' : 's'} already held by another agent\n\n` +
          denied
            .map(
              (d) =>
                `    ${d.scope}\n      held by ${d.holder}, lease expires in ${formatDuration(d.expires_at - now)}\n      query_scope("${d.scope.split('=')[0]}") to see their plan`,
            )
            .join('\n') +
          '\n\n  Do NOT write to a denied scope.',
      );
    }
    if (outOfBounds.length > 0) {
      // Spelled out as its own block, never mixed in with DENIED. The two
      // look alike and the correct response is opposite: a denied scope is
      // held by somebody and clears when they finish, while an out-of-bounds
      // scope will never clear, because nothing is holding it. An agent that
      // confuses them waits forever for a lease that does not exist.
      blocks.push(
        `OUT OF BOUNDS  ${outOfBounds.length} scope${outOfBounds.length === 1 ? '' : 's'} your role does not cover\n\n` +
          outOfBounds.map((o) => `    ${o.scope}\n      ${o.reason}`).join('\n') +
          '\n\n  This is not a conflict. Waiting will not clear it, and no retry will ' +
          'change it. Hand this work to an agent whose role covers it, or ask the human.',
      );
    }
    if (invalid.length > 0) blocks.push(renderInvalid(invalid.map((i) => ({ ...i }))));

    return {
      data: {
        claimed,
        denied,
        lease_seconds: leaseSeconds,
        expires_at: expiresAt,
        ...(outOfBounds.length > 0 ? { out_of_bounds: outOfBounds } : {}),
      },
      text: join(...blocks),
    };
  }

  // ------------------------------------------------------------ query_scope

  /** Accepts `kind:key` or a full `kind:key=OPERATION`. */
  #scopeKeyOf(raw: string): { normKey: string; scope: Scope } {
    const text = (raw ?? '').trim();
    if (text === '') {
      throw new ToolError(
        'scope is required',
        'Pass a scope such as "symbol:PaymentService" or "file:src/pay.ts=MODIFY".',
      );
    }
    try {
      const scope = parseScope(text.includes('=') ? text : `${text}=READ`);
      return { normKey: scope.normKey, scope };
    } catch (err) {
      if (err instanceof ScopeParseError) throw new ToolError(err.message, err.hint);
      throw err;
    }
  }

  async queryScope(input: { scope: string }): Promise<ToolResult<QueryScopeResult>> {
    const { normKey } = this.#scopeKeyOf(input.scope);
    const now = await this.ledger.now();
    const holderRows = await this.ledger.scopeHolders(normKey, now);
    const holders = holderRows.map((h: HeldScope) => ({
      agent: h.agentName ?? h.agentId,
      agent_id: h.agentId,
      operation: h.scope.operation,
      intent: h.intentSummary ?? '(no summary given)',
      intent_id: h.intentId,
      claimed_ago: formatDuration(now - h.grantedAt),
      lease_expires_in: formatDuration(h.expiresAt - now),
      expires_at: h.expiresAt,
    }));

    const pendingRows = await this.ledger.pendingIntentsFor(normKey);
    const pending = [];
    for (const i of pendingRows) {
      const agent = await this.ledger.getAgent(i.agentId);
      pending.push({
        intent_id: i.id,
        agent: agent?.name ?? i.agentId,
        agent_id: i.agentId,
        summary: i.summary,
        status: i.status,
        operations: i.scopes.filter((s) => s.normKey === normKey).map((s) => s.operation),
      });
    }

    const decisions = (await this.ledger.decisionsFor([normKey])).map(toDecisionPayload);

    const blocks: string[] = [`SCOPE  ${normKey}`];
    if (holders.length === 0) {
      blocks.push('  Held by: nobody. No lease stands in your way.');
    } else {
      blocks.push(
        '  Held by:\n' +
          holders
            .map(
              (h) =>
                `    ${h.agent}  ${h.operation}  (claimed ${h.claimed_ago} ago, lease expires in ${h.lease_expires_in})\n      their intent: "${h.intent}"`,
            )
            .join('\n'),
      );
    }
    if (pending.length > 0) {
      blocks.push(
        '  Declared by (claimed or not):\n' +
          pending
            .map(
              (p) =>
                `    ${p.agent}  ${p.operations.join(', ') || '-'}  [${p.status}]  "${p.summary}"`,
            )
            .join('\n'),
      );
    }
    if (decisions.length > 0) blocks.push(renderDecisions(decisions));

    return {
      data: { scope: normKey, holders, pending_intents: pending, recent_decisions: decisions },
      text: join(...blocks),
    };
  }

  // -------------------------------------------------------- check_conflicts

  /** Dry run. Writes nothing beyond reaping lapsed leases. */
  async checkConflicts(input: {
    agent_id: string;
    scopes: string[];
  }): Promise<ToolResult<CheckConflictsResult>> {
    const agentId = (input.agent_id ?? '').trim();
    if (agentId === '') {
      throw new ToolError(
        'agent_id is required',
        'Pass the agent_id register_agent returned, so your own held scopes are not reported against you.',
      );
    }
    if (!Array.isArray(input.scopes) || input.scopes.length === 0) {
      throw new ToolError(
        'scopes is required and must list at least one scope',
        'Pass the scopes you are considering as kind:key=OPERATION strings.',
      );
    }

    const { scopes, invalid } = parseScopes(input.scopes);
    const now = await this.ledger.now();
    const result = evaluate(scopes, await this.ledger.activeScopes({ now }), {
      now,
      selfAgentId: agentId,
      overrides: this.policy.overrides,
    });

    const verdict = this.#toolVerdict(result.verdict);
    const conflicts = result.conflicts.map((c) => toConflictPayload(c, now));

    const headline =
      verdict === 'clear'
        ? `CLEAR  nothing you listed is held by another agent (dry run, nothing recorded)`
        : `${verdict === 'blocked' ? 'WOULD BLOCK' : 'WOULD WARN'}  ${conflicts.length} conflict${conflicts.length === 1 ? '' : 's'} (dry run, nothing recorded)`;

    return {
      data: {
        verdict,
        conflicts,
        ...(invalid.length > 0 ? { invalid_scopes: invalid.map((i) => ({ ...i })) } : {}),
      },
      text: join(
        headline,
        conflicts.map((c) => c.message).join('\n\n'),
        renderInvalid(invalid.map((i) => ({ ...i }))),
        verdict === 'clear'
          ? 'Nothing is recorded by check_conflicts. Call declare_intent to put your plan on the record.'
          : 'Nothing is recorded by check_conflicts. Narrow your scopes, then call declare_intent.',
      ),
    };
  }

  // ------------------------------------------------------------ announce_done

  async announceDone(input: {
    agent_id: string;
    intent_id: string;
    changeset_summary: string;
    decisions?: Array<{ title: string; body: string; scope_keys?: string[] }>;
  }): Promise<ToolResult<AnnounceDoneResult>> {
    const agent = await this.#requireAgent(input.agent_id);
    const intent = await this.ledger.getIntent(input.intent_id);
    if (!intent) {
      throw new ToolError(
        `no intent with id ${input.intent_id}`,
        'Pass the intent_id that declare_intent returned for the work you just finished.',
      );
    }
    if (intent.agentId !== agent.id) {
      throw new ToolError(
        `intent ${input.intent_id} belongs to another agent`,
        'You may only close an intent you declared yourself.',
      );
    }

    const normKeys = intent.scopes.map((s) => s.normKey);

    // Work out who to notify *before* releasing, while the overlap is visible.
    const notify = new Set<string>();
    for (const held of await this.ledger.activeScopes({ excludeAgentId: agent.id })) {
      if (normKeys.includes(held.scope.normKey)) notify.add(held.agentName ?? held.agentId);
    }
    for (const key of normKeys) {
      for (const pending of await this.ledger.pendingIntentsFor(key)) {
        if (pending.agentId === agent.id) continue;
        const other = await this.ledger.getAgent(pending.agentId);
        notify.add(other?.name ?? pending.agentId);
      }
    }

    const released = await this.ledger.releaseClaims(intent.id);
    await this.ledger.setIntentStatus(intent.id, 'done');
    await this.ledger.appendEvent(agent.id, 'intent.done', {
      intentId: intent.id,
      changesetSummary: input.changeset_summary ?? '',
      released,
    });

    const recorded: string[] = [];
    for (const d of input.decisions ?? []) {
      const title = (d.title ?? '').trim();
      if (title === '') continue;
      const decision = await this.ledger.addDecision({
        title,
        body: d.body ?? '',
        scopeKeys: d.scope_keys ?? normKeys,
        authorAgent: agent.id,
      });
      recorded.push(decision.title);
    }

    const blocks: string[] = [
      `DONE  intent ${intent.id} closed\n\n  ${input.changeset_summary ?? '(no changeset summary given)'}`,
    ];
    blocks.push(
      released.length > 0
        ? `  Released:\n${released.map((r) => `    ${r}`).join('\n')}`
        : '  Released: nothing — you held no lease on this intent.',
    );
    if (recorded.length > 0) {
      blocks.push(`  Decisions recorded:\n${recorded.map((r) => `    ${r}`).join('\n')}`);
    }
    if (notify.size > 0) {
      blocks.push(
        `  These agents declared or hold overlapping scopes and should re-read before they write:\n${[...notify].map((n) => `    ${n}`).join('\n')}`,
      );
    }

    return {
      data: { released, notify: [...notify], decisions_recorded: recorded },
      text: join(...blocks),
    };
  }

  // ---------------------------------------------------------------- mission

  async setMission(input: {
    goal: string;
    constraints?: string[];
    non_goals?: string[];
    author?: string;
  }): Promise<ToolResult<SetMissionResult>> {
    const goal = (input.goal ?? '').trim();
    if (goal === '') {
      throw new ToolError(
        'goal is required',
        'State in one or two sentences why this work exists. Agents read it before forming a plan.',
      );
    }
    const previous = await this.ledger.getMission();
    const decision = await this.ledger.setMission({
      goal,
      constraints: input.constraints ?? [],
      nonGoals: input.non_goals ?? [],
      author: input.author ?? 'human',
    });

    const mission = toMissionPayload(await this.ledger.getMission());
    return {
      data: {
        mission_id: decision.id,
        ...(previous !== null ? { superseded: previous.id } : {}),
      },
      text: join(
        `MISSION SET  ${decision.id}${previous ? `\n\n  Supersedes ${previous.id}. The previous mission is kept on record, not overwritten.` : ''}`,
        renderMission(mission),
        'Every declare_intent response from now on carries this, unprompted.',
      ),
    };
  }


  // ------------------------------------------------------- declare_boundary

  /**
   * Fix what this agent may touch, for the rest of its life.
   *
   * Called once, early, by the agent itself after it has read its own role
   * description — and seeded by whoever launched it, so that an agent which
   * never calls this is still bounded. Both paths land here; `source` says
   * which one it was.
   *
   * Narrowing is always accepted. Widening is refused, and the refusal is
   * the point of the whole feature: an agent that has talked itself into
   * needing `git-push` is exactly the agent that must not be able to grant
   * it to itself.
   */
  async declareBoundary(input: {
    agent_id: string;
    summary: string;
    role?: string;
    allow?: string[];
    deny?: string[];
    actions?: string[];
    source?: 'seeded' | 'agreed' | 'human';
  }): Promise<ToolResult<BoundaryPayload>> {
    const agent = await this.#requireAgent(input.agent_id);
    const summary = (input.summary ?? '').trim();
    if (summary === '') {
      throw new ToolError(
        'summary is required',
        'Say in one sentence what your role does and does not do. This is what a human reads when they ask why you refused something.',
      );
    }

    const next = {
      allow: (input.allow ?? []).map((s) => String(s).trim()).filter((s) => s !== ''),
      deny: (input.deny ?? []).map((s) => String(s).trim()).filter((s) => s !== ''),
      actions: (input.actions ?? [])
        .map((s) => String(s).trim().toLowerCase())
        .filter((s): s is BoundaryAction => (BOUNDARY_ACTIONS as readonly string[]).includes(s)),
    };

    const source = input.source ?? 'agreed';
    const current = await this.ledger.getBoundary(agent.id);
    if (current !== null && source !== 'human') {
      const narrowing = isNarrowing(current, next);
      if (!narrowing.ok) {
        await this.ledger.appendEvent(agent.id, 'boundary.refused', {
          attempted: next,
          why: narrowing.why,
        });
        throw new ToolError(
          `that boundary is wider than the one you already have: ${narrowing.why}`,
          'An agent may narrow its own boundary and may never widen it. ' +
            'If the work genuinely needs more reach, say so in a message to the ' +
            'orchestrator and let a human widen it — do not route around it.',
        );
      }
    }

    const saved = await this.ledger.setBoundary({
      agentId: agent.id,
      role: input.role ?? current?.role ?? null,
      summary,
      ...next,
      source,
    });

    return {
      data: toBoundaryPayload(saved),
      text: join(
        `BOUNDARY SET  ${agent.name}\n\n  ${saved.summary}`,
        saved.allow.length > 0 ? `  You may touch:\n${saved.allow.map((a) => `    ${a}`).join('\n')}` : '  You may touch: anything not denied below.',
        saved.deny.length > 0 ? `  You may never touch:\n${saved.deny.map((d) => `    ${d}`).join('\n')}` : '',
        `  You may: ${saved.actions.length > 0 ? saved.actions.join(', ') : '(nothing)'}`,
        'This is checked on every claim_scope. You can narrow it later; you cannot widen it.',
      ),
    };
  }

  async getBoundary(input: { agent_id: string }): Promise<ToolResult<BoundaryPayload | null>> {
    const agent = await this.#requireAgent(input.agent_id);
    const boundary = await this.ledger.getBoundary(agent.id);
    if (boundary === null) {
      return {
        data: null,
        text: 'BOUNDARY  (none set)\n\n  Nothing limits your scopes yet. Call declare_boundary with what your role does and does not do.',
      };
    }
    return { data: toBoundaryPayload(boundary), text: renderBoundary(boundary) };
  }

  // ---------------------------------------------------------- send_message

  /**
   * Say something to another agent, or to the fleet.
   *
   * Delivery is somebody else's job. This records the message and returns;
   * whoever is running the recipient picks it up and puts it in front of
   * them. That split is what makes the network supervised rather than
   * autonomous: there is a moment, between "sent" and "delivered", in which
   * a human can read the message and stop it, and that moment exists because
   * the sender does not get to reach into the recipient.
   */
  async sendMessage(input: {
    agent_id: string;
    to?: string;
    subject: string;
    body: string;
    kind?: string;
    thread_id?: string;
  }): Promise<ToolResult<MessagePayload>> {
    const agent = await this.#requireAgent(input.agent_id);

    const gate = checkAction(await this.ledger.getBoundary(agent.id), 'message');
    if (!gate.allowed) throw new ToolError(gate.reason, 'Report to whoever launched you instead.');

    const subject = (input.subject ?? '').trim();
    const body = (input.body ?? '').trim();
    if (subject === '' || body === '') {
      throw new ToolError(
        'subject and body are both required',
        'Write the subject as a one-line summary and the body as what you actually want the other agent to know or do.',
      );
    }

    await this.#checkMessageGate(agent.id, input, body);

    // Addressed by name or by id, because an agent knows its colleagues by
    // the names it sees in conflict messages, not by their UUIDs.
    let to: string | null = null;
    const wanted = (input.to ?? '').trim();
    if (wanted !== '' && wanted !== '*' && wanted.toLowerCase() !== 'all') {
      const everyone = await this.ledger.agentsByName(wanted);
      const match = everyone[0];
      if (match === undefined) {
        throw new ToolError(
          `no agent called "${wanted}" is registered`,
          'Send to the exact name the other agent registered under, or omit `to` to broadcast to the whole fleet.',
        );
      }
      to = match.id;
    }

    const kinds = ['ask', 'tell', 'answer', 'handoff', 'broadcast'] as const;
    const kind = kinds.find((k) => k === (input.kind ?? '').toLowerCase());

    const message = await this.ledger.sendMessage({
      fromAgentId: agent.id,
      toAgentId: to,
      subject,
      body,
      ...(kind !== undefined ? { kind } : {}),
      ...(input.thread_id !== undefined ? { threadId: input.thread_id } : {}),
    });

    return {
      data: toMessagePayload(message, agent.name, wanted === '' ? null : wanted),
      text: join(
        `SENT  ${to === null ? 'to the whole fleet' : `to ${wanted}`}\n\n  ${subject}`,
        '  It is queued, not delivered: the supervisor running the recipient hands it over, ' +
          'and a human can read it first. Keep working; check read_messages for a reply.',
      ),
    };
  }

  /**
   * Read what the fleet has said to you.
   *
   * Marks what it returns as delivered, so the same message is not handed
   * over twice. An agent that wants the history rather than the inbox passes
   * `all`, which reads without consuming.
   */
  async readMessages(input: {
    agent_id: string;
    all?: boolean;
  }): Promise<ToolResult<{ messages: MessagePayload[] }>> {
    const agent = await this.#requireAgent(input.agent_id);
    const names = new Map<string, string>();
    const nameOf = async (id: string | null): Promise<string | null> => {
      if (id === null) return null;
      const cached = names.get(id);
      if (cached !== undefined) return cached;
      const found = await this.ledger.getAgent(id);
      const name = found?.name ?? id.slice(0, 8);
      names.set(id, name);
      return name;
    };

    const rows =
      input.all === true
        ? (await this.ledger.messages(0, 200)).filter(
            (m) => m.toAgentId === agent.id || m.toAgentId === null || m.fromAgentId === agent.id,
          )
        : await this.ledger.undeliveredFor(agent.id);

    const payloads: MessagePayload[] = [];
    for (const row of rows) {
      payloads.push(toMessagePayload(row, (await nameOf(row.fromAgentId)) ?? '?', await nameOf(row.toAgentId)));
      if (input.all !== true) await this.ledger.markDelivered(row.id, agent.id);
    }

    if (payloads.length === 0) {
      return { data: { messages: [] }, text: 'INBOX  empty\n\n  Nothing is waiting for you. Carry on.' };
    }

    const blocks = payloads.map(
      (m) =>
        `  from ${m.from}${m.to === null ? ' (to everyone)' : ''}  ${m.kind}\n` +
        `  ${m.subject}\n` +
        m.body
          .split('\n')
          .map((l) => `    ${l}`)
          .join('\n'),
    );
    return {
      data: { messages: payloads },
      text: join(
        `INBOX  ${payloads.length} message${payloads.length === 1 ? '' : 's'}`,
        blocks.join('\n\n'),
        'Reply with send_message. If a message asks for work outside your boundary, say so rather than doing it.',
      ),
    };
  }

  // ------------------------------------------------------------- loop gate

  /**
   * Refuse a message that cannot advance the work.
   *
   * This is the smallest set of rules that makes an acknowledgement loop
   * impossible without making a real conversation impossible, and each one
   * closes a specific way the fleet was observed to spin:
   *
   *  1. **A sealed thread stays sealed.** One `answer` ends a thread. The
   *     observed loop was two agents agreeing, at length, that they agreed;
   *     after the first answer there is nothing a further message can say
   *     that a work item cannot say better.
   *  2. **An `ask` must name what it is about.** A question with no work
   *     item behind it is almost always a status enquiry, and status is a
   *     row to be read rather than a question to be asked.
   *  3. **No talking twice without working in between.** An agent that sends,
   *     sends again, and has appended no other event between the two has done
   *     nothing but talk. This is the rule that actually breaks the cycle:
   *     a loop is by construction two agents producing no events but
   *     messages, so it cannot survive one round.
   *
   * Refusals here follow decision 3942d9a2: every one of them says plainly
   * that it is not a conflict and will not clear by waiting, because an agent
   * that mistakes a policy refusal for a lease will sit and retry forever.
   */
  async #checkMessageGate(
    agentId: string,
    input: { to?: string; kind?: string; thread_id?: string; subject: string },
    body: string,
  ): Promise<void> {
    const kind = (input.kind ?? '').toLowerCase();
    const refuse = async (error: string, hint: string): Promise<never> => {
      await this.ledger.appendEvent(agentId, 'message.refused', {
        kind,
        subject: input.subject,
        why: error,
      });
      throw new ToolError(error, hint);
    };

    // 1. A thread that has been answered is finished.
    if (input.thread_id !== undefined && input.thread_id !== '') {
      if (await this.ledger.threadAnswered(input.thread_id)) {
        await refuse(
          'that thread already has an answer, so it is closed',
          'This is not a conflict and waiting will not clear it. The question was answered; ' +
            'act on the answer. If something new came up, it is new work: update_work, or ' +
            'start a fresh ask that names the work item it is about.',
        );
      }
      const sent = await this.ledger.threadSendCount(input.thread_id, agentId);
      if (sent >= 3) {
        await refuse(
          `you have sent ${sent} messages into this thread already`,
          'This is not a conflict. A thread this long is a sign the exchange is not ' +
            'converging. Decide, record it with update_work, or raise it with the developer.',
        );
      }
    }

    // 2. A question has to be about something.
    if (kind === 'ask' && !/\b(step|work item|item)\s*#?\d+/i.test(`${input.subject} ${body}`)) {
      await refuse(
        'an ask must name the work item or step it is about',
        'This is not a conflict. Write "step 4" (or the work item id) into the subject or ' +
          'body so the answer can be filed against the work. If it is not about a step, it ' +
          'is probably status — read it with get_work instead of asking for it.',
      );
    }

    // 3. Nothing but talk since the last message.
    if (!(await this.ledger.hasProgressSinceLastMessage(agentId))) {
      await refuse(
        'you have not moved the work since your last message',
        'This is not a conflict and no one else is holding anything. You may send again ' +
          'once you have done something: claim a scope, advance a step with update_work, ' +
          'record a decision, or announce_done. If you are genuinely blocked, say so by ' +
          'setting your step to "blocked" with update_work — that reaches everyone and ' +
          'obliges no one to reply.',
      );
    }
  }

  // ----------------------------------------------------------- work ledger

  /**
   * Post the plan.
   *
   * The planner's one write, and the reason the orchestrator no longer waits
   * on an inbox: a plan that is rows can be read whenever the orchestrator
   * next has a turn, by an agent that was not running when it was posted,
   * without anybody having to be told it arrived.
   */
  async postPlan(input: {
    agent_id: string;
    items: ReadonlyArray<{
      step: number;
      title: string;
      detail?: string;
      role?: string | null;
      scopes?: readonly string[];
      depends_on?: readonly number[];
    }>;
  }): Promise<ToolResult<{ items: WorkItemPayload[] }>> {
    const agent = await this.#requireAgent(input.agent_id);

    const gate = checkAction(await this.ledger.getBoundary(agent.id), 'post-plan');
    if (!gate.allowed) {
      throw new ToolError(
        gate.reason,
        'Only a planning role posts the plan. If a step is missing, say so to the planner ' +
          'with send_message; if a step of yours has moved, use update_work.',
      );
    }

    const items = input.items ?? [];
    if (items.length === 0) {
      throw new ToolError(
        'a plan needs at least one step',
        'Each step is { step, title, detail, role, scopes, depends_on }. Number them from 1.',
      );
    }
    const steps = new Set<number>();
    for (const item of items) {
      if (typeof item.step !== 'number' || !Number.isInteger(item.step)) {
        throw new ToolError(
          `step "${String(item.step)}" is not a whole number`,
          'Number the steps 1, 2, 3 — the numbers are how a re-post updates the plan ' +
            'instead of duplicating it.',
        );
      }
      if (steps.has(item.step)) {
        throw new ToolError(
          `step ${item.step} appears twice in this plan`,
          'Each step number may appear once. Two things that happen at the same time are ' +
            'still two steps with two numbers and no dependency between them.',
        );
      }
      steps.add(item.step);
      if ((item.title ?? '').trim() === '') {
        throw new ToolError(`step ${item.step} has no title`, 'Give every step a one-line title.');
      }
    }

    const posted = await this.ledger.postPlan({
      postedBy: agent.id,
      items: items.map((i) => ({
        step: i.step,
        title: i.title.trim(),
        ...(i.detail !== undefined ? { detail: i.detail } : {}),
        ...(i.role !== undefined ? { role: i.role } : {}),
        ...(i.scopes !== undefined ? { scopes: i.scopes } : {}),
        ...(i.depends_on !== undefined ? { dependsOn: i.depends_on } : {}),
      })),
    });

    const parallel = posted.filter((w) => w.dependsOn.length === 0).length;
    return {
      data: { items: posted.map(toWorkItemPayload) },
      text: join(
        `PLAN POSTED  ${posted.length} step${posted.length === 1 ? '' : 's'}`,
        posted.map((w) => `  ${w.step}. ${w.title}${w.role === null ? '' : `  [${w.role}]`}`).join('\n'),
        `  ${parallel} step${parallel === 1 ? '' : 's'} can start immediately. The orchestrator reads this with get_work — you do not need to send it to anybody.`,
      ),
    };
  }

  /**
   * Read the plan, or what has moved in it.
   *
   * `since` is what makes this cheap enough to call at the top of every turn:
   * an agent that has already seen the plan asks what changed and is told
   * nothing, instead of being handed the whole plan to re-read.
   */
  async getWork(input: {
    agent_id: string;
    mine?: boolean;
    since?: number;
  }): Promise<ToolResult<{ items: WorkItemPayload[]; now: number }>> {
    const agent = await this.#requireAgent(input.agent_id);
    const now = await this.ledger.now();

    const all =
      typeof input.since === 'number'
        ? await this.ledger.workItemsSince(input.since)
        : await this.ledger.workItems();
    const items = input.mine === true ? all.filter((w) => w.assignee === agent.id) : all;

    if (items.length === 0) {
      return {
        data: { items: [], now },
        text: join(
          'WORK  nothing',
          typeof input.since === 'number'
            ? '  Nothing has changed since you last looked. Carry on with what you were doing.'
            : '  No plan has been posted yet. The planner posts it with post_plan.',
        ),
      };
    }

    const ready = new Set(items.filter((w) => w.state === 'done').map((w) => w.id));
    const line = (w: (typeof items)[number]): string => {
      const blocked = w.dependsOn.filter((d) => !ready.has(d)).length;
      const who = w.assignee === null ? (w.role ?? 'unassigned') : w.assignee.slice(0, 8);
      const tail =
        w.state === 'blocked' && w.blocker !== null
          ? `\n      blocked: ${w.blocker}`
          : w.state === 'done' && w.result !== null
            ? `\n      ${w.result}`
            : blocked > 0
              ? `\n      waits on ${blocked} unfinished step${blocked === 1 ? '' : 's'}`
              : '';
      return `  ${String(w.step).padStart(2)}. [${w.state}] ${w.title}  (${who})${tail}`;
    };

    return {
      data: { items: items.map(toWorkItemPayload), now },
      text: join(
        `WORK  ${items.length} step${items.length === 1 ? '' : 's'}`,
        items.map(line).join('\n'),
        '  Advance your own steps with update_work. Pass since=' +
          `${now} next time to see only what has moved.`,
      ),
    };
  }

  /**
   * Advance one step.
   *
   * The transition table is the loop-proofing. There is no edge from a state
   * to itself, so reporting the same progress twice is refused rather than
   * echoed, and no transition obliges anybody to respond: an agent that
   * finishes a step says so once, to the ledger, and is done.
   */
  async updateWork(input: {
    agent_id: string;
    id?: string;
    step?: number;
    state: string;
    result?: string;
    blocker?: string;
  }): Promise<ToolResult<WorkItemPayload>> {
    const agent = await this.#requireAgent(input.agent_id);

    const key = input.id !== undefined && input.id !== '' ? input.id : input.step;
    if (key === undefined) {
      throw new ToolError(
        'name the work item: pass id or step',
        'get_work lists both for every step of the plan.',
      );
    }
    const current = await this.#findWorkItem(key);

    const next = (input.state ?? '').toLowerCase().trim() as WorkState;
    if (!WORK_STATES.includes(next)) {
      throw new ToolError(
        `"${input.state}" is not a work state`,
        `Use one of: ${WORK_STATES.join(', ')}.`,
      );
    }

    if (next === current.state) {
      throw new ToolError(
        `step ${current.step} is already "${current.state}"`,
        'This is not a conflict: nothing is wrong and nothing needs doing. Re-stating a ' +
          'state changes nothing, so there is no reason to report it. Carry on.',
      );
    }

    const legal = WORK_TRANSITIONS[current.state];
    if (!legal.includes(next)) {
      throw new ToolError(
        `step ${current.step} cannot go from "${current.state}" to "${next}"`,
        `From "${current.state}" it may go to: ${legal.length === 0 ? '(nowhere — it is finished)' : legal.join(', ')}.`,
      );
    }

    if (next === 'done' && (input.result ?? '').trim() === '') {
      throw new ToolError(
        'finishing a step needs a result',
        'Say what actually changed — the files, the contract, the decision. This is what ' +
          'the next agent reads instead of asking you.',
      );
    }
    if (next === 'blocked' && (input.blocker ?? '').trim() === '') {
      throw new ToolError(
        'blocking a step needs a reason',
        'Say what you need and who could give it to you. A blocker with a named owner ' +
          'reaches that agent without obliging anybody to reply to it.',
      );
    }

    // Taking an unclaimed step is how an agent picks up work, so it also
    // writes down who has it: an assignee is what makes "who is doing this"
    // answerable without asking anybody.
    const claiming = next === 'claimed' || next === 'in_review';
    const updated = await this.ledger.updateWorkItem({
      id: current.id,
      state: next,
      actor: agent.id,
      ...(claiming && current.assignee === null ? { assignee: agent.id } : {}),
      ...(input.result !== undefined ? { result: input.result.trim() } : {}),
      ...(input.blocker !== undefined ? { blocker: input.blocker.trim() } : {}),
    });
    if (updated === null) {
      throw new ToolError('that work item vanished while being updated', 'Call get_work again.');
    }

    return {
      data: toWorkItemPayload(updated),
      text: join(
        `STEP ${updated.step}  ${current.state} → ${updated.state}\n\n  ${updated.title}`,
        next === 'done'
          ? '  Recorded. Nobody needs to be told: whoever depends on this step sees it in get_work.'
          : next === 'blocked'
            ? '  Recorded as blocked. This is visible to the whole fleet without a message.'
            : '  Recorded.',
      ),
    };
  }

  /** A work item by id or by step number, or a refusal that says which exist. */
  async #findWorkItem(key: string | number): Promise<WorkItem> {
    const all = await this.ledger.workItems();
    const found =
      typeof key === 'number' ? all.find((w) => w.step === key) : all.find((w) => w.id === key);
    if (found === undefined) {
      throw new ToolError(
        `no work item ${typeof key === 'number' ? `at step ${key}` : key}`,
        all.length === 0
          ? 'No plan has been posted yet.'
          : `The plan has steps ${all.map((w) => w.step).join(', ')}.`,
      );
    }
    return found;
  }

  // ---------------------------------------------------------- request_agent

  /**
   * Ask for a colleague.
   *
   * An agent cannot start a process, and giving it the ability would make
   * the fleet unbounded in the one dimension that costs real money. What it
   * can do is say what is missing and why, and let whoever owns the fleet
   * launch it. The request is a row, so "the orchestrator decided it needed
   * two coders" is answerable afterwards, and so is "and the human said no".
   */
  async requestAgent(input: {
    agent_id: string;
    role: string;
    reason: string;
    prompt: string;
  }): Promise<ToolResult<{ request_id: string; role: string; status: string }>> {
    const agent = await this.#requireAgent(input.agent_id);

    const gate = checkAction(await this.ledger.getBoundary(agent.id), 'spawn-agents');
    if (!gate.allowed) {
      throw new ToolError(
        gate.reason,
        'Only an orchestrating role builds the fleet. Send a message to the orchestrator asking for what you need.',
      );
    }

    const role = (input.role ?? '').trim();
    const reason = (input.reason ?? '').trim();
    const prompt = (input.prompt ?? '').trim();
    if (role === '' || reason === '' || prompt === '') {
      throw new ToolError(
        'role, reason and prompt are all required',
        'role is the catalog id (planner, frontend-coder, backend-coder, coding, github, security, idea, competitor, customer-sentiment). ' +
          'reason is why this agent is needed. prompt is the brief it starts with.',
      );
    }

    const row = await this.ledger.requestAgent({
      requestedBy: agent.id,
      role,
      reason,
      prompt,
    });

    return {
      data: { request_id: row.id, role: row.role, status: row.status },
      text: join(
        `REQUESTED  ${role}\n\n  ${reason}`,
        '  avise launches it: the developer is asked which provider to run it on, and then ' +
          'it starts and introduces itself. If it cannot be launched you will be told why, ' +
          'by message, rather than left waiting. Do not wait idle meanwhile — carry on, and ' +
          'check read_messages.',
      ),
    };
  }

  async getMission(): Promise<ToolResult<MissionPayload | null>> {
    const mission = toMissionPayload(await this.ledger.getMission());
    return { data: mission, text: renderMission(mission) };
  }
}
