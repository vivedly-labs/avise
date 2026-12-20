import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  RECIPES,
  TRUST_LEVELS,
  resolveAgent,
  trustFlags,
  type Available,
} from './agents/recipes.js';
import { describeRun, type RunPlanInput } from './run-plan.js';

const CLAUDE: Available = { recipe: CLAUDE_RECIPE, bin: '/opt/bin/claude' };
const CODEX: Available = { recipe: CODEX_RECIPE, bin: '/opt/bin/codex' };
const MCP = { path: '/repo/.avise/mcp.json', exists: false };

function input(over: Partial<RunPlanInput> = {}): RunPlanInput {
  return {
    launch: { prompt: 'add retry handling to the payment client', trust: 'edits' },
    available: [CLAUDE, CODEX],
    hint: null,
    mcpConfig: MCP,
    env: {},
    find: () => null,
    ...over,
  };
}

function text(over: Partial<RunPlanInput> = {}): string {
  const r = describeRun(input(over));
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r.text;
}

test('a dry run shows the binary, the argv and the trust flags, and the prompt only as (on stdin)', () => {
  const out = text({ launch: { prompt: 'add retry handling', trust: 'edits', model: 'sonnet' } });
  assert.match(out, /nothing was launched/);
  assert.match(out, /Claude Code \(claude\)/);
  assert.match(out, /\/opt\/bin\/claude/);
  assert.match(out, /\(on stdin/);
  assert.match(out, /--permission-mode acceptEdits --disallowedTools Bash,PowerShell/);
  assert.match(out, /--model sonnet/);
  assert.match(out, /--mcp-config \/repo\/\.avise\/mcp\.json/);
  assert.match(out, /may edit files; refuses to run shell commands/);
  assert.doesNotMatch(out, /add retry handling/, 'the prompt never travels in argv, so it is not shown as if it did');
});

test('a credential that outranks the subscription is named, and its value is never printed', () => {
  const env = { ANTHROPIC_API_KEY: 'sk-ant-THIS-MUST-NEVER-PRINT', PATH: '/x' };
  for (const auth of ['inherit', 'subscription'] as const) {
    const out = text({ env, launch: { prompt: 'p', trust: 'edits', auth } });
    assert.match(out, /ANTHROPIC_API_KEY/, `${auth}: the name is the whole diagnostic`);
    assert.doesNotMatch(out, /THIS-MUST-NEVER-PRINT/, `${auth}: a value must never reach a terminal`);
  }
  const sub = text({ env, launch: { prompt: 'p', trust: 'edits', auth: 'subscription' } });
  // Every variable the launch unsets is listed, set or not: that is what --auth subscription does.
  assert.match(sub, /CLAUDE_CODE_USE_BEDROCK/);
  assert.match(sub, /ANTHROPIC_AUTH_TOKEN/);
  const inherit = text({ env, launch: { prompt: 'p', trust: 'edits', auth: 'inherit' } });
  assert.match(inherit, /--auth subscription/, 'inherit says how to stop the key winning');
});

test('nothing set and inherit says so rather than listing nothing', () => {
  const out = text({ launch: { prompt: 'p', trust: 'edits', auth: 'inherit' } });
  assert.match(out, /none set/);
});

test('a model that fails safeToken is reported as dropped, and is not in argv', () => {
  const out = text({ launch: { prompt: 'p', trust: 'edits', model: 'opus; rm -rf /' } });
  assert.match(out, /refused/);
  assert.doesNotMatch(out, /--model/);
});

test('trust all is flagged, and maps to the bypass it really is', () => {
  const out = text({ launch: { prompt: 'p', trust: 'all' } });
  assert.match(out, /--permission-mode bypassPermissions/);
  assert.match(out, /shell commands without asking/);
});

test('codex at read trust maps to its read-only sandbox', () => {
  const out = text({ launch: { prompt: 'p', trust: 'read', recipeId: 'codex' } });
  assert.match(out, /\/opt\/bin\/codex/);
  assert.match(out, /--sandbox read-only/);
});

test('a --cmd agent gets no trust flags and no model, and says why', () => {
  const out = text({
    find: (name) => (name === 'node' ? '/usr/bin/node' : null),
    launch: { prompt: 'p', trust: 'read', command: 'node ./agent.mjs', model: 'opus' },
  });
  assert.match(out, /\/usr\/bin\/node/);
  assert.match(out, /\.\/agent\.mjs/);
  assert.match(out, /cannot restrict/);
  assert.match(out, /not passed/);
  assert.doesNotMatch(out, /--permission-mode/);
});

test('a dry run refuses exactly what the launch would refuse, with the same words', () => {
  const sub = describeRun(
    input({
      find: () => '/usr/bin/node',
      launch: { prompt: 'p', trust: 'edits', command: 'node', auth: 'subscription' },
    }),
  );
  assert.equal(sub.ok, false);
  assert.match(sub.ok ? '' : sub.error, /--auth subscription is not supported/);

  const none = describeRun(input({ available: [], hint: 'No agent CLI was found on PATH. install one' }));
  assert.equal(none.ok, false);
  assert.equal(none.ok ? '' : none.error, 'No agent CLI was found on PATH. install one');

  const missing = describeRun(input({ available: [CLAUDE], launch: { prompt: 'p', trust: 'edits', recipeId: 'codex' } }));
  assert.equal(missing.ok ? '' : missing.error, 'No "codex" on PATH.');
});

test('--save-as is reported as not saved, and a saved setup is named', () => {
  const out = text({ launch: { prompt: 'p', trust: 'edits', saveAs: 'backend' }, setup: 'reviewer' });
  assert.match(out, /"backend"/);
  assert.match(out, /saves nothing/);
  assert.match(out, /"reviewer"/);
});

test('the trust flags shown are the ones every recipe really spawns with', () => {
  for (const recipe of RECIPES) {
    for (const trust of TRUST_LEVELS) {
      const flags = trustFlags(recipe, trust);
      assert.ok(flags.length > 0, `${recipe.id}/${trust} maps to something`);
      const argv = recipe.plan('/bin/x', {
        prompt: 'p',
        sessionId: 's',
        resume: false,
        trust,
        auth: 'inherit',
        model: null,
        cwd: '/repo',
        agentName: 'a',
        mcpConfig: null,
      }).argv;
      const at = argv.indexOf(flags[0]!);
      assert.ok(at >= 0, `${recipe.id}/${trust}: ${flags[0]} is in argv`);
      assert.deepEqual(argv.slice(at, at + flags.length), [...flags], `${recipe.id}/${trust}`);
    }
  }
});

test('resolveAgent picks the first installed agent when none is named', () => {
  const r = resolveAgent({}, [CODEX, CLAUDE], null);
  assert.ok(r.ok);
  assert.equal(r.ok ? r.recipe.id : '', 'codex');
});

test('on Windows a .cmd shim is shown as the cmd.exe launch it really is', () => {
  const out = text({
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    available: [{ recipe: CLAUDE_RECIPE, bin: 'C:\\npm\\claude.cmd' }],
  });
  assert.match(out, /binary {7}C:\\Windows\\System32\\cmd\.exe/);
  assert.match(out, /argv {9}\/d \/s \/c C:\\npm\\claude\.cmd -p /);
  assert.match(out, /batch shim/);
});
