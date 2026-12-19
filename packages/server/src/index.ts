/**
 * The referee, as a library, plus the two transports that carry it.
 *
 * Both halves are exported here on purpose, because avise is used two ways and
 * they need different things:
 *
 *  - On one machine, the CLI and the dashboard call `AviseTools` directly and
 *    never go near a socket. `createContext` hands them a local ledger.
 *  - Across machines, a team shares one ledger: `createRequestHandler` serves
 *    the `LedgerBackend` seam over authenticated HTTP, and `RemoteBackend`
 *    drives it from the other side. That is the whole of team mode, and the
 *    join token in `auth.ts` is how a second person is let in.
 *
 * `dispatch` is kept alongside `callTool` for one reason: it maps an operation
 * name to a method without wrapping the answer in MCP's envelope, so the
 * shared tools suite can drive the referee by name over either transport. An
 * operation that stops being reachable by its name is unreachable whatever is
 * in front of it, which is what that mapping exists to catch.
 */

export {
  backendConfigFor,
  callTool,
  createContext,
  createServer,
  serveStdio,
  SERVER_NAME,
  SERVER_VERSION,
  type AviseContext,
  type RelayOptions,
} from './server.js';
export {
  createBackend,
  LocalBackend,
  withoutTrailingSlashes,
  RelayError,
  RelayMethodUnavailableError,
  RelayUnreachableError,
  RELAY_RPC_PREFIX,
  RemoteBackend,
  WIRE_METHODS,
  wireMethod,
  type ActsAsRule,
  type BackendConfig,
  type Exposure,
  type LedgerBackend,
  type RelayRequest,
  type RelayResponse,
  type RemoteBackendOptions,
  type WireMethod,
} from './backend/index.js';
export {
  enforceActsAs,
  handleRelayRpc,
  isRelayRpcPath,
  relayArgs,
  relayMethodOf,
  type RelayOutcome,
} from './relay.js';
export {
  checkAuth,
  hashesEqual,
  hashToken,
  JOIN_SECRET_NAME,
  newToken,
  parseBearer,
  STDIO_TRUST_NOTE,
  type AuthOutcome,
  type AuthRequest,
  type AuthStore,
  type BearerResult,
} from './auth.js';
export { createRequestHandler, establishJoinToken, readBody } from './http.js';
export { exposureWarning, isExposedHost } from './bind.js';
export { SERVER_INSTRUCTIONS, TOOL_SPECS, type ToolSpec } from './descriptions.js';
export { dispatch, toolNames, type Args } from './dispatch.js';
export {
  DEFAULT_POLICY,
  allowedPathPatterns,
  loadPolicy,
  parsePolicyToml,
  type PathRule,
  type Policy,
} from './policy.js';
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
