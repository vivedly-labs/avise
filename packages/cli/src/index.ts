export {
  arbitrate,
  doctor,
  guard,
  missionSet,
  missionShow,
  normalizeScopeArg,
  status,
  type ArbitrateOptions,
  type CommandOutput,
  type DoctorOptions,
  type GuardOptions,
} from './commands.js';
export {
  init,
  renderInit,
  resolveServerBin,
  serverEntry,
  type InitOptions,
  type InitResult,
} from './init.js';
export { demo, type DemoOptions } from './demo.js';
export { parseRelayUrl, relayContext, runMcpRelay, type McpRelayOptions } from './mcp.js';
export {
  checkRelay,
  type RelayDiagnosis,
  type RelayProbeOptions,
} from './relay-doctor.js';
export {
  AGENT_PROBES,
  configFileFor,
  detectAgents,
  type ConfigBase,
  type DetectedAgent,
} from './detect.js';
export { installClaudeHook, installPreCommitHook } from './hooks.js';
export { AVISE_MD, INCLUDE_LINE } from './avise-md.js';
export type { Change } from './fsutil.js';
