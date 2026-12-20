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
  missionFreshness,
  MISSION_STALE_AFTER_MS,
  type MissionFreshness,
} from './format.js';
