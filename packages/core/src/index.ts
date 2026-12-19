export {
  SCOPE_KINDS,
  OPERATIONS,
  CONTRACT_KINDS,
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
  type ContractKind,
  type ContractDeclaration,
  type HeldContract,
  type ContractConflict,
  type ContractEvaluation,
  type EvaluateContractsOptions,
} from './types.js';

export {
  parseScope,
  parseScopes,
  parseDeclaration,
  parseDeclarations,
  overlaps,
  nullResolver,
  ScopeParseError,
  type ParseScopesResult,
  type ParseDeclarationsResult,
  type Declaration,
} from './scope.js';

export {
  SHAPE_FORMS,
  SHAPE_ALIASES,
  parseShape,
  compareShapes,
  looksLikeShape,
  shapeFormPairs,
  sampleShape,
  ShapeParseError,
  type ShapeForm,
  type ContractShape,
  type ShapeComparison,
} from './shape.js';

export {
  parseContract,
  looksLikeContract,
  isContractKind,
  checkContract,
  evaluateContracts,
  nearMiss,
  NEAR_MISS_VERDICT,
  ContractParseError,
  type NearMissResult,
} from './contract.js';

export {
  ABBREVIATIONS,
  OPPOSITIONS,
  SINGULAR_SUFFIXES,
  NEAR_MISS_MAX_CHAR_EDITS,
  NEAR_MISS_MAX_TOKEN_EDITS,
  contractKey,
  normalizeIdentifier,
  tokenize,
  singularize,
  levenshtein,
  areOpposites,
  type NormalizedIdentifier,
} from './normalize.js';

export { verdictFor, matrixPairs } from './matrix.js';

export { evaluate } from './evaluate.js';

export {
  formatConflict,
  formatConflicts,
  formatContractConflict,
  formatContractConflicts,
  formatDecisions,
  formatDuration,
  formatMission,
} from './format.js';
