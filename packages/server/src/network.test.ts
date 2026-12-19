/**
 * The supervised network: can two agents talk, and can a human still see it?
 *
 * The properties worth holding onto are not "a message arrives". They are
 * the three that make this different from letting agents call each other:
 * a message is not delivered by the sender, every message is in the audit
 * log whether or not anyone reads the inbox, and an agent cannot send one
 * if its role does not include talking.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { openLedger } from '@avise/ledger';

import { LocalBackend } from './backend/local.js';
import { AviseTools } from './tools.js';

async function fleet(): Promise<{
  tools: AviseTools;
  ledger: ReturnType<typeof openLedger>;
  planner: string;
  coder: string;
}> {
  const ledger = openLedger(':memory:');
  const tools = new AviseTools(new LocalBackend(ledger));
  const planner = (await tools.registerAgent({ name: 'planner' })).data.agent_id;
  const coder = (await tools.registerAgent({ name: 'coder' })).data.agent_id;
  return { tools, ledger, planner, coder };
}

test('a message is queued for the recipient, not pushed at them', async () => {
  const { tools, ledger, planner, coder } = await fleet();
  await tools.sendMessage({
    agent_id: planner,
    to: 'coder',
    subject: 'step 3 is yours',
    body: 'Use the contract in the plan; do not invent one.',
  });

  // Undelivered until somebody with the recipient's process hands it over.
  // That gap is where a human can still read it and stop it.
  const waiting = ledger.undeliveredFor(coder);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]?.subject, 'step 3 is yours');

  const inbox = await tools.readMessages({ agent_id: coder });
  assert.equal(inbox.data.messages.length, 1);
  assert.equal(inbox.data.messages[0]?.from, 'planner');
  assert.match(inbox.text, /do not invent one/);

  // Read once. A message handed over twice reads as a second instruction.
  assert.equal((await tools.readMessages({ agent_id: coder })).data.messages.length, 0);
});

test('a broadcast reaches everyone except the agent that sent it', async () => {
  const { tools, ledger, planner, coder } = await fleet();
  await tools.sendMessage({
    agent_id: planner,
    subject: 'the stack is settled',
    body: 'Postgres, not SQLite.',
  });
  assert.equal(ledger.undeliveredFor(coder).length, 1);
  // Handing an agent its own announcement back is how a fleet talks itself
  // into a loop.
  assert.equal(ledger.undeliveredFor(planner).length, 0);
});

test('the whole body is in the audit log, not a summary of it', async () => {
  const { tools, ledger, planner } = await fleet();
  const body = `Use the contract in the plan.\n${'detail. '.repeat(200)}end`;
  await tools.sendMessage({ agent_id: planner, to: 'coder', subject: 'step 3', body });

  const sent = ledger.events(0).find((e) => e.type === 'message.sent');
  assert.ok(sent, 'nothing was logged');
  // A truncated record of what one agent told another is worthless: the
  // detail *is* the instruction the next agent acted on.
  assert.equal((sent.payload as { body: string }).body, body);
});

test('a message to a name nobody registered is refused, not silently dropped', async () => {
  const { tools, planner } = await fleet();
  await assert.rejects(
    () => tools.sendMessage({ agent_id: planner, to: 'ghost', subject: 'hi', body: 'there' }),
    /no agent called "ghost"/,
  );
});

test('an agent whose role does not talk cannot send', async () => {
  const { tools, planner } = await fleet();
  await tools.declareBoundary({
    agent_id: planner,
    summary: 'reads only, says nothing',
    actions: ['read'],
  });
  await assert.rejects(
    () => tools.sendMessage({ agent_id: planner, to: 'coder', subject: 'hi', body: 'there' }),
    /"message" is not one of the things your role does/,
  );
});

test('a hire is a row with a reason, and the ledger can answer why', async () => {
  const { tools, ledger, planner } = await fleet();
  await tools.declareBoundary({
    agent_id: planner,
    summary: 'plans and hires',
    actions: ['read', 'message', 'spawn-agents'],
  });
  const asked = await tools.requestAgent({
    agent_id: planner,
    role: 'backend-coder',
    reason: 'steps 4 to 9 are all persistence and nothing else touches them',
    prompt: 'Build the orders table and its migrations per step 4.',
  });
  assert.equal(asked.data.status, 'pending');

  const pending = ledger.pendingAgentRequests();
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.role, 'backend-coder');

  ledger.decideAgentRequest(asked.data.request_id, 'launched', 'hired');
  assert.equal(ledger.pendingAgentRequests().length, 0);
  // "Why are there five agents" has an answer that is not a guess.
  assert.ok(ledger.events(0).some((e) => e.type === 'agent.requested'));
  assert.ok(ledger.events(0).some((e) => e.type === 'agent.request.decided'));
});
