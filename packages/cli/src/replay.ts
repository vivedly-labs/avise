/**
 * `avise replay` and `avise blame` — the audit log, read by a human.
 *
 * Every verdict avise ever gave is in `events`, and until now nothing printed
 * it. That made the ledger an audit trail that could not be audited, which is
 * the same as not having one: "trust the referee" is not a feature, and
 * "audit every verdict the referee ever gave" is.
 *
 * Two rules hold throughout this file.
 *
 * **Reads only.** A command whose job is to show what happened must not add to
 * it. The ledger is taken as a `ReadOnlyLedger`, which is the subset of
 * `Ledger` that appends nothing — in particular it excludes `status()`,
 * `activeScopes()`, `scopeHolders()` and `heldFor()`, every one of which calls
 * `expireStaleLeases()` and would write `claim.expired` rows into the log
 * being replayed, then print them back as history.
 *
 * **Never present a fragment as the whole.** The event log can be incomplete,
 * and `buildTimeline` reports what it cannot account for. Those findings are
 * printed above the timeline, under a heading nobody can skim past, because a
 * reader who takes a partial history for a complete one has been misled by us.
 */
import {
  blameFor,
  buildTimeline,
  conflictDetail,
  formatDuration,
  parseScope,
  type BlameReport,
  type ConflictReplay,
  type ReplayEntry,
  type ReplayEvent,
  type ReplayGap,
  type ReplayWindow,
} from '@avise/core';
import type { ReadOnlyLedger } from '@avise/ledger';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { CommandOutput } from './commands.js';
import { toRepoRelativePosix } from './fsutil.js';

// ------------------------------------------------------------------ plumbing

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ');
}

function padLeft(value: string, width: number): string {
  return value.length >= width ? value : value.padStart(width, ' ');
}

/**
 * An aligned table. `right` names the columns that are numeric, so sequence
 * numbers and durations line up on their last digit.
 */
function table(
  headers: readonly string[],
  rows: readonly string[][],
  right: readonly number[] = [],
  indent = '  ',
): string {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)),
  );
  const cell = (text: string, i: number): string =>
    right.includes(i) ? padLeft(text, widths[i]!) : pad(text, widths[i]!);
  const line = (cells: readonly string[]): string =>
    indent + cells.map((c, i) => cell(c, i)).join('  ').trimEnd();
  const out = [line(headers), indent + widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

/** UTC, to the second. The log stores epoch ms; a reader needs a wall clock. */
function iso(at: number): string {
  return `${new Date(at).toISOString().slice(0, 19)}Z`;
}

/** Reads the whole event log through the read-only surface. */
function eventsOf(ledger: ReadOnlyLedger): ReplayEvent[] {
  return ledger.events(0).map((e) => ({
    seq: e.seq,
    at: e.at,
    actor: e.actor,
    type: e.type,
    payload: e.payload,
  }));
}

/**
 * The one warning that matters most on an advisory install: with no guard
 * hook, avise never sees a write, so no write appears in the timeline. A
 * reader must not read that absence as "no agent ever wrote out of scope".
 */
const NOT_MEASURED = [
  '  NOT MEASURED  no write was ever checked, so no write appears below. avise sees',
  '                a write only through the guard hook. Install it with',
  '                  avise init --strict',
  '                An absent write means "not observed" — never "did not happen".',
];

/** The integrity findings, printed where they cannot be missed. */
function renderGaps(gaps: readonly ReplayGap[]): string[] {
  if (gaps.length === 0) return [];
  const missing = gaps.reduce((sum, g) => sum + (g.missing ?? 0), 0);
  const lines = [
    `  INCOMPLETE LOG  ${gaps.length} finding${gaps.length === 1 ? '' : 's'}` +
      (missing > 0 ? `, ${missing} event row${missing === 1 ? '' : 's'} provably absent` : ''),
    '',
    '  This timeline has known holes. Read it as a fragment, not as the whole story.',
    '',
  ];
  for (const g of gaps) {
    lines.push(`    ${g.kind}  (seq ${g.atSeq})`);
    lines.push(`      ${g.what}`);
  }
  lines.push('');
  return lines;
}

// ----------------------------------------------------------------- --since

export interface SinceWindow extends ReplayWindow {
  /** One line naming what the window is, for the header. */
  readonly describe: string;
}

export interface SinceError {
  readonly error: string;
  readonly hint: string;
}

interface Commit {
  readonly at: number;
  readonly short: string;
  readonly subject: string;
}

function commitFor(ref: string, cwd: string): Commit | { error: string } {
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%ct\t%h\t%s', `${ref}^{commit}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const [seconds, short, ...rest] = out.trim().split('\t');
    const at = Number(seconds) * 1000;
    if (!Number.isFinite(at) || seconds === undefined) {
      return { error: `git gave no commit time for "${ref}"` };
    }
    return { at, short: short ?? ref, subject: rest.join('\t') };
  } catch (err) {
    const stderr = (err as { stderr?: Buffer | string }).stderr;
    const detail = (typeof stderr === 'string' ? stderr : stderr?.toString('utf8') ?? '').trim();
    return { error: detail === '' ? (err as Error).message : detail.split('\n')[0]! };
  }
}

/**
 * Turns `<ref>` or `<a>..<b>` into an `at` window.
 *
 * The event log holds no commits, so a git ref can only be mapped to a point
 * in time: the ref's commit time. Every caller must say so in its output. An
 * event inside the window need not belong to that commit, and a commit's own
 * work may have been declared before it was authored — this scoping is a
 * convenience for finding the right stretch of log, never evidence about a
 * commit.
 */
export function resolveSinceWindow(ref: string, cwd: string): SinceWindow | SinceError {
  const trimmed = ref.trim();
  if (trimmed === '') {
    return {
      error: '--since needs a git ref',
      hint: 'avise replay --since HEAD~20   |   avise replay --since v0.1.0..HEAD',
    };
  }

  const split = trimmed.indexOf('..');
  const fromRef = split === -1 ? trimmed : trimmed.slice(0, split);
  const toRef = split === -1 ? null : trimmed.slice(split + 2);

  const from = commitFor(fromRef, cwd);
  if ('error' in from) {
    return {
      error: `could not resolve "${fromRef}": ${from.error}`,
      hint: 'Pass a ref this repository knows, such as HEAD~20, a tag, or a commit sha.',
    };
  }

  if (toRef === null || toRef === '') {
    return {
      fromAt: from.at,
      describe:
        `events at or after ${iso(from.at)} — the commit time of ${fromRef} ` +
        `(${from.short} ${JSON.stringify(from.subject)})`,
    };
  }

  const to = commitFor(toRef, cwd);
  if ('error' in to) {
    return {
      error: `could not resolve "${toRef}": ${to.error}`,
      hint: 'A range is <a>..<b>, where both sides are refs this repository knows.',
    };
  }
  if (to.at < from.at) {
    return {
      error: `"${fromRef}" was committed after "${toRef}", so the range is empty`,
      hint: `Swap them: avise replay --since ${toRef}..${fromRef}`,
    };
  }

  return {
    fromAt: from.at,
    toAt: to.at,
    describe:
      `events between ${iso(from.at)} and ${iso(to.at)} — the commit times of ` +
      `${fromRef} (${from.short}) and ${toRef} (${to.short})`,
  };
}

// ------------------------------------------------------------------- replay

export interface ReplayCommandOptions {
  json?: boolean;
  /** A resolved `--since` window, already mapped from a git ref. */
  since?: SinceWindow;
  /** Print one conflict end to end instead of the timeline. */
  conflict?: string;
}

/** The duration note appended to an entry that closes something. */
function closingNote(entry: ReplayEntry): string {
  if (entry.durationMs === null) return '';
  const held = formatDuration(entry.durationMs);
  switch (entry.type) {
    case 'claim.released':
    case 'claim.expired':
      return `  (held ${held})`;
    case 'conflict.resolved':
      return `  (${held} after it was detected)`;
    case 'intent.done':
      return `  (${held} after it was declared)`;
    case 'intent.status':
      return `  (${held} after it was declared)`;
    default:
      return `  (+${held})`;
  }
}

export function replay(ledger: ReadOnlyLedger, opts: ReplayCommandOptions = {}): CommandOutput {
  const events = eventsOf(ledger);

  if (opts.conflict !== undefined) {
    return renderConflict(conflictDetail(events, opts.conflict), opts);
  }

  const timeline = buildTimeline(
    events,
    opts.since === undefined
      ? {}
      : {
          window: {
            ...(opts.since.fromAt !== undefined ? { fromAt: opts.since.fromAt } : {}),
            ...(opts.since.toAt !== undefined ? { toAt: opts.since.toAt } : {}),
          },
        },
  );

  if (opts.json === true) {
    return { text: JSON.stringify(timeline, null, 2), code: 0 };
  }

  const lines: string[] = [];
  const e = timeline.events;
  lines.push(
    `REPLAY   ${e.shown} of ${e.total} events` +
      (e.firstSeq === null ? '' : `, sequence ${e.firstSeq}–${e.lastSeq}`) +
      (e.spanMs > 0 ? `, spanning ${formatDuration(e.spanMs)}` : ''),
  );
  lines.push('');

  if (e.total === 0) {
    lines.push('  The ledger holds no events yet, so there is nothing to replay.');
    lines.push('  Register an agent and declare an intent, then run this again.');
    return { text: lines.join('\n'), code: 0 };
  }

  if (opts.since !== undefined) {
    lines.push(`  SCOPED  ${opts.since.describe}`);
    lines.push(
      `          ${timeline.window.hiddenBefore} earlier and ${timeline.window.hiddenAfter} later ` +
        'event(s) are not shown.',
    );
    lines.push(
      '          The window is by commit time, not by content: an event inside it need',
      '          not belong to that commit. Run without --since for the whole log.',
    );
    lines.push('');
  }

  lines.push(...renderGaps(timeline.gaps));

  if (!timeline.writesInstrumented) {
    lines.push(...NOT_MEASURED);
    lines.push('');
  }

  if (timeline.entries.length === 0) {
    lines.push('  No event falls inside this window.');
    lines.push('  That is "nothing happened then", not "the wrong ref" — check the window above.');
    return { text: lines.join('\n'), code: 0 };
  }

  lines.push(
    table(
      ['SEQ', '+SINCE', 'AGENT', 'EVENT', 'WHAT'],
      timeline.entries.map((entry) => [
        String(entry.seq),
        entry.sinceMs === null ? '-' : formatDuration(entry.sinceMs),
        entry.actorName,
        entry.type,
        `${entry.headline}${closingNote(entry)}`,
      ]),
      [0, 1],
    ),
  );
  lines.push('');
  lines.push(`  First entry ${iso(e.firstAt!)}, last ${iso(e.lastAt!)}.`);
  lines.push('');
  lines.push('  avise replay --json            the full timeline, machine-readable');
  lines.push('  avise replay --conflict <id>   one conflict, end to end');
  lines.push('  avise blame <path>             who claimed a file, and under what intent');
  lines.push('  docs/audit.md                  what the log holds, and what it does not');

  return { text: lines.join('\n'), code: 0 };
}

// -------------------------------------------------------- replay --conflict

function renderConflict(
  detail: ConflictReplay | null,
  opts: ReplayCommandOptions,
): CommandOutput {
  if (detail === null) {
    if (opts.json === true) {
      return { text: JSON.stringify({ conflictId: opts.conflict, found: false }, null, 2), code: 1 };
    }
    return {
      code: 1,
      text:
        `ERROR  no conflict with id ${opts.conflict} appears in the event log\n\n` +
        '  Run `avise replay` to see every conflict that was recorded, or\n' +
        '  `avise status` for the ones still open.',
    };
  }

  if (opts.json === true) {
    return { text: JSON.stringify(detail, null, 2), code: 0 };
  }

  const lines: string[] = [`CONFLICT  ${detail.conflictId}`, ''];
  lines.push(`  ${detail.verdict.toUpperCase()}  ${detail.normKey}  (rule: ${detail.rule})`);
  lines.push(`  detected ${iso(detail.detectedAt)} at sequence ${detail.detectedSeq}`);
  lines.push('');

  for (const [role, side] of [
    ['incoming — this declaration was refused', detail.incoming],
    ['holder — this one already had the scope', detail.holder],
  ] as const) {
    lines.push(`  ${side.agentName}  (${role})`);
    lines.push(`    declared as   ${side.scope}`);
    lines.push(`    operation     ${side.operation ?? '(unparseable)'}`);
    lines.push(`    intent        ${side.intentSummary === null ? '(not in the log)' : `"${side.intentSummary}"`}`);
    if (side.intentId !== null) lines.push(`    intent id     ${side.intentId}`);
    if (side.declaredAt === null) {
      lines.push(
        '    declared at   not in the log — the declaration behind this side is missing,',
        '                  so what it actually asked for cannot be reconstructed',
      );
    } else {
      lines.push(
        `    declared at   ${iso(side.declaredAt)} (seq ${side.declaredSeq}), ` +
          `${formatDuration(detail.detectedAt - side.declaredAt)} before the conflict`,
      );
    }
    lines.push('');
  }

  if (detail.resolution === null) {
    lines.push('  RULING  none: this conflict is still open.');
    lines.push(`          avise arbitrate ${detail.conflictId} --allow | --deny [--note "<why>"]`);
  } else {
    const r = detail.resolution;
    lines.push(`  RULING  ${r.resolution}`);
    lines.push(
      `          by ${r.byName}, ${formatDuration(r.afterMs)} after detection ` +
        `(${iso(r.at)}, seq ${r.seq})`,
    );
    lines.push(
      '          An arbitration records a human ruling. It never moves a lease:',
      '          avise does not take a claim away from a running agent.',
    );
  }
  lines.push('');

  lines.push(
    `  WHAT ${detail.incoming.agentName} DID NEXT ON THIS SCOPE  ${detail.aftermath.length}`,
  );
  if (detail.aftermath.length === 0) {
    lines.push('    nothing recorded — it neither queried the holder nor re-declared.');
    lines.push('    On an advisory install that may mean it was never observed, not that');
    lines.push('    it did nothing. See docs/audit.md.');
  } else {
    lines.push(
      table(
        ['SEQ', '+AFTER', 'EVENT', 'WHAT'],
        detail.aftermath.map((entry) => [
          String(entry.seq),
          formatDuration(entry.at - detail.detectedAt),
          entry.type,
          entry.headline,
        ]),
        [0, 1],
        '    ',
      ),
    );
  }

  return { text: lines.join('\n'), code: 0 };
}

// -------------------------------------------------------------------- blame

export interface BlameCommandOptions {
  /** A path as a human typed it, or a full `kind:key` scope. */
  target: string;
  repoRoot: string;
  /**
   * What a relative path is relative to. Defaults to `repoRoot`, but `bin.ts`
   * passes the real working directory: somebody running
   * `avise blame pay.ts` from inside `src/` means `src/pay.ts`, and silently
   * resolving it against the repository root would blame the wrong file.
   */
  cwd?: string;
  json?: boolean;
}

/**
 * Normalizes what the user typed into a scope key.
 *
 * A bare path becomes a `file:` key through the same `toRepoRelativePosix`
 * the guard hook uses, so `avise blame src/pay.ts` and
 * `avise guard --file src/pay.ts` are provably talking about the same thing.
 * A `kind:key` string is taken as written, so blame works for the six scope
 * kinds that are not files.
 */
export function blameKeyFor(target: string, repoRoot: string, cwd?: string): string {
  const trimmed = target.trim();
  const colon = trimmed.indexOf(':');
  if (colon > 0) {
    try {
      return parseScope(trimmed.includes('=') ? trimmed : `${trimmed}=READ`).normKey;
    } catch {
      // Not a scope after all — a Windows drive letter, most likely. Fall
      // through and treat it as the path it probably is.
    }
  }
  return `file:${toRepoRelativePosix(repoRoot, resolve(cwd ?? repoRoot, trimmed))}`;
}

function endingNote(report: BlameReport): string[] {
  const lines: string[] = [];
  if (report.claims.some((c) => c.match === 'ancestor')) {
    lines.push(
      '  An "ancestor" match is a claim on a scope that contains this one, not on this',
      '  one. The holder declared the wider scope; it never named this key.',
    );
    lines.push('');
  }
  return lines;
}

export function blame(ledger: ReadOnlyLedger, opts: BlameCommandOptions): CommandOutput {
  const key = blameKeyFor(opts.target, opts.repoRoot, opts.cwd);
  const report = blameFor(eventsOf(ledger), key);

  if (opts.json === true) {
    return { text: JSON.stringify(report, null, 2), code: 0 };
  }

  const lines: string[] = [`BLAME  ${key}`, ''];

  if (
    report.claims.length === 0 &&
    report.declarationsWithoutClaims.length === 0 &&
    report.writes.length === 0
  ) {
    lines.push('  No claim and no declaration over this scope appears in the event log.');
    lines.push('');
    lines.push('  That means nothing was recorded — not that the file was never written.');
    lines.push('  avise sees a write only through the guard hook; without it a write leaves');
    lines.push('  no trace at all. Install it with:  avise init --strict');
    return { text: lines.join('\n'), code: 0 };
  }

  lines.push(`  CLAIMS  ${report.claims.length}`);
  if (report.claims.length === 0) {
    lines.push('  no claim over this scope was ever granted');
  } else {
    lines.push(
      table(
        ['GRANTED', 'AGENT', 'OP', 'HELD', 'ENDED', 'MATCH', 'DECLARED AS', 'INTENT'],
        report.claims.map((c) => [
          iso(c.grantedAt),
          c.agentName,
          c.operation ?? '?',
          c.heldMs === null ? 'still held' : formatDuration(c.heldMs),
          c.ending,
          c.match === 'exact' ? 'exact' : `ancestor ${c.claimedKey}`,
          c.scope,
          c.intentSummary === null ? '(not in the log)' : `"${c.intentSummary}"`,
        ]),
      ),
    );
  }
  lines.push('');
  lines.push(...endingNote(report));

  lines.push(`  DECLARED BUT NEVER CLAIMED  ${report.declarationsWithoutClaims.length}`);
  if (report.declarationsWithoutClaims.length === 0) {
    lines.push('  every declaration over this scope went on to be claimed');
  } else {
    lines.push(
      '  A declaration is an announcement; a claim is a lease. These were announced and',
      '  never leased — refused, abandoned, or narrowed afterwards.',
      '',
    );
    for (const d of report.declarationsWithoutClaims) {
      lines.push(
        `    ${iso(d.at)}  ${d.agentName}  ${d.scope}` +
          (d.match === 'ancestor' ? `  (ancestor ${d.declaredKey})` : ''),
      );
      lines.push(
        `      intent ${d.intentSummary === null ? '(none given)' : `"${d.intentSummary}"`}  (seq ${d.seq})`,
      );
    }
  }
  lines.push('');

  const allowed = report.writes.filter((w) => w.allowed).length;
  lines.push(
    `  WRITES OBSERVED  ${report.writes.length}` +
      (report.writes.length === 0
        ? ''
        : `  (${allowed} allowed, ${report.writes.length - allowed} blocked)`),
  );
  if (report.writes.length === 0) {
    lines.push(
      report.writesInstrumented
        ? '  the guard checked writes elsewhere, but never one on this scope'
        : '  none — and none could have been: no write was ever checked in this ledger',
    );
  } else {
    for (const w of report.writes) {
      lines.push(
        `    ${iso(w.at)}  ${w.agentName}  ${w.allowed ? 'ALLOWED' : 'BLOCKED'}` +
          (w.reason === null ? '' : `  (${w.reason})`),
      );
    }
  }
  lines.push('');

  if (!report.writesInstrumented) {
    lines.push(...NOT_MEASURED);
    lines.push('');
  }

  lines.push('  avise blame <path> --json      the full report, machine-readable');
  lines.push('  avise replay                   the whole timeline, in order');
  lines.push('  docs/audit.md                  what the log holds, and what it does not');

  return { text: lines.join('\n'), code: 0 };
}
