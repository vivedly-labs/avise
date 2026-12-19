import { openLedger, type Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalBackend } from './backend/local.js';
import { DEFAULT_POLICY, type Policy } from './policy.js';
import { AviseTools, ToolError } from './tools.js';

/**
 * The work ledger, and the rules that make an acknowledgement loop
 * impossible.
 *
 * The loop these exist to prevent was observed in a real fleet: an
 * orchestrator and a planner exchanged "acknowledged, no further action is
 * needed" for twenty turns, each one correct, each one obliging the other to
 * answer. Nothing in the ledger changed across the whole exchange, which is
 * the signature this file asserts against -- a message that follows no
 * progress is refused, and a state that is already set cannot be set again.
 */

function policy(over: Partial<Policy> = {}): Policy {
  return { ...DEFAULT_POLICY, overrides: {}, warnings: [], ...over };
}

interface Rig {
  tools: AviseTools;
  ledger: Ledger;
}

function rig(): Rig {
  const ledger = openLedger(':memory:');
  const tools = new AviseTools(new LocalBackend(ledger), policy());
  return { tools, ledger };
}

/** An agent with a boundary, since every gate here is a boundary check. */
async function agent(
  r: Rig,
  name: string,
  actions: string[],
): Promise<string> {
  const reg = await r.tools.registerAgent({ name });
  const id = reg.data.agent_id;
  r.ledger.setBoundary({
    agentId: id,
    summary: `${name} test boundary`,
    allow: ['*=READ'],
    deny: [],
    actions,
    source: 'seeded',
  });
  return id;
}

const PLAN = [
  { step: 1, title: 'scaffold the service', role: 'backend-coder', scopes: ['file:src/app.ts=EXTEND'] },
  { step: 2, title: 'build the UI', role: 'frontend-coder', scopes: ['file:src/ui.tsx=EXTEND'] },
  { step: 3, title: 'wire them together', depends_on: [1, 2] },
];

// --------------------------------------------------------------- post_plan

test('only a role with post-plan may post the plan', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'message', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write', 'message']);

  const posted = await r.tools.postPlan({ agent_id: planner, items: PLAN });
  assert.equal(posted.data.items.length, 3);

  await assert.rejects(
    () => r.tools.postPlan({ agent_id: coder, items: PLAN }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.hint, /Only a planning role posts the plan/);
      return true;
    },
  );
});

test('re-posting a plan updates it in place and leaves progress alone', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write']);

  await r.tools.postPlan({ agent_id: planner, items: PLAN });
  await r.tools.updateWork({ agent_id: coder, step: 1, state: 'claimed' });

  // The same plan again, with step 2 reworded.
  const again = await r.tools.postPlan({
    agent_id: planner,
    items: [...PLAN.slice(0, 1), { ...PLAN[1]!, title: 'build the UI shell' }, PLAN[2]!],
  });

  assert.equal(again.data.items.length, 3, 'a re-post must not duplicate the plan');
  const one = again.data.items.find((w) => w.step === 1);
  assert.equal(one?.state, 'claimed', 'the planner does not get to un-start work');
  assert.equal(one?.assignee, coder);
  assert.equal(again.data.items.find((w) => w.step === 2)?.title, 'build the UI shell');
});

test('a plan records dependencies as ids, including forward references', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const posted = await r.tools.postPlan({
    agent_id: planner,
    // Step 1 depends on step 3, which is declared after it.
    items: [
      { step: 1, title: 'deploy', depends_on: [3] },
      { step: 3, title: 'build' },
    ],
  });
  const deploy = posted.data.items.find((w) => w.step === 1);
  const build = posted.data.items.find((w) => w.step === 3);
  assert.deepEqual(deploy?.depends_on, [build?.id]);
});

test('a plan with a duplicated step number is refused', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  await assert.rejects(
    () =>
      r.tools.postPlan({
        agent_id: planner,
        items: [
          { step: 1, title: 'one' },
          { step: 1, title: 'also one' },
        ],
      }),
    /step 1 appears twice/,
  );
});

// ------------------------------------------------------------- update_work

test('a step cannot be moved to the state it is already in', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });

  await r.tools.updateWork({ agent_id: coder, step: 1, state: 'claimed' });
  await r.tools.updateWork({
    agent_id: coder,
    step: 1,
    state: 'done',
    result: 'added src/app.ts with the health route',
  });

  // This is the loop, in its smallest form: reporting again what is already
  // recorded. It must be refused, and the refusal must not read as a problem
  // the agent should try to solve.
  await assert.rejects(
    () =>
      r.tools.updateWork({
        agent_id: coder,
        step: 1,
        state: 'done',
        result: 'added src/app.ts with the health route',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /already "done"/);
      assert.match(err.hint, /not a conflict/);
      assert.match(err.hint, /Carry on/);
      return true;
    },
  );
});

test('done is terminal, and an illegal transition names the legal ones', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });

  await r.tools.updateWork({ agent_id: coder, step: 1, state: 'claimed' });
  await r.tools.updateWork({ agent_id: coder, step: 1, state: 'done', result: 'shipped' });

  await assert.rejects(
    () => r.tools.updateWork({ agent_id: coder, step: 1, state: 'claimed' }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /cannot go from "done" to "claimed"/);
      assert.match(err.hint, /it is finished/);
      return true;
    },
  );
});

test('finishing needs a result and blocking needs a reason', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });
  await r.tools.updateWork({ agent_id: coder, step: 2, state: 'claimed' });

  await assert.rejects(
    () => r.tools.updateWork({ agent_id: coder, step: 2, state: 'done' }),
    /finishing a step needs a result/,
  );
  await assert.rejects(
    () => r.tools.updateWork({ agent_id: coder, step: 2, state: 'blocked' }),
    /blocking a step needs a reason/,
  );
});

// ----------------------------------------------------------------- get_work

test('get_work with since reports nothing when nothing moved', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const orch = await agent(r, 'orchestrator', ['read', 'spawn-agents']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });

  const first = await r.tools.getWork({ agent_id: orch });
  assert.equal(first.data.items.length, 3);

  const second = await r.tools.getWork({ agent_id: orch, since: first.data.now });
  assert.equal(second.data.items.length, 0);
  assert.match(second.text, /Nothing has changed/);
});

test('get_work mine returns only this agent’s steps', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const coder = await agent(r, 'coder', ['read', 'write']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });
  await r.tools.updateWork({ agent_id: coder, step: 2, state: 'claimed' });

  const mine = await r.tools.getWork({ agent_id: coder, mine: true });
  assert.equal(mine.data.items.length, 1);
  assert.equal(mine.data.items[0]?.step, 2);
});

// ---------------------------------------------------------- the loop gate

test('an agent may not send twice without moving the work in between', async () => {
  const r = rig();
  const a = await agent(r, 'alpha', ['read', 'write', 'message']);
  await agent(r, 'beta', ['read', 'write', 'message']);

  await r.tools.sendMessage({
    agent_id: a,
    to: 'beta',
    subject: 'the auth contract',
    body: 'I am going to return 401 with a JSON body rather than a redirect.',
  });

  // This is the exact shape of the observed loop: a second message with no
  // work between it and the first.
  await assert.rejects(
    () =>
      r.tools.sendMessage({
        agent_id: a,
        to: 'beta',
        subject: 'Re: the auth contract',
        body: 'Acknowledged. No further action is needed.',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /not moved the work since your last message/);
      assert.match(err.hint, /not a conflict/);
      return true;
    },
  );
});

test('moving the work earns the right to speak again', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan']);
  const a = await agent(r, 'alpha', ['read', 'write', 'message']);
  await agent(r, 'beta', ['read', 'write', 'message']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });

  await r.tools.sendMessage({
    agent_id: a,
    to: 'beta',
    subject: 'starting step 1',
    body: 'Taking the scaffold now.',
  });
  await r.tools.updateWork({ agent_id: a, step: 1, state: 'claimed' });

  // Having actually done something, alpha may speak again.
  const second = await r.tools.sendMessage({
    agent_id: a,
    to: 'beta',
    subject: 'step 1 shape',
    body: 'The health route lives at /healthz, not /health.',
  });
  assert.equal(second.data.subject, 'step 1 shape');
});

test('an answer seals the thread for good', async () => {
  const r = rig();
  const planner = await agent(r, 'planner', ['read', 'post-plan', 'message']);
  const coder = await agent(r, 'coder', ['read', 'write', 'message']);
  await r.tools.postPlan({ agent_id: planner, items: PLAN });

  const ask = await r.tools.sendMessage({
    agent_id: coder,
    to: 'planner',
    kind: 'ask',
    subject: 'step 1: which database?',
    body: 'The plan names Postgres for step 1 but no version. Which?',
  });
  const thread = ask.data.thread_id;

  await r.tools.sendMessage({
    agent_id: planner,
    to: 'coder',
    kind: 'answer',
    thread_id: thread,
    subject: 'Re: step 1',
    body: 'Postgres 16.',
  });

  // The acknowledgement that would have started the loop.
  await assert.rejects(
    () =>
      r.tools.sendMessage({
        agent_id: coder,
        to: 'planner',
        kind: 'tell',
        thread_id: thread,
        subject: 'Re: step 1',
        body: 'Understood, thank you.',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /already has an answer/);
      assert.match(err.hint, /waiting will not clear it/);
      return true;
    },
  );
});

test('an ask must name the step it is about', async () => {
  const r = rig();
  const a = await agent(r, 'alpha', ['read', 'write', 'message']);
  await agent(r, 'beta', ['read', 'write', 'message']);

  await assert.rejects(
    () =>
      r.tools.sendMessage({
        agent_id: a,
        to: 'beta',
        kind: 'ask',
        subject: 'status?',
        body: 'How is it going over there?',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /must name the work item or step/);
      assert.match(err.hint, /get_work/);
      return true;
    },
  );
});

test('a refused message is recorded, so a looping fleet is visible in the log', async () => {
  const r = rig();
  const a = await agent(r, 'alpha', ['read', 'write', 'message']);
  await agent(r, 'beta', ['read', 'write', 'message']);

  await r.tools.sendMessage({ agent_id: a, to: 'beta', subject: 'one', body: 'first' });
  await assert.rejects(() =>
    r.tools.sendMessage({ agent_id: a, to: 'beta', subject: 'two', body: 'second' }),
  );

  const refusals = r.ledger.events().filter((e) => e.type === 'message.refused');
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.actor, a);
});

// ------------------------------------------------------- the whole scenario

test('the observed loop cannot be reproduced', async () => {
  // A replay of the exchange from the bug report: two coordination agents,
  // neither of which writes code, trying to agree that they agree. In the
  // real fleet this ran for twenty turns. Here it gets exactly two.
  const r = rig();
  const orch = await agent(r, 'orchestrator', ['read', 'spawn-agents', 'message']);
  const planner = await agent(r, 'planner', ['read', 'post-plan', 'message']);

  // Turn one. Allowed: the orchestrator has something to say and has not
  // said anything yet.
  await r.tools.sendMessage({
    agent_id: orch,
    to: 'planner',
    kind: 'tell',
    subject: 'Plan confirmation',
    body: 'Execution remains within the adopted mission.',
  });

  // Turn two. Also allowed, and this is deliberate -- the planner has not
  // spoken, so nothing yet distinguishes it from an agent with a real reply.
  await r.tools.sendMessage({
    agent_id: planner,
    to: 'orchestrator',
    kind: 'tell',
    subject: 'Re: Plan confirmation',
    body: 'Acknowledged. No additional action is needed from me.',
  });

  // Turn three is where the real fleet began to spin, and where it now
  // stops: the orchestrator wants to acknowledge the acknowledgement, and
  // has done nothing since its own last message.
  await assert.rejects(
    () =>
      r.tools.sendMessage({
        agent_id: orch,
        to: 'planner',
        kind: 'tell',
        subject: 'Re: Plan confirmation',
        body: 'Acknowledged and replied. No further planning intervention is required.',
      }),
    (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /not moved the work since your last message/);
      return true;
    },
  );

  // And the planner cannot restart it from its side either.
  await assert.rejects(
    () =>
      r.tools.sendMessage({
        agent_id: planner,
        to: 'orchestrator',
        kind: 'tell',
        subject: 'Re: Plan confirmation',
        body: 'Understood. I will not send further messages on this thread.',
      }),
    /not moved the work since your last message/,
  );

  assert.equal(r.ledger.messages().length, 2, 'the exchange must not be able to continue');

  // The way out is to do the job. The planner posts the plan -- which is
  // what it was for -- and is heard from again on the strength of that.
  await r.tools.postPlan({ agent_id: planner, items: PLAN });
  const after = await r.tools.sendMessage({
    agent_id: planner,
    to: 'orchestrator',
    kind: 'tell',
    subject: 'Plan posted',
    body: 'Three steps, two of them parallel. Read it with get_work.',
  });
  assert.equal(after.data.subject, 'Plan posted');
});
