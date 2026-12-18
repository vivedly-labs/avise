import assert from 'node:assert/strict';
import test from 'node:test';
import { exposureWarning, isExposedHost } from './bind.js';

/**
 * The non-loopback bind warning.
 *
 * Two properties matter and both are easy to get wrong in opposite
 * directions: it must not fire on the default, because a warning on the common
 * case is filtered out and then missed when it counts; and it must fire on
 * everything it cannot rule out, because the cost of a missed warning is the
 * thing the warning is for.
 */

test('loopback is not exposed, in every spelling', () => {
  for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]', '127.0.1.1', '127.255.255.254']) {
    assert.equal(isExposedHost(host), false, `${host} is loopback`);
    assert.equal(exposureWarning(host, 7391), null, `${host} must not warn`);
  }
  // Case and whitespace from a shell should not change the verdict.
  assert.equal(isExposedHost(' LocalHost '), false);
});

test('anything reachable from another machine is exposed, including the unknown', () => {
  for (const host of ['0.0.0.0', '::', '[::]', '192.168.1.10', '10.0.0.5', 'relay.internal']) {
    assert.equal(isExposedHost(host), true, `${host} is reachable from elsewhere`);
    assert.ok(exposureWarning(host, 7391), `${host} must warn`);
  }
  // An address this cannot classify warns rather than staying silent:
  // over-warning costs a line of output.
  assert.equal(isExposedHost('fe80::1%eth0'), true);
});

test('the warning names what is exposed, and what is not', () => {
  const text = exposureWarning('0.0.0.0', 7391)!;

  assert.match(text, /^WARNING/);
  assert.match(text, /every network interface on this host, port 7391/);

  // What a reader has to be able to decide from this, without leaving it.
  assert.match(text, /scope name/);
  assert.match(text, /intent summary/);
  assert.match(text, /event log/);
  assert.match(text, /no TLS/i);
  assert.match(text, /join token/);

  // And the reassurance that is true and load-bearing: a relay never sees code.
  assert.match(text, /File contents, diffs and source code are never sent to a relay/);

  // Both ways out.
  assert.match(text, /127\.0\.0\.1 \(the default\)/);
  assert.match(text, /docs\/cross-machine\.md/);
});

test('a specific address is named rather than described as every interface', () => {
  const text = exposureWarning('192.168.1.10', 9000)!;
  assert.match(text, /listening on 192\.168\.1\.10:9000/);
  assert.doesNotMatch(text, /every network interface/);
});
