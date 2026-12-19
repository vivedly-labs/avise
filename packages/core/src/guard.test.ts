import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bearsOn,
  decideGuard,
  GUARD_EXIT,
  overrideHealth,
  OVERRIDE_RATE_EMERGENCY,
  type GuardFacts,
} from './guard.js';
import { parseScope } from './scope.js';
import type { HeldScope } from './types.js';

function held(over: {
  key: string;
  agentId: string;
  operation?: string;
}): HeldScope {
  return {
    claimId: `claim-${over.key}`,
    agentId: over.agentId,
    agentName: over.agentId,
    intentId: 'intent-1',
    intentSummary: 'a plan',
    scope: parseScope(`${over.key}=${over.operation ?? 'MODIFY'}`),
    status: 'held',
    grantedAt: 0,
    expiresAt: 1_000,
  };
}

function facts(over: Partial<GuardFacts> = {}): GuardFacts {
  return {
    normKey: 'file:src/pay.ts',
    relPath: 'src/pay.ts',
    agentId: 'a',
    bearing: [],
    allowPatterns: [],
    ...over,
  };
}

// --------------------------------------------------------- the exit contract

test('the exit codes keep a refusal distinct from an undecided verdict', () => {
  // The two hooks treat them differently, so collapsing them would make the
  // commit hook either useless or dangerous depending on which way it guessed.
  assert.notEqual(GUARD_EXIT.refused, GUARD_EXIT.undecided);
  assert.equal(GUARD_EXIT.allowed, 0, '0 is the only code that means permission');
  assert.notEqual(GUARD_EXIT.usage, GUARD_EXIT.allowed);
});

// -------------------------------------------------------------- containment

test('a claim bears on its own key and on keys beneath it, never above', () => {
  assert.equal(bearsOn('file:src/pay.ts', 'file:src/pay.ts'), 'exact');
  assert.equal(bearsOn('file:src', 'file:src/pay.ts'), 'ancestor');
  // The dangerous direction: one file's claim must not license the tree.
  assert.equal(bearsOn('file:src/pay.ts', 'file:src'), null);
  assert.equal(bearsOn('file:srcx', 'file:src/pay.ts'), null);
});

// ---------------------------------------------------------------- decisions

test('a claimed write is allowed', () => {
  const d = decideGuard(facts({ bearing: [held({ key: 'file:src/pay.ts', agentId: 'a' })] }));
  assert.ok(d.allowed);
  assert.equal(d.reason, 'claim-exact');
});

test('a directory claim covers a file under it, and says so', () => {
  const d = decideGuard(facts({ bearing: [held({ key: 'file:src', agentId: 'a' })] }));
  assert.ok(d.allowed);
  assert.equal(d.reason, 'claim-ancestor');
});

test('an unclaimed write is refused', () => {
  const d = decideGuard(facts());
  assert.ok(!d.allowed, 'this is the asymmetry: a write with no claim fails closed');
  assert.equal(d.reason, 'unclaimed');
});

test("someone else's claim is refused, and the holder is named", () => {
  const d = decideGuard(facts({ bearing: [held({ key: 'file:src/pay.ts', agentId: 'b' })] }));
  assert.ok(!d.allowed);
  assert.equal(d.reason, 'held-by-other');
  assert.equal(d.others[0]?.agentId, 'b');
});

test('an unregistered agent is refused, not exempted', () => {
  // "I do not know who you are" is not a reason to approve a write.
  const d = decideGuard(facts({ agentId: null }));
  assert.ok(!d.allowed);
  assert.equal(d.reason, 'unknown-agent');
});

test('a policy-exempted path is allowed and names the pattern that did it', () => {
  const d = decideGuard(
    facts({ relPath: 'package-lock.json', normKey: 'file:package-lock.json', allowPatterns: ['*.json'] }),
  );
  assert.ok(d.allowed);
  assert.equal(d.reason, 'policy-allow');
  assert.equal(d.pattern, '*.json');
});

test("a policy exemption outranks another agent's claim on the same path", () => {
  // A lockfile has no author to coordinate with. Refusing it because someone
  // else's `npm install` claimed it is exactly the noise the valve removes.
  const d = decideGuard(
    facts({
      relPath: 'package-lock.json',
      normKey: 'file:package-lock.json',
      allowPatterns: ['package-lock.json'],
      bearing: [held({ key: 'file:package-lock.json', agentId: 'b' })],
    }),
  );
  assert.ok(d.allowed);
  assert.equal(d.reason, 'policy-allow');
});

test('a path one directory outside the pattern is still refused', () => {
  const d = decideGuard(
    facts({ relPath: 'src/dist.ts', normKey: 'file:src/dist.ts', allowPatterns: ['dist/**'] }),
  );
  assert.ok(!d.allowed);
});

test('an exact claim is preferred over an ancestor when the agent holds both', () => {
  const d = decideGuard(
    facts({
      bearing: [held({ key: 'file:src', agentId: 'a' }), held({ key: 'file:src/pay.ts', agentId: 'a' })],
    }),
  );
  assert.equal(d.reason, 'claim-exact');
});

// ----------------------------------------------------------- override health

test('no observations is "not measured", never a 0% override rate', () => {
  // Reporting zero here would be the most flattering possible lie: it means
  // the hook is not installed, not that everybody complied.
  const h = overrideHealth({ allowed: 0, blocked: 0, skipped: 0, policyAllowed: 0 });
  assert.equal(h.rate, null);
  assert.equal(h.emergency, false);
});

test('the rate is overrides over refusals, and fires above the threshold', () => {
  const healthy = overrideHealth({ allowed: 90, blocked: 9, skipped: 1, policyAllowed: 0 });
  assert.equal(healthy.rate, 0.1);
  assert.equal(healthy.emergency, false);

  const broken = overrideHealth({ allowed: 10, blocked: 5, skipped: 5, policyAllowed: 0 });
  assert.equal(broken.rate, 0.5);
  assert.ok(broken.emergency, 'half the refusals rejected means the matrix is wrong');
  assert.ok(OVERRIDE_RATE_EMERGENCY < 0.5);
});

test('policy allowances do not push the override rate up', () => {
  // Otherwise a repository that honestly exempts its lockfiles sits
  // permanently in the red, and an alarm that is always on is never read.
  const h = overrideHealth({ allowed: 2, blocked: 2, skipped: 0, policyAllowed: 500 });
  assert.equal(h.rate, 0);
  assert.equal(h.emergency, false);
  assert.equal(h.counts.policyAllowed, 500);
});

test('writes observed but no refusals is a measured 0%, not "not measured"', () => {
  const h = overrideHealth({ allowed: 5, blocked: 0, skipped: 0, policyAllowed: 0 });
  assert.equal(h.rate, null, 'with no refusals there is no ratio to report');
  assert.equal(h.decisions, 0);
});
