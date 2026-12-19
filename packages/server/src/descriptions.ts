import { OPERATIONS, SCOPE_KINDS } from '@avise/core';

/**
 * Tool descriptions are part of the product. An agent reads only these, so
 * each one has to say when to call the tool without any further instruction.
 */

const KINDS = SCOPE_KINDS.join(' | ');
const OPS = OPERATIONS.join(' | ');

const SCOPE_GRAMMAR =
  `A scope is "kind:key=OPERATION".\n` +
  `  kind is one of: ${KINDS}\n` +
  `  OPERATION is one of: ${OPS}\n` +
  `Examples: "file:src/payments/index.ts=MODIFY", "symbol:PaymentService=EXTEND", ` +
  `"route:POST /checkout=EXTEND", "schema:orders.status=RENAME", "dep:stripe=REPLACE".\n` +
  `Pick the narrowest scope that covers your change: a narrow scope collides with fewer agents.`;

export interface ToolSpec {
  name: string;
  title: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  /** True when the tool writes nothing to the ledger. */
  readOnly: boolean;
}

const agentIdProp = {
  type: 'string',
  description: 'The agent_id that register_agent returned for this session.',
};

const scopesProp = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  description: `The scopes involved, each written "kind:key=OPERATION". ${SCOPE_GRAMMAR}`,
};

export const TOOL_SPECS: readonly ToolSpec[] = Object.freeze([
  {
    name: 'register_agent',
    title: 'Register this agent with avise',
    description:
      'Register yourself with the avise coordination ledger. Call this ONCE, at the very start of your ' +
      'session, before you plan or edit anything. Returns an agent_id you must pass to every other ' +
      'avise tool, and the project mission if one is set. The name you give is what other agents see ' +
      'when they collide with you, so make it short and stable.\n\n' +
      'It also returns a token. Over HTTP, send it on every later call as ' +
      '"Authorization: Bearer <token>". It is shown once and is not recoverable, and it identifies ' +
      'you alone: a request that names a different agent_id is refused. Over stdio you can ignore ' +
      'it — the process boundary is the credential there.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description:
            'A short stable name for you, visible to other agents in conflict messages, e.g. "agent_a" or "refactor-payments".',
        },
        model: { type: 'string', description: 'Optional: the model you are running on.' },
        worktree_path: {
          type: 'string',
          description: 'Optional: the absolute path of the git worktree you are working in.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'declare_intent',
    title: 'Declare what you are about to change',
    description:
      'Declare what you are ABOUT TO change, BEFORE you change it. This is the central tool: call it ' +
      'after you have a plan and before your first Write or Edit.\n\n' +
      'It returns a verdict:\n' +
      '  clear   — nobody holds what you declared. Claim it and go.\n' +
      '  warn    — someone overlaps, but the work can probably coexist. Read the conflicts, then proceed with care.\n' +
      '  blocked — your plan would destroy work another agent has in flight. DO NOT WRITE. Resolve it first.\n\n' +
      'It also returns, unprompted and at no extra call: the project mission (why this work exists, and ' +
      'what is explicitly NOT in scope) and every prior decision governing the scopes you named. Read ' +
      'both before you write — they will often change your plan.\n\n' +
      'Your summary is quoted verbatim to any agent who collides with you, so write it for them.\n\n' +
      `${SCOPE_GRAMMAR}\n\n` +
      'A malformed scope is returned in invalid_scopes with a fix and is NOT recorded; the valid ones ' +
      'still are. Re-declare the corrected ones.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        task: {
          type: 'string',
          description: 'Optional: an external task or ticket id this work belongs to.',
        },
        summary: {
          type: 'string',
          description:
            'One sentence on what you are about to do, e.g. "add retry wrapper to payment failures". ' +
            'Other agents read this verbatim when they collide with you.',
        },
        scopes: scopesProp,
      },
      required: ['agent_id', 'summary', 'scopes'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'claim_scope',
    title: 'Take an expiring lease on the scopes you declared',
    description:
      'Take a lease on scopes from an intent you already declared. Call this AFTER declare_intent ' +
      'returns clear or warn, and BEFORE your first write. While you hold a lease, other agents are ' +
      'told you are there.\n\n' +
      'Returns claimed and denied. NEVER write to a denied scope — another agent holds it. Leases ' +
      'expire on their own, so a crash can never wedge the repository; call claim_scope again with the ' +
      'same scopes to extend yours if the work runs long.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        intent_id: {
          type: 'string',
          description: 'The intent_id declare_intent returned. Must be your own intent.',
        },
        scopes: scopesProp,
        lease_seconds: {
          type: 'integer',
          minimum: 1,
          description:
            'Optional lease length. Defaults to the project policy (1800s). Ask for roughly as long as the work will take.',
        },
      },
      required: ['agent_id', 'intent_id', 'scopes'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'query_scope',
    title: 'See who holds a scope and what they plan to do to it',
    description:
      'Ask who holds one scope, what they intend to do to it in their own words, when their lease ' +
      'expires, and which decisions govern it. Call this when declare_intent blocks or warns you and ' +
      'you need the other agent\'s full plan before deciding how to proceed. It changes no claim and ' +
      'no intent, but it is not silent: it appends one audit line recording that this scope ' +
      'was looked up, by which agent and when, so a block that was investigated can be told ' +
      'apart from one that was ignored.\n\n' +
      'Takes either "kind:key" or a full "kind:key=OPERATION"; the operation is ignored.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: 'The scope to look up, e.g. "symbol:PaymentService" or "file:src/pay.ts".',
        },
        agent_id: {
          type: 'string',
          description:
            'Your agent_id. Optional, and the lookup works without it; pass it so the audit line ' +
            'credits you with having checked, rather than recording an anonymous lookup.',
        },
      },
      required: ['scope'],
      additionalProperties: false,
    },
    // Appends one audit line, so this is not readOnly. That annotation is a
    // promise a client shows a user, and it has to match what the tool does.
    readOnly: false,
  },
  {
    name: 'check_conflicts',
    title: 'Dry-run a plan without recording it',
    description:
      'Test whether scopes WOULD conflict, without recording anything. Use this while you are still ' +
      'choosing between approaches, or to re-test a narrowed scope after a block. It writes nothing to ' +
      'the ledger, so it leaves no plan on the record — once you have settled on an approach you must ' +
      'still call declare_intent, which is what actually reserves your place and surfaces the mission ' +
      'and the decision record.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        scopes: scopesProp,
      },
      required: ['agent_id', 'scopes'],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'announce_done',
    title: 'Release your leases and record what you changed',
    description:
      'Call this when you have finished the work for an intent. It releases every lease that intent ' +
      'held, so blocked agents can proceed, and records what you changed. Always call it — a lease you ' +
      'forget to release keeps other agents waiting until it expires.\n\n' +
      'Returns notify: the agents whose scopes overlapped yours and who should re-read the files before ' +
      'they write. If you settled something others need to honour (a convention, a boundary, a choice ' +
      'between two approaches), pass it in decisions — every later declare_intent touching those scopes ' +
      'will be shown it automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        intent_id: { type: 'string', description: 'The intent you are closing. Must be your own.' },
        changeset_summary: {
          type: 'string',
          description: 'One or two sentences on what you actually changed.',
        },
        decisions: {
          type: 'array',
          description:
            'Optional: decisions worth holding other agents to. Each is surfaced to any future agent declaring these scopes.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'A short imperative title.' },
              body: { type: 'string', description: 'What was decided, and why.' },
              scope_keys: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'Optional: the "kind:key" strings this governs (no =OPERATION). Defaults to the scopes of this intent.',
              },
            },
            required: ['title', 'body'],
            additionalProperties: false,
          },
        },
      },
      required: ['agent_id', 'intent_id', 'changeset_summary'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'set_mission',
    title: 'Record why this work exists',
    description:
      'Record the project mission: why this work exists, what must hold, and what is explicitly NOT in ' +
      'scope. Normally a human or an orchestrator sets this once, at the start. Do NOT call it to write ' +
      'down your own plan — it is a project-level statement, not a task list, and avise never authors ' +
      'or assigns work.\n\n' +
      'Setting a new mission supersedes the old one; history is kept, never overwritten. non_goals is ' +
      'the highest-value field: an agent that reads "we are NOT changing the auth system this sprint" ' +
      'never forms the colliding intent in the first place.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'Why this work exists, in one or two sentences.',
        },
        constraints: {
          type: 'array',
          items: { type: 'string' },
          description: 'What must hold, e.g. "must stay backward compatible with the v1 API".',
        },
        non_goals: {
          type: 'array',
          items: { type: 'string' },
          description:
            'What is explicitly out of scope, e.g. "changing the auth system this sprint".',
        },
        author: { type: 'string', description: 'Who set it. Defaults to "human".' },
      },
      required: ['goal'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'get_mission',
    title: 'Read why this work exists',
    description:
      'Read the project mission: the goal, the constraints, and the non-goals. declare_intent already ' +
      'returns this on every call, so reach for get_mission only when you want to re-read it mid-task — ' +
      'for instance before changing direction. Returns null when no mission is set, which is not an ' +
      'error: avise works fully without one.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    readOnly: true,
  },

  // --- the supervised network
  //
  // These five reach a client for the same reason the other eight do: an agent
  // that cannot discover them cannot use them, and an agent coordinating from
  // another machine has no other way to find out they exist.
  {
    name: 'declare_boundary',
    title: 'Say what your role does and does not do',
    description:
      'Declare the boundary your role works inside: which scopes you may touch, which you must not, and ' +
      'which actions you may take. avise then refuses a claim that falls outside it, and tells the human ' +
      'why in your own words. You may narrow your boundary at any time and you may never widen it — ' +
      'only a human can do that. If the work genuinely needs more reach, send a message saying so rather ' +
      'than routing around the limit.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        summary: {
          type: 'string',
          description:
            'One sentence on what your role does and does not do. A human reads this when they ask why you refused something.',
        },
        role: { type: 'string', description: 'Optional role name, e.g. "reviewer" or "backend".' },
        allow: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Scope key patterns you may touch, e.g. "file:src/api/**". Empty means nothing is pre-allowed.',
        },
        deny: {
          type: 'array',
          items: { type: 'string' },
          description: 'Scope key patterns you must never touch, e.g. "config:*". These win over allow.',
        },
        actions: {
          type: 'array',
          items: {
            type: 'string',
            enum: [
              'read',
              'write',
              'git-commit',
              'git-push',
              'open-pr',
              'merge',
              'deploy',
              'install-deps',
              'spawn-agents',
              'message',
              'set-mission',
            ],
          },
          description: 'The actions you may take. Anything absent is refused.',
        },
        source: {
          type: 'string',
          enum: ['seeded', 'agreed', 'human'],
          description:
            'Who set it. "agreed" is the default and is what an agent declaring its own boundary should send; only "human" may widen one.',
        },
      },
      required: ['agent_id', 'summary'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'get_boundary',
    title: 'Read the boundary you are held to',
    description:
      'Read the boundary currently recorded for you: the summary, the allowed and denied scope patterns, ' +
      'and the permitted actions. Read it before you plan, not after a refusal — it is the cheapest way ' +
      'to find out that the work you were about to do belongs to somebody else. Returns null when nothing ' +
      'limits you yet, which is not an error.',
    inputSchema: {
      type: 'object',
      properties: { agent_id: agentIdProp },
      required: ['agent_id'],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'send_message',
    title: 'Say something to another agent, or to everyone',
    description:
      'Send a message to one agent by id or name, or to the whole project when you name no recipient. ' +
      'This is the record of what was said, so a human can later read why the work went the way it did: ' +
      'say the thing itself rather than that you are about to say it. Use it to hand work over, to ask ' +
      'for a boundary you do not have, or to tell the fleet something it would otherwise discover by ' +
      'colliding with you.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        to: {
          type: 'string',
          description:
            'The recipient agent_id, or its registered name. Leave it out to address the whole project.',
        },
        subject: { type: 'string', description: 'One line on what this is about.' },
        body: { type: 'string', description: 'The message itself. Line breaks are kept.' },
        kind: {
          type: 'string',
          enum: ['ask', 'tell', 'answer', 'handoff', 'broadcast'],
          description: 'What kind of message this is. Defaults to "tell".',
        },
        thread_id: {
          type: 'string',
          description: 'The message you are replying to, to keep a conversation together.',
        },
      },
      required: ['agent_id', 'subject', 'body'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'read_messages',
    title: 'Read what was said to you',
    description:
      'Read the messages addressed to you and the broadcasts to the whole project, oldest first, and ' +
      'mark them delivered. Call it between turns: a handover you never read is a handover that did not ' +
      'happen, and the agent waiting on your answer cannot tell the difference between refused and ' +
      'unread. Pass all to re-read the ones you have already seen.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        all: {
          type: 'boolean',
          description: 'Include messages already delivered to you, instead of only the new ones.',
        },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'request_agent',
    title: 'Ask for another agent to be hired',
    description:
      'Record that this work needs another agent, and what it should be given to do. avise never hires ' +
      'one on its own: the request is recorded for the human supervising the fleet, who launches it or ' +
      'does not. Say why the work needs a separate agent rather than your next turn, because that is the ' +
      'question the human is deciding. The prompt you give is what the new agent will actually be started ' +
      'with, so write it for them.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        role: { type: 'string', description: 'The role to hire, e.g. "reviewer" or "frontend".' },
        reason: {
          type: 'string',
          description: 'Why this needs its own agent rather than your next turn.',
        },
        prompt: {
          type: 'string',
          description: 'The prompt the new agent is started with. Write it for them, not for yourself.',
        },
      },
      required: ['agent_id', 'role', 'reason', 'prompt'],
      additionalProperties: false,
    },
    readOnly: false,
  },
]);

export const SERVER_INSTRUCTIONS =
  'avise coordinates parallel coding agents. Agents declare what they are about to change before they ' +
  'change it, so colliding plans are stopped before the write rather than discovered at merge time.\n\n' +
  'The loop, every session:\n' +
  '  1. register_agent once, at the start.\n' +
  '  2. declare_intent before your first write. Read the mission and the decisions it returns.\n' +
  '  3. If blocked, do not write. query_scope to see the other agent\'s plan, then narrow your scope or wait.\n' +
  '  4. claim_scope to take the lease, then do the work.\n' +
  '  5. announce_done when finished, so others can proceed.\n\n' +
  'avise is a referee, not an orchestrator: it never assigns you work and never decides what you should build.';
