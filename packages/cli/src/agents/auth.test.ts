/**
 * Which credential a launched agent authenticates with.
 *
 * These tests exist because the bug they guard against is silent in both
 * directions. An `ANTHROPIC_API_KEY` left in a shell profile makes every
 * launched agent bill an API account instead of the developer's
 * subscription, and if that key is stale the agent dies on "Invalid API key"
 * while the same CLI works by hand in the same terminal. Nothing on screen
 * explains either one, so the behaviour has to be pinned down here.
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { mergeEnv } from './session.js';
import {
  authOverlay,
  authWarning,
  AUTH_MODES,
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  customRecipe,
  describeAuth,
  isAuth,
  overridingAuthVars,
  RECIPES,
  type Auth,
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

// ------------------------------------------------------------------ the modes

test('isAuth accepts exactly the documented modes', () => {
  for (const m of AUTH_MODES) assert.equal(isAuth(m), true);
  assert.equal(isAuth('api-key'), false);
  assert.equal(isAuth('subscription '), false);
  assert.equal(isAuth(''), false);
  assert.equal(isAuth('Subscription'), false);
});

test('every mode has a description that is not its own name', () => {
  for (const m of AUTH_MODES) {
    const d = describeAuth(m);
    assert.ok(d.length > 10, `${m} has no real description`);
    assert.notEqual(d, m);
  }
});

// --------------------------------------------------------------- the overlay

test('inherit changes nothing at all, so existing launches are unaffected', () => {
  assert.deepEqual(authOverlay(CLAUDE_RECIPE.subscriptionLogin, 'inherit'), {});
  const plan = CLAUDE_RECIPE.plan('/usr/bin/claude', req({ auth: 'inherit' }));
  for (const key of CLAUDE_RECIPE.subscriptionLogin?.overrides ?? []) {
    assert.ok(!(key in plan.env), `${key} must not appear in an inherit plan`);
  }
});

test('subscription unsets every variable that outranks the login', () => {
  const login = CLAUDE_RECIPE.subscriptionLogin;
  assert.notEqual(login, null);
  const overlay = authOverlay(login, 'subscription');
  for (const key of login!.overrides) {
    assert.ok(key in overlay, `${key} missing from the overlay`);
    assert.equal(overlay[key], null, `${key} must be null, not a string`);
  }
});

test('ANTHROPIC_API_KEY alone is not treated as the whole job', () => {
  // The documented precedence puts ANTHROPIC_AUTH_TOKEN and the cloud
  // provider switches ABOVE ANTHROPIC_API_KEY. Unsetting only the famous one
  // leaves the subscription just as ignored, and looks like an avise bug.
  const o = CLAUDE_RECIPE.subscriptionLogin!.overrides;
  for (const key of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
  ]) {
    assert.ok(o.includes(key), `${key} must be in the override list`);
  }
});

test('a subscription credential is never stripped', () => {
  // CLAUDE_CODE_OAUTH_TOKEN reads like a key and is the opposite: it is what
  // `claude setup-token` mints for exactly this non-interactive case. Removing
  // it would break the one setup that already does what this flag is for.
  const login = CLAUDE_RECIPE.subscriptionLogin!;
  const overlay = authOverlay(login, 'subscription');
  for (const keep of login.preserve) {
    assert.ok(!(keep in overlay), `${keep} must survive subscription mode`);
  }
  assert.ok(login.preserve.includes('CLAUDE_CODE_OAUTH_TOKEN'));
});

test('overrides and preserve never name the same variable', () => {
  for (const r of RECIPES) {
    const login = r.subscriptionLogin;
    if (login === null) continue;
    for (const k of login.preserve) {
      assert.ok(
        !login.overrides.includes(k),
        `${r.id}: ${k} is both stripped and preserved`,
      );
    }
  }
});

test('codex gets its own key, not claude-flavoured guesses', () => {
  const login = CODEX_RECIPE.subscriptionLogin!;
  assert.ok(login.overrides.includes('OPENAI_API_KEY'));
  assert.ok(!login.overrides.includes('ANTHROPIC_API_KEY'));
});

test('a custom command declares that avise does not know its auth', () => {
  // Honesty, not an oversight: guessing could unset the only credential it
  // has. The CLI refuses the flag instead of silently doing nothing.
  assert.equal(customRecipe('my-agent').subscriptionLogin, null);
  assert.deepEqual(authOverlay(null, 'subscription'), {});
});

// ----------------------------------------------------------- the env, for real

test('subscription removes the key rather than blanking it', () => {
  // This is the whole mechanism. Claude Code treats the variable as present
  // when it is set to an empty string and still prefers it over a
  // subscription login, so '' would leave the flag doing nothing at all.
  const plan = CLAUDE_RECIPE.plan('/usr/bin/claude', req({ auth: 'subscription' }));
  const merged = mergeEnv(
    { ANTHROPIC_API_KEY: 'sk-ant-stale', PATH: '/usr/bin' },
    plan.env,
  );
  assert.equal('ANTHROPIC_API_KEY' in merged, false, 'the key must be GONE');
  assert.equal(merged['ANTHROPIC_API_KEY'], undefined);
  assert.equal(merged['PATH'], '/usr/bin', 'unrelated vars must survive');
  assert.equal(merged['AVISE_MANAGED'], '1', 'the overlay still applies');
});

test('inherit leaves an existing key exactly where it was', () => {
  const plan = CLAUDE_RECIPE.plan('/usr/bin/claude', req({ auth: 'inherit' }));
  const merged = mergeEnv({ ANTHROPIC_API_KEY: 'sk-ant-live' }, plan.env);
  assert.equal(merged['ANTHROPIC_API_KEY'], 'sk-ant-live');
});

test('mergeEnv deletes on null and sets on a string', () => {
  const out = mergeEnv({ A: '1', B: '2' }, { A: null, C: '3' });
  assert.deepEqual(out, { B: '2', C: '3' });
});

// ------------------------------------------------------------- the diagnostic

test('the warning names the variable but never its value', () => {
  const w = authWarning(CLAUDE_RECIPE, 'inherit', {
    ANTHROPIC_API_KEY: 'sk-ant-secret-do-not-print',
  });
  assert.notEqual(w, null);
  assert.ok(w!.includes('ANTHROPIC_API_KEY'));
  assert.ok(!w!.includes('sk-ant-secret-do-not-print'), 'leaked the credential');
  assert.ok(w!.includes('--auth subscription'), 'must name the fix');
});

test('no warning when there is nothing to warn about', () => {
  assert.equal(authWarning(CLAUDE_RECIPE, 'inherit', {}), null);
  assert.equal(authWarning(CLAUDE_RECIPE, 'inherit', { ANTHROPIC_API_KEY: '' }), null);
  assert.equal(authWarning(CLAUDE_RECIPE, 'subscription', { ANTHROPIC_API_KEY: 'k' }), null);
  assert.equal(authWarning(customRecipe('x'), 'inherit', { ANTHROPIC_API_KEY: 'k' }), null);
});

test('the warning reads correctly for one variable and for several', () => {
  const one = authWarning(CLAUDE_RECIPE, 'inherit', { ANTHROPIC_API_KEY: 'k' })!;
  assert.ok(one.includes(' is set'), one);
  const many = authWarning(CLAUDE_RECIPE, 'inherit', {
    ANTHROPIC_API_KEY: 'k',
    ANTHROPIC_AUTH_TOKEN: 't',
  })!;
  assert.ok(many.includes(' are set'), many);
});

test('overridingAuthVars reports only what is genuinely set', () => {
  assert.deepEqual(overridingAuthVars(CLAUDE_RECIPE, {}), []);
  assert.deepEqual(
    overridingAuthVars(CLAUDE_RECIPE, { ANTHROPIC_API_KEY: 'k', UNRELATED: 'x' }),
    ['ANTHROPIC_API_KEY'],
  );
  // Empty means unset for this purpose, and the warning must not fire on it.
  assert.deepEqual(overridingAuthVars(CLAUDE_RECIPE, { ANTHROPIC_API_KEY: '' }), []);
});

test('overridingAuthVars reports in documented precedence order', () => {
  // The order is the reason a developer can act on the message: the first
  // name is the one actually winning.
  const got = overridingAuthVars(CLAUDE_RECIPE, {
    ANTHROPIC_API_KEY: 'k',
    CLAUDE_CODE_USE_BEDROCK: '1',
  });
  assert.deepEqual(got, ['CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_API_KEY']);
});

test('a known recipe admits what it still cannot control', () => {
  // apiKeyHelper is a script in Claude Code's own settings file, so no
  // amount of env manipulation disables it. Claiming otherwise would be a
  // guarantee this flag cannot make.
  const login = CLAUDE_RECIPE.subscriptionLogin!;
  assert.notEqual(login.blindSpot, null);
  assert.ok(login.blindSpot!.includes('apiKeyHelper'));
  assert.ok(login.loginHint.length > 0);
});

test('every mode is reachable from the type', () => {
  const all: Auth[] = ['inherit', 'subscription'];
  assert.deepEqual([...AUTH_MODES].sort(), all.sort());
});
