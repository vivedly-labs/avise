import { SCOPE_KINDS, ScopeParseError, formatDuration, missionFreshness, parseScope } from '@avise/core';
import type { Ledger } from '@avise/ledger';
import { loadPolicy, resolvePaths, type Policy } from '@avise/server';
import { join, resolve } from 'node:path';
import { detectAgents } from './detect.js';
import { fileExists, readText, toRepoRelativePosix } from './fsutil.js';
import type { WiringFinding } from './agents/preflight.js';
import type { RelayDiagnosis } from './relay-doctor.js';
import { plainUi, type Ui } from './ui/index.js';

/**
 * The read and write commands other than `init`. Each returns text plus an
 * exit code, so the same logic is testable without spawning a process.
 */
export interface CommandOutput {
  text: string;
  code: number;
}

// ------------------------------------------------------------------- status

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ');
}

function table(headers: string[], rows: string[][], indent = '  '): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const line = (cells: string[]): string =>
    indent + cells.map((c, i) => pad(c, widths[i]!)).join('  ').trimEnd();
  const out = [line(headers), indent + widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

/**
 * `avise status`: the whole ledger, at a glance.
 *
 * Takes a `Ui` so the same function renders a coloured terminal, a plain
 * pipe and a test. Nothing here decides whether colour is on -- it asks the
 * `Ui`, which asked the terminal once -- so there is no second rendering of
 * this screen that can drift from the first.
 */
export function status(
  ledger: Ledger,
  now: number = Date.now(),
  u: Ui = plainUi(),
): CommandOutput {
  const s = ledger.status(now);
  const lines: string[] = [];
  const T = u.theme;

  // The mission goes at the top: it is the thing a human most wants to
  // re-read, and the thing most often out of date.
  const freshness = missionFreshness(s.mission, now);
  if (freshness.kind === 'fresh') {
    const m = freshness.mission;
    lines.push(u.heading('mission'));
    lines.push(`  ${u.bold(m.goal)}`);
    for (const c of m.constraints) lines.push(`  ${u.muted('must:')} ${c}`);
    for (const g of m.nonGoals) lines.push(`  ${u.warn('NOT:')}  ${g}`);
    lines.push(`  ${u.muted(`set by ${m.setBy}, ${formatDuration(freshness.ageMs)} ago`)}`);
  } else {
    lines.push(u.heading('mission', 'none set'));
    if (freshness.kind === 'stale') {
      lines.push(
        `  ${u.muted(`The last mission was set ${formatDuration(freshness.ageMs)} ago by ${freshness.mission.setBy}, too long to still read as current:`)}`,
      );
      lines.push(`  ${u.muted(freshness.mission.goal)}`);
    }
    lines.push(
      `  ${u.muted('Agents have nothing telling them why this work exists or what is out of scope.')}`,
    );
    lines.push(
      `  ${u.muted('Set one:')}  avise mission set "<goal>" --non-goal "<what is out of scope>"`,
    );
  }
  lines.push('');

  lines.push(u.heading('agents', s.agents.length));
  if (s.agents.length === 0) {
    lines.push(`  ${u.muted('none registered yet')}`);
  } else {
    lines.push(
      ...u.table(
        ['NAME', 'HELD', 'OPEN', 'LAST SEEN', 'WORKTREE'],
        s.agents.map((a) => [
          a.heldScopes > 0 ? u.active(a.name) : a.name,
          a.heldScopes > 0 ? u.ok(String(a.heldScopes)) : u.muted('0'),
          a.openIntents > 0 ? String(a.openIntents) : u.muted('0'),
          u.muted(`${formatDuration(now - a.lastSeenAt)} ago`),
          a.worktreePath ?? u.muted('-'),
        ]),
        {
          align: ['left', 'right', 'right', 'right', 'left'],
          // A path's distinguishing part is its end; a column of paths all
          // cut to their shared prefix tells the reader nothing.
          truncateFrom: ['end', 'end', 'end', 'end', 'start'],
        },
      ),
    );
  }
  lines.push('');

  lines.push(u.heading('held scopes', s.heldScopes.length));
  if (s.heldScopes.length === 0) {
    lines.push(`  ${u.muted('nothing is claimed; every scope is free')}`);
  } else {
    lines.push(
      ...u.table(
        ['SCOPE', 'OP', 'AGENT', 'EXPIRES IN', 'INTENT'],
        s.heldScopes.map((h) => {
          const left = h.expiresAt - now;
          return [
            u.accent(h.scope.normKey),
            h.scope.operation,
            h.agentName ?? h.agentId,
            leaseCell(u, left),
            h.intentSummary ?? u.muted('-'),
          ];
        }),
        { truncateFrom: ['start', 'end', 'end', 'end', 'end'] },
      ),
    );
  }
  lines.push('');

  lines.push(u.heading('expiring soon', s.expiringSoon.length));
  if (s.expiringSoon.length === 0) {
    lines.push(`  ${u.muted('no lease lapses in the next 5 minutes')}`);
  } else {
    for (const h of s.expiringSoon) {
      lines.push(
        `  ${u.accent(h.scope.normKey)}  ${u.muted(`held by ${h.agentName ?? h.agentId},`)} ` +
          `${u.warn(`${formatDuration(h.expiresAt - now)} left`)}`,
      );
    }
  }
  lines.push('');

  lines.push(u.heading('open conflicts', s.openConflicts.length));
  if (s.openConflicts.length === 0) {
    lines.push(`  ${u.muted('none outstanding')}`);
  } else {
    for (const c of s.openConflicts) {
      const incoming = ledger.getAgent(c.incomingAgentId);
      const holder = ledger.getAgent(c.holderAgentId);
      const verdict = c.verdict.toUpperCase();
      lines.push('');
      lines.push(`  ${u.muted(c.id)}`);
      lines.push(
        `    ${u.badge(verdict, verdict.startsWith('BLOCK') ? T.danger : T.warn)}  ` +
          `${u.bold(c.normKey)}  ${u.muted(`(${c.rule})`)}`,
      );
      lines.push(
        `    ${incoming?.name ?? c.incomingAgentId} wants ${u.danger(c.incomingOperation)}, ` +
          `${holder?.name ?? c.holderAgentId} holds ${u.ok(c.holderOperation)}`,
      );
      lines.push(`    ${u.muted(`detected ${formatDuration(now - c.detectedAt)} ago`)}`);
      lines.push(`    ${u.muted('arbitrate:')}  avise arbitrate ${c.id} --allow | --deny`);
    }
  }

  return { text: lines.join('\n'), code: 0 };
}

/**
 * A lease as a bar plus the time left, coloured by how much is left.
 *
 * The bar is the point: a column of durations all reading "12m" hides which
 * one is nearly gone, and the lease about to lapse is the only one anybody
 * needs to act on.
 */
function leaseCell(u: Ui, msLeft: number): string {
  const full = 30 * 60 * 1000;
  const frac = Math.max(0, Math.min(1, msLeft / full));
  const color = msLeft < 5 * 60 * 1000 ? u.theme.danger : msLeft < 15 * 60 * 1000 ? u.theme.warn : u.theme.ok;
  if (!u.paint.enabled) return formatDuration(msLeft);
  return `${u.meter(frac, 8, color)} ${u.muted(formatDuration(msLeft))}`;
}

/**
 * The same snapshot as {@link status}, as one JSON document for a program:
 * times stay epoch milliseconds beside the `now` they were measured against,
 * and nothing here asks a `Ui` about colour, so a pipe never sees an escape.
 */
export function statusJson(ledger: Ledger, now: number = Date.now()): CommandOutput {
  const s = ledger.status(now);
  const freshness = missionFreshness(s.mission, now);
  const doc = {
    now: s.now,
    // `mission` stays whole and unfiltered: a program asking for the snapshot
    // wants the record, and dropping it would make a stale mission and no
    // mission indistinguishable over the wire. The verdict rides alongside
    // instead, from the same helper every rendered surface uses, so a script
    // cannot reach a different conclusion about the same ledger than `avise
    // status` printed a second earlier.
    missionStale: freshness.kind === 'stale',
    missionAgeMs: freshness.kind === 'none' ? null : freshness.ageMs,
    mission: s.mission,
    agents: s.agents,
    heldScopes: s.heldScopes,
    openConflicts: s.openConflicts,
  };
  return { text: JSON.stringify(doc, null, 2), code: 0 };
}

// ---------------------------------------------------------------------- who

export interface WhoOptions {
  /** A path, or a `kind:key` taken as written. */
  target: string;
  repoRoot: string;
  /** Where a relative path is resolved from: the caller's shell, not the repo root. */
  cwd: string;
  now?: number;
  json?: boolean;
}

const SCOPE_KIND_SET: ReadonlySet<string> = new Set<string>(SCOPE_KINDS);

/**
 * Who holds this scope right now, for a human: the inverse of {@link guard}.
 * A path is normalised to `file:<repo-relative-posix>` as guard does; a
 * `kind:key` (or a whole `kind:key=OP` copied from a claim) goes through the
 * same parser a claim does, so it finds the claim whatever spacing or casing
 * the agent used. Free is an answer, so 0; only an unreadable target is 2.
 */
export function who(ledger: Ledger, opts: WhoOptions): CommandOutput {
  const now = opts.now ?? Date.now();
  if (opts.target.trim() === '') {
    return { code: 2, text: 'avise who: name a path or kind:key, e.g. avise who src/payments/index.ts' };
  }
  const colon = opts.target.indexOf(':');
  let normKey: string;
  if (colon > 0 && SCOPE_KIND_SET.has(opts.target.slice(0, colon).trim().toLowerCase())) {
    try {
      normKey = normalizeScopeArg(opts.target);
    } catch (err) {
      if (!(err instanceof ScopeParseError)) throw err;
      return { code: 2, text: `avise who: ${err.message}\n  ${err.hint}` };
    }
  } else {
    normKey = `file:${toRepoRelativePosix(opts.repoRoot, resolve(opts.cwd, opts.target))}`;
  }

  const holders = ledger.scopeHolders(normKey, now);
  if (opts.json === true) {
    const doc = {
      scope: normKey,
      now,
      holders: holders.map((h) => ({
        agentId: h.agentId,
        agentName: h.agentName ?? h.agentId,
        operation: h.scope.operation,
        intentId: h.intentId,
        intentSummary: h.intentSummary ?? null,
        grantedAt: h.grantedAt,
        expiresAt: h.expiresAt,
      })),
    };
    return { text: JSON.stringify(doc, null, 2), code: 0 };
  }

  if (holders.length === 0) {
    return { text: `FREE  ${normKey}\n  Nobody holds it right now.`, code: 0 };
  }
  const lines = [`HELD  ${normKey}`];
  for (const h of holders) {
    lines.push(
      `  ${h.agentName ?? h.agentId} holds it: ${h.scope.operation}, ${formatDuration(h.expiresAt - now)} left`,
    );
    lines.push(`  Their intent: "${h.intentSummary ?? '(no summary given)'}"`);
  }
  return { text: lines.join('\n'), code: 0 };
}

// -------------------------------------------------------------------- guard

export interface GuardOptions {
  agent: string;
  file: string;
  repoRoot: string;
  now?: number;
}

/**
 * Exit 0 when the file is covered by a claim this agent holds, 1 otherwise.
 * This is what the PreToolUse and pre-commit hooks consult, so the message on
 * failure has to tell the agent exactly how to get unstuck.
 */
export function guard(ledger: Ledger, opts: GuardOptions): CommandOutput {
  const now = opts.now ?? Date.now();
  const rel = toRepoRelativePosix(opts.repoRoot, opts.file);
  const normKey = `file:${rel}`;

  const agent = ledger.getAgent(opts.agent);
  if (!agent) {
    return {
      code: 1,
      text:
        `DENIED  ${rel}\n\n` +
        `  No agent is registered with id ${opts.agent}.\n` +
        '  Call register_agent and use the agent_id it returns.',
    };
  }

  const held = ledger.heldFor([normKey], now);
  const mine = held.filter((h) => h.agentId === agent.id);
  if (mine.length > 0) {
    const h = mine[0]!;
    return {
      code: 0,
      text:
        `ALLOWED  ${rel}\n` +
        `  ${agent.name} holds ${h.scope.operation}, lease expires in ${formatDuration(h.expiresAt - now)}`,
    };
  }

  const others = held.filter((h) => h.agentId !== agent.id);
  const lines: string[] = [`DENIED  ${rel}`, ''];
  if (others.length > 0) {
    const h = others[0]!;
    lines.push(`  ${h.agentName ?? h.agentId} holds this file: ${h.scope.operation}`);
    lines.push(`  Their intent: "${h.intentSummary ?? '(no summary given)'}"`);
    lines.push(`  Their lease expires in ${formatDuration(h.expiresAt - now)}.`);
    lines.push('');
    lines.push('  Do not write here. Options:');
    lines.push(`    1. query_scope("${normKey}") to see their full plan`);
    lines.push('    2. Work on something else until their lease expires');
  } else {
    lines.push(`  ${agent.name} holds no claim covering this file.`);
    lines.push('');
    lines.push('  Declare and claim it first:');
    lines.push(
      `    declare_intent({ agent_id, summary: "...", scopes: ["${normKey}=MODIFY"] })`,
    );
    lines.push(`    claim_scope({ agent_id, intent_id, scopes: ["${normKey}=MODIFY"] })`);
  }

  return { code: 1, text: lines.join('\n') };
}

// ---------------------------------------------------------------- arbitrate

export interface ArbitrateOptions {
  conflictId: string;
  decision: 'allow' | 'deny';
  note?: string;
  by?: string;
}

/** A human's ruling on one conflict. Appends to the audit log; never deletes. */
export function arbitrate(ledger: Ledger, opts: ArbitrateOptions): CommandOutput {
  const conflict = ledger.getConflict(opts.conflictId);
  if (!conflict) {
    return {
      code: 1,
      text:
        `ERROR  no conflict with id ${opts.conflictId}\n\n` +
        '  Run `avise status` to list the open conflicts and their ids.',
    };
  }
  if (conflict.resolvedAt !== null) {
    return {
      code: 1,
      text:
        `ERROR  conflict ${opts.conflictId} was already resolved\n\n` +
        `  ${conflict.resolution}\n  by ${conflict.resolvedBy ?? 'unknown'}`,
    };
  }

  const resolution = opts.note ? `${opts.decision}: ${opts.note}` : opts.decision;
  ledger.resolveConflict(opts.conflictId, resolution, opts.by ?? 'human');

  const incoming = ledger.getAgent(conflict.incomingAgentId);
  const holder = ledger.getAgent(conflict.holderAgentId);

  const lines = [
    `${opts.decision === 'allow' ? 'ALLOWED' : 'DENIED'}  ${conflict.normKey}`,
    '',
    `  Conflict ${conflict.id} is closed.`,
    `  ${incoming?.name ?? conflict.incomingAgentId} wanted ${conflict.incomingOperation}; ` +
      `${holder?.name ?? conflict.holderAgentId} holds ${conflict.holderOperation}.`,
  ];
  if (opts.note) lines.push(`  Note: ${opts.note}`);
  lines.push('');

  if (opts.decision === 'allow') {
    lines.push(
      `  This records your ruling. It does NOT move the lease: ${holder?.name ?? 'the holder'} still holds`,
    );
    lines.push('  it. To hand the scope over, have them call announce_done, or wait for the lease');
    lines.push('  to expire. avise never takes a lease away from a running agent.');
  } else {
    lines.push(
      `  ${incoming?.name ?? 'The blocked agent'} should narrow its scope or pick different work.`,
    );
  }

  return { code: 0, text: lines.join('\n') };
}

// ------------------------------------------------------------------- doctor

interface Diagnosis {
  level: 'ok' | 'warn' | 'error';
  what: string;
  fix?: string;
}

export interface DoctorOptions {
  cwd?: string;
  db?: string;
  home?: string;
  /**
   * Set when a relay is configured, which changes what `doctor` is reporting
   * on. There is no local ledger in relay-client mode and there is not
   * supposed to be, so the ledger checks are replaced by `checks` — the
   * reachability, auth and skew probes from `relay-doctor.ts`.
   *
   * The probes are passed in already run rather than performed here, so
   * `doctor` stays synchronous and testable without a socket. `bin.ts` runs
   * them, because that is where the network belongs.
   */
  relay?: {
    url: string;
    checks: readonly RelayDiagnosis[];
  };
  /**
   * What the agent-wiring probe found, passed in already run.
   *
   * Same split as `relay`, for the same reason: the probe starts a child
   * process and speaks MCP to it, and `doctor` stays synchronous and
   * testable without one. `bin.ts` runs it.
   *
   * This is the check that was missing when every read-trust agent avise
   * launched failed to register and nothing anywhere said why. Every other
   * check in here reads a file and reports what it says; this one is the
   * only one that establishes the server actually starts.
   */
  wiring?: {
    configPath: string;
    findings: readonly WiringFinding[];
  };
}

/** Two paths naming the same file, allowing for separator and case differences. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => resolve(p).split('\\').join('/');
  const left = norm(a);
  const right = norm(b);
  return left === right || left.toLowerCase() === right.toLowerCase();
}

/**
 * Whether the agent's config points at this ledger.
 *
 * The config is parsed rather than substring-matched: JSON escapes the
 * backslashes in a Windows path, so comparing raw text reports a mismatch on
 * a config that is in fact correct.
 */
function configuredLedgerMatches(
  text: string,
  format: 'json' | 'toml',
  dbPath: string,
): boolean {
  if (format === 'json') {
    try {
      const doc = JSON.parse(text) as Record<string, unknown>;
      const servers = (doc['mcpServers'] ?? doc['servers']) as
        | Record<string, { args?: unknown }>
        | undefined;
      const args = servers?.['avise']?.args;
      if (!Array.isArray(args)) return false;
      const dbFlag = args.indexOf('--db');
      // No --db at all means the server falls back to this repo's git root,
      // which is this ledger.
      if (dbFlag === -1) return true;
      const configured = args[dbFlag + 1];
      return typeof configured === 'string' && samePath(configured, dbPath);
    } catch {
      return false;
    }
  }

  // TOML: match the quoted path in the avise block.
  const block = /\[mcp_servers\.avise\][\s\S]*?(?=\n\s*\[|$)/.exec(text);
  if (!block) return false;
  if (!block[0].includes('--db')) return true;
  for (const match of block[0].matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const value = match[1]!.replace(/\\(.)/g, '$1');
    if (samePath(value, dbPath)) return true;
  }
  return false;
}

/**
 * Checks the ledger, the configs and the hooks, and says what is wrong and how
 * to fix it. A missing mission is a warning, never an error: avise works fully
 * without one.
 */
export function doctor(
  ledger: Ledger | null,
  ledgerError: string | null,
  opts: DoctorOptions = {},
  u: Ui = plainUi(),
): CommandOutput {
  const cwd = opts.cwd ?? process.cwd();
  const paths = resolvePaths({ cwd, ...(opts.db !== undefined ? { db: opts.db } : {}) });
  const policy: Policy = loadPolicy(paths.aviseDir);
  const found: Diagnosis[] = [];

  // --- repository
  if (paths.dbSource === 'cwd') {
    found.push({
      level: 'warn',
      what: `not inside a git repository (using ${paths.repoRoot})`,
      fix: 'Run avise from inside your repo, or pass --db to name the ledger explicitly.',
    });
  } else {
    found.push({ level: 'ok', what: `repository root: ${paths.repoRoot}` });
  }

  // --- ledger, or the relay that stands in for it
  if (opts.relay !== undefined) {
    found.push({
      level: 'ok',
      what: `no local ledger: coordinating through the relay at ${opts.relay.url}`,
    });
    found.push(...opts.relay.checks);
  } else if (ledgerError !== null || ledger === null) {
    found.push({
      level: 'error',
      what: `ledger at ${paths.dbPath} could not be opened: ${ledgerError ?? 'unknown error'}`,
      fix: `Run \`avise init\` to create it. If the file exists but is corrupt, move it aside: the ledger is local state and safe to lose (mv "${paths.dbPath}" "${paths.dbPath}.broken").`,
    });
  } else {
    const s = ledger.status();
    found.push({
      level: 'ok',
      what: `ledger: ${paths.dbPath} (${s.agents.length} agents, ${s.heldScopes.length} held scopes, ${s.openConflicts.length} open conflicts)`,
    });

    const missionState = missionFreshness(s.mission, s.now);
    if (missionState.kind === 'none') {
      found.push({
        level: 'warn',
        what: 'no mission is set, so agents are not told why this work exists',
        fix: 'avise mission set "<goal>" --constraint "<what must hold>" --non-goal "<what is out of scope>"',
      });
    } else if (missionState.kind === 'stale') {
      // Warned about rather than reported ok, because the failure this
      // catches is silent: agents go on being handed a brief written for
      // work that finished, and nothing about the output looks wrong.
      found.push({
        level: 'warn',
        what: `the mission is ${formatDuration(missionState.ageMs)} old, so the views no longer show it as current: "${missionState.mission.goal}"`,
        fix: 'Set a current one, or re-set the same text to confirm it still stands: avise mission set "<goal>" --non-goal "<what is out of scope>"',
      });
    } else {
      found.push({ level: 'ok', what: `mission set by ${s.mission?.setBy ?? 'human'}` });
      if (missionState.mission.nonGoals.length === 0) {
        found.push({
          level: 'warn',
          what: 'the mission has no non-goals',
          fix: 'Add them with --non-goal. Non-goals prevent collisions before any scope is declared, because an agent reads them and never forms the intent.',
        });
      }
    }

    if (s.openConflicts.length > 0) {
      found.push({
        level: 'warn',
        what: `${s.openConflicts.length} conflict${s.openConflicts.length === 1 ? '' : 's'} awaiting a human`,
        fix: 'avise status  (then: avise arbitrate <conflict-id> --allow | --deny)',
      });
    }
  }

  // --- policy
  if (policy.source === null) {
    found.push({
      level: 'ok',
      what: `no policy file; using defaults (lease ${policy.leaseSeconds}s, on_block=${policy.onBlock})`,
    });
  } else {
    found.push({ level: 'ok', what: `policy: ${policy.source}` });
    for (const warning of policy.warnings) {
      found.push({
        level: 'warn',
        what: `policy: ${warning}`,
        fix: `Fix the line in ${policy.source}; the default is being used for it.`,
      });
    }
  }
  if (policy.onBlock === 'warn') {
    found.push({
      level: 'warn',
      what: 'on_block = "warn": avise is advisory-soft, so nothing is ever blocked',
      fix: 'Set on_block = "refuse" in .avise/policy.toml to make blocks binding.',
    });
  }

  // --- agent configs
  const detected = detectAgents(paths.repoRoot, opts.home);
  // In relay mode the config points at `avise mcp --relay`, not at a ledger
  // path, so the "points at a different ledger" check below has nothing to
  // compare and would warn on a correct setup.
  const checkLedgerPath = opts.relay === undefined;
  if (detected.length === 0) {
    found.push({
      level: 'warn',
      what: 'no coding agent detected in this repo',
      fix: 'avise looks for .claude/, CLAUDE.md, .cursor/, .codex/, AGENTS.md or ~/.claude.json. Add the MCP server by hand if your agent is elsewhere.',
    });
  }
  for (const agent of detected) {
    const configPath = join(paths.repoRoot, agent.configPath);
    const text = readText(configPath);
    if (text === null) {
      found.push({
        level: 'error',
        what: `${agent.label} is installed but ${agent.configPath} is missing, so it cannot see avise`,
        fix: 'Run `avise init` to write it.',
      });
      continue;
    }
    if (!/\bavise\b/.test(text)) {
      found.push({
        level: 'error',
        what: `${agent.configPath} has no avise entry, so ${agent.label} will not call it`,
        fix: 'Run `avise init` to merge the entry in. Your existing servers are preserved and the file is backed up first.',
      });
      continue;
    }
    if (checkLedgerPath && !configuredLedgerMatches(text, agent.configFormat, paths.dbPath)) {
      found.push({
        level: 'warn',
        what: `${agent.configPath} points at a different ledger than this one (${paths.dbPath})`,
        fix: 'Two agents on two ledgers cannot see each other. Re-run `avise init --db <shared path>` in each worktree, pointing both at one file.',
      });
    } else {
      found.push({ level: 'ok', what: `${agent.label}: configured in ${agent.configPath}` });
    }
  }

  // --- the server avise hands to the agents it launches
  //
  // Distinct from the "agent configs" block above, and the difference is the
  // whole point of the check. That block reads the config an agent was
  // configured with by hand and reports what the file says. This one reports
  // on the server avise writes for the agents it launches itself, and reports
  // whether it actually runs.
  if (opts.wiring !== undefined) {
    for (const finding of opts.wiring.findings) {
      found.push({
        level: finding.level,
        what: finding.what,
        ...(finding.fix !== undefined ? { fix: finding.fix } : {}),
      });
    }
  }

  // --- instructions
  if (fileExists(join(paths.repoRoot, 'AVISE.md'))) {
    found.push({ level: 'ok', what: 'AVISE.md present' });
  } else {
    found.push({
      level: 'warn',
      what: 'AVISE.md is missing, so agents have no instructions telling them to declare first',
      fix: 'Run `avise init`.',
    });
  }
  for (const file of ['CLAUDE.md', 'AGENTS.md']) {
    const path = join(paths.repoRoot, file);
    const text = readText(path);
    if (text === null) continue;
    if (!/AVISE\.md/.test(text)) {
      found.push({
        level: 'warn',
        what: `${file} does not reference AVISE.md, so agents may never read it`,
        fix: 'Run `avise init`, or add: Read @AVISE.md and follow it before editing any file in this repo.',
      });
    } else {
      found.push({ level: 'ok', what: `${file} references AVISE.md` });
    }
  }

  // --- hooks (opt-in, so their absence is informational)
  const shim = join(paths.repoRoot, '.avise', 'hooks', 'claude-pretooluse.mjs');
  const settings = readText(join(paths.repoRoot, '.claude', 'settings.json'));
  const hookInstalled = fileExists(shim) && settings !== null && settings.includes('claude-pretooluse');
  found.push(
    hookInstalled
      ? { level: 'ok', what: 'strict mode: the PreToolUse hook will block uncovered writes' }
      : {
          level: 'ok',
          what: 'advisory mode: agents must choose to call avise (run `avise init --strict` to enforce it)',
        },
  );

  // --- gitignore
  const gitignore = readText(join(paths.repoRoot, '.gitignore'));
  if (gitignore !== null && !/^\s*\.avise\/?\s*$/m.test(gitignore)) {
    found.push({
      level: 'warn',
      what: '.avise/ is not in .gitignore, so the ledger may get committed',
      fix: 'Run `avise init`, or add `.avise/` to .gitignore.',
    });
  }

  const errors = found.filter((f) => f.level === 'error');
  const warnings = found.filter((f) => f.level === 'warn');

  // The marks keep their exact plain-text spelling and width: the Ui only
  // wraps them in colour, which is the identity when colour is off, so a pipe
  // or a log sees the same bytes it always did.
  const lines: string[] = [u.brand('avise doctor'), ''];
  for (const f of found) {
    const mark =
      f.level === 'ok'
        ? u.ok('  ok   ')
        : f.level === 'warn'
          ? u.warn('  warn ')
          : u.danger('  ERROR');
    lines.push(`${mark} ${f.what}`);
    if (f.fix) lines.push(`         ${u.muted('fix:')} ${f.fix}`);
  }
  lines.push('');
  if (errors.length === 0 && warnings.length === 0) {
    lines.push(`  ${u.ok('All good.')}`);
  } else {
    const summary = `${errors.length} error${errors.length === 1 ? '' : 's'}, ${warnings.length} warning${warnings.length === 1 ? '' : 's'}.`;
    lines.push(`  ${errors.length > 0 ? u.danger(summary) : u.warn(summary)}`);
    if (errors.length === 0) {
      lines.push(`  ${u.muted('Warnings do not stop avise working.')}`);
    }
  }

  return { text: lines.join('\n'), code: errors.length > 0 ? 1 : 0 };
}

// ------------------------------------------------------------------ mission

export function missionShow(ledger: Ledger, now: number = Date.now()): CommandOutput {
  const freshness = missionFreshness(ledger.getMission(), now);
  if (freshness.kind !== 'fresh') {
    const lines = ['MISSION  none set', ''];
    if (freshness.kind === 'stale') {
      lines.push(
        `  The last mission was set ${formatDuration(freshness.ageMs)} ago by ${freshness.mission.setBy}.`,
      );
      lines.push('  That is too long to go on presenting it as the current brief:');
      lines.push(`    ${freshness.mission.goal}`);
      lines.push('');
      lines.push('  It is kept on record. Re-set the same text to confirm it still stands.');
      lines.push('');
    }
    lines.push('  Set one so every agent is told why this work exists:');
    lines.push(
      '    avise mission set "<goal>" --constraint "<what must hold>" --non-goal "<out of scope>"',
    );
    return { code: 0, text: lines.join('\n') };
  }
  const mission = freshness.mission;
  const lines = ['MISSION', '', `  Goal:  ${mission.goal}`];
  if (mission.constraints.length > 0) {
    lines.push('  Constraints:');
    for (const c of mission.constraints) lines.push(`    - ${c}`);
  }
  if (mission.nonGoals.length > 0) {
    lines.push('  Non-goals:');
    for (const g of mission.nonGoals) lines.push(`    - NOT ${g}`);
  }
  lines.push('');
  lines.push(`  Set by ${mission.setBy}, ${formatDuration(now - mission.setAt)} ago.`);
  lines.push('  Every declare_intent response carries this, unprompted.');
  return { code: 0, text: lines.join('\n') };
}

export function missionSet(
  ledger: Ledger,
  input: { goal: string; constraints: string[]; nonGoals: string[]; author?: string },
): CommandOutput {
  const goal = input.goal.trim();
  if (goal === '') {
    return {
      code: 1,
      text:
        'ERROR  a mission needs a goal\n\n' +
        '  avise mission set "<why this work exists>" [--constraint "..."] [--non-goal "..."]',
    };
  }

  const previous = ledger.getMission();
  ledger.setMission({
    goal,
    constraints: input.constraints,
    nonGoals: input.nonGoals,
    author: input.author ?? 'human',
  });

  const lines = ['MISSION SET', ''];
  if (previous) {
    lines.push(
      `  Supersedes the previous mission (${previous.id}), which is kept on record, not overwritten.`,
    );
    lines.push('');
  }
  lines.push(missionShow(ledger).text.split('\n').slice(2).join('\n'));
  return { code: 0, text: lines.join('\n') };
}

/** Validates a scope string from the command line, for `avise query`. */
export function normalizeScopeArg(raw: string): string {
  const scope = parseScope(raw.includes('=') ? raw : `${raw}=READ`);
  return scope.normKey;
}
