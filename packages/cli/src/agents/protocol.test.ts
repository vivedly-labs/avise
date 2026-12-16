/**
 * The adapters.
 *
 * These parse somebody else's protocol, which means two failure modes worth
 * testing for specifically: breaking on a shape the upstream project added
 * last week, and silently mis-reading one it changed. The first is handled by
 * dropping what is not recognised, and that choice only stays true if a test
 * says so.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  claudeAdapter,
  codexAdapter,
  isAviseTool,
  plainAdapter,
  proseLines,
  shortToolName,
  toolDetail,
  type AgentEvent,
} from './protocol.js';

const kinds = (events: readonly AgentEvent[]): string[] => events.map((e) => e.kind);

test('the init event becomes ready, with the model and the tool count', () => {
  const [e] = claudeAdapter(
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'abc',
      model: 'claude-opus-5',
      tools: ['Read', 'Edit', 'Bash'],
    }),
  );
  assert.equal(e?.kind, 'ready');
  assert.equal(e?.kind === 'ready' ? e.model : null, 'claude-opus-5');
  assert.equal(e?.kind === 'ready' ? e.tools : 0, 3);
  assert.equal(e?.kind === 'ready' ? e.sessionId : null, 'abc');
});

test('a system subtype nobody has heard of produces nothing at all', () => {
  // Forward compatibility, stated as a test. Claude Code opens with a
  // `commands_changed` event several kilobytes long; rendering the
  // unrecognised as raw JSON would make every upstream release a screenful of
  // noise in the one pane somebody is trusting.
  assert.deepEqual(
    claudeAdapter(JSON.stringify({ type: 'system', subtype: 'commands_changed', commands: [1, 2] })),
    [],
  );
  assert.deepEqual(claudeAdapter(JSON.stringify({ type: 'something_new', data: 1 })), []);
});

test('assistant text, thinking and tool calls each get their own event', () => {
  const events = claudeAdapter(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'weighing it up' },
          { type: 'text', text: 'Here is the plan' },
          { type: 'tool_use', name: 'Edit', input: { file_path: 'src/a.ts' } },
        ],
      },
    }),
  );
  assert.deepEqual(kinds(events), ['thinking', 'text', 'tool']);
  const tool = events[2];
  assert.equal(tool?.kind === 'tool' ? tool.name : '', 'Edit');
  assert.equal(tool?.kind === 'tool' ? tool.detail : '', 'src/a.ts');
  assert.equal(tool?.kind === 'tool' ? tool.avise : true, false);
});

test('only failed tool results are surfaced', () => {
  // A successful result is the file the agent just read. Echoing it buries
  // the agent's own words under its inputs.
  const ok = claudeAdapter(
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', content: 'file contents here' }] },
    }),
  );
  assert.deepEqual(ok, []);

  const bad = claudeAdapter(
    JSON.stringify({
      type: 'user',
      message: {
        content: [{ type: 'tool_result', is_error: true, content: 'BLOCKED by agent_b' }],
      },
    }),
  );
  assert.deepEqual(kinds(bad), ['tool-result']);
  assert.match(bad[0]?.kind === 'tool-result' ? bad[0].detail : '', /BLOCKED/);
});

test('a tool result whose content is a block array still yields its text', () => {
  const out = claudeAdapter(
    JSON.stringify({
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: true, content: [{ type: 'text', text: 'nope' }] },
        ],
      },
    }),
  );
  assert.equal(out[0]?.kind === 'tool-result' ? out[0].detail : '', 'nope');
});

test("avise's own tools are recognised through the mcp prefix", () => {
  const out = claudeAdapter(
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            name: 'mcp__avise__declare_intent',
            input: { summary: 'retry', scopes: ['file:a.ts=MODIFY', 'symbol:X=EXTEND'] },
          },
        ],
      },
    }),
  );
  const e = out[0];
  assert.equal(e?.kind === 'tool' ? e.name : '', 'declare_intent');
  assert.equal(e?.kind === 'tool' ? e.avise : false, true);
  assert.equal(e?.kind === 'tool' ? e.detail : '', 'file:a.ts=MODIFY  symbol:X=EXTEND');
});

test('the result event carries the turn boundary, the cost and the verdict', () => {
  const [ok] = claudeAdapter(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'all done',
      total_cost_usd: 0.0123,
      num_turns: 4,
      duration_ms: 9000,
    }),
  );
  assert.equal(ok?.kind, 'turn-end');
  assert.equal(ok?.kind === 'turn-end' ? ok.ok : false, true);
  assert.equal(ok?.kind === 'turn-end' ? ok.costUsd : null, 0.0123);

  const [bad] = claudeAdapter(
    JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Invalid API key' }),
  );
  assert.equal(bad?.kind === 'turn-end' ? bad.ok : true, false);
  assert.match(bad?.kind === 'turn-end' ? bad.summary : '', /Invalid API key/);
});

test('non-JSON output is shown, and half a JSON object is reported as truncated', () => {
  // A node warning or an npm notice is why somebody's agent is slow, so it is
  // worth seeing; a line that starts with { and does not parse means the
  // stream was cut, and saying so beats showing the fragment.
  assert.deepEqual(kinds(claudeAdapter('(node:1) ExperimentalWarning: x')), ['raw']);
  assert.deepEqual(kinds(claudeAdapter('{"type":"assis')), ['notice']);
  assert.deepEqual(claudeAdapter('   '), []);
});

test("a multi-line message keeps the agent's own line breaks", () => {
  // It used to be flattened to one row and then cut at 400 characters, which
  // is about four lines. Every plan, handover and list of findings arrived
  // with its ending removed and an ellipsis in place of it, and the reader
  // could not tell that from an agent that had simply stopped talking.
  const events = claudeAdapter(
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'text', text: 'one\n\ntwo   three\n' }] },
    }),
  );
  assert.deepEqual(
    events.map((e) => (e.kind === 'text' ? e.text : `?${e.kind}`)),
    ['one', '', 'two   three'],
  );
});

test('a long message arrives whole, and says so when it genuinely is cut', () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n');
  const events = claudeAdapter(
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: body }] } }),
  );
  assert.equal(events.length, 40, 'every line of a 1,700-character message survives');
  assert.ok(
    events.every((e) => (e.kind === 'text' ? !e.text.endsWith('…') : true)),
    'nothing is silently elided',
  );

  // The cap still exists; it just announces itself rather than trailing off.
  const huge = Array.from({ length: 600 }, (_, i) => `line ${i}`).join('\n');
  const cut = claudeAdapter(
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: huge }] } }),
  );
  assert.ok(cut.length < 600);
  const last = cut[cut.length - 1];
  assert.match(last?.kind === 'text' ? last.text : '', /avise: message cut here/);
});

test('proseLines trims the ends of a message without eating its paragraphs', () => {
  assert.deepEqual(proseLines('\n\nfirst\n\nsecond\n\n'), ['first', '', 'second']);
  assert.deepEqual(proseLines(''), []);
  assert.deepEqual(proseLines('solo'), ['solo']);
});

test('a tool detail names the identifying argument, whatever the tool', () => {
  assert.equal(toolDetail('Bash', { command: 'ls -la', description: 'list files' }), 'list files');
  assert.equal(toolDetail('Bash', { command: 'ls -la' }), 'ls -la');
  assert.equal(toolDetail('Grep', { pattern: 'TODO' }), 'TODO');
  assert.equal(toolDetail('WebFetch', { url: 'https://x.test' }), 'https://x.test');
  assert.equal(toolDetail('Unknown', { whatever: 'the first string' }), 'the first string');
  assert.equal(toolDetail('Unknown', {}), '');
  assert.equal(toolDetail('Unknown', null), '', 'a null input is not a crash');
  assert.equal(toolDetail('Read', { file_path: 42 }), '', 'a non-string is not coerced');
});

test('an enormous detail is cut rather than returned whole', () => {
  const detail = toolDetail('Bash', { command: 'x'.repeat(5000) });
  assert.ok(detail.length <= 400, `cut to ${detail.length}`);
});

test('tool names are shortened and avise tools identified', () => {
  assert.equal(shortToolName('mcp__avise__claim_scope'), 'claim_scope');
  assert.equal(shortToolName('Edit'), 'Edit');
  assert.ok(isAviseTool('mcp__avise__claim_scope'));
  assert.ok(isAviseTool('declare_intent'));
  assert.ok(!isAviseTool('Edit'));
  assert.ok(!isAviseTool('mcp__advise__other'), 'a near-miss server name is not avise');
});

test('codex events map onto the same vocabulary', () => {
  assert.equal(
    codexAdapter(JSON.stringify({ msg: { type: 'session_configured', model: 'gpt', session_id: 's' } }))[0]?.kind,
    'ready',
  );
  const shell = codexAdapter(
    JSON.stringify({ msg: { type: 'exec_command_begin', command: ['npm', 'test'] } }),
  )[0];
  assert.equal(shell?.kind === 'tool' ? shell.detail : '', 'npm test');
  assert.equal(
    codexAdapter(JSON.stringify({ msg: { type: 'agent_message', message: 'hi' } }))[0]?.kind,
    'text',
  );
  const err = codexAdapter(JSON.stringify({ msg: { type: 'error', message: 'rate limited' } }))[0];
  assert.equal(err?.kind === 'turn-end' ? err.ok : true, false);
  assert.deepEqual(codexAdapter(JSON.stringify({ msg: { type: 'something_else' } })), []);
});

test('current Codex events end a turn instead of leaving the TUI in starting', () => {
  const ready = codexAdapter(JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }))[0];
  assert.equal(ready?.kind, 'ready');
  assert.equal(ready?.kind === 'ready' ? ready.sessionId : null, 'thread-1');
  const text = codexAdapter(JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: 'Ready.' },
  }))[0];
  assert.equal(text?.kind, 'text');
  assert.equal(text?.kind === 'text' ? text.text : '', 'Ready.');
  assert.equal(codexAdapter(JSON.stringify({ type: 'turn.completed' }))[0]?.kind, 'turn-end');
  const failed = codexAdapter(JSON.stringify({ type: 'turn.failed', error: { message: 'approval rejected' } }))[0];
  assert.equal(failed?.kind === 'turn-end' ? failed.ok : true, false);
});

test('the plain adapter invents nothing', () => {
  assert.deepEqual(kinds(plainAdapter('whatever the command printed')), ['raw']);
  assert.deepEqual(plainAdapter('  \n'), []);
});

test('no adapter throws on anything a process can emit', () => {
  const nasty = [
    '',
    '{',
    '{}',
    'null',
    '[]',
    '{"type":"assistant"}',
    '{"type":"assistant","message":{"content":"a string, not an array"}}',
    '{"type":"assistant","message":{"content":[null,42,{"type":"tool_use"}]}}',
    '{"type":"result"}',
    '{"type":"result","total_cost_usd":"not a number"}',
    '\u0000\u001b[2J',
  ];
  for (const line of nasty) {
    for (const adapter of [claudeAdapter, codexAdapter, plainAdapter]) {
      assert.doesNotThrow(() => adapter(line), `${adapter.name} on ${JSON.stringify(line)}`);
    }
  }
});
