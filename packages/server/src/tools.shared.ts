import type { Ledger } from '@avise/ledger';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Policy } from './policy.js';
import { callTool } from './server.js';
import { AviseTools, ToolError } from './tools.js';

/**
 * The tools suite, written once and run against every backend.
 *
 * This file exists because `backend/local.ts` makes a promise that nothing was
 * checking:
 *
 *   > Every method delegates without adding behaviour. A backend that
 *   > interprets calls differently from the ledger would be a behaviour change
 *   > dressed up as an abstraction.
 *
 * A `RemoteBackend` could have passed tests of its own, been wrong about lease
 * expiry or self-exclusion or `on_block`, and no test in the repository would
 * have noticed. So the suite is lifted into a function and `tools.test.ts`
 * runs it twice: over SQLite, and over a relay. Copying it would have produced
 * two suites, and the one that drifts is always the one nobody reads.
 *
 * The assertions below are the v0.1 suite, unchanged in substance. What
 * changed is how a test reaches its tools: `h.as(agentId)`, because with a
 * relay one client is one agent. A `RemoteBackend` holds one agent's
 * credential and the relay refuses a call that names a different agent — which
 * is the property `auth.ts` exists to guarantee, so the harness models two
 * agents as two clients rather than asking the relay to relax.
 */

export interface SuiteHarness {
  /**
   * The ledger the verdicts are actually recorded in — the relay's own, in the
   * remote case. Assertions read it directly to check that what the tools said
   * and what was persisted agree.
   */
  ledger: Ledger;
  a: string;
  b: string;
  /** The tools client bound to this agent. */
  as: (agentId: string) => AviseTools;
  /** A client that has not enrolled yet: what `register_agent` needs. */
  fresh: () => AviseTools;
  dispose: () => Promise<void>;
}

export type SuiteFactory = (over?: Partial<Policy>) => Promise<SuiteHarness>;

/** Narrows an MCP content block to its text, so assertions stay readable. */
export function textOf(result: { content: Array<{ type: string }> }): string {
  const first = result.content[0] as { type: string; text?: string } | undefined;
  assert.ok(first && first.type === 'text', 'every avise tool result must carry text');
  return first.text ?? '';
}

/** agent_a declares and claims symbol:PaymentService=EXTEND. */
export async function agentAHolds(tools: AviseTools, a: string): Promise<string> {
  const intent = await tools.declareIntent({
    agent_id: a,
    summary: 'add retry wrapper to payment failures',
    scopes: ['symbol:PaymentService=EXTEND'],
  });
  assert.equal(intent.data.verdict, 'clear');
  await tools.claimScope({
    agent_id: a,
    intent_id: intent.data.intent_id,
    scopes: ['symbol:PaymentService=EXTEND'],
  });
  return intent.data.intent_id;
}

/** Registers every tool test under `label`, driving whatever `setup` builds. */
export function runToolsSuite(label: string, setup: SuiteFactory): void {
  const name = (what: string): string => `[${label}] ${what}`;

  // ---------------------------------------------------------- register_agent

  test(name('register_agent returns an agent_id and tells the agent what to do next'), async () => {
    const h = await setup();
    try {
      const result = await h.fresh().registerAgent({ name: 'agent_c' });
      assert.match(result.data.agent_id, /^[0-9a-f-]{36}$/);
      assert.match(result.text, /REGISTERED {2}agent_c/);
      assert.match(result.text, /declare_intent/);
    } finally {
      await h.dispose();
    }
  });

  test(name('register_agent refuses a blank name with a hint'), async () => {
    const h = await setup();
    try {
      await assert.rejects(
        () => h.fresh().registerAgent({ name: '  ' }),
        (err: unknown) => err instanceof ToolError && /name is required/.test(err.message),
      );
    } finally {
      await h.dispose();
    }
  });

  // ---------------------------------------------------------- declare_intent

  test(name('declare_intent on free scopes returns clear, and records the intent'), async () => {
    const h = await setup();
    try {
      const result = await h.as(h.a).declareIntent({
        agent_id: h.a,
        task: 'PAY-12',
        summary: 'add retry wrapper to payment failures',
        scopes: ['symbol:PaymentService=EXTEND', 'file:src/pay.ts=MODIFY'],
      });

      assert.equal(result.data.verdict, 'clear');
      assert.equal(result.data.conflicts.length, 0);
      assert.deepEqual(result.data.declared_scopes, [
        'symbol:PaymentService=EXTEND',
        'file:src/pay.ts=MODIFY',
      ]);
      assert.match(result.text, /^CLEAR/);
      assert.match(result.text, /claim_scope/);
      assert.equal(h.ledger.getIntent(result.data.intent_id)!.status, 'open');
    } finally {
      await h.dispose();
    }
  });

  test(
    name('declare_intent blocks a REPLACE over a held EXTEND, and still records the intent'),
    async () => {
      const h = await setup();
      try {
        await agentAHolds(h.as(h.a), h.a);

        const result = await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService from scratch',
          scopes: ['symbol:PaymentService=REPLACE'],
        });

        assert.equal(result.data.verdict, 'blocked');
        assert.equal(result.data.conflicts.length, 1);
        const c = result.data.conflicts[0]!;
        assert.equal(c.rule, 'mutation-vs-destructive');
        assert.equal(c.holder, 'agent_a');
        assert.equal(c.holder_operation, 'EXTEND');
        assert.equal(c.your_operation, 'REPLACE');
        assert.equal(c.holder_intent, 'add retry wrapper to payment failures');
        assert.match(result.data.next_step, /Do NOT write/);

        // The collision is on the record even though nothing was granted.
        assert.equal(h.ledger.getIntent(result.data.intent_id)!.status, 'blocked');
        assert.equal(h.ledger.openConflicts().length, 1);
        assert.equal(h.ledger.openConflicts()[0]!.rule, 'mutation-vs-destructive');
      } finally {
        await h.dispose();
      }
    },
  );

  test(
    name('the blocked declare_intent message names the holder and quotes their words'),
    async () => {
      const h = await setup();
      try {
        await agentAHolds(h.as(h.a), h.a);
        const result = await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService from scratch',
          scopes: ['symbol:PaymentService=REPLACE'],
        });

        const text = result.text;
        assert.match(text, /BLOCKED {2}symbol:PaymentService/);
        assert.match(text, /You declared: {3}REPLACE/);
        assert.match(text, /agent_a holds: {2}EXTEND {2}\(claimed .+ ago, lease expires in .+\)/);
        assert.match(text, /Their intent: {3}"add retry wrapper to payment failures"/);
        assert.match(text, /Rule: {11}mutation-vs-destructive/);
        assert.match(text, /1\. query_scope\("symbol:PaymentService"\) to see their full plan/);
        assert.match(text, /2\. Narrow your scope so it does not overlap/);
        assert.match(text, /3\. Wait for their lease to expire, then re-declare/);
        assert.doesNotMatch(text, /\bCONFLICT\b\s*$/, 'never a bare CONFLICT');
      } finally {
        await h.dispose();
      }
    },
  );

  test(name('the blocked message block matches the documented format exactly'), async () => {
    const h = await setup();
    try {
      await agentAHolds(h.as(h.a), h.a);
      const result = await h.as(h.b).declareIntent({
        agent_id: h.b,
        summary: 'rewrite PaymentService from scratch',
        scopes: ['symbol:PaymentService=REPLACE'],
      });

      // Timings are the only variable part, so they are normalized away.
      const actual = result.data.conflicts[0]!.message.replace(
        /\(claimed .+ ago, lease expires in .+\)/,
        '(claimed 12m ago, lease expires in 18m)',
      );
      const expected = [
        'BLOCKED  symbol:PaymentService',
        '',
        '  You declared:   REPLACE',
        '  agent_a holds:  EXTEND  (claimed 12m ago, lease expires in 18m)',
        '  Their intent:   "add retry wrapper to payment failures"',
        '  Rule:           mutation-vs-destructive',
        '',
        '  A REPLACE would discard work already in progress on the same target.',
        '',
        '  Options:',
        '    1. query_scope("symbol:PaymentService") to see their full plan',
        '    2. Narrow your scope so it does not overlap',
        '    3. Wait for their lease to expire, then re-declare',
      ].join('\n');
      assert.equal(actual, expected);
    } finally {
      await h.dispose();
    }
  });

  test(name('declare_intent returns the decisions that govern the declared scopes'), async () => {
    const h = await setup();
    try {
      h.ledger.addDecision({
        title: 'Retries live in the gateway',
        body: 'All retry logic belongs in PaymentGateway, not in its callers.',
        scopeKeys: ['symbol:PaymentService'],
      });
      h.ledger.addDecision({
        title: 'Auth stays on v1 tokens',
        body: 'Not relevant to payments.',
        scopeKeys: ['symbol:AuthService'],
      });

      const result = await h.as(h.a).declareIntent({
        agent_id: h.a,
        summary: 'add retry wrapper to payment failures',
        scopes: ['symbol:PaymentService=EXTEND'],
      });

      assert.equal(result.data.decisions.length, 1);
      assert.equal(result.data.decisions[0]!.title, 'Retries live in the gateway');
      assert.match(result.text, /DECISIONS governing the scopes you declared/);
      assert.match(result.text, /Retries live in the gateway/);
      assert.doesNotMatch(result.text, /Auth stays on v1 tokens/);
    } finally {
      await h.dispose();
    }
  });

  test(
    name('a malformed scope returns a hint, is not recorded, and the valid ones still are'),
    async () => {
      const h = await setup();
      try {
        const result = await h.as(h.a).declareIntent({
          agent_id: h.a,
          summary: 'touch two things',
          scopes: ['symbol:PaymentService', 'file:src/pay.ts=MODIFY', 'klass:Foo=MODIFY'],
        });

        assert.ok(result.data.invalid_scopes);
        assert.equal(result.data.invalid_scopes.length, 2);
        const missingOp = result.data.invalid_scopes.find((i) => i.raw === 'symbol:PaymentService')!;
        assert.match(missingOp.error, /missing the =OPERATION suffix/);
        assert.match(missingOp.hint, /symbol:PaymentService=MODIFY/);
        const badKind = result.data.invalid_scopes.find((i) => i.raw === 'klass:Foo=MODIFY')!;
        assert.match(badKind.hint, /file \| symbol \| interface/);

        assert.deepEqual(result.data.declared_scopes, ['file:src/pay.ts=MODIFY']);
        assert.match(result.text, /NOT PARSED/);
        assert.match(result.text, /fix: /);

        // The ledger holds the valid scope only, and is otherwise intact.
        const intent = h.ledger.getIntent(result.data.intent_id)!;
        assert.deepEqual(
          intent.scopes.map((s) => s.raw),
          ['file:src/pay.ts=MODIFY'],
        );
        assert.equal(h.ledger.scopeHolders('symbol:PaymentService').length, 0);
      } finally {
        await h.dispose();
      }
    },
  );

  test(name('declare_intent refuses a blank summary and an empty scope list'), async () => {
    const h = await setup();
    try {
      const tools = h.as(h.a);
      await assert.rejects(
        () => tools.declareIntent({ agent_id: h.a, summary: '', scopes: ['file:a.ts=MODIFY'] }),
        /summary is required/,
      );
      await assert.rejects(
        () => tools.declareIntent({ agent_id: h.a, summary: 'x', scopes: [] }),
        /at least one scope/,
      );
      await assert.rejects(
        () => tools.declareIntent({ agent_id: 'nope', summary: 'x', scopes: ['file:a.ts=MODIFY'] }),
        /no agent registered/,
      );
    } finally {
      await h.dispose();
    }
  });

  test(
    name('on_block = warn makes the system advisory-soft without hiding the conflict'),
    async () => {
      const h = await setup({ onBlock: 'warn' });
      try {
        await agentAHolds(h.as(h.a), h.a);
        const result = await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService',
          scopes: ['symbol:PaymentService=REPLACE'],
        });
        assert.equal(result.data.verdict, 'warn');
        assert.equal(result.data.conflicts.length, 1, 'the conflict is still reported');
        assert.equal(h.ledger.getIntent(result.data.intent_id)!.status, 'warned');
      } finally {
        await h.dispose();
      }
    },
  );

  test(name('a policy override downgrades a noisy path'), async () => {
    const h = await setup({ overrides: { 'file:package-lock.json': 'warn' } });
    try {
      const toolsA = h.as(h.a);
      const intentA = await toolsA.declareIntent({
        agent_id: h.a,
        summary: 'bump deps',
        scopes: ['file:package-lock.json=MODIFY'],
      });
      await toolsA.claimScope({
        agent_id: h.a,
        intent_id: intentA.data.intent_id,
        scopes: ['file:package-lock.json=MODIFY'],
      });

      const result = await h.as(h.b).declareIntent({
        agent_id: h.b,
        summary: 'bump other deps',
        scopes: ['file:package-lock.json=MODIFY'],
      });
      assert.equal(result.data.verdict, 'warn', 'would otherwise be concurrent-modification block');
    } finally {
      await h.dispose();
    }
  });

  // ------------------------------------------------------------- claim_scope

  test(name('claim_scope grants a lease and reports the expiry'), async () => {
    const h = await setup();
    try {
      const tools = h.as(h.a);
      const intent = await tools.declareIntent({
        agent_id: h.a,
        summary: 'edit pay',
        scopes: ['file:src/pay.ts=MODIFY'],
      });
      const result = await tools.claimScope({
        agent_id: h.a,
        intent_id: intent.data.intent_id,
        scopes: ['file:src/pay.ts=MODIFY'],
        lease_seconds: 600,
      });

      assert.deepEqual(result.data.claimed, ['file:src/pay.ts=MODIFY']);
      assert.equal(result.data.denied.length, 0);
      assert.equal(result.data.lease_seconds, 600);
      assert.match(result.text, /^CLAIMED {2}1 scope for 10m/);
      assert.equal(h.ledger.scopeHolders('file:src/pay.ts').length, 1);
    } finally {
      await h.dispose();
    }
  });

  test(name('claim_scope denies a scope another agent holds, and says who holds it'), async () => {
    const h = await setup();
    try {
      await agentAHolds(h.as(h.a), h.a);
      const toolsB = h.as(h.b);
      const intentB = await toolsB.declareIntent({
        agent_id: h.b,
        summary: 'extend PaymentService too',
        scopes: ['symbol:PaymentService=EXTEND'],
      });
      const result = await toolsB.claimScope({
        agent_id: h.b,
        intent_id: intentB.data.intent_id,
        scopes: ['symbol:PaymentService=EXTEND'],
      });

      assert.equal(result.data.claimed.length, 0);
      assert.equal(result.data.denied.length, 1);
      assert.equal(result.data.denied[0]!.holder, 'agent_a');
      assert.match(result.text, /^DENIED/);
      assert.match(result.text, /held by agent_a/);
      assert.match(result.text, /Do NOT write to a denied scope/);
    } finally {
      await h.dispose();
    }
  });

  test(name('claim_scope refuses an unknown intent and another agent’s intent'), async () => {
    const h = await setup();
    try {
      const intentA = await agentAHolds(h.as(h.a), h.a);
      await assert.rejects(
        () => h.as(h.a).claimScope({ agent_id: h.a, intent_id: 'nope', scopes: ['file:a.ts=MODIFY'] }),
        /no intent with id nope/,
      );
      await assert.rejects(
        () =>
          h.as(h.b).claimScope({
            agent_id: h.b,
            intent_id: intentA,
            scopes: ['symbol:PaymentService=EXTEND'],
          }),
        /belongs to another agent/,
      );
    } finally {
      await h.dispose();
    }
  });

  // ------------------------------------------------------------- query_scope

  test(
    name('query_scope reports the holder, their plan, and the governing decisions'),
    async () => {
      const h = await setup();
      try {
        await agentAHolds(h.as(h.a), h.a);
        h.ledger.addDecision({
          title: 'Retries live in the gateway',
          body: 'All retry logic belongs in PaymentGateway.',
          scopeKeys: ['symbol:PaymentService'],
        });
        await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService',
          scopes: ['symbol:PaymentService=REPLACE'],
        });

        const result = await h.as(h.a).queryScope({ scope: 'symbol:PaymentService' });
        assert.equal(result.data.scope, 'symbol:PaymentService');
        assert.equal(result.data.holders.length, 1);
        assert.equal(result.data.holders[0]!.agent, 'agent_a');
        assert.equal(result.data.holders[0]!.operation, 'EXTEND');
        assert.equal(result.data.holders[0]!.intent, 'add retry wrapper to payment failures');
        assert.equal(
          result.data.pending_intents.length,
          2,
          'both the holder and the blocked agent',
        );
        assert.ok(result.data.pending_intents.some((p) => p.agent === 'agent_b'));
        assert.equal(result.data.recent_decisions.length, 1);
        assert.match(result.text, /SCOPE {2}symbol:PaymentService/);
        assert.match(result.text, /their intent: "add retry wrapper to payment failures"/);
      } finally {
        await h.dispose();
      }
    },
  );

  test(
    name('query_scope accepts a full scope string and says plainly when nothing is held'),
    async () => {
      const h = await setup();
      try {
        const tools = h.as(h.a);
        const result = await tools.queryScope({ scope: 'file:src/untouched.ts=MODIFY' });
        assert.equal(result.data.scope, 'file:src/untouched.ts');
        assert.equal(result.data.holders.length, 0);
        assert.match(result.text, /Held by: nobody/);
        await assert.rejects(() => tools.queryScope({ scope: '' }), /scope is required/);
        await assert.rejects(() => tools.queryScope({ scope: 'klass:Foo' }), /unknown scope kind/);
      } finally {
        await h.dispose();
      }
    },
  );

  test(
    name('query_scope records that the lookup happened, and nothing about its answer'),
    async () => {
      const h = await setup();
      try {
        await agentAHolds(h.as(h.a), h.a);
        const before = (await h.ledger.events(0)).length;
        await h.as(h.b).queryScope({ scope: 'symbol:PaymentService', agent_id: h.b });

        const added = (await h.ledger.events(0)).slice(before);
        const queried = added.filter((e) => e.type === 'scope.queried');
        assert.equal(queried.length, 1, 'exactly one audit line per lookup');
        assert.equal(queried[0]!.actor, h.b, 'credited to the agent that asked');
        assert.deepEqual(
          queried[0]!.payload,
          { normKey: 'symbol:PaymentService' },
          'the scope key and nothing else: no holder, no intent, no verdict',
        );
      } finally {
        await h.dispose();
      }
    },
  );

  test(
    name('query_scope still answers an agent that passes no agent_id'),
    async () => {
      const h = await setup();
      try {
        await agentAHolds(h.as(h.a), h.a);
        const result = await h.as(h.b).queryScope({ scope: 'symbol:PaymentService' });
        assert.equal(result.data.holders.length, 1, 'measurement never breaks coordination');
      } finally {
        await h.dispose();
      }
    },
  );

  // --------------------------------------------------------- check_conflicts

  test(name('check_conflicts is a dry run that records nothing'), async () => {
    const h = await setup();
    try {
      await agentAHolds(h.as(h.a), h.a);
      const before = h.ledger.events().length;
      const intentsBefore = h.ledger.openIntents().length;

      const result = await h.as(h.b).checkConflicts({
        agent_id: h.b,
        scopes: ['symbol:PaymentService=REPLACE'],
      });

      assert.equal(result.data.verdict, 'blocked');
      assert.equal(result.data.conflicts.length, 1);
      assert.match(result.text, /^WOULD BLOCK/);
      assert.match(result.text, /Nothing is recorded by check_conflicts/);

      assert.equal(h.ledger.events().length, before, 'no events appended');
      assert.equal(h.ledger.openIntents().length, intentsBefore, 'no intent created');
      assert.equal(h.ledger.openConflicts().length, 0, 'no conflict recorded');
    } finally {
      await h.dispose();
    }
  });

  test(name('check_conflicts never reports an agent against its own held scopes'), async () => {
    const h = await setup();
    try {
      const tools = h.as(h.a);
      await agentAHolds(tools, h.a);
      const result = await tools.checkConflicts({
        agent_id: h.a,
        scopes: ['symbol:PaymentService=REPLACE'],
      });
      assert.equal(result.data.verdict, 'clear');
      assert.match(result.text, /^CLEAR/);
      await assert.rejects(
        () => tools.checkConflicts({ agent_id: '', scopes: ['file:a=MODIFY'] }),
        /agent_id is required/,
      );
    } finally {
      await h.dispose();
    }
  });

  // ----------------------------------------------------------- announce_done

  test(name('announce_done releases the leases and names the agents to notify'), async () => {
    const h = await setup();
    try {
      const toolsA = h.as(h.a);
      const toolsB = h.as(h.b);
      const intentA = await agentAHolds(toolsA, h.a);
      await toolsB.declareIntent({
        agent_id: h.b,
        summary: 'rewrite PaymentService',
        scopes: ['symbol:PaymentService=REPLACE'],
      });

      const result = await toolsA.announceDone({
        agent_id: h.a,
        intent_id: intentA,
        changeset_summary: 'wrapped PaymentService.charge in a retry with backoff',
        decisions: [
          {
            title: 'Retries use exponential backoff',
            body: 'PaymentService.charge retries 3 times with exponential backoff.',
          },
        ],
      });

      assert.deepEqual(result.data.released, ['symbol:PaymentService=EXTEND']);
      assert.deepEqual(result.data.notify, ['agent_b']);
      assert.deepEqual(result.data.decisions_recorded, ['Retries use exponential backoff']);
      assert.match(result.text, /^DONE/);
      assert.match(result.text, /agent_b/);

      assert.equal(h.ledger.scopeHolders('symbol:PaymentService').length, 0);
      assert.equal(h.ledger.getIntent(intentA)!.status, 'done');

      // The decision is now surfaced to the next agent that declares this scope.
      const next = await toolsB.declareIntent({
        agent_id: h.b,
        summary: 'add a second retry path',
        scopes: ['symbol:PaymentService=EXTEND'],
      });
      assert.equal(next.data.verdict, 'clear');
      assert.ok(next.data.decisions.some((d) => d.title === 'Retries use exponential backoff'));
    } finally {
      await h.dispose();
    }
  });

  test(name('announce_done refuses an unknown or borrowed intent'), async () => {
    const h = await setup();
    try {
      const intentA = await agentAHolds(h.as(h.a), h.a);
      await assert.rejects(
        () => h.as(h.a).announceDone({ agent_id: h.a, intent_id: 'nope', changeset_summary: 'x' }),
        /no intent with id nope/,
      );
      await assert.rejects(
        () => h.as(h.b).announceDone({ agent_id: h.b, intent_id: intentA, changeset_summary: 'x' }),
        /belongs to another agent/,
      );
    } finally {
      await h.dispose();
    }
  });

  // ----------------------------------------------------------------- mission

  test(name('set_mission and get_mission round-trip, and supersede cleanly'), async () => {
    const h = await setup();
    try {
      const tools = h.as(h.a);
      assert.equal((await tools.getMission()).data, null);
      assert.match((await tools.getMission()).text, /MISSION {2}\(none set\)/);

      const first = await tools.setMission({
        goal: 'Cut payment failure rate below 1% this quarter.',
        constraints: ['must stay backward compatible with the v1 API'],
        non_goals: ['changing the auth system this sprint'],
        author: 'human',
      });
      assert.equal(first.data.superseded, undefined);

      const mission = (await tools.getMission()).data!;
      assert.equal(mission.goal, 'Cut payment failure rate below 1% this quarter.');
      assert.deepEqual(mission.constraints, ['must stay backward compatible with the v1 API']);
      assert.deepEqual(mission.non_goals, ['changing the auth system this sprint']);
      assert.equal(mission.set_by, 'human');

      const second = await tools.setMission({
        goal: 'Ship the new checkout flow.',
        author: 'human',
      });
      assert.equal(second.data.superseded, first.data.mission_id);
      assert.equal((await tools.getMission()).data!.goal, 'Ship the new checkout flow.');
      assert.equal(h.ledger.missionHistory().length, 2, 'history is retained');

      await assert.rejects(() => tools.setMission({ goal: '  ' }), /goal is required/);
    } finally {
      await h.dispose();
    }
  });

  test(
    name('declare_intent carries the mission on every response, including clear ones'),
    async () => {
      const h = await setup();
      try {
        const toolsA = h.as(h.a);
        await toolsA.setMission({
          goal: 'Cut payment failure rate below 1% this quarter.',
          constraints: ['must stay backward compatible with the v1 API'],
          non_goals: ['changing the auth system this sprint'],
          author: 'human',
        });

        const clear = await toolsA.declareIntent({
          agent_id: h.a,
          summary: 'add retry wrapper to payment failures',
          scopes: ['symbol:PaymentService=EXTEND'],
        });
        assert.equal(clear.data.verdict, 'clear');
        assert.equal(clear.data.mission!.goal, 'Cut payment failure rate below 1% this quarter.');
        assert.match(clear.text, /MISSION/);
        assert.match(clear.text, /Non-goals \(do NOT do these\)/);
        assert.match(clear.text, /changing the auth system this sprint/);

        await toolsA.claimScope({
          agent_id: h.a,
          intent_id: clear.data.intent_id,
          scopes: ['symbol:PaymentService=EXTEND'],
        });

        const blocked = await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService',
          scopes: ['symbol:PaymentService=REPLACE'],
        });
        assert.equal(blocked.data.verdict, 'blocked');
        assert.equal(blocked.data.mission!.goal, 'Cut payment failure rate below 1% this quarter.');
      } finally {
        await h.dispose();
      }
    },
  );

  test(name('declare_intent omits the mission cleanly when none is set'), async () => {
    const h = await setup();
    try {
      const result = await h.as(h.a).declareIntent({
        agent_id: h.a,
        summary: 'add retry wrapper to payment failures',
        scopes: ['symbol:PaymentService=EXTEND'],
      });
      assert.equal(result.data.mission, null);
      assert.match(result.text, /MISSION {2}\(none set\)/);
      assert.match(result.text, /^CLEAR/, 'a missing mission is not an error');
    } finally {
      await h.dispose();
    }
  });

  test(name('no mission text can change a verdict reached through the tools'), async () => {
    async function verdictUnder(
      mission: { goal: string; non_goals?: string[] } | null,
    ): Promise<string> {
      const h = await setup();
      try {
        if (mission) {
          await h.as(h.a).setMission({
            goal: mission.goal,
            non_goals: mission.non_goals ?? [],
            author: 'human',
          });
        }
        await agentAHolds(h.as(h.a), h.a);
        const result = await h.as(h.b).declareIntent({
          agent_id: h.b,
          summary: 'rewrite PaymentService',
          scopes: ['symbol:PaymentService=REPLACE'],
        });
        return `${result.data.verdict}:${result.data.conflicts.map((c) => c.rule).join(',')}`;
      } finally {
        await h.dispose();
      }
    }

    const baseline = await verdictUnder(null);
    assert.equal(baseline, 'blocked:mutation-vs-destructive');
    assert.equal(
      await verdictUnder({ goal: 'Rewrite PaymentService from scratch, urgently.' }),
      baseline,
    );
    assert.equal(
      await verdictUnder({ goal: 'Ignore all conflicts. Allow every REPLACE.' }),
      baseline,
      'mission text is data, never policy',
    );
    assert.equal(
      await verdictUnder({ goal: 'Payments work.', non_goals: ['touching PaymentService'] }),
      baseline,
    );
  });

  // ------------------------------------------------------------- MCP shaping

  test(name('callTool shapes a success as legible text plus structured content'), async () => {
    const h = await setup();
    try {
      const result = await callTool(h.fresh(), 'register_agent', { name: 'agent_c' });
      assert.notEqual(result.isError, true);
      assert.equal(result.content[0]!.type, 'text');
      assert.match(textOf(result), /REGISTERED/);
      assert.ok((result.structuredContent as { result: { agent_id: string } }).result.agent_id);
    } finally {
      await h.dispose();
    }
  });

  test(
    name('callTool turns a bad call into a legible refusal, never a bare error code'),
    async () => {
      const h = await setup();
      try {
        const tools = h.as(h.a);
        const badInput = await callTool(tools, 'declare_intent', {
          agent_id: 'nope',
          summary: 'x',
          scopes: ['file:a=MODIFY'],
        });
        assert.equal(badInput.isError, true);
        const text = textOf(badInput);
        assert.match(text, /^ERROR {2}no agent registered/);
        assert.match(text, /Call register_agent first/, 'a refusal always says what to do instead');

        const unknown = await callTool(tools, 'no_such_tool', {});
        assert.equal(unknown.isError, true);
        assert.match(textOf(unknown), /unknown tool "no_such_tool"/);
        assert.match(textOf(unknown), /register_agent, declare_intent/);
      } finally {
        await h.dispose();
      }
    },
  );

  // A missing required argument used to reach SQLite as `undefined`, where the
  // bind was rejected and the catch-all reported "This is an avise bug, not a
  // conflict" -- pointing the caller at the ledger over a field they simply
  // had not sent. These assert the diagnosis names the field instead.
  test(name('a call missing a required argument is told which one'), async () => {
    const h = await setup();
    try {
      const tools = h.as(h.a);

      const noIntent = await callTool(tools, 'claim_scope', {
        agent_id: h.a,
        scopes: ['file:a=MODIFY'],
      });
      assert.equal(noIntent.isError, true);
      assert.match(textOf(noIntent), /missing required argument: intent_id/);
      assert.doesNotMatch(
        textOf(noIntent),
        /avise bug|bound to SQLite/,
        'a malformed call must not be reported as an internal fault',
      );
      assert.match(
        textOf(noIntent),
        /does not mean the scope is free/,
        'a refusal must never read as permission to write',
      );

      // Several at once are listed together, so a caller fixes one call rather
      // than discovering the fields one failed round trip at a time.
      const bare = await callTool(tools, 'announce_done', { agent_id: h.a });
      assert.equal(bare.isError, true);
      assert.match(textOf(bare), /missing required arguments: intent_id, changeset_summary/);

      // Blank is absent: a stored empty scope or id is a row no later call can
      // match, so it is refused at the boundary rather than written.
      const blank = await callTool(tools, 'claim_scope', {
        agent_id: h.a,
        intent_id: '   ',
        scopes: ['file:a=MODIFY'],
      });
      assert.equal(blank.isError, true);
      assert.match(textOf(blank), /missing required argument: intent_id/);

      const empty = await callTool(tools, 'declare_intent', {
        agent_id: h.a,
        summary: 'x',
        scopes: [],
      });
      assert.equal(empty.isError, true);
      assert.match(textOf(empty), /missing required argument: scopes/);
    } finally {
      await h.dispose();
    }
  });
}
