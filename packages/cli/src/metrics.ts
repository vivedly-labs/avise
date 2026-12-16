/**
 * `avise metrics` — the coordination compliance report, and the one way
 * numbers leave this machine.
 *
 * Two audiences, two shapes:
 *
 *   --json    the local report. The user's own ledger, on the user's own
 *             disk, so it is complete: agent names, per-model rows, raw
 *             counts. Withholding detail here would only make the numbers
 *             unauditable to the person who owns them.
 *
 *   --export  a submission bundle. Model names, counts, rates, durations.
 *             Nothing else, ever.
 *
 * The export is built by an ALLOW-LIST: every field is named here on its way
 * in. It is never the local report with the sensitive parts deleted, because
 * a deny-list leaks whatever field somebody adds next year. If you are adding
 * a field to the bundle, you have to touch `toBundle` and the schema and the
 * no-leak test, and that is the point.
 */
import { computeMetrics, type MetricsReport, type ModelMetrics, type Rate } from '@avise/core';
import type { Ledger } from '@avise/ledger';
import type { CommandOutput } from './commands.js';

/** The bundle format version. Bumped when a field is added or removed. */
export const BUNDLE_VERSION = 1;

/**
 * What a model string may look like to reach a bundle: letters, digits, dot,
 * underscore, plus, hyphen. No slashes, no spaces, no colons.
 *
 * `model` is the only free text in the whole bundle — it is whatever an agent
 * passed to `register_agent` — and free text is exactly how a path escapes. A
 * model name that loses a slash is a cosmetic problem. A bundle carrying
 * `src/internal/unreleased/` is a terminal one.
 */
const SAFE_MODEL = /^[A-Za-z0-9._+-]{1,64}$/;

/** What an unsafe model string becomes. Never the string itself. */
export const UNRECOGNIZED_MODEL = 'unrecognized-model';

export function scrubModel(model: string): string {
  return SAFE_MODEL.test(model) ? model : UNRECOGNIZED_MODEL;
}

// -------------------------------------------------------------- the bundle

export interface BundleRate {
  readonly numerator: number;
  readonly denominator: number;
  readonly rate: number | null;
}

export interface BundleModel {
  readonly model: string;
  readonly agents: number;
  readonly declaration_rate: BundleRate;
  readonly honor_rate: BundleRate;
  readonly drift_rate: BundleRate;
  readonly writes: {
    readonly observed: number;
    readonly allowed: number;
    readonly blocked: number;
    readonly declared: number;
    readonly covered: number;
  };
  readonly claims: {
    readonly granted: number;
    readonly denied: number;
    readonly with_writes: number;
    readonly honored: number;
  };
  readonly blocks: {
    readonly total: number;
    readonly resolved: number;
    readonly by_resolution: Readonly<Record<string, number>>;
    readonly mean_time_to_resolution_ms: number | null;
    readonly median_time_to_resolution_ms: number | null;
  };
}

export interface Bundle {
  readonly bundle_version: number;
  readonly metrics_schema_version: number;
  readonly tool: 'avise';
  readonly tool_version: string;
  /**
   * The UTC date the bundle was made, to the day.
   *
   * Day precision on purpose: a millisecond timestamp is a correlation handle
   * against a public commit log, and the leaderboard has no use for one.
   */
  readonly generated_on: string;
  /** How long the measured window was, in whole hours. Not when it was. */
  readonly window_hours: number;
  readonly resolution_window_ms: number;
  readonly writes_instrumented: boolean;
  readonly events_considered: number;
  readonly models: readonly BundleModel[];
}

function toBundleRate(r: Rate): BundleRate {
  return { numerator: r.numerator, denominator: r.denominator, rate: round(r.rate) };
}

/** Rates to 4 decimals: more digits are noise, and noise is a fingerprint. */
function round(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10_000) / 10_000;
}

function roundMs(value: number | null): number | null {
  return value === null ? null : Math.round(value);
}

function toBundleModel(m: ModelMetrics): BundleModel {
  return {
    model: scrubModel(m.model),
    agents: m.agents,
    declaration_rate: toBundleRate(m.declarationRate),
    honor_rate: toBundleRate(m.honorRate),
    drift_rate: toBundleRate(m.driftRate),
    writes: {
      observed: m.writes.observed,
      allowed: m.writes.allowed,
      blocked: m.writes.blocked,
      declared: m.writes.declared,
      covered: m.writes.covered,
    },
    claims: {
      granted: m.claims.granted,
      denied: m.claims.denied,
      with_writes: m.claims.withWrites,
      honored: m.claims.honored,
    },
    blocks: {
      total: m.blocks.total,
      resolved: m.blocks.resolved,
      by_resolution: { ...m.blocks.byResolution },
      mean_time_to_resolution_ms: roundMs(m.blocks.meanTimeToResolutionMs),
      median_time_to_resolution_ms: roundMs(m.blocks.medianTimeToResolutionMs),
    },
  };
}

/**
 * Builds the submission bundle from a computed report.
 *
 * Two model rows can collapse into one here, when two different model strings
 * both scrub to `unrecognized-model`. They are merged rather than emitted
 * twice, so the bundle stays a valid leaderboard row set.
 */
export function toBundle(
  report: MetricsReport,
  opts: { toolVersion: string; generatedOn: string },
): Bundle {
  const merged = new Map<string, BundleModel>();
  for (const m of report.models) {
    const row = toBundleModel(m);
    const existing = merged.get(row.model);
    merged.set(row.model, existing ? mergeModels(existing, row) : row);
  }

  return {
    bundle_version: BUNDLE_VERSION,
    metrics_schema_version: report.schemaVersion,
    tool: 'avise',
    tool_version: opts.toolVersion,
    generated_on: opts.generatedOn,
    window_hours: Math.round(report.events.spanMs / 3_600_000),
    resolution_window_ms: report.resolutionWindowMs,
    writes_instrumented: report.writesInstrumented,
    events_considered: report.events.considered,
    models: [...merged.values()].sort((a, b) => a.model.localeCompare(b.model)),
  };
}

function sumRate(a: BundleRate, b: BundleRate): BundleRate {
  const numerator = a.numerator + b.numerator;
  const denominator = a.denominator + b.denominator;
  return { numerator, denominator, rate: denominator === 0 ? null : round(numerator / denominator) };
}

function mergeModels(a: BundleModel, b: BundleModel): BundleModel {
  const byResolution: Record<string, number> = { ...a.blocks.by_resolution };
  for (const [k, v] of Object.entries(b.blocks.by_resolution)) {
    byResolution[k] = (byResolution[k] ?? 0) + v;
  }
  // Means are re-weighted by the number of resolved blocks behind each, which
  // is the only honest way to combine two means. Medians cannot be combined
  // from summaries at all, so the merged row reports none.
  const resolved = a.blocks.resolved + b.blocks.resolved;
  const weighted =
    resolved === 0
      ? null
      : ((a.blocks.mean_time_to_resolution_ms ?? 0) * a.blocks.resolved +
          (b.blocks.mean_time_to_resolution_ms ?? 0) * b.blocks.resolved) /
        resolved;

  return {
    model: a.model,
    agents: a.agents + b.agents,
    declaration_rate: sumRate(a.declaration_rate, b.declaration_rate),
    honor_rate: sumRate(a.honor_rate, b.honor_rate),
    drift_rate: sumRate(a.drift_rate, b.drift_rate),
    writes: {
      observed: a.writes.observed + b.writes.observed,
      allowed: a.writes.allowed + b.writes.allowed,
      blocked: a.writes.blocked + b.writes.blocked,
      declared: a.writes.declared + b.writes.declared,
      covered: a.writes.covered + b.writes.covered,
    },
    claims: {
      granted: a.claims.granted + b.claims.granted,
      denied: a.claims.denied + b.claims.denied,
      with_writes: a.claims.with_writes + b.claims.with_writes,
      honored: a.claims.honored + b.claims.honored,
    },
    blocks: {
      total: a.blocks.total + b.blocks.total,
      resolved,
      by_resolution: byResolution,
      mean_time_to_resolution_ms: roundMs(weighted),
      median_time_to_resolution_ms: null,
    },
  };
}

// ------------------------------------------------------------------ commands

export interface MetricsOptions {
  /** JSON instead of a table. */
  json?: boolean;
  /** The scrubbed submission bundle, to stdout. */
  export?: boolean;
  toolVersion?: string;
  /** Injected in tests so the output is deterministic. */
  now?: number;
  resolutionWindowMs?: number;
}

/** Reads the whole event log and computes the report. */
export function reportFor(ledger: Ledger, opts: MetricsOptions = {}): MetricsReport {
  const events = ledger.events(0).map((e) => ({
    seq: e.seq,
    at: e.at,
    actor: e.actor,
    type: e.type,
    payload: e.payload,
  }));
  return computeMetrics(
    events,
    opts.resolutionWindowMs !== undefined ? { resolutionWindowMs: opts.resolutionWindowMs } : {},
  );
}

function pct(r: Rate): string {
  return r.rate === null ? 'n/a' : `${(r.rate * 100).toFixed(1)}%`;
}

function ms(value: number | null): string {
  if (value === null) return 'n/a';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  return `${(value / 60_000).toFixed(1)}m`;
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value.padEnd(width, ' ');
}

function table(headers: string[], rows: string[][]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]): string =>
    '  ' + cells.map((c, i) => pad(c, widths[i]!)).join('  ').trimEnd();
  const out = [line(headers), '  ' + widths.map((w) => '-'.repeat(w)).join('  ')];
  for (const row of rows) out.push(line(row));
  return out.join('\n');
}

export function metrics(ledger: Ledger, opts: MetricsOptions = {}): CommandOutput {
  const report = reportFor(ledger, opts);
  const toolVersion = opts.toolVersion ?? '0.0.0';

  if (opts.export === true) {
    const generatedOn = new Date(opts.now ?? Date.now()).toISOString().slice(0, 10);
    const bundle = toBundle(report, { toolVersion, generatedOn });
    return { text: JSON.stringify(bundle, null, 2), code: 0 };
  }

  if (opts.json === true) {
    return { text: JSON.stringify(report, null, 2), code: 0 };
  }

  const lines: string[] = [];
  lines.push(`COORDINATION METRICS   ${report.events.total} events`);
  lines.push('');

  if (report.events.total === 0) {
    lines.push('  The ledger holds no events yet, so there is nothing to measure.');
    lines.push('  Register an agent and declare an intent, then run this again.');
    return { text: lines.join('\n'), code: 0 };
  }

  if (!report.writesInstrumented) {
    // The single most important thing this command can say. A reader who
    // mistakes "unmeasured" for "compliant" has been misled by us.
    lines.push('  NOT MEASURED  no write was ever checked, so these rates are unknowable:');
    lines.push('                declaration rate, honor rate, drift rate.');
    lines.push('');
    lines.push('  avise sees a write only through the guard hook. Install it with');
    lines.push('    avise init --strict');
    lines.push('  An advisory install coordinates fine and measures nothing. A rate of');
    lines.push('  n/a below means "not observed" — never "compliant".');
    lines.push('');
  }

  if (report.models.length === 0) {
    lines.push('  No agent has registered, so there is no model to attribute anything to.');
    return { text: lines.join('\n'), code: 0 };
  }

  lines.push(
    table(
      ['MODEL', 'AGENTS', 'WRITES', 'DECLARED', 'HONORED', 'DRIFT', 'BLOCKS', 'MEAN RESOLVE'],
      report.models.map((m) => [
        m.model,
        String(m.agents),
        String(m.writes.observed),
        pct(m.declarationRate),
        pct(m.honorRate),
        pct(m.driftRate),
        String(m.blocks.total),
        ms(m.blocks.meanTimeToResolutionMs),
      ]),
    ),
  );
  lines.push('');

  for (const m of report.models) {
    const r = m.blocks.byResolution;
    lines.push(`${m.model}  —  on a block (${m.blocks.total} seen)`);
    if (m.blocks.total === 0) {
      lines.push('  never blocked');
    } else {
      lines.push(`  queried the holder     ${r.queried_holder}`);
      lines.push(`  re-declared narrower   ${r.redeclared_narrower}`);
      lines.push(`  re-declared same key   ${r.redeclared_same}`);
      lines.push(`  moved on elsewhere     ${r.moved_on}`);
      lines.push(`  wrote it anyway        ${r.overrode}`);
      lines.push(`  waited, then claimed   ${r.waited_and_claimed}`);
      lines.push(`  no follow-up observed  ${r.none}`);
      lines.push(
        `  mean ${ms(m.blocks.meanTimeToResolutionMs)}, median ${ms(m.blocks.medianTimeToResolutionMs)} from block to follow-up`,
      );
    }
    lines.push('');
  }

  lines.push('  avise metrics --json     the full report, machine-readable');
  lines.push('  avise metrics --export   a scrubbed bundle you may choose to share');
  lines.push('  docs/leaderboard.md      what each number means, and what it does not');

  return { text: lines.join('\n'), code: 0 };
}

/**
 * The notice that precedes an export on stderr, so it never contaminates the
 * bundle on stdout. Says plainly that nothing has been sent anywhere, because
 * the moment a user suspects otherwise they stop running the command.
 */
export const EXPORT_NOTICE = `avise metrics --export

This printed a submission bundle to stdout and sent it NOWHERE. avise opens no
network connection to share it; there is no uploader and no background
submission. Read it, and if you want it in the leaderboard, save and attach it
yourself:

  avise metrics --export > avise-bundle.json

It carries model names, counts, rates and durations. It carries no repo name,
no file path, no scope key, no intent text, no agent name and no code. See
docs/leaderboard.md for the full contract and how to withdraw a submission.
`;
