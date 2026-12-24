/**
 * Launch plans.
 *
 * The first three tests here are the security tests, and they are the reason
 * this file exists. A prompt is attacker-shaped text: it comes from a human
 * typing, from a file, or from another agent. If any of it reaches a command
 * interpreter, an agent can be made to run a second command — and on Windows
 * a `.cmd` shim *has* to be launched through `cmd.exe`, so the interpreter is
 * not hypothetical. The design answer is that the prompt only ever travels
 * over stdin, and these tests are what keep that true as recipes are added.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  availableRecipes,
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  customRecipe,
  describeTrust,
  findOnPath,
  isTrust,
  safeToken,
  spawnShape,
  splitCommand,
  TRUST_LEVELS,
  type TurnRequest,
} from './recipes.js';

const req = (over: Partial<TurnRequest> = {}): TurnRequest => ({
  prompt: 'add retry handling',
  sessionId: '11111111-2222-3333-4444-555555555555',
  resume: false,
  trust: 'edits',
  auth: 'inherit',
  model: null,
  cwd: '/repo',
  agentName: 'claude-abcd',
  mcpConfig: null,
  ...over,
});

// ------------------------------------------------------------------ security

test('the prompt never appears in argv, for any recipe or any trust level', () => {
  const nasty = 'fix it & calc.exe | whoami ; rm -rf / `id` $(id) %PATH% "quoted" ^caret';
  const recipes = [CLAUDE_RECIPE, CODEX_RECIPE, customRecipe('my-agent')];
  for (const recipe of recipes) {
    for (const trust of TRUST_LEVELS) {
      for (const resume of [false, true]) {
        const plan = recipe.plan('bin', req({ prompt: nasty, trust, resume }));
        assert.equal(plan.stdin, nasty, `${recipe.id}: the prompt is the stdin`);
        for (const arg of plan.argv) {
          assert.ok(
            !arg.includes('calc.exe') && !arg.includes('rm -rf'),
            `${recipe.id}/${trust}: prompt text leaked into argv as ${JSON.stringify(arg)}`,
          );
        }
      }
    }
  }
});

test('nothing with a shell metacharacter survives into argv', () => {
  // Every argument is either a fixed flag or a token that passed `safeToken`.
  // Asserted over the whole argv rather than per flag, so a recipe added
  // later cannot quietly introduce an interpolated one.
  const plan = CLAUDE_RECIPE.plan('bin', req({ model: 'opus & calc.exe' }));
  for (const arg of plan.argv) {
    assert.doesNotMatch(arg, /[&|;`$><^"']/, `metacharacter in ${JSON.stringify(arg)}`);
  }
  assert.ok(!plan.argv.includes('--model'), 'a rejected model drops its flag entirely');
});

test('safeToken refuses anything that is not a bare token', () => {
  assert.equal(safeToken('claude-opus-5'), 'claude-opus-5');
  assert.equal(safeToken('  haiku  '), 'haiku');
  assert.equal(safeToken('gpt-5.2'), 'gpt-5.2');
  for (const bad of ['', '  ', 'a b', 'a&b', 'a;b', 'a|b', 'a`b', 'a$b', '-flag', '"q"', 'a\nb']) {
    assert.equal(safeToken(bad), null, `${JSON.stringify(bad)} must be refused`);
  }
  assert.equal(safeToken(null), null);
});

// ------------------------------------------------------------------- recipes

test('the first turn names the session and later turns resume it', () => {
  // avise chooses the session id rather than parsing one back out, which is
  // what makes "send a follow-up prompt" a plain second invocation instead of
  // a stateful handshake.
  const first = CLAUDE_RECIPE.plan('claude', req({ resume: false }));
  assert.ok(first.argv.includes('--session-id'));
  assert.ok(!first.argv.includes('--resume'));
  assert.equal(first.argv[first.argv.indexOf('--session-id') + 1], req().sessionId);

  const next = CLAUDE_RECIPE.plan('claude', req({ resume: true }));
  assert.ok(next.argv.includes('--resume'));
  assert.ok(!next.argv.includes('--session-id'));
});

test('streaming is requested verbosely, or the pane shows nothing until the end', () => {
  const plan = CLAUDE_RECIPE.plan('claude', req());
  assert.ok(plan.argv.includes('--output-format'));
  assert.equal(plan.argv[plan.argv.indexOf('--output-format') + 1], 'stream-json');
  assert.ok(plan.argv.includes('--verbose'), 'without it only the final result is emitted');
  assert.ok(plan.argv.includes('-p'), 'and it has to be headless');
});

test('each trust level maps to a real permission setting', () => {
  const mode = (trust: 'read' | 'edits' | 'all'): string => {
    const plan = CLAUDE_RECIPE.plan('claude', req({ trust }));
    return plan.argv[plan.argv.indexOf('--permission-mode') + 1] as string;
  };
  assert.equal(mode('read'), 'default');
  assert.equal(mode('edits'), 'acceptEdits');
  assert.equal(mode('all'), 'bypassPermissions');

  const sandbox = (trust: 'read' | 'edits' | 'all'): string => {
    const plan = CODEX_RECIPE.plan('codex', req({ trust }));
    return plan.argv[plan.argv.indexOf('--sandbox') + 1] as string;
  };
  assert.equal(sandbox('read'), 'read-only');
  // Codex rejects --approve-for-me together with --sandbox, so the edits
  // recipe uses the approval flag and intentionally has no sandbox value.
  const edits = CODEX_RECIPE.plan('codex', req({ trust: 'edits' }));
  assert.ok(edits.argv.includes('--approve-for-me'));
  assert.equal(edits.argv.includes('--sandbox'), false);
  const all = CODEX_RECIPE.plan('codex', req({ trust: 'all' }));
  assert.ok(all.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('read is never the level that can write', () => {
  // The safety invariant, asserted rather than assumed: a default that let a
  // read-only agent edit files would be invisible on screen, because the
  // roster would still say "read".
  for (const recipe of [CLAUDE_RECIPE, CODEX_RECIPE]) {
    const plan = recipe.plan('bin', req({ trust: 'read' }));
    const flat = plan.argv.join(' ');
    assert.ok(!flat.includes('bypassPermissions'), recipe.id);
    assert.ok(!flat.includes('danger-full-access'), recipe.id);
    assert.ok(!flat.includes('acceptEdits'), recipe.id);
  }
});

test('read and edits refuse their tools outright, not by lack of an approver', () => {
  // Enforced because avise said so, rather than because headless mode has
  // nobody to click "allow". The roster saying `read` should be a guarantee,
  // not an inference about the harness.
  const refused = (trust: 'read' | 'edits' | 'all'): string => {
    const plan = CLAUDE_RECIPE.plan('claude', req({ trust }));
    const at = plan.argv.indexOf('--disallowedTools');
    return at === -1 ? '' : (plan.argv[at + 1] as string);
  };
  for (const tool of ['Write', 'Edit', 'Bash', 'PowerShell']) {
    assert.match(refused('read'), new RegExp(tool), `read must refuse ${tool}`);
  }
  assert.match(refused('edits'), /Bash/);
  assert.doesNotMatch(refused('edits'), /\bEdit\b/, 'edits may, of course, edit');
  assert.equal(refused('all'), '', 'all is all; a half-refusal would be a lie');
});

test('read is not plan mode, or the agent cannot reach the referee', () => {
  // Plan mode bars every state-changing call, and declaring an intent writes
  // to the ledger. Under it a read-trust agent runs, reads, and stays
  // invisible to avise — which is worse than not running it.
  const plan = CLAUDE_RECIPE.plan('claude', req({ trust: 'read' }));
  assert.equal(plan.argv[plan.argv.indexOf('--permission-mode') + 1], 'default');
  assert.ok(!plan.argv.includes('plan'));
});

test('codex is told to read its prompt from stdin', () => {
  // Without the trailing `-` it waits for a positional prompt that will never
  // arrive, and the turn hangs with no output at all — which looks exactly
  // like a slow agent.
  const plan = CODEX_RECIPE.plan('codex', req());
  assert.equal(plan.argv[plan.argv.length - 1], '-');
});

test('codex puts sandbox options before exec so resume accepts them', () => {
  const first = CODEX_RECIPE.plan('codex', req({ resume: false, trust: 'read' }));
  const next = CODEX_RECIPE.plan('codex', req({ resume: true, trust: 'all' }));
  const firstExec = first.argv.indexOf('exec');
  const nextExec = next.argv.indexOf('exec');
  assert.ok(first.argv.indexOf('--sandbox') < firstExec);
  assert.ok(next.argv.indexOf('--dangerously-bypass-approvals-and-sandbox') < nextExec);
  assert.ok(next.argv.indexOf('resume') > nextExec);
  assert.ok(next.argv.indexOf(req().sessionId) > next.argv.indexOf('resume'));
});

test('codex avoids an approval prompt that a managed process cannot answer', () => {
  const read = CODEX_RECIPE.plan('codex', req({ trust: 'read' }));
  const edits = CODEX_RECIPE.plan('codex', req({ trust: 'edits' }));
  const all = CODEX_RECIPE.plan('codex', req({ trust: 'all' }));
  assert.ok(edits.argv.includes('--approve-for-me'));
  assert.ok(read.argv.includes('--sandbox'));
  assert.ok(!read.argv.includes('--approve-for-me'));
  assert.ok(!edits.argv.includes('--sandbox'));
  assert.ok(!all.argv.includes('--approve-for-me'));
  assert.ok(!all.argv.includes('--sandbox'));
  assert.ok(all.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('codex is pointed at the ledger this run is using, not a hardcoded one', () => {
  // Codex cannot read Claude's .mcp.json, so its server is described on the
  // command line -- and it was described with the literal `.avise/ledger.db`
  // whatever --db said. A run against a shared ledger therefore launched
  // agents that registered into a private one and coordinated with nobody,
  // while every process involved reported success.
  const shared = CODEX_RECIPE.plan(
    'codex',
    req({ mcpConfig: '/repo/.avise/mcp.json', ledgerDb: '/shared/ledger.db' }),
  );
  const args = shared.argv.find((a) => a.startsWith('mcp_servers.avise.args=')) ?? '';
  assert.ok(args.includes('/shared/ledger.db'), args);
  assert.ok(!args.includes('.avise/ledger.db'), args);

  // And a caller with nothing to say still gets the old default rather than
  // an empty --db.
  const fallback = CODEX_RECIPE.plan('codex', req({ mcpConfig: '/repo/.avise/mcp.json' }));
  const fallbackArgs = fallback.argv.find((a) => a.startsWith('mcp_servers.avise.args=')) ?? '';
  assert.ok(fallbackArgs.includes('.avise/ledger.db'), fallbackArgs);
});

test('a launched agent is told its own avise name, and told nobody is watching', () => {
  const plan = CLAUDE_RECIPE.plan('claude', req({ agentName: 'claude-9f2a' }));
  assert.equal(plan.env['AVISE_AGENT_NAME'], 'claude-9f2a');
  assert.equal(plan.env['AVISE_MANAGED'], '1');
  // Agents paint progress animations when they believe a human is attached.
  // Nobody is: avise is parsing this stream.
  assert.equal(plan.env['NO_COLOR'], '1');
});

test('the mcp config is passed only when there is one', () => {
  assert.ok(!CLAUDE_RECIPE.plan('claude', req()).argv.includes('--mcp-config'));
  const withIt = CLAUDE_RECIPE.plan('claude', req({ mcpConfig: '/repo/.mcp.json' }));
  assert.equal(withIt.argv[withIt.argv.indexOf('--mcp-config') + 1], '/repo/.mcp.json');
  const codex = CODEX_RECIPE.plan('codex', req({ mcpConfig: '/repo/.avise/mcp.json' }));
  assert.ok(codex.argv.some((arg) => arg.startsWith('mcp_servers.avise.command=')));
  assert.ok(codex.argv.some((arg) => arg.startsWith('mcp_servers.avise.args=')));
});

test("avise's own tools are allowed at every trust level, or nothing can register", () => {
  // In headless mode nobody can answer a permission prompt, so a tool that
  // needs one is refused — MCP tools included. Without this a launched agent
  // cannot call `register_agent`, never appears in the ledger, and every
  // feature built on correlating it to its process silently has nothing to
  // work with. An agent that works fine and is invisible to the referee is
  // the worst of both worlds.
  for (const trust of TRUST_LEVELS) {
    const plan = CLAUDE_RECIPE.plan('claude', req({ trust, mcpConfig: '/repo/.mcp.json' }));
    const at = plan.argv.indexOf('--allowedTools');
    assert.ok(at >= 0, `${trust}: avise's tools must be allowed`);
    assert.equal(plan.argv[at + 1], 'mcp__avise');
  }
  // And not when there is no avise server to allow tools from.
  assert.ok(!CLAUDE_RECIPE.plan('claude', req()).argv.includes('--allowedTools'));
});

test('a custom command claims nothing it cannot deliver', () => {
  const recipe = customRecipe('./my-agent.mjs', ['--flag']);
  assert.equal(recipe.resumable, false, 'avise cannot resume a CLI it does not know');
  const plan = recipe.plan('./my-agent.mjs', req());
  assert.deepEqual(plan.argv, ['--flag']);
  assert.equal(plan.stdin, req().prompt);
  assert.match(recipe.fidelity, /verbatim/);
});

// ------------------------------------------------------------------- spawning

test('a .cmd shim is launched through the command interpreter, a .exe directly', () => {
  // `CreateProcess` refuses a batch file, so `spawn` fails with EINVAL
  // without this. npm installs its shims as `.cmd` on Windows, so this is the
  // common case there rather than an edge one.
  const batch = spawnShape('C:/bin/claude.cmd', ['-p'], 'win32', { ComSpec: 'C:/cmd.exe' });
  assert.equal(batch.command, 'C:/cmd.exe');
  assert.deepEqual(batch.args, ['/d', '/s', '/c', 'C:/bin/claude.cmd', '-p']);

  const exe = spawnShape('C:/bin/claude.exe', ['-p'], 'win32', {});
  assert.equal(exe.command, 'C:/bin/claude.exe');
  assert.deepEqual(exe.args, ['-p']);

  const posix = spawnShape('/usr/bin/claude', ['-p'], 'linux', {});
  assert.equal(posix.command, '/usr/bin/claude');
});

test('a bare name is resolved against PATH and PATHEXT, an explicit path is not', () => {
  // `spawn` does no PATHEXT resolution, so `spawn('claude')` fails with
  // ENOENT on a machine where `claude` runs in every terminal.
  const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  assert.equal(findOnPath('definitely-not-a-real-binary-xyz'), null);
  assert.equal(findOnPath('./also-not-real.mjs'), null, 'an explicit path is checked, not searched');
  assert.equal(findOnPath('x', { PATH: '' }, 'linux'), null, 'an empty PATH is not a crash');
  assert.equal(findOnPath('x', {}, 'win32'), null, 'a missing PATH is not a crash');
  void here;
});

test('--cmd is tokenised, never lexed by a shell', () => {
  // Tokenising is what makes `--cmd "node ./agent.mjs"` work — a bare script
  // path cannot be spawned on any platform. Not lexing is what keeps it safe:
  // the metacharacters below stay inside their tokens rather than becoming
  // operators, because no shell ever sees them.
  assert.deepEqual(splitCommand('aider'), { bin: 'aider', args: [] });
  assert.deepEqual(splitCommand('node ./agent.mjs --flag'), {
    bin: 'node',
    args: ['./agent.mjs', '--flag'],
  });
  assert.deepEqual(splitCommand('  spaced   out  '), { bin: 'spaced', args: ['out'] });
  assert.deepEqual(splitCommand('"C:/Program Files/a.exe" x'), {
    bin: 'C:/Program Files/a.exe',
    args: ['x'],
  });
  assert.deepEqual(splitCommand(''), { bin: '', args: [] });

  const sneaky = splitCommand('agent && calc.exe');
  assert.deepEqual(sneaky, { bin: 'agent', args: ['&&', 'calc.exe'] });
  // `&&` is an argument to `agent`, not a second command. It will be passed
  // to a process that almost certainly rejects it, which is the correct
  // outcome: a confusing argument beats an executed one.
});

test('availableRecipes reports only what is installed, and never throws', () => {
  const none = availableRecipes({ PATH: '' }, 'linux');
  assert.deepEqual(none, []);
  assert.doesNotThrow(() => availableRecipes());
});

test('every trust level is named and described', () => {
  for (const t of TRUST_LEVELS) {
    assert.ok(isTrust(t));
    assert.ok(describeTrust(t).length > 10, `${t} needs a real description`);
  }
  assert.ok(!isTrust('loose'));
  assert.ok(!isTrust(''));
  // `all` must say out loud what it allows: it is the level that runs
  // commands, and the description is what a person reads before choosing it.
  assert.match(describeTrust('all'), /shell commands/);
});
