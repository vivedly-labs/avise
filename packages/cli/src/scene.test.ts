import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openLedger } from '@avise/ledger';

import { Fleet } from './agents/fleet.js';
import { builtInAgentRole } from './agents/catalog.js';
import { recipeById } from './agents/recipes.js';
import {
  autosavePath,
  captureScene,
  defaultScenePath,
  describeScene,
  loadScene,
  saveScene,
  SCENE_EXT,
  SCENE_VERSION,
} from './scene.js';

/**
 * A fleet with one agent in it, without starting a process.
 *
 * `spawnFn` is replaced with a stub that never runs: a scene test is about
 * what is written down, and launching a real agent CLI to find that out
 * would make the test need Codex installed.
 */
function sceneFixture(): { dir: string; cleanup: () => void; ledger: ReturnType<typeof openLedger>; fleet: Fleet } {
  const dir = mkdtempSync(join(tmpdir(), 'avise-scene-'));
  const ledger = openLedger(join(dir, 'ledger.db'));
  const fleet = new Fleet({
    cwd: dir,
    mcpConfig: null,
    onChange: () => {},
    spawnFn: (() => {
      throw new Error('a scene test must not launch anything');
    }) as never,
  });
  return {
    dir,
    ledger,
    fleet,
    // The ledger is closed before the directory goes. On Windows an open
    // SQLite handle keeps the file locked, and rmSync fails with EPERM --
    // which fails the test for a reason that has nothing to do with scenes.
    cleanup: () => {
      try {
        ledger.close();
      } catch {
        /* already closed */
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('a scene round-trips the project, the mission and every agent', () => {
  const { dir, ledger, fleet, cleanup } = sceneFixture();
  try {
    const role = builtInAgentRole('planner');
    assert.ok(role);
    const recipe = recipeById('claude');
    assert.ok(recipe);

    // An empty prompt creates the session without starting a turn, which is
    // also exactly how a restore brings one back.
    const spawned = fleet.spawn({
      recipe,
      role,
      bin: 'claude',
      trust: 'read',
      model: 'sonnet',
      prompt: '',
      name: 'planner-1',
    });
    assert.ok(spawned.ok);
    const session = spawned.session;
    session.transcript.push('text', 'the plan, in full', Date.now());

    const agent = ledger.registerAgent({ name: 'planner-1' });
    session.bindLedgerAgent(agent.id);
    ledger.setBoundary({
      agentId: agent.id,
      role: 'planner',
      summary: 'plans; writes no product code',
      allow: ['*=READ'],
      deny: ['*=MODIFY'],
      actions: ['read', 'message'],
      source: 'seeded',
    });
    ledger.setMission({ goal: 'ship the thing', constraints: ['be careful'], nonGoals: ['no rewrites'] });
    const other = ledger.registerAgent({ name: 'coder-1' });
    ledger.sendMessage({
      fromAgentId: agent.id,
      toAgentId: other.id,
      subject: 'step 4',
      body: 'yours',
    });

    const scene = captureScene({
      projectName: 'demo',
      cwd: dir,
      fleet,
      ledger,
      version: '9.9.9',
    });

    const path = join(dir, `demo${SCENE_EXT}`);
    saveScene(path, scene);

    const loaded = loadScene(path);
    assert.ok(loaded.ok);
    const back = loaded.scene;
    assert.equal(back.version, SCENE_VERSION);
    assert.equal(back.project.name, 'demo');
    assert.equal(back.mission?.goal, 'ship the thing');
    assert.equal(back.agents.length, 1);

    const saved = back.agents[0];
    assert.equal(saved?.name, 'planner-1');
    assert.equal(saved?.roleId, 'planner');
    assert.equal(saved?.model, 'sonnet');
    assert.equal(saved?.trust, 'read');
    // The conversation id is the thing that makes a reopened agent continue
    // rather than start over, so it is the one field worth asserting by
    // identity rather than shape.
    assert.equal(saved?.conversationId, session.conversationId);
    assert.equal(saved?.boundary?.summary, 'plans; writes no product code');
    assert.ok(saved?.transcript.some((l) => l.text === 'the plan, in full'));
    assert.equal(back.messages.length, 1);
    assert.equal(back.messages[0]?.from, 'planner-1');
    assert.equal(back.messages[0]?.to, 'coder-1');
  } finally {
    cleanup();
  }
});

test('a scene is written atomically, so an interrupted save is not half a project', () => {
  const { dir, ledger, fleet, cleanup } = sceneFixture();
  try {
    const path = join(dir, 'nested', 'deep', `p${SCENE_EXT}`);
    saveScene(path, captureScene({ projectName: 'p', cwd: dir, fleet, ledger, version: '1' }));
    // Parent directories are created, and nothing named *.writing survives a
    // completed save.
    const text = readFileSync(path, 'utf8');
    assert.match(text, /"kind": "avise project scene"/);
    assert.equal(loadScene(`${path}.writing`).ok, false);
  } finally {
    cleanup();
  }
});

test('a file that is not a scene is refused with a reason, not half-read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'avise-scene-'));
  try {
    const missing = loadScene(join(dir, 'nope.psf'));
    assert.equal(missing.ok, false);
    assert.match(missing.ok ? '' : missing.error, /No scene file/);

    const garbage = join(dir, 'garbage.psf');
    writeFileSync(garbage, 'not json at all', 'utf8');
    const unreadable = loadScene(garbage);
    assert.equal(unreadable.ok, false);
    assert.match(unreadable.ok ? '' : unreadable.error, /not readable as a scene/);

    const wrong = join(dir, 'wrong.psf');
    writeFileSync(wrong, JSON.stringify({ kind: 'something else' }), 'utf8');
    assert.match(loadScene(wrong).ok ? '' : (loadScene(wrong) as { error: string }).error, /not an avise project scene/);

    // A newer format is refused rather than guessed at: a half-restored
    // project is worse than a refused one, because the missing half is not
    // labelled.
    const future = join(dir, 'future.psf');
    writeFileSync(
      future,
      JSON.stringify({ kind: 'avise project scene', version: SCENE_VERSION + 1, agents: [] }),
      'utf8',
    );
    const refused = loadScene(future);
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? '' : refused.error, /newer avise/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the autosave sits beside the ledger and a named scene sits under .avise', () => {
  assert.equal(autosavePath('/x/.avise/ledger.db'), `/x/.avise/ledger.db.autosave${SCENE_EXT}`);
  assert.equal(
    defaultScenePath('/x', 'My Project!'),
    join('/x', '.avise', 'scenes', `my-project${SCENE_EXT}`),
  );
  // A name with nothing usable in it still produces a filename.
  assert.ok(defaultScenePath('/x', '!!!').endsWith(`project${SCENE_EXT}`));
});

test('a scene describes itself well enough to tell two apart', () => {
  const { dir, ledger, fleet, cleanup } = sceneFixture();
  try {
    ledger.setMission({ goal: 'ship the thing' });
    const text = describeScene(
      captureScene({ projectName: 'demo', cwd: dir, fleet, ledger, version: '1' }),
    );
    assert.match(text, /demo/);
    assert.match(text, /0 agents/);
    assert.match(text, /ship the thing/);
  } finally {
    cleanup();
  }
});
