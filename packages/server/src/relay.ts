import type { Conflict, IntentStatus } from '@avise/core';
import type { AgentBoundary, MessageRow, WorkState } from '@avise/ledger';
import type { LedgerBackend } from './backend/types.js';
import {
  RELAY_RPC_PREFIX,
  wireMethod,
  type ActsAsRule,
  type RelayResponse,
} from './backend/wire.js';

/**
 * The relay's RPC surface: the `LedgerBackend` seam, served over HTTP so a
 * `RemoteBackend` on another machine can drive it.
 *
 * Two gates stand in front of every call here, and the split between them is
 * deliberate:
 *
 *   1. `checkAuth` in `auth.ts` answers the credential question — is this a
 *      real token, and is this method one that token may invoke at all (the
 *      `exposure` column of `backend/wire.ts`). It is the single place a
 *      request becomes an authenticated agent, and it stays that way.
 *   2. `enforceActsAs` below answers the identity question — does this call
 *      name an agent other than the caller. That needs the call's arguments
 *      and, for the intent-scoped verbs, a ledger read, neither of which
 *      belongs in `auth.ts`.
 *
 * Both are required. The first without the second would let any enrolled agent
 * call `createIntent({ agentId: someoneElse })` and write words into another
 * agent's mouth, which every other agent then reads as that agent's plan.
 *
 * This surface is NOT a tool surface. It is not advertised in `tools/list`, no
 * agent is expected to call it directly, and it adds no tool to the documented
 * eight: it is the transport under `AviseTools`, not a sibling of it.
 */

/** True when this path is a relay RPC call. */
export function isRelayRpcPath(path: string): boolean {
  return path.startsWith(RELAY_RPC_PREFIX);
}

/** The method named by a relay RPC path, or null. */
export function relayMethodOf(path: string): string | null {
  if (!isRelayRpcPath(path)) return null;
  const name = path.slice(RELAY_RPC_PREFIX.length);
  return name === '' || name.includes('/') ? null : name;
}

/** Reads the positional arguments out of a relay request body. */
export function relayArgs(body: unknown): readonly unknown[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const args = (body as { args?: unknown }).args;
  if (args === undefined) return [];
  return Array.isArray(args) ? args : null;
}

export interface RelayOutcome {
  status: number;
  payload: RelayResponse;
}

function refuse(status: number, error: string, hint: string): RelayOutcome {
  return { status, payload: { error, hint } };
}

/**
 * Checks every place this method names an agent against the caller.
 *
 * Returns null when the call is allowed, or the refusal to send back. A rule
 * that cannot be evaluated — an argument of the wrong shape, a missing intent
 * — is a refusal rather than a pass: "I could not tell" must not mean "yes"
 * on a surface whose whole job is to decide who may write.
 */
export async function enforceActsAs(
  backend: LedgerBackend,
  method: string,
  args: readonly unknown[],
  callerAgentId: string,
  rules: readonly ActsAsRule[],
): Promise<RelayOutcome | null> {
  for (const rule of rules) {
    const arg = args[rule.index];

    if (rule.kind === 'arg') {
      if (typeof arg !== 'string' || arg.trim() === '') {
        return refuse(
          400,
          `${method} argument ${rule.index} must be your agent id`,
          'Pass the agent_id that register_agent returned alongside this token.',
        );
      }
      if (arg !== callerAgentId) return impersonation(method, callerAgentId, arg);
      continue;
    }

    if (rule.kind === 'field') {
      if (typeof arg !== 'object' || arg === null) {
        return refuse(
          400,
          `${method} argument ${rule.index} must be an object`,
          'This is the relay RPC surface; send the arguments the LedgerBackend method takes.',
        );
      }
      const value = (arg as Record<string, unknown>)[rule.field];
      if (value === undefined || value === null) {
        if (rule.optional === true) continue;
        return refuse(
          400,
          `${method} requires ${rule.field} and it must be your own agent id`,
          'Pass the agent_id that register_agent returned alongside this token.',
        );
      }
      if (typeof value !== 'string' || value !== callerAgentId) {
        return impersonation(method, callerAgentId, String(value));
      }
      continue;
    }

    // rule.kind === 'intent': the intent must belong to the caller.
    const intentId =
      typeof arg === 'string'
        ? arg
        : typeof arg === 'object' && arg !== null
          ? (arg as { intentId?: unknown }).intentId
          : undefined;
    if (typeof intentId !== 'string' || intentId.trim() === '') {
      return refuse(
        400,
        `${method} requires an intent id`,
        'Pass the intent_id that declare_intent returned.',
      );
    }
    const intent = await backend.getIntent(intentId);
    if (intent === null) {
      return refuse(
        404,
        `no intent with id ${intentId}`,
        'Call declare_intent first and pass back the intent_id it returns.',
      );
    }
    if (intent.agentId !== callerAgentId) {
      return refuse(
        403,
        `intent ${intentId} belongs to another agent`,
        'You may only act on an intent you declared yourself.',
      );
    }
  }

  return null;
}

function impersonation(method: string, caller: string, claimed: string): RelayOutcome {
  return refuse(
    403,
    `credential belongs to agent ${caller}, which may not act as ${claimed} (${method})`,
    'An agent may only ever act as itself. Pass your own agent_id — the one ' +
      'register_agent returned alongside this token.',
  );
}

/**
 * Runs one relay RPC call.
 *
 * `callerAgentId` is the agent the credential resolved to, or null when the
 * call was admitted by the join token. `checkAuth` has already decided that
 * this method accepts the credential that was presented; what is left is the
 * identity check and the dispatch.
 */
export async function handleRelayRpc(
  backend: LedgerBackend,
  method: string,
  args: readonly unknown[],
  callerAgentId: string | null,
): Promise<RelayOutcome> {
  const spec = wireMethod(method);
  if (spec === undefined || spec.exposure === 'never') {
    // Reached only if checkAuth and this function disagree, which would be a
    // bug worth failing loudly for rather than quietly serving.
    return refuse(
      404,
      `the relay does not expose ${method}`,
      spec?.whyNever ?? 'See backend/wire.ts for the methods a relay serves.',
    );
  }

  if (spec.actsAs !== undefined && spec.actsAs.length > 0) {
    if (callerAgentId === null) {
      return refuse(
        403,
        `${method} names an agent, so it needs a per-agent token`,
        'The join token enrols; every call that acts as an agent uses the token register_agent returned.',
      );
    }
    const refusal = await enforceActsAs(backend, method, args, callerAgentId, spec.actsAs);
    if (refusal !== null) return refusal;
  }

  try {
    const result = await dispatch(backend, method, args);
    // `undefined` is not JSON, so a void method answers with an explicit null.
    return { status: 200, payload: { result: result === undefined ? null : result } };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return refuse(
      400,
      message,
      'The relay rejected the arguments for this call. This is an avise bug if you reached it through the tools.',
    );
  }
}

type Args = readonly unknown[];

const asString = (v: unknown, what: string): string => {
  if (typeof v !== 'string') throw new Error(`${what} must be a string`);
  return v;
};

const asObject = (v: unknown, what: string): Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new Error(`${what} must be an object`);
  }
  return v as Record<string, unknown>;
};

const asNumber = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`);
  return v;
};

const asStringArray = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${what} must be an array of strings`);
  }
  return v as string[];
};

/**
 * Maps a wire method onto the backend.
 *
 * Explicit rather than `(backend as any)[method](...args)`: a lookup by name
 * over an object would serve whatever the object happens to expose, including
 * anything a later refactor adds, and the credential methods are on that
 * object. The switch is the allowlist, restated in code the compiler checks.
 *
 * `now` is answered by the relay's own backend, which is the point of the
 * whole exercise — see `LedgerBackend.now`.
 */
async function dispatch(backend: LedgerBackend, method: string, args: Args): Promise<unknown> {
  switch (method) {
    case 'now':
      return backend.now();

    case 'registerAgent': {
      const input = asObject(args[0], 'registerAgent input');
      const name = asString(input['name'], 'name');
      return backend.registerAgent({
        name,
        ...(typeof input['model'] === 'string' ? { model: input['model'] } : {}),
        ...(typeof input['worktreePath'] === 'string'
          ? { worktreePath: input['worktreePath'] }
          : {}),
      });
    }

    case 'issueAgentToken': {
      const agentId = asString(args[0], 'agentId');
      const agent = await backend.getAgent(agentId);
      if (agent === null) throw new Error(`no agent registered with id ${agentId}`);
      // Issue-once. A relay that re-issued would let whoever holds the join
      // token rebind an established agent's credential, which is the same
      // escalation that keeps setAgentTokenHash off this surface entirely.
      if (await backend.hasAgentToken(agentId)) {
        throw new Error(
          `agent ${agentId} already has a credential, and a relay does not re-issue one`,
        );
      }
      return backend.issueAgentToken(agentId);
    }

    case 'touchAgent':
      return backend.touchAgent(asString(args[0], 'agentId'));

    case 'getAgent':
      return backend.getAgent(asString(args[0], 'agentId'));

    case 'createIntent': {
      const input = asObject(args[0], 'createIntent input');
      return backend.createIntent({
        agentId: asString(input['agentId'], 'agentId'),
        summary: asString(input['summary'], 'summary'),
        scopes: (input['scopes'] ?? []) as never,
        ...(typeof input['task'] === 'string' ? { task: input['task'] } : {}),
        ...(typeof input['status'] === 'string'
          ? { status: input['status'] as IntentStatus }
          : {}),
      });
    }

    case 'setIntentStatus':
      return backend.setIntentStatus(
        asString(args[0], 'intentId'),
        asString(args[1], 'status') as IntentStatus,
      );

    case 'getIntent':
      return backend.getIntent(asString(args[0], 'intentId'));

    case 'pendingIntentsFor':
      return backend.pendingIntentsFor(asString(args[0], 'normKey'));

    case 'grantClaims': {
      const input = asObject(args[0], 'grantClaims input');
      return backend.grantClaims({
        agentId: asString(input['agentId'], 'agentId'),
        intentId: asString(input['intentId'], 'intentId'),
        scopes: (input['scopes'] ?? []) as never,
        ...(typeof input['leaseSeconds'] === 'number'
          ? { leaseSeconds: input['leaseSeconds'] }
          : {}),
      });
    }

    case 'releaseClaims':
      return backend.releaseClaims(asString(args[0], 'intentId'));

    case 'activeScopes': {
      // The relay stamps its own clock. A `now` from the client is ignored
      // here as well as dropped there, so a client that sends one anyway
      // cannot change which leases count as live.
      const opts = args[0] === undefined ? {} : asObject(args[0], 'activeScopes options');
      const excludeAgentId = opts['excludeAgentId'];
      return backend.activeScopes({
        ...(typeof excludeAgentId === 'string' ? { excludeAgentId } : {}),
        now: await backend.now(),
      });
    }

    case 'scopeHolders':
      return backend.scopeHolders(asString(args[0], 'normKey'), await backend.now());

    case 'recordConflict':
      return backend.recordConflict(
        asObject(args[0], 'conflict') as unknown as Conflict,
        asString(args[1], 'incomingAgentId'),
        args[2] === null || args[2] === undefined ? null : asString(args[2], 'incomingIntentId'),
      );

    case 'decisionsFor':
      return backend.decisionsFor(asStringArray(args[0], 'normKeys'));

    case 'addDecision': {
      const input = asObject(args[0], 'addDecision input');
      return backend.addDecision({
        title: asString(input['title'], 'title'),
        body: asString(input['body'], 'body'),
        ...(Array.isArray(input['scopeKeys'])
          ? { scopeKeys: asStringArray(input['scopeKeys'], 'scopeKeys') }
          : {}),
        ...(typeof input['authorAgent'] === 'string'
          ? { authorAgent: input['authorAgent'] }
          : {}),
        ...(typeof input['supersedes'] === 'string' ? { supersedes: input['supersedes'] } : {}),
      });
    }

    case 'setMission': {
      const input = asObject(args[0], 'setMission input');
      return backend.setMission({
        goal: asString(input['goal'], 'goal'),
        ...(Array.isArray(input['constraints'])
          ? { constraints: asStringArray(input['constraints'], 'constraints') }
          : {}),
        ...(Array.isArray(input['nonGoals'])
          ? { nonGoals: asStringArray(input['nonGoals'], 'nonGoals') }
          : {}),
        ...(typeof input['author'] === 'string' ? { author: input['author'] } : {}),
      });
    }

    case 'getMission':
      return backend.getMission();

    case 'appendEvent':
      return backend.appendEvent(
        asString(args[0], 'actor'),
        asString(args[1], 'type'),
        args[2] ?? null,
      );

    // --- the agent network
    //
    // Validated here the same way as everything above, and for the same
    // reason: these arrive as positional JSON from another machine, so a
    // field that is the wrong shape has to be refused before it reaches
    // SQLite, where the message would name a bind parameter instead of a
    // field.

    case 'agentsByName':
      return backend.agentsByName(asString(args[0], 'name'));

    case 'sendMessage': {
      const input = asObject(args[0], 'sendMessage input');
      const to = input['toAgentId'];
      return backend.sendMessage({
        fromAgentId: asString(input['fromAgentId'], 'fromAgentId'),
        subject: asString(input['subject'], 'subject'),
        body: asString(input['body'], 'body'),
        ...(to === null || to === undefined ? {} : { toAgentId: asString(to, 'toAgentId') }),
        ...(typeof input['kind'] === 'string'
          ? { kind: input['kind'] as MessageRow['kind'] }
          : {}),
        ...(typeof input['threadId'] === 'string' ? { threadId: input['threadId'] } : {}),
      });
    }

    case 'undeliveredFor':
      return backend.undeliveredFor(asString(args[0], 'agentId'));

    case 'messages':
      return backend.messages(
        args[0] === undefined || args[0] === null ? undefined : asNumber(args[0], 'sinceMs'),
        args[1] === undefined || args[1] === null ? undefined : asNumber(args[1], 'limit'),
      );

    case 'markDelivered':
      return backend.markDelivered(
        asString(args[0], 'messageId'),
        asString(args[1], 'toAgentId'),
      );

    case 'setBoundary': {
      const input = asObject(args[0], 'setBoundary input');
      const role = input['role'];
      return backend.setBoundary({
        agentId: asString(input['agentId'], 'agentId'),
        summary: asString(input['summary'], 'summary'),
        source: asString(input['source'], 'source') as AgentBoundary['source'],
        ...(role === null || role === undefined ? {} : { role: asString(role, 'role') }),
        ...(Array.isArray(input['allow']) ? { allow: asStringArray(input['allow'], 'allow') } : {}),
        ...(Array.isArray(input['deny']) ? { deny: asStringArray(input['deny'], 'deny') } : {}),
        ...(Array.isArray(input['actions'])
          ? { actions: asStringArray(input['actions'], 'actions') }
          : {}),
      });
    }

    case 'getBoundary':
      return backend.getBoundary(asString(args[0], 'agentId'));

    case 'requestAgent': {
      const input = asObject(args[0], 'requestAgent input');
      return backend.requestAgent({
        requestedBy: asString(input['requestedBy'], 'requestedBy'),
        role: asString(input['role'], 'role'),
        reason: asString(input['reason'], 'reason'),
        prompt: asString(input['prompt'], 'prompt'),
      });
    }

    case 'pendingAgentRequests':
      return backend.pendingAgentRequests();

    // --- the work ledger

    case 'postPlan': {
      const input = asObject(args[0], 'postPlan input');
      const items = input['items'];
      if (!Array.isArray(items)) throw new Error('items must be an array');
      return backend.postPlan({
        postedBy: asString(input['postedBy'], 'postedBy'),
        items: items.map((raw, i) => {
          const item = asObject(raw, `items[${i}]`);
          const role = item['role'];
          return {
            step: asNumber(item['step'], `items[${i}].step`),
            title: asString(item['title'], `items[${i}].title`),
            ...(typeof item['detail'] === 'string' ? { detail: item['detail'] } : {}),
            ...(role === null || role === undefined ? {} : { role: asString(role, `items[${i}].role`) }),
            ...(Array.isArray(item['scopes'])
              ? { scopes: asStringArray(item['scopes'], `items[${i}].scopes`) }
              : {}),
            ...(Array.isArray(item['dependsOn'])
              ? {
                  dependsOn: item['dependsOn'].map((d, j) =>
                    asNumber(d, `items[${i}].dependsOn[${j}]`),
                  ),
                }
              : {}),
          };
        }),
      });
    }

    case 'workItems':
      return backend.workItems();

    case 'workItemsSince':
      return backend.workItemsSince(asNumber(args[0], 'sinceMs'));

    case 'updateWorkItem': {
      const input = asObject(args[0], 'updateWorkItem input');
      const nullable = (v: unknown, what: string): string | null | undefined =>
        v === undefined ? undefined : v === null ? null : asString(v, what);
      return backend.updateWorkItem({
        id: asString(input['id'], 'id'),
        actor: asString(input['actor'], 'actor'),
        ...(typeof input['state'] === 'string' ? { state: input['state'] as WorkState } : {}),
        ...(input['assignee'] === undefined
          ? {}
          : { assignee: nullable(input['assignee'], 'assignee') as string | null }),
        ...(input['result'] === undefined
          ? {}
          : { result: nullable(input['result'], 'result') as string | null }),
        ...(input['blocker'] === undefined
          ? {}
          : { blocker: nullable(input['blocker'], 'blocker') as string | null }),
      });
    }

    // --- the loop gate's reads

    case 'openAsksFor':
      return backend.openAsksFor(asString(args[0], 'agentId'));

    case 'threadAnswered':
      return backend.threadAnswered(asString(args[0], 'threadId'));

    case 'threadSendCount':
      return backend.threadSendCount(
        asString(args[0], 'threadId'),
        asString(args[1], 'agentId'),
      );

    case 'hasProgressSinceLastMessage':
      return backend.hasProgressSinceLastMessage(asString(args[0], 'agentId'));

    default:
      throw new Error(`the relay does not expose ${method}`);
  }
}
