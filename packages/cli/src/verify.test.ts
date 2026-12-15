import { openLedger, type Ledger } from '@avise/ledger';
import { AviseTools, DEFAULT_POLICY, LocalBackend, type Policy } from '@avise/server';
import assert from 'node:assert/strict';
import test from 'node:test';

import { analyse, changedFiles, parseDeclared, render } from './verify.js';
import { Ui } from './ui/components.js';
import { PLAIN } from './ui/capabilities.js';
import { resolveTheme } from './ui/theme.js';

const policy = (over: Partial<Policy> = {}): Policy => ({
  ...DEFAULT_POLICY,
  overrides: {},
  warnings: [],
  ...over,
});

const ui = (): Ui => new Ui(PLAIN, resolveTheme('aurora'));

interface Fixture {
  ledger: Ledger;
  tools: AviseTools;
  a: string;
  b: string;
  dispose: () => void;
}

async function fixture(): Promise<Fixture> {
  const ledger = openLedger(':memory:');
  const tools = new AviseTools(new LocalBackend(ledger), policy());
  const a = (await tools.registerAgent({ name: 'agent_a' })).data.agent_id;
  const b = (await tools.registerAgent({ name: 'agent_b' })).data.agent_id;
  return { ledger, tools, a, b, dispose: () => ledger.close() };
}

/** Declare and claim, returning the intent id. */
async function declareAndClaim(
  tools: AviseTools,
  agent: string,
  scopes: readonly string[],
  summary = 'some work',
): Promise<string> {
  const intent = await tools.declareIntent({ agent_id: agent, summary, scopes: [...scopes] });
  await tools.claimScope({
    agent_id: agent,
    intent_id: intent.data.intent_id,
    scopes: [...scopes],
  });
  return intent.data.intent_id;
}

// ----------------------------------------------------------------- analyse

test('a diff that matches the declaration verifies clean', async () => {
  const f = await fixture();
  try {
    const id = await declareAndClaim(f.tools, f.a, [
      'file:src/pay.ts=MODIFY',
      'file:src/retry.ts=MODIFY',
    ]);
    const report = analyse(f.ledger, {
      intent: id,
      changed: ['src/pay.ts', 'src/retry.ts'],
    });
    assert.ok(report);
    assert.equal(report.clean, true);
    assert.deepEqual(report.drift, []);
    assert.equal(report.checked.length, 2);
    assert.equal(render(ui(), report, Date.now()).code, 0);
  } finally {
    f.dispose();
  }
});

test('a file touched but never declared is reported as undeclared', async () => {
  const f = await fixture();
  try {
    const id = await declareAndClaim(f.tools, f.a, ['file:src/pay.ts=MODIFY']);
    const report = analyse(f.ledger, {
      intent: id,
      changed: ['src/pay.ts', 'src/config.ts'],
    });
    assert.ok(report);
    assert.equal(report.clean, false);
    assert.deepEqual(
      report.drift.map((d) => [d.kind, d.normKey]),
      [['undeclared', 'file:src/config.ts']],
    );
    assert.equal(render(ui(), report, Date.now()).code, 1);
  } finally {
    f.dispose();
  }
});

test('a scope declared and claimed but never touched is reported as unused', async () => {
  // Invisible without this command, and the reason a fleet mysteriously slows
  // down: the claim blocked other agents for nothing.
  const f = await fixture();
  try {
    const id = await declareAndClaim(f.tools, f.a, [
      'file:src/pay.ts=MODIFY',
      'file:src/untouched.ts=MODIFY',
    ]);
    const report = analyse(f.ledger, { intent: id, changed: ['src/pay.ts'] });
    assert.ok(report);
    assert.deepEqual(
      report.drift.map((d) => [d.kind, d.normKey]),
      [['unused', 'file:src/untouched.ts']],
    );
  } finally {
    f.dispose();
  }
});

test('an undeclared file another agent holds is a trespass, not mere drift', async () => {
  // The serious one: a write over work somebody else had a lease on, which is
  // the exact failure avise exists to prevent.
  const f = await fixture();
  try {
    await declareAndClaim(f.tools, f.b, ['file:src/config.ts=MODIFY'], 'config rework');
    const id = await declareAndClaim(f.tools, f.a, ['file:src/pay.ts=MODIFY']);

    const report = analyse(f.ledger, {
      intent: id,
      changed: ['src/pay.ts', 'src/config.ts'],
    });
    assert.ok(report);
    const t = report.drift.find((d) => d.kind === 'trespass');
    assert.ok(t, 'a file held by another agent must not be reported as plain undeclared');
    assert.equal(t.normKey, 'file:src/config.ts');
    assert.equal(t.holder, 'agent_b');
    assert.equal(t.holderAgentId, f.b);

    const out = render(ui(), report, Date.now());
    assert.match(out.text, /TRESPASS/);
    assert.match(out.text, /held by agent_b/);
    assert.equal(out.code, 1);
  } finally {
    f.dispose();
  }
});

test('an agent is never accused of trespassing on itself', async () => {
  // A scope the same agent holds under another intent is still its own.
  const f = await fixture();
  try {
    await declareAndClaim(f.tools, f.a, ['file:src/other.ts=MODIFY'], 'a parallel task');
    const id = await declareAndClaim(f.tools, f.a, ['file:src/pay.ts=MODIFY']);

    const report = analyse(f.ledger, {
      intent: id,
      changed: ['src/pay.ts', 'src/other.ts'],
    });
    assert.ok(report);
    assert.equal(
      report.drift.filter((d) => d.kind === 'trespass').length,
      0,
      'accusing an agent of overwriting itself would make the report untrustworthy',
    );
    assert.deepEqual(
      report.drift.map((d) => d.kind),
      ['undeclared'],
    );
  } finally {
    f.dispose();
  }
});

test('trespass sorts above undeclared above unused, and the order is stable', async () => {
  // Unstable ordering would make this useless in CI: the diff of two reports
  // on identical input would never settle.
  const f = await fixture();
  try {
    await declareAndClaim(f.tools, f.b, ['file:held.ts=MODIFY'], 'theirs');
    const id = await declareAndClaim(f.tools, f.a, [
      'file:declared-unused.ts=MODIFY',
      'file:zzz-unused.ts=MODIFY',
    ]);
    const changed = ['held.ts', 'bbb-new.ts', 'aaa-new.ts'];

    const once = analyse(f.ledger, { intent: id, changed });
    const twice = analyse(f.ledger, { intent: id, changed });
    assert.ok(once && twice);
    assert.deepEqual(once.drift, twice.drift, 'two identical runs must agree exactly');
    assert.deepEqual(once.drift.map((d) => d.kind), [
      'trespass',
      'undeclared',
      'undeclared',
      'unused',
      'unused',
    ]);
    // Alphabetical inside each group.
    assert.deepEqual(
      once.drift.filter((d) => d.kind === 'undeclared').map((d) => d.normKey),
      ['file:aaa-new.ts', 'file:bbb-new.ts'],
    );
  } finally {
    f.dispose();
  }
});

test('scopes it cannot map are named, not silently passed over', async () => {
  // A verifier that quietly ignores two thirds of the scope kinds is worse
  // than one that admits the gap: the first teaches people to trust a check
  // that is not happening.
  const f = await fixture();
  try {
    const id = await declareAndClaim(f.tools, f.a, [
      'file:src/pay.ts=MODIFY',
      'symbol:PaymentService=EXTEND',
      'interface:Gateway=REPLACE',
    ]);
    const report = analyse(f.ledger, { intent: id, changed: ['src/pay.ts'] });
    assert.ok(report);
    assert.equal(report.clean, true, 'the file scope did match');
    assert.equal(report.unmappable.length, 2);

    const out = render(ui(), report, Date.now());
    assert.match(out.text, /PATHS MATCH/);
    assert.match(out.text, /Path-only check/);
    assert.match(out.text, /not checked: 2 scopes/, 'a clean run must still disclose the gap');
    assert.match(out.text, /symbol:PaymentService/);
    assert.match(out.text, /containment analysis/);
  } finally {
    f.dispose();
  }
});

test('an unknown intent is null rather than a false clean report', async () => {
  const f = await fixture();
  try {
    assert.equal(analyse(f.ledger, { intent: 'no-such-intent', changed: [] }), null);
  } finally {
    f.dispose();
  }
});

test('an intent with nothing declared and nothing changed is clean', async () => {
  const f = await fixture();
  try {
    const intent = await f.tools.declareIntent({
      agent_id: f.a,
      summary: 'symbol work only',
      scopes: ['symbol:Thing=EXTEND'],
    });
    const report = analyse(f.ledger, { intent: intent.data.intent_id, changed: [] });
    assert.ok(report);
    assert.equal(report.checked.length, 0);
    assert.equal(report.clean, true);
  } finally {
    f.dispose();
  }
});

// -------------------------------------------------------------- the plumbing

test('changedFiles reads git name-only output, and defaults to the index', () => {
  const calls: string[][] = [];
  const run = (args: readonly string[]): string => {
    calls.push([...args]);
    return 'src/a.ts\r\nsrc/b.ts\n\n  src/c.ts  \n';
  };

  const staged = changedFiles(run, null);
  assert.deepEqual(staged, ['src/a.ts', 'src/b.ts', 'src/c.ts'], 'blank and padded lines are dropped');
  assert.deepEqual(calls[0], ['diff', '--name-only', '--diff-filter=ACMRD', '--cached']);

  changedFiles(run, 'main...HEAD');
  assert.deepEqual(calls[1], ['diff', '--name-only', '--diff-filter=ACMRD', 'main...HEAD']);
});

test('parseDeclared reports a malformed scope rather than dropping it', () => {
  const ok = parseDeclared(['file:a.ts=MODIFY']);
  assert.deepEqual(ok.keys, ['file:a.ts']);
  assert.deepEqual(ok.errors, []);

  const bad = parseDeclared(['not a scope at all']);
  assert.equal(bad.keys.length, 0);
  assert.equal(bad.errors.length, 1);
});
