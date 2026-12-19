import assert from 'node:assert/strict';
import test from 'node:test';

import { parseScope } from '@avise/core';
import { openLedger } from '@avise/ledger';
import type { AgentBoundary } from '@avise/ledger';

import { checkAction, checkScope, isNarrowing, patternCovers } from './boundary.js';
import { LocalBackend } from './backend/local.js';
import { AviseTools } from './tools.js';

const boundary = (over: Partial<AgentBoundary> = {}): AgentBoundary => ({
  agentId: 'a',
  role: 'test',
  summary: 'a test role',
  allow: [],
  deny: [],
  actions: ['read'],
  source: 'seeded',
  createdAt: 0,
  updatedAt: 0,
  ...over,
});

test('a single star stays inside one path segment and a double star does not', () => {
  // Backwards would be quietly dangerous: a boundary written as
  // `file:packages/cli/*` that matched `packages/cli/src/bin.ts` is wider
  // than the person who wrote it believes, and a boundary that is wider
  // than it reads is worse than no boundary, because it is trusted.
  const nested = parseScope('file:packages/cli/src/bin.ts=MODIFY');
  const flat = parseScope('file:packages/readme.md=MODIFY');
  assert.equal(patternCovers('file:packages/*', nested), false);
  assert.equal(patternCovers('file:packages/*', flat), true);
  assert.equal(patternCovers('file:packages/**', nested), true);
});

test('a double star matches zero directories as well as many', () => {
  assert.equal(patternCovers('file:src/**/x.ts', parseScope('file:src/x.ts=MODIFY')), true);
  assert.equal(patternCovers('file:src/**/x.ts', parseScope('file:src/a/b/x.ts=MODIFY')), true);
});

test('a kind on its own covers every key of that kind, and nothing else', () => {
  assert.equal(patternCovers('config:*', parseScope('config:eslint=MODIFY')), true);
  assert.equal(patternCovers('config:*', parseScope('file:eslint=MODIFY')), false);
  assert.equal(patternCovers('*=READ', parseScope('schema:orders=READ')), true);
  assert.equal(patternCovers('*=READ', parseScope('schema:orders=MODIFY')), false);
});

test('no boundary means no opinion, so existing agents are not suddenly refused', () => {
  assert.equal(checkScope(null, parseScope('file:anything=DELETE')).allowed, true);
});

test('an empty allow list means anything not denied, not nothing', () => {
  // An empty list is what a boundary looks like before anyone has narrowed
  // it. Reading it as a total lockout would refuse every agent at the
  // moment the feature shipped.
  const b = boundary({ actions: ['read', 'write'] });
  assert.equal(checkScope(b, parseScope('file:src/a.ts=MODIFY')).allowed, true);
});

test('a read-only role is refused a write and told to hand it over', () => {
  const b = boundary({ actions: ['read', 'message'] });
  const verdict = checkScope(b, parseScope('file:src/a.ts=MODIFY'));
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /does not write/);
  // The same scope as a read is fine, and the refusal says so, because
  // "you may look but not touch" is the useful next move.
  assert.equal(checkScope(b, parseScope('file:src/a.ts=READ')).allowed, true);
  assert.match(verdict.reason, /READ/);
});

test('deny beats allow', () => {
  const b = boundary({
    allow: ['file:**'],
    deny: ['file:.github/**'],
    actions: ['read', 'write'],
  });
  assert.equal(checkScope(b, parseScope('file:src/a.ts=MODIFY')).allowed, true);
  const refused = checkScope(b, parseScope('file:.github/workflows/release.yml=MODIFY'));
  assert.equal(refused.allowed, false);
  assert.equal(refused.rule, 'file:.github/**');
});

test('a refusal says it is not a conflict, because the right response is opposite', () => {
  // An agent that reads an out-of-bounds refusal as a held lease waits for
  // a holder that does not exist, forever.
  const b = boundary({ allow: ['file:src/ui/**'], actions: ['read', 'write'] });
  const verdict = checkScope(b, parseScope('file:src/server/db.ts=MODIFY'));
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /not a conflict/);
  assert.match(verdict.reason, /waiting will not clear it/);
});

test('an action the role does not have is refused by name', () => {
  const b = boundary({ actions: ['read', 'message'] });
  assert.equal(checkAction(b, 'message').allowed, true);
  const refused = checkAction(b, 'spawn-agents');
  assert.equal(refused.allowed, false);
  assert.match(refused.reason, /spawn-agents/);
});

test('an agent may narrow its own boundary and may never widen it', () => {
  const current = boundary({ allow: ['file:src/**'], deny: ['config:*'], actions: ['read', 'write'] });
  assert.deepEqual(isNarrowing(current, { allow: ['file:src/**'], deny: ['config:*', 'dep:*'], actions: ['read'] }), {
    ok: true,
  });
  assert.equal(isNarrowing(current, { allow: ['file:src/**'], deny: [], actions: ['read', 'write'] }).ok, false);
  assert.equal(
    isNarrowing(current, { allow: ['file:src/**'], deny: ['config:*'], actions: ['read', 'write', 'git-push'] }).ok,
    false,
  );
  assert.equal(
    isNarrowing(current, { allow: ['file:src/**', 'file:docs/**'], deny: ['config:*'], actions: ['read'] }).ok,
    false,
  );
});

// --------------------------------------------------------------- end to end

async function suite(): Promise<{ tools: AviseTools; agentId: string }> {
  const tools = new AviseTools(new LocalBackend(openLedger(':memory:')));
  const registered = await tools.registerAgent({ name: 'reviewer' });
  return { tools, agentId: registered.data.agent_id };
}

test('the referee refuses an out-of-bounds claim even after a clear declare', async () => {
  // The regression this guards is the real one: a review agent, told in
  // plain English to propose rather than act, reasons its way to acting.
  {
    const { tools, agentId } = await suite();
    await tools.declareBoundary({
      agent_id: agentId,
      summary: 'reviews and reports',
      allow: ['*=READ'],
      deny: ['*=MODIFY'],
      actions: ['read', 'message'],
    });

    const intent = await tools.declareIntent({
      agent_id: agentId,
      summary: 'fix the bug I found',
      scopes: ['file:src/pay.ts=MODIFY', 'file:src/pay.ts=READ'],
    });
    // Nobody else holds it, so the referee's conflict verdict is clear --
    // and the boundary still refuses the write half.
    assert.equal(intent.data.verdict, 'clear');
    assert.match(intent.text, /OUTSIDE YOUR ROLE/);

    const claim = await tools.claimScope({
      agent_id: agentId,
      intent_id: intent.data.intent_id,
      scopes: ['file:src/pay.ts=MODIFY', 'file:src/pay.ts=READ'],
    });
    assert.deepEqual(claim.data.claimed, ['file:src/pay.ts=READ']);
    assert.equal(claim.data.out_of_bounds?.length, 1);
    assert.match(claim.text, /OUT OF BOUNDS/);
  }
});

test('an agent cannot widen the boundary it was given', async () => {
  const { tools, agentId } = await suite();
  await tools.declareBoundary({
    agent_id: agentId,
    summary: 'reviews and reports',
    allow: ['*=READ'],
    deny: ['*=MODIFY'],
    actions: ['read'],
    source: 'seeded',
  });
  await assert.rejects(
    () =>
      tools.declareBoundary({
        agent_id: agentId,
        summary: 'reviews, reports, and ships',
        allow: ['*=READ'],
        deny: ['*=MODIFY'],
        actions: ['read', 'write', 'open-pr'],
      }),
    /wider than the one you already have/,
  );
});

test('only an agent with spawn-agents may ask for a colleague', async () => {
  const { tools, agentId } = await suite();
  await tools.declareBoundary({
    agent_id: agentId,
    summary: 'reviews and reports',
    actions: ['read', 'message'],
  });
  await assert.rejects(
    () =>
      tools.requestAgent({
        agent_id: agentId,
        role: 'coding',
        reason: 'I found three bugs',
        prompt: 'fix them',
      }),
    /spawn-agents/,
  );
});
