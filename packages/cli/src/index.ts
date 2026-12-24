export {
  arbitrate,
  doctor,
  guard,
  missionSet,
  missionShow,
  normalizeScopeArg,
  status,
  statusJson,
  who,
  type ArbitrateOptions,
  type CommandOutput,
  type DoctorOptions,
  type GuardOptions,
  type WhoOptions,
} from './commands.js';
export { init, renderInit, serverEntry, type InitOptions, type InitResult } from './init.js';
export { parseRelayUrl, relayContext, runMcpRelay, type McpRelayOptions } from './mcp.js';
export {
  decodeJoinCode,
  encodeJoinCode,
  forgetTeam,
  isCodeError,
  JOIN_CODE_PREFIX,
  loadTeam,
  redactJoinCode,
  saveTeam,
  teamPath,
  type CodeError,
  type TeamInvite,
  type TeamMembership,
} from './team.js';
export {
  teamCode,
  teamJoin,
  teamLeave,
  teamServe,
  teamStatus,
  type ServeOptions,
} from './teamcmd.js';
export {
  checkRelay,
  type RelayDiagnosis,
  type RelayProbeOptions,
} from './relay-doctor.js';
export { AGENT_PROBES, detectAgents, type DetectedAgent } from './detect.js';
export {
  isMcpConfigError,
  probeMcpServer,
  readMcpServerCommand,
  wiringFindings,
  type McpConfigError,
  type McpProbe,
  type McpServerCommand,
  type WiringFinding,
} from './agents/preflight.js';
export { installClaudeHook, installPreCommitHook } from './hooks.js';
export { AVISE_MD, INCLUDE_LINE } from './avise-md.js';
export type { Change } from './fsutil.js';
