/**
 * The referee, as a library.
 *
 * This package used to serve MCP -- a stdio server for a local agent, and the
 * same tools over HTTP for a relay. Both are gone: agents now reach avise
 * through a single unified platform rather than through MCP, so the transport
 * layer went with it.
 *
 * What is left is everything that was never about MCP in the first place, and
 * which the CLI and the dashboard both depend on:
 *
 *  - `AviseTools`, the referee operations themselves -- register, declare,
 *    claim, query, announce. The verdicts, not the protocol that carried them.
 *  - the policy file, which decides lease length and the `on_block` posture.
 *  - path resolution, which finds the repository root and the ledger inside it.
 *  - the local SQLite backend.
 *
 * The package name is now wider than what it holds. Renaming it is a published
 * -package decision rather than a code one, so it is left alone here and
 * tracked separately.
 */

export { createBackend, LocalBackend, type BackendConfig, type LedgerBackend } from './backend/index.js';
export { createContext, type AviseContext } from './context.js';
export { serveHttp, serveStdio, type HttpServerOptions } from './mcp.js';

export { DEFAULT_POLICY, loadPolicy, parsePolicyToml, type Policy } from './policy.js';

export {
  BOUNDARY_ACTIONS,
  checkAction,
  checkScope,
  checkScopes,
  isNarrowing,
  isWrite,
  patternCovers,
  type BoundaryAction,
  type BoundaryVerdict,
} from './boundary.js';

export {
  ensureDbDir,
  findGitRoot,
  gitRootViaGit,
  resolvePaths,
  type ResolvedPaths,
} from './paths.js';

export {
  AviseTools,
  ToolError,
  type AnnounceDoneResult,
  type CheckConflictsResult,
  type ClaimScopeResult,
  type ConflictPayload,
  type DeclareIntentResult,
  type DecisionPayload,
  type InvalidScopePayload,
  type MissionPayload,
  type QueryScopeResult,
  type RegisterAgentResult,
  type SetMissionResult,
  type ToolResult,
  type ToolVerdict,
} from './tools.js';
