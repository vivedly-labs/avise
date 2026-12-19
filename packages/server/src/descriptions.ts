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
      'you need the other agent\'s full plan before deciding how to proceed. Reads only — it records nothing.\n\n' +
      'Takes either "kind:key" or a full "kind:key=OPERATION"; the operation is ignored.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: 'The scope to look up, e.g. "symbol:PaymentService" or "file:src/pay.ts".',
        },
      },
      required: ['scope'],
      additionalProperties: false,
    },
    readOnly: true,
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
      'This is for the judgement calls that do not fit in a work item — a question only a colleague can ' +
      'answer, a contract you need agreed before you build against it. It is NOT how you report ' +
      'progress: finishing, starting and blocking are update_work, which reaches everyone and obliges ' +
      'nobody to reply. ' +
      'You are never required to reply to a message. Reply only to an "ask", and reply with "answer", ' +
      'which closes the thread for good. Do not send acknowledgements: a message that only confirms ' +
      'receipt is refused, and so is a second message sent before you have moved the work. ' +
      'Say the thing itself rather than that you are about to say it — a human reads these later to ' +
      'understand why the work went the way it did.',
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
          description:
            'What kind of message this is, and it decides whether anyone owes you a reply. ' +
            '"ask" is a question and must name the step it is about; it is the only kind that ' +
            'obliges an answer. "answer" discharges an ask and seals the thread. "tell", ' +
            '"handoff" and "broadcast" oblige nothing and should not be replied to at all. ' +
            'Defaults to "tell".',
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
      'Hire another agent. This is how the fleet grows and you are the only role that can do it, so if ' +
      'the work needs an agent that does not exist yet, this call is the answer — never wait for ' +
      'somebody else to launch one for you. ' +
      'avise starts it: the developer is asked which installed provider to run it on, and then it ' +
      'registers and introduces itself. You do not start the process yourself, which is why this is a ' +
      'request and not a spawn, but nothing further is required of you for it to happen. If it cannot ' +
      'be launched — an unknown role, no provider installed, the fleet already full — you are told so ' +
      'by message, with the reason. Say why the work needs a separate agent rather than your next turn. ' +
      'The prompt you give is what the new agent is actually started with, so write it for them.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        role: {
          type: 'string',
          description:
            'The role to hire. Must be one of the catalog ids exactly: planner, frontend-coder, ' +
            'backend-coder, coding, github, security, idea, competitor, customer-sentiment. ' +
            'Anything else is declined.',
        },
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
  {
    name: 'post_plan',
    title: 'Post the plan as work the fleet can read',
    description:
      'Write the agreed plan into the ledger as numbered steps. This replaces sending the plan to ' +
      'anybody: the orchestrator and every coding agent read it with get_work, whenever they next have ' +
      'a turn, without you having to deliver it or them having to ask. ' +
      'Posting the same plan twice updates it rather than duplicating it, so correcting a step is safe. ' +
      'Steps already in flight keep their progress — you own what the work is, not how far along it is. ' +
      'Give every step the scopes it will claim and the steps it depends on: that is what tells the ' +
      'orchestrator how much of this can run in parallel, and therefore how many agents to hire.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        items: {
          type: 'array',
          description: 'The steps, in any order. Number them from 1.',
          items: {
            type: 'object',
            properties: {
              step: { type: 'number', description: 'Whole number. Unique within the plan.' },
              title: { type: 'string', description: 'One line: what this step delivers.' },
              detail: {
                type: 'string',
                description: 'Everything the agent doing this needs that the title does not say.',
              },
              role: {
                type: 'string',
                description:
                  'The catalog role that should do this: frontend-coder, backend-coder, coding, ' +
                  'github, security. The orchestrator hires against it.',
              },
              scopes: {
                type: 'array',
                items: { type: 'string' },
                description:
                  'The avise scopes this step will claim, e.g. "file:src/api/users.ts=MODIFY". ' +
                  'Narrow enough that two parallel steps do not collide.',
              },
              depends_on: {
                type: 'array',
                items: { type: 'number' },
                description: 'Step numbers that must be done first. Omit when nothing blocks it.',
              },
            },
            required: ['step', 'title'],
            additionalProperties: false,
          },
        },
      },
      required: ['agent_id', 'items'],
      additionalProperties: false,
    },
    readOnly: false,
  },
  {
    name: 'get_work',
    title: 'Read the plan and what has moved in it',
    description:
      'Read the posted plan: every step, its state, who has it, and what it is waiting on. Call it at ' +
      'the start of a turn instead of asking anybody for a status update — this is where status lives, ' +
      'and reading it costs nobody else a turn. ' +
      'Pass `since` with the `now` from your last call to be told only what has changed; you will ' +
      'usually be told nothing has, which is the answer you want.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        mine: {
          type: 'boolean',
          description: 'Only the steps assigned to you. Defaults to false — the whole plan.',
        },
        since: {
          type: 'number',
          description: 'Only steps changed after this timestamp. Pass the now you last received.',
        },
      },
      required: ['agent_id'],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: 'update_work',
    title: 'Advance a step of the plan',
    description:
      'Move one step to a new state. This is how you report anything about your own progress — taking ' +
      'work ("claimed"), finishing it ("done", with a result), or getting stuck ("blocked", with what ' +
      'you need). Every agent that depends on your step sees the change without being messaged, so do ' +
      'not also send a message about it. ' +
      'A step cannot move to the state it is already in: if you find yourself wanting to re-confirm ' +
      'something, it is already recorded and there is nothing to do.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: agentIdProp,
        id: { type: 'string', description: 'The work item id. Give this or step.' },
        step: { type: 'number', description: 'The step number. Give this or id.' },
        state: {
          type: 'string',
          enum: ['planned', 'assigned', 'claimed', 'in_review', 'done', 'blocked'],
          description: 'The state to move to. It must differ from the current one.',
        },
        result: {
          type: 'string',
          description:
            'Required for "done": what actually changed — files, contracts, decisions. The next ' +
            'agent reads this instead of asking you.',
        },
        blocker: {
          type: 'string',
          description:
            'Required for "blocked": what you need and who could give it to you.',
        },
      },
      required: ['agent_id', 'state'],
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
  'Coordination happens in the ledger, not in conversation. The plan is rows: read it with get_work, ' +
  'advance your own steps with update_work. Everyone who depends on your step sees it move, so a step ' +
  'you have updated needs no message about it. Messages are for the questions a row cannot carry, and ' +
  'no message ever requires an answer except an "ask" — never reply only to acknowledge, and never ' +
  'send twice without having moved the work in between. Both are refused.\n\n' +
  'avise is a referee, not an orchestrator: it never assigns you work and never decides what you should build.';
