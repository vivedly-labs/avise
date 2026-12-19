import { AviseTools, ToolError, type ToolResult } from './tools.js';

/**
 * Call a referee operation by name.
 *
 * This is what is left of the MCP tool-call path once the protocol is gone.
 * `callTool` used to do two jobs at once: decide which method a tool name
 * meant, and wrap the answer in MCP's `CallToolResult` envelope. Only the
 * first was ever about avise; the envelope was about the wire.
 *
 * It survives the removal rather than being inlined into `AviseTools` for two
 * reasons:
 *
 *  - the shared tools suite drives the referee by name, and a suite that
 *    called methods directly would stop covering the name-to-method mapping,
 *    which is exactly where a renamed operation silently stops being reachable;
 *  - whatever transport carries these calls next needs the same mapping, and
 *    writing it a second time is how two spellings of `claim_scope` end up in
 *    one product.
 */

export type Args = Record<string, unknown>;

/**
 * Which arguments each operation cannot proceed without.
 *
 * Plain data, where it used to be read out of the MCP input schemas. That
 * coupling is worth losing: the required set is a property of the operation,
 * not of the schema that happened to describe it to one client, and the
 * schemas were the first thing to go.
 *
 * Keeping the check at all matters more than where it lives. A missing
 * `agent_id` that fell through to the ledger would be stored as a row no
 * later call could match, and the agent would be told nothing was wrong.
 */
const REQUIRED: Readonly<Record<string, readonly string[]>> = Object.freeze({
  register_agent: Object.freeze(['name']),
  declare_intent: Object.freeze(['agent_id', 'summary', 'scopes']),
  claim_scope: Object.freeze(['agent_id', 'intent_id', 'scopes']),
  query_scope: Object.freeze(['scope']),
  check_conflicts: Object.freeze(['agent_id', 'scopes']),
  announce_done: Object.freeze(['agent_id', 'intent_id', 'changeset_summary']),
  set_mission: Object.freeze(['goal']),
  get_mission: Object.freeze([]),
  // The supervised network.
  declare_boundary: Object.freeze(['agent_id', 'summary']),
  get_boundary: Object.freeze(['agent_id']),
  send_message: Object.freeze(['agent_id', 'subject', 'body']),
  read_messages: Object.freeze(['agent_id']),
  request_agent: Object.freeze(['agent_id', 'role', 'reason', 'prompt']),
  // The work ledger. `update_work` does not require id or step here because
  // either will do and `requireArgs` cannot express "one of these two"; the
  // tool refuses a call with neither, and says which to pass.
  post_plan: Object.freeze(['agent_id', 'items']),
  get_work: Object.freeze(['agent_id']),
  update_work: Object.freeze(['agent_id', 'state']),
});

export function toolNames(): string[] {
  return Object.keys(REQUIRED);
}

/**
 * Refuse a malformed call before it reaches the ledger.
 *
 * The error says plainly that this is a malformed call and not a conflict,
 * because the two are easy to confuse from the agent's side and the right
 * response is opposite: fix the call, versus wait for a lease.
 */
export function requireArgs(name: string, args: Args): void {
  const required = REQUIRED[name];
  if (required === undefined) return;
  const missing: string[] = [];
  for (const key of required) {
    const value = args[key];
    if (value === undefined || value === null) {
      missing.push(key);
      continue;
    }
    // An empty string is absent for every argument avise takes: no scope, no
    // summary and no id means anything blank, and storing one would put a row
    // in the ledger that no later call can match.
    if (typeof value === 'string' && value.trim() === '') missing.push(key);
    if (Array.isArray(value) && value.length === 0) missing.push(key);
  }
  if (missing.length === 0) return;
  const plural = missing.length === 1 ? 'argument' : 'arguments';
  throw new ToolError(
    `${name} is missing required ${plural}: ${missing.join(', ')}`,
    `Call ${name} again with ${missing.length === 1 ? 'that field' : 'those fields'} set. ` +
      'This is a malformed call, not a conflict -- it does not mean the scope is free.',
  );
}

export async function dispatch(
  tools: AviseTools,
  name: string,
  args: Args = {},
): Promise<ToolResult<unknown>> {
  requireArgs(name, args ?? {});
  const a = args ?? {};
  switch (name) {
    case 'register_agent':
      return tools.registerAgent(a as never);
    case 'declare_intent':
      return tools.declareIntent(a as never);
    case 'claim_scope':
      return tools.claimScope(a as never);
    case 'query_scope':
      return tools.queryScope(a as never);
    case 'check_conflicts':
      return tools.checkConflicts(a as never);
    case 'announce_done':
      return tools.announceDone(a as never);
    case 'set_mission':
      return tools.setMission(a as never);
    case 'get_mission':
      return tools.getMission();
    case 'declare_boundary':
      return tools.declareBoundary(a as never);
    case 'get_boundary':
      return tools.getBoundary(a as never);
    case 'send_message':
      return tools.sendMessage(a as never);
    case 'read_messages':
      return tools.readMessages(a as never);
    case 'request_agent':
      return tools.requestAgent(a as never);
    case 'post_plan':
      return tools.postPlan(a as never);
    case 'get_work':
      return tools.getWork(a as never);
    case 'update_work':
      return tools.updateWork(a as never);
    default:
      throw new ToolError(
        `unknown tool "${name}"`,
        `avise exposes: ${toolNames().join(', ')}`,
      );
  }
}
