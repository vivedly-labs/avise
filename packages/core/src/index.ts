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

export { matchesGlob, firstMatch } from './pathmatch.js';

export {
  bearsOn,
  decideGuard,
  overrideHealth,
  GUARD_EXIT,
  OVERRIDE_RATE_EMERGENCY,
  type GuardDecision,
  type GuardExit,
  type GuardFacts,
  type GuardReason,
  type OverrideCounts,
  type OverrideHealth,
} from './guard.js';

export { evaluate } from './evaluate.js';

export {
  formatConflict,
  formatConflicts,
  formatDecisions,
  formatDuration,
  formatMission,
} from './format.js';

export {
  blameFor,
  buildTimeline,
  conflictDetail,
  findGaps,
  REPLAY_SCHEMA_VERSION,
  strictlyInside,
  type BlameClaim,
  type BlameDeclaration,
  type BlameMatch,
  type BlameReport,
  type BlameWrite,
  type ConflictReplay,
  type ConflictSide,
  type GapKind,
  type ReplayEntry,
  type ReplayEvent,
  type ReplayGap,
  type ReplayOptions,
  type ReplayTimeline,
  type ReplayWindow,
} from './replay.js';
