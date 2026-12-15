/**
 * `avise verify` -- did the agent do what it said it would?
 *
 * avise records what agents promise and, until this, never checked whether
 * they kept the promise. `declare_intent` captured a plan, `claim_scope`
 * leased it, `announce_done` closed it, and at no point did anything compare
 * the declaration against what was actually written. An agent that declared
 * `symbol:PaymentService=EXTEND` and then also rewrote `src/config.ts` was, as
 * far as the ledger was concerned, a well-behaved agent.
 *
 * That left `guard` as a pre-write check with no post-hoc counterpart. The two
 * answer different questions and both are needed: guard asks "may I write
 * this", verify asks "was what you wrote what you said".
 *
 * Three kinds of drift, and they are not equally serious:
 *
 *  - **undeclared** -- touched, never declared. Sloppiness, usually harmless,
 *    and the common case.
 *  - **unused** -- declared, never touched. A claim that blocked other agents
 *    for nothing. Invisible without this command, and the reason a fleet
 *    mysteriously slows down.
 *  - **trespass** -- undeclared *and* held by another agent. The serious one:
 *    this is a write over work somebody else had a lease on, which is the
 *    exact failure avise exists to prevent. Reported first and on its own.
 *
 * Deterministic. No model anywhere in it: a diff and a scope list are both
 * exact, and a judgement call about whether a change "counts" would make the
 * honor rate unauditable -- which is the one property the compliance
 * leaderboard needs from it.
 *
 * ## What this pass covers
 *
 * `file:` scopes only. Mapping a changed line range back to a `symbol:` or
 * `interface:` scope needs containment analysis over a parsed tree, which is
 * real work and is not here. The command says so rather than implying its
 * silence is a pass: a verifier that quietly ignores two thirds of the scope
 * kinds is worse than one that admits the gap, because the first teaches
 * people to trust a check that is not happening.
 */

import { formatDuration, parseScope, type HeldScope } from '@avise/core';
import type { Ledger } from '@avise/ledger';

import type { CommandOutput } from './commands.js';
import type { Ui } from './ui/components.js';

/** The scope kinds this pass can map a diff onto. */
const MAPPABLE = new Set(['file']);

export interface VerifyOptions {
  /** The intent to check. */
  intent: string;
  /**
   * Repository-relative POSIX paths that changed, as the caller read them from
   * git.
   *
   * Passed in rather than shelled out for here so the analysis is pure: a diff
   * is the one input that makes this command hard to test, and a test that has
   * to build a git history to assert on a verdict is a test nobody writes.
   */
  changed: readonly string[];
  /** Wall clock, for lease durations in the report. */
  now?: number;
}

export interface Drift {
  readonly kind: 'undeclared' | 'unused' | 'trespass';
  /** The scope key this concerns, e.g. `file:src/config.ts`. */
  readonly normKey: string;
  /** For a trespass: who holds it, and until when. */
  readonly holder?: string;
  readonly holderAgentId?: string;
  readonly expiresAt?: number;
}

export interface VerifyReport {
  readonly intentId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly summary: string;
  /** Declared scopes this pass could map onto a diff. */
  readonly checked: readonly string[];
  /** Declared scopes it could not: `symbol:`, `interface:` and the rest. */
  readonly unmappable: readonly string[];
  readonly drift: readonly Drift[];
  /** True when nothing is wrong *among the scopes that were checked*. */
  readonly clean: boolean;
}

/**
 * Compare a declaration against a diff.
 *
 * Split from the rendering so the decision and its presentation are separately
 * testable, and so another surface -- the dashboard, a future leaderboard --
 * can consume the report without parsing text back out of a terminal.
 */
export function analyse(ledger: Ledger, opts: VerifyOptions): VerifyReport | null {
  const intent = ledger.getIntent(opts.intent);
  if (intent === null) return null;

  const now = opts.now ?? Date.now();
  const agent = ledger.getAgent(intent.agentId);

  const declared = intent.scopes;
  const checked = declared.filter((s) => MAPPABLE.has(s.kind)).map((s) => s.normKey);
  const unmappable = declared.filter((s) => !MAPPABLE.has(s.kind)).map((s) => s.raw);

  const declaredKeys = new Set(checked);
  const changedKeys = new Set(opts.changed.map((f) => `file:${f}`));

  // Who else holds what, so an undeclared change can be told from a trespass.
  // The intent's own agent is excluded: a scope it holds under *another*
  // intent is still its own, and reporting that as trespass would accuse an
  // agent of overwriting itself.
  const held = new Map<string, HeldScope>();
  for (const h of ledger.activeScopes({ now })) {
    if (h.agentId === intent.agentId) continue;
    if (!held.has(h.scope.normKey)) held.set(h.scope.normKey, h);
  }

  const drift: Drift[] = [];

  for (const key of changedKeys) {
    if (declaredKeys.has(key)) continue;
    const holder = held.get(key);
    if (holder !== undefined) {
      drift.push({
        kind: 'trespass',
        normKey: key,
        holder: holder.agentName ?? holder.agentId,
        holderAgentId: holder.agentId,
        expiresAt: holder.expiresAt,
      });
    } else {
      drift.push({ kind: 'undeclared', normKey: key });
    }
  }

  for (const key of declaredKeys) {
    if (!changedKeys.has(key)) drift.push({ kind: 'unused', normKey: key });
  }

  // Trespass first, then undeclared, then unused: the order the reader should
  // deal with them in, and a stable one inside each group so the output of two
  // identical runs is identical. Unstable ordering would make this useless as
  // a CI check, since the diff of two reports would never settle.
  const rank: Record<Drift['kind'], number> = { trespass: 0, undeclared: 1, unused: 2 };
  drift.sort((a, b) => rank[a.kind] - rank[b.kind] || a.normKey.localeCompare(b.normKey));

  return {
    intentId: intent.id,
    agentId: intent.agentId,
    agentName: agent?.name ?? intent.agentId,
    summary: intent.summary,
    checked,
    unmappable,
    drift,
    clean: drift.length === 0,
  };
}

/**
 * Render a report.
 *
 * Exit code 0 when nothing drifted and 1 when something did, so this can sit
 * in CI. A trespass and a merely-unused claim share the exit code on purpose:
 * the command's job is to report faithfully, and deciding which drift is worth
 * failing a build over is a policy question this does not get to answer.
 */
export function render(u: Ui, report: VerifyReport, now: number): CommandOutput {
  const lines: string[] = [];

  if (report.clean) {
    lines.push(
      `${u.ok('PATHS MATCH')}  ${report.agentName}'s changed paths were declared`,
      '',
      `  intent   ${u.muted(report.intentId)}`,
      `  summary  ${report.summary}`,
      `  checked  ${report.checked.length} file scope${report.checked.length === 1 ? '' : 's'}`,
    );
  } else {
    const trespasses = report.drift.filter((d) => d.kind === 'trespass').length;
    const head = trespasses > 0 ? u.danger('TRESPASS') : u.warn('DRIFT');
    lines.push(
      `${head}  ${report.agentName} declared ${report.checked.length} file scope${report.checked.length === 1 ? '' : 's'}`,
      '',
      `  intent   ${u.muted(report.intentId)}`,
      `  summary  ${report.summary}`,
      '',
    );

    for (const d of report.drift) {
      switch (d.kind) {
        case 'trespass':
          lines.push(
            `  ${u.danger('trespass')}   ${d.normKey}`,
            `              ${u.muted(
              `undeclared, and held by ${d.holder ?? 'another agent'}` +
                (d.expiresAt === undefined
                  ? ''
                  : ` for another ${formatDuration(Math.max(0, d.expiresAt - now))}`),
            )}`,
          );
          break;
        case 'undeclared':
          lines.push(`  ${u.warn('undeclared')} ${d.normKey}`);
          break;
        case 'unused':
          lines.push(
            `  ${u.muted('unused')}     ${d.normKey}`,
            `              ${u.muted('declared and claimed, but never changed')}`,
          );
          break;
      }
    }
  }

  if (report.unmappable.length > 0) {
    // Said whether the run was clean or not. On a clean run especially: a
    // reader who sees VERIFIED and does not know that the symbol scopes were
    // never looked at has been told something false by omission.
    lines.push(
      '',
      `  ${u.muted(
        `not checked: ${report.unmappable.length} scope${report.unmappable.length === 1 ? '' : 's'} this pass cannot map onto a diff`,
      )}`,
    );
    for (const raw of report.unmappable) lines.push(`              ${u.muted(raw)}`);
    lines.push(
      `  ${u.muted('Only file: scopes are verified so far. symbol: and interface: need')}`,
      `  ${u.muted('containment analysis over a parsed tree, which is not built yet.')}`,
    );
  }

  lines.push(
    '',
    `  ${u.muted('Path-only check: this command does not infer whether a file was modified, deleted or renamed.')}`,
  );

  return { text: lines.join('\n'), code: report.clean ? 0 : 1 };
}

/** Scope strings a caller can hand `--declared`, validated the usual way. */
export function parseDeclared(raw: readonly string[]): { keys: string[]; errors: string[] } {
  const keys: string[] = [];
  const errors: string[] = [];
  for (const text of raw) {
    try {
      keys.push(parseScope(text).normKey);
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  return { keys, errors };
}

/**
 * The files a diff touched, as repository-relative POSIX paths.
 *
 * `--diff-filter=ACMR` matches the pre-commit hook: added, copied, modified
 * and renamed. Deletions are deliberately included via `D` only when asked
 * for, because a deleted file is a change to a path that no longer exists and
 * `file:x=DELETE` is the scope that covers it -- treating a deletion as an
 * ordinary modification would report a correctly declared delete as drift.
 *
 * Shelling out lives here rather than in `analyse` so the analysis stays pure.
 */
export function changedFiles(
  run: (args: readonly string[]) => string,
  range: string | null,
): string[] {
  const args = ['diff', '--name-only', '--diff-filter=ACMRD'];
  if (range !== null && range !== '') args.push(range);
  else args.push('--cached');
  const out = run(args);
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}
