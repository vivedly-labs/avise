import {
  decideGuard,
  formatDuration,
  GUARD_EXIT,
  type GuardDecision,
  type HeldScope,
} from '@avise/core';
import { COUNTERS, type CounterName, type Ledger, type OverrideReason } from '@avise/ledger';
import { allowedPathPatterns, type Policy } from '@avise/server';
import { toRepoRelativePosix } from './fsutil.js';

/**
 * `avise guard` — the one place avise ever sees a write attempt.
 *
 * ## Fail closed here, fail open at commit
 *
 * A write with no claim is refused, and so is a write avise could not check.
 * The referee must not approve what it could not see: if the ledger will not
 * open, avise has not decided the write is fine, it has decided nothing, and
 * exiting 0 would report "checked, allowed" to an agent about to overwrite
 * someone else's work. The guarantee is "nobody writes outside a claim", not
 * "usually".
 *
 * The commit hook does the inverse, and that is not an inconsistency. A
 * refused write costs an agent one tool call and a message naming exactly
 * what to declare. A refused commit costs a person work they cannot get back
 * by trying again, at the moment they are trying to save it — and the second
 * time it happens for a reason that was not their fault, avise is
 * uninstalled. The asymmetry is in `GUARD_EXIT` in `@avise/core`, where both
 * hook templates can be read against it.
 */
export interface GuardOptions {
  agent: string;
  file: string;
  repoRoot: string;
  policy: Policy;
  now?: number;
  /**
   * Record the outcome in the ledger. Off for `--explain`: asking why a write
   * would be refused must not move the override rate that exists to explain
   * it.
   */
  record?: boolean;
  /**
   * The caller is setting a refusal aside on purpose (`AVISE_SKIP=1`, or a
   * human at the keyboard). The write is allowed and recorded as an override,
   * which is the numerator of the metric that says whether the matrix is
   * wrong.
   */
  override?: boolean;
}

export interface GuardResult {
  text: string;
  code: number;
}

/** The claims bearing on this key: the key itself and every ancestor of it. */
function bearingClaims(ledger: Ledger, normKey: string, now: number): HeldScope[] {
  const keys = ancestorKeys(normKey);
  return ledger.heldFor(keys, now);
}

/**
 * `file:src/a/b.ts` → itself, `file:src/a`, `file:src`.
 *
 * Enumerated rather than matched with a LIKE, so the lookup stays an indexed
 * probe per key and a claim key containing a `%` cannot widen the query.
 */
export function ancestorKeys(normKey: string): string[] {
  const colon = normKey.indexOf(':');
  if (colon === -1) return [normKey];
  const kind = normKey.slice(0, colon);
  const key = normKey.slice(colon + 1);
  const out = [normKey];
  const parts = key.split('/');
  for (let i = parts.length - 1; i > 0; i -= 1) {
    out.push(`${kind}:${parts.slice(0, i).join('/')}`);
  }
  return out;
}

function counterFor(decision: GuardDecision, override: boolean): CounterName {
  if (decision.reason === 'policy-allow') return COUNTERS.overridePolicy;
  if (decision.allowed) return COUNTERS.writeAllowed;
  return override ? COUNTERS.overrideSkip : COUNTERS.writeBlocked;
}

function overrideReason(decision: GuardDecision): OverrideReason {
  return decision.reason === 'policy-allow' ? 'policy' : 'skip';
}

/**
 * Records the outcome, and never lets recording change it.
 *
 * A telemetry bug must not turn an ALLOWED into a block or a refusal into an
 * allowance, so the append is wrapped and its failure only reaches stderr.
 * Silence would be worse than either: a ledger that stopped recording while
 * reporting a healthy override rate is a ledger lying about enforcement.
 */
function record(
  ledger: Ledger,
  opts: { actor: string; normKey: string; decision: GuardDecision; override: boolean },
): void {
  const { decision, override } = opts;
  const type =
    decision.reason === 'policy-allow' || override
      ? 'write.override'
      : decision.allowed
        ? 'write.allowed'
        : 'write.blocked';

  try {
    ledger.recordObservation({
      actor: opts.actor,
      type,
      payload: {
        normKey: opts.normKey,
        reason: decision.reason,
        ...(type === 'write.override' ? { override: overrideReason(decision) } : {}),
        ...(decision.pattern !== null ? { pattern: decision.pattern } : {}),
        ...(decision.claim !== null ? { claimId: decision.claim.claimId } : {}),
        ...(decision.others.length > 0
          ? { heldBy: decision.others.map((o) => o.agentName ?? o.agentId) }
          : {}),
      },
      counter: counterFor(decision, override),
    });
  } catch (err) {
    process.stderr.write(
      `avise: the verdict stands, but it could not be recorded (${(err as Error).message}).\n` +
        '       Run `avise doctor`: an override rate computed from a ledger that\n' +
        '       stopped recording is worse than no override rate.\n',
    );
  }
}

// ---------------------------------------------------------------- rendering

function holderLines(others: readonly HeldScope[], now: number, normKey: string): string[] {
  const h = others[0]!;
  const match = h.scope.normKey === normKey ? 'this file' : `${h.scope.normKey}, which covers it`;
  return [
    `  ${h.agentName ?? h.agentId} holds ${match}: ${h.scope.operation}`,
    `  Their intent: "${h.intentSummary ?? '(no summary given)'}"`,
    `  Their lease expires in ${formatDuration(h.expiresAt - now)}.`,
    '',
    '  Do not write here. Options:',
    `    1. query_scope("${normKey}") to see their full plan`,
    '    2. Work on something else until their lease expires',
  ];
}

function unclaimedLines(agentName: string, normKey: string): string[] {
  return [
    `  ${agentName} holds no claim covering this file.`,
    '',
    '  Declare and claim it first:',
    `    declare_intent({ agent_id, summary: "...", scopes: ["${normKey}=MODIFY"] })`,
    `    claim_scope({ agent_id, intent_id, scopes: ["${normKey}=MODIFY"] })`,
  ];
}

/**
 * Exit 0 when the file is covered by a claim this agent holds or by a policy
 * exemption, 1 when nothing covers it. This is what the PreToolUse and
 * pre-commit hooks consult, so the message on failure has to tell the agent
 * exactly how to get unstuck.
 */
export function guard(ledger: Ledger, opts: GuardOptions): GuardResult {
  const now = opts.now ?? Date.now();
  const rel = toRepoRelativePosix(opts.repoRoot, opts.file);
  const normKey = `file:${rel}`;
  const agent = ledger.getAgent(opts.agent);
  const override = opts.override === true;

  const decision = decideGuard({
    normKey,
    relPath: rel,
    agentId: agent?.id ?? null,
    bearing: agent === null ? [] : bearingClaims(ledger, normKey, now),
    allowPatterns: allowedPathPatterns(opts.policy),
  });

  if (opts.record !== false) {
    record(ledger, {
      actor: agent?.id ?? opts.agent,
      normKey,
      decision,
      override: override && !decision.allowed,
    });
  }

  // A policy exemption is allowed, and never silently. An over-broad pattern
  // has to be discoverable from the output rather than from an incident.
  if (decision.reason === 'policy-allow') {
    return {
      code: GUARD_EXIT.allowed,
      text:
        `ALLOWED  ${rel}  (policy)\n` +
        `  No claim was needed: "${decision.pattern}" in ${opts.policy.source ?? 'policy'} exempts this path.\n` +
        '  Recorded as a policy override. If this pattern is firing on files you\n' +
        '  do coordinate over, it is too broad — narrow it.',
    };
  }

  if (decision.allowed) {
    const h = decision.claim!;
    const via =
      decision.reason === 'claim-ancestor' ? ` via ${h.scope.normKey}` : '';
    return {
      code: GUARD_EXIT.allowed,
      text:
        `ALLOWED  ${rel}\n` +
        `  ${agent!.name} holds ${h.scope.operation}${via}, lease expires in ${formatDuration(h.expiresAt - now)}`,
    };
  }

  if (decision.reason === 'unknown-agent') {
    // Refused, not waved through. "I do not know who you are" is not a
    // reason to approve a write.
    return {
      code: GUARD_EXIT.refused,
      text:
        `DENIED  ${rel}\n\n` +
        `  No agent is registered with id ${opts.agent}.\n` +
        '  Call register_agent and use the agent_id it returns.',
    };
  }

  const body =
    decision.reason === 'held-by-other'
      ? holderLines(decision.others, now, normKey)
      : unclaimedLines(agent!.name, normKey);

  if (override) {
    return {
      code: GUARD_EXIT.allowed,
      text:
        `OVERRIDDEN  ${rel}\n\n` +
        `${body.slice(0, 1).join('\n')}\n\n` +
        '  Allowed anyway, and recorded as an override. Overrides are counted:\n' +
        '  `avise doctor` reports the rate, and a high one means the matrix is\n' +
        '  wrong rather than that you are careless.',
    };
  }

  return { code: GUARD_EXIT.refused, text: [`DENIED  ${rel}`, '', ...body].join('\n') };
}

// ----------------------------------------------------------------- explain

export interface ExplainOptions {
  /** Optional: with an agent, the answer for that agent; without, for anybody. */
  agent?: string;
  file: string;
  repoRoot: string;
  policy: Policy;
  now?: number;
}

/**
 * `avise guard --explain <path>` — why a write here would be refused.
 *
 * Exits 0 whatever the answer, because asking is not writing, and records
 * nothing. A refusal that cannot be interrogated gets turned off: the
 * difference between a tool that is trusted and one that is tolerated is
 * whether its decisions can be checked before they bite.
 */
export function explain(ledger: Ledger, opts: ExplainOptions): GuardResult {
  const now = opts.now ?? Date.now();
  const rel = toRepoRelativePosix(opts.repoRoot, opts.file);
  const normKey = `file:${rel}`;
  const agent = opts.agent === undefined ? null : ledger.getAgent(opts.agent);

  const lines: string[] = [`avise guard --explain  ${rel}`, ''];

  // A surprising normalization is itself a common cause of a surprising
  // refusal, so it is the first thing shown.
  lines.push(`  Scope key     ${normKey}`);
  lines.push(
    `  Asking as     ${
      agent !== null
        ? `${agent.name} (${agent.id})`
        : opts.agent !== undefined
          ? `${opts.agent} — NOT REGISTERED`
          : 'nobody in particular (pass --agent to ask for one agent)'
    }`,
  );

  const patterns = allowedPathPatterns(opts.policy);
  const decision = decideGuard({
    normKey,
    relPath: rel,
    agentId: agent?.id ?? null,
    bearing: bearingClaims(ledger, normKey, now),
    allowPatterns: patterns,
  });

  lines.push('');
  lines.push('  POLICY');
  if (decision.reason === 'policy-allow') {
    lines.push(`    exempt: "${decision.pattern}" in ${opts.policy.source ?? 'policy'}`);
    lines.push('    A write here needs no claim, and is recorded as a policy override.');
  } else if (patterns.length === 0) {
    lines.push(
      `    no [paths] exemptions${opts.policy.source === null ? ' (no policy file; using defaults)' : ` in ${opts.policy.source}`}`,
    );
  } else {
    lines.push(`    no exemption matches. Patterns tried, in order:`);
    for (const p of patterns) lines.push(`      ${p}`);
  }

  const bearing = bearingClaims(ledger, normKey, now);
  lines.push('');
  lines.push('  CLAIMS BEARING ON IT');
  if (bearing.length === 0) {
    lines.push('    none — nobody holds this file or any directory above it');
  } else {
    for (const h of bearing) {
      const kind = h.scope.normKey === normKey ? 'exact' : 'ancestor';
      const whose = agent !== null && h.agentId === agent.id ? ' (yours)' : '';
      lines.push(
        `    ${h.scope.normKey}  ${h.scope.operation}  ${kind}${whose}`,
      );
      lines.push(
        `      held by ${h.agentName ?? h.agentId}, ${formatDuration(h.expiresAt - now)} left` +
          `${h.intentSummary == null ? '' : `, for "${h.intentSummary}"`}`,
      );
    }
  }

  // What each hook would actually do, which may legitimately differ.
  lines.push('');
  lines.push('  WHAT WOULD HAPPEN');
  if (decision.allowed) {
    lines.push('    write  (PreToolUse):  ALLOWED');
    lines.push('    commit (pre-commit):  ALLOWED');
  } else if (decision.reason === 'unknown-agent') {
    lines.push('    write  (PreToolUse):  REFUSED — the agent id is not registered');
    lines.push('    commit (pre-commit):  REFUSED — same');
    lines.push('');
    lines.push('    Call register_agent and export the agent_id it returns as AVISE_AGENT_ID.');
  } else {
    lines.push(
      `    write  (PreToolUse):  REFUSED — ${
        decision.reason === 'held-by-other'
          ? `${decision.others[0]!.agentName ?? decision.others[0]!.agentId} holds it`
          : 'no claim covers it'
      }`,
    );
    lines.push('    commit (pre-commit):  REFUSED — same');
    lines.push('');
    lines.push('    To get unstuck:');
    lines.push(`      declare_intent({ agent_id, summary: "...", scopes: ["${normKey}=MODIFY"] })`);
    lines.push(`      claim_scope({ agent_id, intent_id, scopes: ["${normKey}=MODIFY"] })`);
    lines.push('');
    lines.push('    If a claim should never have been needed here, that is a policy gap,');
    lines.push('    not a discipline problem: add the path to [paths] in .avise/policy.toml.');
  }

  lines.push('');
  lines.push('  If the referee itself cannot be reached, a write is REFUSED and a commit is');
  lines.push('  ALLOWED. avise never approves what it could not check, and never stops a');
  lines.push('  person committing because its own ledger is broken.');
  lines.push('');
  lines.push('  Nothing was recorded: asking why is not a write.');

  return { code: GUARD_EXIT.allowed, text: lines.join('\n') };
}
