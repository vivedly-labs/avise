import { openLedger, type Ledger } from '@avise/ledger';
import { ensureDbDir, resolvePaths } from '@avise/server';
import { project, type DashSnapshot } from './project.js';
import { newDashToken, startDash, type DashHandle } from './serve.js';

export {
  EXPIRING_SOON_MS,
  STALE_AFTER_MS,
  eventSummary,
  project,
  shortId,
  type AgentState,
  type DashAgent,
  type DashClaim,
  type DashConflict,
  type DashDecision,
  type DashEvent,
  type DashHealth,
  type DashIntent,
  type DashMission,
  type DashSnapshot,
  type ProjectInput,
} from './project.js';
export {
  DEFAULT_PORT,
  createDashHandler,
  hostIsLoopback,
  loadAssets,
  newDashToken,
  startDash,
  tokenMatches,
  type DashDeps,
  type DashHandle,
  type DashHandler,
  type StartDashOptions,
} from './serve.js';

export interface OpenDashOptions {
  /** `--db`, with the `$AVISE_DB` and git-root fallbacks applied. */
  readonly db?: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly pollMs?: number;
  /** How many events the feed carries. */
  readonly eventLimit?: number;
  /** Supply one to reuse a token across restarts; otherwise a fresh one. */
  readonly token?: string;
}

export interface OpenDashResult extends DashHandle {
  readonly dbPath: string;
  readonly repoRoot: string;
}

/**
 * Reads the whole ledger once, for one frame.
 *
 * `status()` is the single transaction that makes the frame coherent, and it
 * is also what expires lapsed leases, so the dashboard never shows a lease
 * that the referee would already have ignored. The event tail and the
 * decisions are separate reads because they are append-only: a row cannot
 * change under us, only be added, so a later `events()` can be newer than
 * `status()` without ever contradicting it.
 */
export function readSnapshotFrom(
  ledger: Ledger,
  repoRoot: string,
  eventLimit: number,
): DashSnapshot {
  const status = ledger.status();
  return project({
    status,
    events: ledger.events(0),
    decisions: ledger.decisions(),
    repoRoot,
    eventLimit,
  });
}

/**
 * Opens the ledger and serves the dashboard from it.
 *
 * The ledger is opened here rather than passed in because the dashboard owns
 * its lifetime: `close()` closes both, and a handle that left a SQLite
 * connection open would keep a Windows file lock on `.avise/ledger.db` after
 * the server had gone.
 */
export async function openDash(opts: OpenDashOptions = {}): Promise<OpenDashResult> {
  const paths = resolvePaths({
    ...(opts.db !== undefined ? { db: opts.db } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  ensureDbDir(paths.dbPath);
  const ledger = openLedger(paths.dbPath);
  const eventLimit = opts.eventLimit ?? 200;

  let handle: DashHandle;
  try {
    handle = await startDash({
      token: opts.token ?? newDashToken(),
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(opts.pollMs !== undefined ? { pollMs: opts.pollMs } : {}),
      readSnapshot: () => readSnapshotFrom(ledger, paths.repoRoot, eventLimit),
      resolveConflict: (id, resolution, by) => {
        // Let the ledger refuse an unknown or already-closed id: it owns that
        // check, and duplicating it here is how the two come to disagree.
        ledger.resolveConflict(id, resolution, by);
      },
    });
  } catch (err) {
    ledger.close();
    throw err;
  }

  return {
    ...handle,
    dbPath: paths.dbPath,
    repoRoot: paths.repoRoot,
    async close(): Promise<void> {
      await handle.close();
      ledger.close();
    },
  };
}
