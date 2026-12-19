import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ABBREVIATIONS,
  NEAR_MISS_MAX_CHAR_EDITS,
  NEAR_MISS_MAX_TOKEN_EDITS,
  OPPOSITIONS,
  areOpposites,
  contractKey,
  levenshtein,
  normalizeIdentifier,
  singularize,
  tokenize,
} from './normalize.js';

// The identity half. Conservative on purpose: equality here is the only thing
// that may lead to a block, so it must only ever mean "the same name".

test('the identity key folds case and separators and nothing else', () => {
  const table: ReadonlyArray<readonly [string, string]> = [
    ['PaymentConfig.retryCount', 'paymentconfig.retrycount'],
    ['payment_config.retry_count', 'paymentconfig.retrycount'],
    ['payment-config.retry-count', 'paymentconfig.retrycount'],
    ['  PaymentConfig.retryCount  ', 'paymentconfig.retrycount'],
    ['PAYMENT_TIMEOUT', 'paymenttimeout'],
    ['FEATURE_RETRY', 'featureretry'],
    ['PaymentStatus', 'paymentstatus'],
  ];
  for (const [input, expected] of table) {
    assert.equal(contractKey(input), expected, input);
  }
});

test('the identity key does NOT singularize or expand abbreviations', () => {
  // This is the whole safety argument: userId and userIds are different names,
  // so a shape disagreement between them can never reach a block.
  assert.notEqual(contractKey('User.userId'), contractKey('User.userIds'));
  assert.notEqual(contractKey('Cfg.retryCnt'), contractKey('Cfg.retryCount'));
});

// The similarity half.

test('tokenize splits camel case, separators, acronyms and digit runs', () => {
  const table: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['retryCount', ['retry', 'count']],
    ['retry_count', ['retry', 'count']],
    ['retry-count', ['retry', 'count']],
    ['RetryCount', ['retry', 'count']],
    ['HTTPStatusCode', ['http', 'status', 'code']],
    ['v2Retry', ['v', '2', 'retry']],
    ['v2_retry', ['v', '2', 'retry']],
    ['PAYMENT_TIMEOUT', ['payment', 'timeout']],
    ['a', ['a']],
  ];
  for (const [input, expected] of table) {
    assert.deepEqual([...tokenize(input)], [...expected], input);
  }
});

test('singularize fires at most one fixed rule', () => {
  const table: ReadonlyArray<readonly [string, string]> = [
    ['counts', 'count'],
    ['retries', 'retry'],
    ['batches', 'batch'],
    ['flashes', 'flash'],
    ['boxes', 'box'],
    ['ids', 'id'],
    ['addresses', 'address'],
  ];
  for (const [input, expected] of table) {
    assert.equal(singularize(input), expected, input);
  }
});

test('singularize leaves words that only look plural', () => {
  // `status` becoming `statu` would stop every status field matching itself.
  for (const word of ['status', 'bonus', 'basis', 'chaos', 'alias', 'data', 'meta', 'always']) {
    assert.equal(singularize(word), word, word);
  }
});

test('singularize never produces a stub', () => {
  for (const word of ['as', 'is', 'us', 's', 'es']) {
    assert.ok(singularize(word).length >= 1, word);
  }
});

test('the abbreviation table is the documented five and nothing else', () => {
  assert.deepEqual(ABBREVIATIONS, {
    num: 'number',
    cfg: 'config',
    cnt: 'count',
    msg: 'message',
    retries: 'retry',
  });
});

test('max and min are deliberately absent from the abbreviation table', () => {
  // Conflating them would make every bounded pair in a codebase look wrong.
  assert.equal(ABBREVIATIONS['max'], undefined);
  assert.equal(ABBREVIATIONS['min'], undefined);
  assert.equal(normalizeIdentifier('maxRetry').normalized, 'maxretry');
  assert.equal(normalizeIdentifier('minRetry').normalized, 'minretry');
});

test('normalization runs in the documented order: tokens, singular, abbreviation', () => {
  const table: ReadonlyArray<readonly [string, string]> = [
    ['retryCount', 'retrycount'],
    ['retry_counts', 'retrycount'],
    ['retryCnt', 'retrycount'],
    ['retries', 'retry'],
    ['msgIds', 'messageid'],
    ['cfgNum', 'confignumber'],
  ];
  for (const [input, expected] of table) {
    assert.equal(normalizeIdentifier(input).normalized, expected, input);
  }
});

test('the parent is kept separate from the leaf', () => {
  const normalized = normalizeIdentifier('PaymentConfig.retryCount');
  assert.equal(normalized.parent, 'paymentconfig');
  assert.deepEqual([...normalized.tokens], ['retry', 'count']);

  const root = normalizeIdentifier('PAYMENT_TIMEOUT');
  assert.equal(root.parent, '');
  assert.deepEqual([...root.tokens], ['payment', 'timeout']);

  const deep = normalizeIdentifier('a.b.c');
  assert.equal(deep.parent, 'a.b');
});

test('normalization is deterministic and idempotent on its own output', () => {
  for (const id of ['retryCount', 'PaymentConfig.retry_cnt', 'HTTPStatusCode', 'msgIds']) {
    const once = normalizeIdentifier(id);
    assert.deepEqual(normalizeIdentifier(id), once, id);
    assert.equal(normalizeIdentifier(once.normalized).normalized, once.normalized, id);
  }
});

test('the opposition table is symmetric and has no self-pairs', () => {
  for (const [a, b] of OPPOSITIONS) {
    assert.notEqual(a, b, `${a} is its own opposite`);
    assert.ok(areOpposites(a, b), `${a}/${b}`);
    assert.ok(areOpposites(b, a), `${b}/${a} must be symmetric`);
  }
  assert.equal(areOpposites('retry', 'count'), false);
});

test('the opposition table survives normalization', () => {
  // A pair that normalizes apart would never be compared, so the entry would
  // be dead weight that looked like protection.
  for (const [a, b] of OPPOSITIONS) {
    assert.equal(normalizeIdentifier(a).normalized, a, `${a} does not survive normalization`);
    assert.equal(normalizeIdentifier(b).normalized, b, `${b} does not survive normalization`);
  }
});

test('levenshtein is a metric on strings and on token sequences', () => {
  assert.equal(levenshtein('', ''), 0);
  assert.equal(levenshtein('abc', 'abc'), 0);
  assert.equal(levenshtein('abc', ''), 3);
  assert.equal(levenshtein('kitten', 'sitting'), 3);
  assert.equal(levenshtein('count', 'cnt'), 2);
  assert.equal(levenshtein(['retry', 'count'], ['retry', 'limit']), 1);
  assert.equal(levenshtein(['retry'], ['retry', 'count']), 1);
  assert.equal(levenshtein(['a', 'b'], ['b', 'a']), 2);
  // Symmetric.
  assert.equal(levenshtein('payment', 'paymet'), levenshtein('paymet', 'payment'));
});

test('the levenshtein cap is a short circuit, never a smaller answer', () => {
  assert.ok(levenshtein('kitten', 'sitting', 1) > 1);
  assert.equal(levenshtein('abc', 'abd', 1), 1);
  assert.equal(levenshtein('abc', 'abc', 0), 0);
});

test('both near-miss thresholds are documented constants at 1', () => {
  // Part of the published contract: a result quoted against a threshold that
  // moved silently is not a result.
  assert.equal(NEAR_MISS_MAX_TOKEN_EDITS, 1);
  assert.equal(NEAR_MISS_MAX_CHAR_EDITS, 1);
});
