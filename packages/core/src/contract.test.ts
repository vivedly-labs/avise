import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ContractParseError,
  NEAR_MISS_VERDICT,
  checkContract,
  evaluateContracts,
  isContractKind,
  looksLikeContract,
  nearMiss,
  parseContract,
} from './contract.js';
import { formatContractConflict } from './format.js';
import { parseDeclaration, parseDeclarations, parseScope, ScopeParseError } from './scope.js';
import { CONTRACT_KINDS, SCOPE_KINDS, type ContractDeclaration, type HeldContract } from './types.js';

const d = (raw: string): ContractDeclaration => parseContract(raw);

const held = (raw: string, agentId = 'agent_a'): HeldContract => ({
  agentId,
  agentName: agentId,
  intentId: 'intent_1',
  intentSummary: 'add retry handling to payments',
  declaration: d(raw),
  declaredAt: 1_000,
});

const verdictOf = (mine: string, theirs: string): string =>
  evaluateContracts([d(mine)], [held(theirs)]).verdict;

const ruleOf = (mine: string, theirs: string): string | undefined =>
  evaluateContracts([d(mine)], [held(theirs)]).conflicts[0]?.rule;

// --------------------------------------------------------------------- parsing

test('the four documented declaration forms parse', () => {
  const table: ReadonlyArray<readonly [string, string, string, string]> = [
    ['contract:PaymentConfig.retryCount=number', 'contract', 'contract:paymentconfig.retrycount', 'number'],
    [
      'contract:PaymentStatus=enum(pending,settled,failed)',
      'contract',
      'contract:paymentstatus',
      'enum(failed,pending,settled)',
    ],
    ['error:PAYMENT_TIMEOUT=code(504)', 'error', 'error:paymenttimeout', 'code(504)'],
    ['config:FEATURE_RETRY=bool', 'config', 'config:featureretry', 'bool'],
  ];
  for (const [raw, kind, key, rendered] of table) {
    const parsed = d(raw);
    assert.equal(parsed.kind, kind, raw);
    assert.equal(parsed.contractKey, key, raw);
    assert.equal(parsed.shape.rendered, rendered, raw);
    assert.equal(parsed.raw, raw);
  }
});

test('only the three documented kinds may carry a shape', () => {
  assert.deepEqual([...CONTRACT_KINDS], ['contract', 'error', 'config']);
  for (const kind of SCOPE_KINDS) {
    const expected = (['contract', 'error', 'config'] as readonly string[]).includes(kind);
    assert.equal(isContractKind(kind), expected, kind);
  }
});

test('a shape on a kind that cannot carry one is refused with the fix', () => {
  assert.throws(
    () => parseContract('file:src/pay.ts=number'),
    (err: unknown) => {
      assert.ok(err instanceof ContractParseError);
      assert.match(err.message, /cannot carry a shape/);
      assert.match(err.hint, /MODIFY/);
      return true;
    },
  );
});

test('every malformed declaration carries a repair hint', () => {
  const table: ReadonlyArray<readonly [string, RegExp]> = [
    ['', /empty/],
    ['contract:PaymentConfig.retryCount', /missing the =SHAPE suffix/],
    ['PaymentConfig.retryCount=number', /missing the kind: prefix/],
    ['contract:=number', /identifier is empty/],
    ['contract:___=number', /normalizes to nothing/],
  ];
  for (const [raw, message] of table) {
    assert.throws(
      () => parseContract(raw),
      (err: unknown) => {
        assert.ok(err instanceof ContractParseError, `${raw} threw the wrong type`);
        assert.match(err.message, message, raw);
        assert.ok(err.hint.length > 0, `${raw} has no hint`);
        return true;
      },
      raw,
    );
  }
});

test('the right-hand side decides: an operation is a scope, a shape is a contract', () => {
  assert.equal(parseDeclaration('file:src/pay.ts=MODIFY').type, 'scope');
  assert.equal(parseDeclaration('contract:PaymentConfig.retryCount=number').type, 'contract');
  // The new kinds are ordinary scope kinds too: an agent may MODIFY an
  // existing contract target rather than introduce a shape.
  assert.equal(parseDeclaration('contract:PaymentConfig=MODIFY').type, 'scope');
  assert.equal(parseDeclaration('error:PAYMENT_TIMEOUT=DELETE').type, 'scope');
  assert.equal(parseScope('contract:PaymentConfig=MODIFY').kind, 'contract');
});

test('parseDeclarations partitions and de-duplicates rather than failing', () => {
  const result = parseDeclarations([
    'file:src/pay.ts=MODIFY',
    'contract:PaymentConfig.retryCount=number',
    'contract:PaymentConfig.retryCount=number',
    'file:src/pay.ts=MODIFY',
    'contract:Broken=tuple(a,b)',
    'nonsense',
  ]);
  assert.equal(result.scopes.length, 1);
  assert.equal(result.contracts.length, 1);
  assert.equal(result.invalid.length, 2);
  for (const invalid of result.invalid) assert.ok(invalid.hint.length > 0);
});

test('a contract sent where a scope belongs says so, instead of "unknown operation"', () => {
  assert.ok(looksLikeContract('contract:PaymentConfig.retryCount=number'));
  assert.throws(
    () => parseScope('contract:PaymentConfig.retryCount=number'),
    (err: unknown) => {
      assert.ok(err instanceof ScopeParseError);
      assert.match(err.message, /is a shape, not an operation/);
      assert.match(err.hint, /contract declaration/);
      return true;
    },
  );
});

// ----------------------------------------------- check 1 and 2: shape conflicts

test('check: identical shapes are agreement, not collision', () => {
  // The most common case in a codebase where two agents read the same existing
  // type. Blocking it would be a false positive on the happy path.
  const table: ReadonlyArray<readonly [string, string]> = [
    ['contract:PaymentConfig.retryCount=number', 'contract:PaymentConfig.retryCount=number'],
    ['contract:PaymentConfig.retryCount=number', 'contract:payment_config.retry_count=number'],
    ['contract:PaymentConfig.retryCount=integer', 'contract:PaymentConfig.retryCount=number'],
    ['config:FEATURE_RETRY=boolean', 'config:FEATURE_RETRY=bool'],
    ['contract:PaymentStatus=enum(a,b)', 'contract:PaymentStatus=enum(b,a)'],
    ['error:PAYMENT_TIMEOUT=code(504)', 'error:PAYMENT_TIMEOUT=code(504)'],
  ];
  for (const [mine, theirs] of table) {
    assert.equal(verdictOf(mine, theirs), 'ok', `${mine} vs ${theirs}`);
  }
});

test('check: the same identifier with incompatible types blocks', () => {
  const table: ReadonlyArray<readonly [string, string, string]> = [
    [
      'contract:PaymentConfig.retryCount=number',
      'contract:PaymentConfig.retryCount=string',
      'contract-type-mismatch',
    ],
    ['config:FEATURE_RETRY=bool', 'config:FEATURE_RETRY=enum(on,off)', 'contract-type-mismatch'],
    ['contract:PaymentStatus=string', 'contract:PaymentStatus=enum(a,b)', 'contract-type-mismatch'],
    ['error:PAYMENT_TIMEOUT=code(504)', 'error:PAYMENT_TIMEOUT=number', 'contract-type-mismatch'],
    // Same family, different parameter.
    ['error:PAYMENT_TIMEOUT=code(504)', 'error:PAYMENT_TIMEOUT=code(500)', 'contract-shape-collision'],
  ];
  for (const [mine, theirs, rule] of table) {
    assert.equal(verdictOf(mine, theirs), 'block', `${mine} vs ${theirs}`);
    assert.equal(ruleOf(mine, theirs), rule, `${mine} vs ${theirs}`);
  }
});

test('check: separators and case do not let a type mismatch through', () => {
  // The identity key folds these, which is the point of folding them.
  for (const theirs of [
    'contract:payment_config.retry_count=string',
    'contract:PAYMENT_CONFIG.RETRY_COUNT=string',
    'contract:payment-config.retry-count=string',
  ]) {
    assert.equal(verdictOf('contract:PaymentConfig.retryCount=number', theirs), 'block', theirs);
  }
});

test('check: a block names both shapes, so the agent can act without another call', () => {
  const result = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCount=string')],
  );
  const conflict = result.conflicts[0]!;
  assert.match(conflict.reason, /`number`/);
  assert.match(conflict.reason, /`string`/);
  assert.match(conflict.reason, /agent_a/);
});

// ---------------------------------------------------- check 3: enum divergence

test('check: the same enum with different members blocks, listing both sides', () => {
  const result = evaluateContracts(
    [d('contract:PaymentStatus=enum(pending,settled,failed)')],
    [held('contract:PaymentStatus=enum(pending,settled,refunded)')],
  );
  assert.equal(result.verdict, 'block');
  const conflict = result.conflicts[0]!;
  assert.equal(conflict.rule, 'contract-enum-divergence');
  assert.match(conflict.reason, /only you declare `failed`/);
  assert.match(conflict.reason, /only agent_a declares `refunded`/);
});

test('check: a missing member is named, and the side it is missing from', () => {
  const result = evaluateContracts(
    [d('contract:PaymentStatus=enum(pending,settled)')],
    [held('contract:PaymentStatus=enum(pending,settled,refunded)')],
  );
  assert.equal(result.verdict, 'block');
  const reason = result.conflicts[0]!.reason;
  assert.match(reason, /only agent_a declares `refunded`/);
  assert.equal(/only you declare/.test(reason), false);
});

test('check: enum set semantics hold inside the referee, not only the parser', () => {
  for (const theirs of [
    'contract:PaymentStatus=enum(settled,pending)',
    'contract:PaymentStatus=enum(Pending,Settled)',
    'contract:PaymentStatus=enum(pending,settled,pending)',
  ]) {
    assert.equal(verdictOf('contract:PaymentStatus=enum(pending,settled)', theirs), 'ok', theirs);
  }
});

// ------------------------------------------------------- check 4: near-miss

/**
 * Pairs that should warn. Every one of them is a plausible way for two agents
 * to name one thing twice.
 */
const NEAR_MISS_CORPUS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  // Abbreviations and plurals: two identifiers, one normalized form.
  ['Cfg.retryCount', 'Cfg.retryCnt'],
  ['Cfg.retryCount', 'Cfg.retryCounts'],
  ['Cfg.retryCount', 'Cfg.retriesCount'],
  ['Cfg.messageId', 'Cfg.msgId'],
  ['Cfg.configNumber', 'Cfg.cfgNum'],
  ['Cfg.retryCfg', 'Cfg.retryConfig'],
  ['Cfg.maxRetries', 'Cfg.maxRetry'],
  ['Cfg.customerId', 'Cfg.customersId'],
  ['Cfg.feeAmount', 'Cfg.feeAmounts'],
  ['Cfg.webhookUrl', 'Cfg.webhookUrls'],
  ['Cfg.msgCount', 'Cfg.messageCounts'],
  // Single-character slips, which is the other half of the check.
  ['Cfg.paymentId', 'Cfg.paymetId'],
  ['Cfg.settledAt', 'Cfg.setledAt'],
  ['Cfg.accountRef', 'Cfg.acountRef'],
  ['Cfg.settled', 'Cfg.settle'],
  // Root identifiers, which have no parent and must still be compared.
  ['PAYMENT_TIMEOUT', 'PAYMENT_TIMEOUTS'],
  // userId and userIds normalize together. Warn is right here and a block
  // would not be: they legitimately coexist, one being a collection of the
  // other, which is exactly why this check has a ceiling.
  ['User.userId', 'User.userIds'],
]);

/**
 * Pairs that must stay silent. This corpus is deliberately the larger of the
 * two: a false positive here is the failure that gets the tool uninstalled,
 * and over-blocking is not recoverable the way under-blocking is.
 */
const COEXISTENCE_CORPUS: ReadonlyArray<readonly [string, string]> = Object.freeze([
  // Oppositions: the single biggest source of false positives.
  ['Cfg.maxRetries', 'Cfg.minRetries'],
  ['Cfg.maxTimeout', 'Cfg.minTimeout'],
  ['Tx.sourceAccount', 'Tx.targetAccount'],
  ['Tx.srcAccount', 'Tx.dstAccount'],
  ['User.firstName', 'User.lastName'],
  ['Job.startDate', 'Job.endDate'],
  ['Job.beginAt', 'Job.endAt'],
  ['Audit.oldValue', 'Audit.newValue'],
  ['Audit.prevValue', 'Audit.nextValue'],
  ['Http.requestId', 'Http.responseId'],
  ['Http.readTimeout', 'Http.writeTimeout'],
  ['Flag.enableRetry', 'Flag.disableRetry'],
  ['Flag.allowList', 'Flag.denyList'],
  ['Query.includeList', 'Query.excludeList'],
  ['Query.ascOrder', 'Query.descOrder'],
  ['Path.inputPath', 'Path.outputPath'],
  ['Path.localPath', 'Path.remotePath'],
  ['Tree.parentId', 'Tree.childId'],
  ['Bound.lowerBound', 'Bound.upperBound'],
  ['Stat.successCount', 'Stat.failureCount'],
  ['Mail.sentAt', 'Mail.receivedAt'],
  ['Check.validAt', 'Check.invalidAt'],
  ['Range.fromDate', 'Range.toDate'],
  // Different meanings that happen to share a prefix.
  ['Cfg.retryCount', 'Cfg.retryLimit'],
  ['Cfg.retryCount', 'Cfg.retryDelay'],
  ['Cfg.retryCount', 'Cfg.retryStrategy'],
  ['Row.createdAt', 'Row.updatedAt'],
  ['User.userId', 'User.accountId'],
  ['Order.paymentId', 'Order.orderId'],
  ['Stat.count', 'Stat.amount'],
  // A whole extra token is meaning, not a spelling difference.
  ['Cfg.retryCount', 'Cfg.maxRetryCount'],
  ['Cfg.retry', 'Cfg.retryCount'],
  ['Cfg.timeout', 'Cfg.timeoutSeconds'],
  ['Cfg.name', 'Cfg.displayName'],
  // Same leaf under a different parent is a different contract.
  ['PaymentConfig.retryCount', 'RefundConfig.retryCnt'],
  ['A.B.retryCount', 'A.C.retryCount'],
  // Two characters apart is not a typo we will guess at.
  ['Cfg.payment', 'Cfg.paymnt2'],
  ['Cfg.retryCount', 'Cfg.retryCounter'],
]);

test('a separator or a capital is one name spelled twice, not a near miss', () => {
  // These fold in the identity key, so they are checks 1 to 3 and not check 4:
  // with the same shape they are agreement, and with different shapes they
  // block. Reporting them as a near miss as well would be noise.
  for (const [a, b] of [
    ['Cfg.retryCount', 'Cfg.retry_count'],
    ['Cfg.retryCount', 'Cfg.RetryCount'],
    ['Cfg.timeout', 'Cfg.time_out'],
    ['Cfg.statusCode', 'Cfg.status_code'],
  ] as ReadonlyArray<readonly [string, string]>) {
    assert.equal(d(`contract:${a}=number`).contractKey, d(`contract:${b}=number`).contractKey, `${a} vs ${b}`);
    assert.equal(verdictOf(`contract:${a}=number`, `contract:${b}=number`), 'ok', `${a} vs ${b}`);
    assert.equal(verdictOf(`contract:${a}=number`, `contract:${b}=string`), 'block', `${a} vs ${b}`);
    assert.equal(nearMiss(d(`contract:${a}=number`), d(`contract:${b}=number`)).near, false, `${a} vs ${b}`);
  }
});

test('near-miss corpus: every pair warns', () => {
  for (const [a, b] of NEAR_MISS_CORPUS) {
    const mine = `contract:${a}=number`;
    const theirs = `contract:${b}=number`;
    assert.equal(verdictOf(mine, theirs), 'warn', `${a} vs ${b} should warn`);
    assert.match(ruleOf(mine, theirs) ?? '', /^contract-near-miss-/, `${a} vs ${b}`);
    // Symmetric: whichever agent declares second gets the same answer.
    assert.equal(verdictOf(theirs, mine), 'warn', `${b} vs ${a} should warn`);
  }
});

test('coexistence corpus: every pair is silent', () => {
  for (const [a, b] of COEXISTENCE_CORPUS) {
    const mine = `contract:${a}=number`;
    const theirs = `contract:${b}=number`;
    assert.equal(verdictOf(mine, theirs), 'ok', `${a} vs ${b} must not warn`);
    assert.equal(verdictOf(theirs, mine), 'ok', `${b} vs ${a} must not warn`);
  }
});

test('the coexistence corpus is larger than the near-miss corpus', () => {
  // Not decoration. The corpus that protects against false positives is the
  // one that protects the tool from being uninstalled, so it gets the larger
  // share of the effort, and that is asserted rather than hoped for.
  assert.ok(
    COEXISTENCE_CORPUS.length > NEAR_MISS_CORPUS.length,
    `coexistence ${COEXISTENCE_CORPUS.length} must exceed near-miss ${NEAR_MISS_CORPUS.length}`,
  );
});

test('near-miss never blocks, whatever the shapes are', () => {
  // A near miss plus a shape disagreement is still only a warning: the two
  // identifiers are different names, so nobody has contradicted anybody.
  for (const [a, b] of NEAR_MISS_CORPUS) {
    for (const [mineShape, theirsShape] of [
      ['number', 'string'],
      ['enum(a,b)', 'enum(c,d)'],
      ['code(504)', 'code(500)'],
      ['bool', 'number'],
    ] as ReadonlyArray<readonly [string, string]>) {
      const result = evaluateContracts(
        [d(`contract:${a}=${mineShape}`)],
        [held(`contract:${b}=${theirsShape}`)],
      );
      assert.equal(result.verdict, 'warn', `${a}=${mineShape} vs ${b}=${theirsShape}`);
      for (const conflict of result.conflicts) {
        assert.notEqual(conflict.verdict, 'block', `${a} vs ${b} escalated to a block`);
      }
    }
  }
});

test('the near-miss ceiling is a value, not a convention', () => {
  assert.equal(NEAR_MISS_VERDICT, 'warn');
});

test('near-miss ignores declarations of a different kind', () => {
  assert.equal(verdictOf('contract:Cfg.retryCount=number', 'config:Cfg.retryCnt=number'), 'ok');
  assert.equal(nearMiss(d('contract:Cfg.retryCount=number'), d('config:Cfg.retryCnt=number')).near, false);
});

test('near-miss does not fire on the same identity key', () => {
  // That case belongs to checks 1 to 3, and reporting it twice would be noise.
  const result = nearMiss(
    d('contract:Cfg.retryCount=number'),
    d('contract:cfg.retry_count=string'),
  );
  assert.equal(result.near, false);
});

// --------------------------------------------------------------- the evaluator

test('an agent never conflicts with itself', () => {
  const result = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCount=string', 'agent_me')],
    { selfAgentId: 'agent_me' },
  );
  assert.equal(result.verdict, 'ok');
  assert.equal(result.conflicts.length, 0);
});

test('an override downgrades a block and can never raise a warning', () => {
  const key = 'contract:paymentconfig.retrycount';
  const down = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCount=string')],
    { overrides: { [key]: 'warn' } },
  );
  assert.equal(down.verdict, 'warn');

  const silenced = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCount=string')],
    { overrides: { [key]: 'ok' } },
  );
  assert.equal(silenced.verdict, 'ok');
  assert.equal(silenced.conflicts.length, 0);

  const raised = evaluateContracts(
    [d('contract:Cfg.retryCount=number')],
    [held('contract:Cfg.retryCnt=number')],
    { overrides: { 'contract:cfg.retrycount': 'block' } },
  );
  assert.equal(raised.verdict, 'warn', 'an override must not be able to raise a verdict');
});

test('conflicts come back most severe first', () => {
  const result = evaluateContracts(
    [d('contract:Cfg.retryCount=number')],
    [
      held('contract:Cfg.retryCnt=number', 'agent_near'),
      held('contract:Cfg.retryCount=string', 'agent_clash'),
    ],
  );
  assert.equal(result.verdict, 'block');
  assert.equal(result.conflicts[0]!.verdict, 'block');
  assert.equal(result.conflicts[1]!.verdict, 'warn');
});

test('empty input is ok rather than an error', () => {
  assert.equal(evaluateContracts([], []).verdict, 'ok');
  assert.equal(evaluateContracts([d('contract:A.b=number')], []).verdict, 'ok');
});

test('checkContract returns null for declarations with nothing to say', () => {
  assert.equal(checkContract(d('contract:A.b=number'), d('contract:C.d=string')), null);
  assert.equal(checkContract(d('contract:A.b=number'), d('contract:A.b=number')), null);
});

test('the evaluator is deterministic', () => {
  const run = (): unknown =>
    evaluateContracts(
      [d('contract:Cfg.retryCount=number'), d('contract:PaymentStatus=enum(a,b)')],
      [held('contract:Cfg.retryCnt=number'), held('contract:PaymentStatus=enum(a,c)')],
    );
  const first = run();
  for (let i = 0; i < 5; i += 1) assert.deepEqual(run(), first);
});

// ------------------------------------------------------------------- rendering

test('a rendered block names the holder, both shapes, the rule and the options', () => {
  const conflict = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCount=string')],
  ).conflicts[0]!;
  const text = formatContractConflict(conflict);
  assert.match(text, /^BLOCKED {2}contract:paymentconfig\.retrycount$/m);
  assert.match(text, /You declared:\s+PaymentConfig\.retryCount = number/);
  assert.match(text, /agent_a declared:\s*PaymentConfig\.retryCount = string/);
  assert.match(text, /"add retry handling to payments"/);
  assert.match(text, /Rule:\s+contract-type-mismatch/);
  assert.match(text, /Adopt string, which was declared first/);
});

test('a rendered near miss reads as advice, and says nothing is blocked', () => {
  const conflict = evaluateContracts(
    [d('contract:PaymentConfig.retryCount=number')],
    [held('contract:PaymentConfig.retryCnt=number')],
  ).conflicts[0]!;
  const text = formatContractConflict(conflict);
  assert.match(text, /^WARNING/m);
  assert.match(text, /advisory/);
  assert.match(text, /Keep both names if they are genuinely two things/);
  assert.equal(/BLOCKED/.test(text), false);
});
