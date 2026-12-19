// Property-based tests for the referee.
//
// The example tests next door check that specific pairs give specific
// verdicts. These check that properties hold across the whole input space,
// including inputs nobody thought to write down. For a referee whose entire
// value is being deterministic and total, that is the right shape of test:
// a single input that makes it throw, or disagree with itself, is a bug that
// no amount of example coverage would have found.
//
// This is also what OpenSSF Scorecard counts as fuzzing for TypeScript.

import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';

import { CONTRACT_KINDS, OPERATIONS, SCOPE_KINDS } from './types.js';
import { verdictFor } from './matrix.js';
import {
  parseScope,
  parseDeclaration,
  overlaps,
  nullResolver,
  ScopeParseError,
} from './scope.js';
import {
  checkContract,
  evaluateContracts,
  nearMiss,
  parseContract,
  ContractParseError,
} from './contract.js';
import { compareShapes, parseShape, ShapeParseError } from './shape.js';
import { contractKey, normalizeIdentifier } from './normalize.js';

const anOperation = fc.constantFrom(...OPERATIONS);
const aKind = fc.constantFrom(...SCOPE_KINDS);
const VERDICTS = new Set(['ok', 'warn', 'block']);

test('the matrix is total: every pair of operations yields a usable verdict', () => {
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      const r = verdictFor(a, b);
      assert.ok(VERDICTS.has(r.verdict), `verdict out of range: ${r.verdict}`);
      assert.ok(r.rule.length > 0, 'rule id must not be empty');
      assert.ok(r.reason.length > 0, 'reason must not be empty');
    }),
    { numRuns: 500 },
  );
});

test('the matrix is deterministic: the same pair always gives the same answer', () => {
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      const first = verdictFor(a, b);
      for (let i = 0; i < 5; i += 1) {
        assert.deepEqual(verdictFor(a, b), first);
      }
    }),
    { numRuns: 300 },
  );
});

test('the matrix is symmetric: who declared first does not change whether it conflicts', () => {
  // Measured, not assumed: all 36 cells agree in both directions today. If a
  // future rule makes order matter, that is a design change and this test is
  // where it should be argued, not a line in a diff nobody reads.
  fc.assert(
    fc.property(anOperation, anOperation, (a, b) => {
      assert.equal(verdictFor(a, b).verdict, verdictFor(b, a).verdict);
    }),
    { numRuns: 500 },
  );
});

test('READ never blocks anything, in either position', () => {
  // Two agents reading cannot corrupt each other, and a reader must never be
  // the reason a writer is refused. This is the under-block bias as a rule
  // rather than as a comment.
  fc.assert(
    fc.property(anOperation, (other) => {
      assert.notEqual(verdictFor('READ', other).verdict, 'block');
      assert.notEqual(verdictFor(other, 'READ').verdict, 'block');
    }),
    { numRuns: 200 },
  );
});

test('parseScope either returns a Scope or throws ScopeParseError, for any string at all', () => {
  // The fuzzing property. parseScope takes text from an agent, which means it
  // takes text from a model, which means it takes anything. A TypeError or a
  // RangeError escaping from here would surface as a crashed MCP server
  // rather than as a refusal the agent can read and act on.
  fc.assert(
    fc.property(fc.string({ maxLength: 200 }), (raw) => {
      try {
        const s = parseScope(raw);
        assert.ok(SCOPE_KINDS.includes(s.kind));
        assert.ok(OPERATIONS.includes(s.operation));
        assert.equal(typeof s.normKey, 'string');
      } catch (e) {
        assert.ok(
          e instanceof ScopeParseError,
          `parseScope(${JSON.stringify(raw)}) threw ${(e as Error)?.constructor?.name}: ${(e as Error)?.message}`,
        );
      }
    }),
    { numRuns: 2000 },
  );
});

test('parseScope survives adversarial shapes around its delimiters', () => {
  // Generated text rarely hits ':' and '=' by chance, and those are exactly
  // where the parser splits. Build strings that are mostly delimiters.
  const nasty = fc.stringMatching(/^[:=a-z/.\s-]{0,60}$/);
  fc.assert(
    fc.property(nasty, (raw) => {
      try {
        parseScope(raw);
      } catch (e) {
        assert.ok(e instanceof ScopeParseError, `unexpected ${(e as Error)?.constructor?.name} for ${JSON.stringify(raw)}`);
      }
    }),
    { numRuns: 2000 },
  );
});

test('a well-formed scope always parses, and keeps the kind and operation it was given', () => {
  fc.assert(
    fc.property(aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,40}$/), anOperation, (kind, key, op) => {
      const s = parseScope(`${kind}:${key}=${op}`);
      assert.equal(s.kind, kind);
      assert.equal(s.operation, op);
    }),
    { numRuns: 1000 },
  );
});

test('overlaps is reflexive and symmetric', () => {
  const aScope = fc
    .tuple(aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,30}$/), anOperation)
    .map(([k, key, op]) => parseScope(`${k}:${key}=${op}`));

  fc.assert(
    fc.property(aScope, (s) => {
      assert.equal(overlaps(s, s, nullResolver), true, 'a scope must overlap itself');
    }),
    { numRuns: 500 },
  );

  fc.assert(
    fc.property(aScope, aScope, (a, b) => {
      assert.equal(overlaps(a, b, nullResolver), overlaps(b, a, nullResolver));
    }),
    { numRuns: 1000 },
  );
});

test('scopes of different kinds never overlap, whatever their keys', () => {
  fc.assert(
    fc.property(aKind, aKind, fc.stringMatching(/^[A-Za-z0-9_./-]{1,30}$/), (k1, k2, key) => {
      fc.pre(k1 !== k2);
      const a = parseScope(`${k1}:${key}=MODIFY`);
      const b = parseScope(`${k2}:${key}=MODIFY`);
      assert.equal(overlaps(a, b, nullResolver), false);
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------- contracts

const aShape = fc.constantFrom('number', 'string', 'bool', 'enum(a,b)', 'enum(b,c)', 'code(504)', 'code(500)');

/**
 * Identifiers built to collide: a small alphabet of tokens, assembled with the
 * separators and cases agents actually use. Random strings would almost never
 * land near each other, so they would test the parser and not the check.
 */
const aToken = fc.constantFrom(
  'retry', 'retries', 'count', 'counts', 'cnt', 'max', 'min', 'msg', 'message',
  'id', 'ids', 'cfg', 'config', 'num', 'number', 'status', 'source', 'target',
  'user', 'payment', 'paymet', 'first', 'last', 'in', 'out', 'req', 'res',
);

const anIdentifier = fc
  .tuple(fc.array(aToken, { minLength: 1, maxLength: 3 }), fc.constantFrom('camel', 'snake', 'upper'))
  .map(([tokens, style]) => {
    if (style === 'snake') return tokens.join('_');
    if (style === 'upper') return tokens.join('_').toUpperCase();
    return tokens
      .map((token, i) => (i === 0 ? token : `${token[0]!.toUpperCase()}${token.slice(1)}`))
      .join('');
  });

const aQualified = fc
  .tuple(fc.option(fc.constantFrom('Cfg', 'PaymentConfig', 'User'), { nil: undefined }), anIdentifier)
  .map(([parent, leaf]) => (parent === undefined ? leaf : `${parent}.${leaf}`));

const aContractKind = fc.constantFrom(...CONTRACT_KINDS);

const aDeclaration = fc
  .tuple(aContractKind, aQualified, aShape)
  .map(([kind, identifier, shape]) => parseContract(`${kind}:${identifier}=${shape}`));

test('near-miss never blocks: no input, ever, produces a block from check 4', () => {
  // The claim this feature rests on is universal, so the test has to be too.
  // Over-blocking is the failure mode that gets a tool uninstalled, and a
  // single input that blocks on two different names is that failure.
  fc.assert(
    fc.property(aDeclaration, aDeclaration, (a, b) => {
      const result = nearMiss(a, b);
      if (!result.near) return;
      assert.notEqual(a.contractKey, b.contractKey, 'a near miss must be two different names');
      const finding = checkContract(a, b);
      assert.ok(finding !== null, 'a near miss must produce a finding');
      assert.equal(finding.verdict, 'warn', `${a.identifier} vs ${b.identifier} escalated`);
    }),
    { numRuns: 2000 },
  );
});

test('a block always means the two declarations named the same thing', () => {
  // The other half of the same guarantee, read from the block's side: if the
  // identity keys differ, nothing may block — whatever the shapes say.
  fc.assert(
    fc.property(aDeclaration, aDeclaration, (a, b) => {
      const finding = checkContract(a, b);
      if (finding === null || finding.verdict !== 'block') return;
      assert.equal(a.contractKey, b.contractKey, `blocked on ${a.identifier} vs ${b.identifier}`);
    }),
    { numRuns: 2000 },
  );
});

test('near-miss is symmetric and reflexively silent', () => {
  fc.assert(
    fc.property(aDeclaration, aDeclaration, (a, b) => {
      assert.equal(nearMiss(a, b).near, nearMiss(b, a).near, `${a.identifier} vs ${b.identifier}`);
      assert.equal(nearMiss(a, a).near, false, 'an identifier is not a near miss of itself');
    }),
    { numRuns: 1000 },
  );
});

test('the shape comparison is total, symmetric in outcome, and deterministic', () => {
  fc.assert(
    fc.property(aShape, aShape, (left, right) => {
      const a = parseShape(left);
      const b = parseShape(right);
      const first = compareShapes(a, b);
      assert.ok(
        ['identical', 'type-mismatch', 'enum-divergence', 'parameter-divergence'].includes(first.outcome),
        `outcome out of range: ${first.outcome}`,
      );
      assert.equal(compareShapes(b, a).outcome, first.outcome, `${left} vs ${right} is asymmetric`);
      assert.deepEqual(compareShapes(a, b), first);
      // Agreement is exactly equal renderings, never a near-enough judgement.
      assert.equal(first.outcome === 'identical', a.rendered === b.rendered);
    }),
    { numRuns: 1000 },
  );
});

test('the contract evaluator is total: every pair of declarations yields a usable verdict', () => {
  fc.assert(
    fc.property(aDeclaration, aDeclaration, (mine, theirs) => {
      const result = evaluateContracts([mine], [
        { agentId: 'agent_a', agentName: 'agent_a', intentId: 'i', declaration: theirs, declaredAt: 0 },
      ]);
      assert.ok(VERDICTS.has(result.verdict), `verdict out of range: ${result.verdict}`);
      for (const conflict of result.conflicts) {
        assert.ok(conflict.rule.length > 0, 'rule id must not be empty');
        assert.ok(conflict.reason.length > 0, 'reason must not be empty');
        assert.notEqual(conflict.verdict, 'ok', 'an ok is not a conflict');
      }
      if (result.verdict === 'ok') assert.equal(result.conflicts.length, 0);
    }),
    { numRuns: 1000 },
  );
});

test('normalization is deterministic, and settles after one pass', () => {
  // Stability is asserted per token, which is the unit the tables act on. The
  // joined form is a comparison key rather than an identifier, and feeding it
  // back in is not something the referee ever does: `retryRes` normalizes to
  // `retryres`, which as a single token would singularize again.
  fc.assert(
    fc.property(aQualified, (identifier) => {
      const once = normalizeIdentifier(identifier);
      assert.deepEqual(normalizeIdentifier(identifier), once);
      for (const token of once.tokens) {
        assert.equal(
          normalizeIdentifier(token).normalized,
          token,
          `token "${token}" is not stable under normalization`,
        );
      }
      assert.equal(contractKey(identifier), contractKey(identifier.toLowerCase()));
      assert.equal(once.key, contractKey(identifier));
    }),
    { numRuns: 1000 },
  );
});

test('parseDeclaration is total: a declaration either parses or carries a hint', () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 40 }), (raw) => {
      try {
        parseDeclaration(raw);
      } catch (err) {
        assert.ok(
          err instanceof ScopeParseError ||
            err instanceof ContractParseError ||
            err instanceof ShapeParseError,
          `unexpected error type for ${JSON.stringify(raw)}: ${String(err)}`,
        );
        assert.ok((err as { hint: string }).hint.length > 0, 'every parse error carries a hint');
      }
    }),
    { numRuns: 1000 },
  );
});
