import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SHAPE_ALIASES,
  SHAPE_FORMS,
  ShapeParseError,
  compareShapes,
  looksLikeShape,
  parseShape,
  sampleShape,
  shapeFormPairs,
} from './shape.js';

test('every shape form parses and renders canonically', () => {
  const table: ReadonlyArray<readonly [string, string]> = [
    ['number', 'number'],
    ['string', 'string'],
    ['bool', 'bool'],
    ['enum(pending,settled,failed)', 'enum(failed,pending,settled)'],
    ['code(504)', 'code(504)'],
  ];
  for (const [input, rendered] of table) {
    assert.equal(parseShape(input).rendered, rendered, input);
  }
});

test('the alias table makes trivial spelling differences agreement', () => {
  for (const [alias, form] of Object.entries(SHAPE_ALIASES)) {
    assert.equal(parseShape(alias).form, form, alias);
    assert.equal(parseShape(alias.toUpperCase()).form, form, alias);
  }
  assert.deepEqual(parseShape('boolean'), parseShape('bool'));
  assert.deepEqual(parseShape('integer'), parseShape('number'));
});

test('an enum is a set: order, duplicates and case are all agreement', () => {
  const canonical = parseShape('enum(pending,settled)').rendered;
  for (const spelling of [
    'enum(settled,pending)',
    'enum(pending,settled,pending)',
    'enum(Pending, Settled)',
    'enum( pending , settled )',
  ]) {
    assert.equal(parseShape(spelling).rendered, canonical, spelling);
    assert.equal(compareShapes(parseShape(spelling), parseShape('enum(pending,settled)')).outcome, 'identical');
  }
});

test('malformed shapes carry a repair hint rather than a stack trace', () => {
  const table: ReadonlyArray<readonly [string, RegExp]> = [
    ['', /empty/],
    ['numbr', /unknown shape/],
    ['enum()', /no members/],
    ['enum( , )', /no members/],
    ['code(abc)', /must be a number/],
    ['tuple(a,b)', /unknown shape/],
  ];
  for (const [input, message] of table) {
    assert.throws(
      () => parseShape(input),
      (err: unknown) => {
        assert.ok(err instanceof ShapeParseError, `${input} threw the wrong error type`);
        assert.match(err.message, message, input);
        assert.ok(err.hint.length > 0, `${input} has no hint`);
        return true;
      },
      input,
    );
  }
});

test('an empty enum is a parse error, never a shape that agrees with everything', () => {
  assert.throws(() => parseShape('enum()'), ShapeParseError);
});

test('looksLikeShape separates a shape from an operation', () => {
  for (const shape of ['number', 'string', 'bool', 'boolean', 'enum(a,b)', 'code(504)', 'CODE(504)']) {
    assert.ok(looksLikeShape(shape), shape);
  }
  for (const operation of ['READ', 'MODIFY', 'EXTEND', 'REPLACE', 'DELETE', 'RENAME']) {
    assert.equal(looksLikeShape(operation), false, operation);
  }
});

test('no shape form or alias is spelled like an operation', () => {
  // The disambiguation rule in parseDeclaration depends on this, so it is
  // asserted rather than assumed: adding a shape called RENAME would make the
  // grammar ambiguous and this test is what stops it.
  const operations = new Set(['read', 'modify', 'extend', 'replace', 'delete', 'rename']);
  for (const spelling of [...SHAPE_FORMS, ...Object.keys(SHAPE_ALIASES)]) {
    assert.equal(operations.has(spelling.toLowerCase()), false, spelling);
  }
});

// The comparison table, walked exhaustively the way the 6x6 operation matrix
// is walked: a form added without a row fails here rather than quietly
// returning an answer.

test('the comparison is total over all 25 shape-form pairs', () => {
  const pairs = shapeFormPairs();
  assert.equal(pairs.length, SHAPE_FORMS.length * SHAPE_FORMS.length);
  assert.equal(pairs.length, 25);
  for (const [a, b] of pairs) {
    const result = compareShapes(sampleShape(a), sampleShape(b));
    assert.ok(
      ['identical', 'type-mismatch', 'enum-divergence', 'parameter-divergence'].includes(result.outcome),
      `${a} vs ${b} gave ${result.outcome}`,
    );
  }
});

test('same form is identical, different forms are a type mismatch', () => {
  for (const [a, b] of shapeFormPairs()) {
    const result = compareShapes(sampleShape(a), sampleShape(b));
    if (a === b) {
      assert.equal(result.outcome, 'identical', `${a} vs ${b}`);
    } else {
      assert.equal(result.outcome, 'type-mismatch', `${a} vs ${b}`);
    }
  }
});

test('the comparison is symmetric in its verdict', () => {
  for (const [a, b] of shapeFormPairs()) {
    assert.equal(
      compareShapes(sampleShape(a), sampleShape(b)).outcome,
      compareShapes(sampleShape(b), sampleShape(a)).outcome,
      `${a} vs ${b} is asymmetric`,
    );
  }
});

test('enum divergence carries the symmetric difference both ways round', () => {
  const mine = parseShape('enum(pending,settled,failed)');
  const theirs = parseShape('enum(pending,settled,refunded)');
  const result = compareShapes(mine, theirs);
  assert.equal(result.outcome, 'enum-divergence');
  if (result.outcome !== 'enum-divergence') return;
  assert.deepEqual([...result.onlyA], ['failed']);
  assert.deepEqual([...result.onlyB], ['refunded']);

  const swapped = compareShapes(theirs, mine);
  assert.equal(swapped.outcome, 'enum-divergence');
  if (swapped.outcome !== 'enum-divergence') return;
  assert.deepEqual([...swapped.onlyA], ['refunded']);
  assert.deepEqual([...swapped.onlyB], ['failed']);
});

test('a subset enum is divergence, not agreement and not a warning', () => {
  // enum(a,b) against enum(a,b,c) is still two contracts for one name. The
  // message has to say which member is missing on which side.
  const result = compareShapes(parseShape('enum(a,b)'), parseShape('enum(a,b,c)'));
  assert.equal(result.outcome, 'enum-divergence');
  if (result.outcome !== 'enum-divergence') return;
  assert.deepEqual([...result.onlyA], []);
  assert.deepEqual([...result.onlyB], ['c']);
});

test('same family with different parameters is parameter divergence', () => {
  assert.equal(compareShapes(parseShape('code(504)'), parseShape('code(500)')).outcome, 'parameter-divergence');
  assert.equal(compareShapes(parseShape('code(504)'), parseShape('code(504)')).outcome, 'identical');
});

test('the comparison is deterministic across repeated calls', () => {
  for (const [a, b] of shapeFormPairs()) {
    const first = compareShapes(sampleShape(a), sampleShape(b));
    for (let i = 0; i < 5; i += 1) {
      assert.deepEqual(compareShapes(sampleShape(a), sampleShape(b)), first, `${a} vs ${b}`);
    }
  }
});
