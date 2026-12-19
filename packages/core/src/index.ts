export {
  SCOPE_KINDS,
  OPERATIONS,
  MISSION_TITLE,
  type ScopeKind,
  type Operation,
  type Scope,
  type Verdict,
  type MatrixResult,
  type ClaimStatus,
  type IntentStatus,
  type HeldScope,
  type Conflict,
  type Evaluation,
  type ContainmentResolver,
  type EvaluateOptions,
  type Decision,
  type Mission,
} from './types.js';

export {
  parseScope,
  parseScopes,
  overlaps,
  nullResolver,
  ScopeParseError,
  type ParseScopesResult,
} from './scope.js';

export { verdictFor, matrixPairs } from './matrix.js';

export { evaluate } from './evaluate.js';

export {
  formatConflict,
  formatConflicts,
  formatDecisions,
  formatDuration,
  formatMission,
} from './format.js';

export {
  computeMetrics,
  DEFAULT_RESOLUTION_WINDOW_MS,
  METRICS_SCHEMA_VERSION,
  RESOLUTIONS,
  type MetricsEvent,
  type MetricsOptions,
  type MetricsReport,
  type ModelMetrics,
  type Rate,
  type Resolution,
  type ResolutionCounts,
} from './metrics.js';
