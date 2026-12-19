import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReport, formatReport } from './user-request-report.mjs';

const now = Date.parse('2026-12-14T00:00:00Z');
const issue = (number, createdAt, comments = []) => ({
  number,
  title: `request ${number}`,
  author: { login: `user-${number}` },
  assignees: [],
  url: `https://github.com/vivedly-labs/avise/issues/${number}`,
  createdAt,
  comments,
});
const comment = (login, createdAt) => ({ author: { login }, createdAt });

test('unanswered requests sort first, oldest wait first, and author or bot comments do not count', () => {
  const report = buildReport([
    issue(1, '2026-12-04T00:00:00Z', [
      comment('user-1', '2026-12-12T00:00:00Z'),
      comment('github-actions[bot]', '2026-12-04T00:01:00Z'),
    ]),
    issue(2, '2026-12-01T00:00:00Z'),
    issue(3, '2026-10-01T00:00:00Z', [comment('maintainer', '2026-12-13T00:00:00Z')]),
  ], { now });

  assert.equal(report.state, 'unanswered');
  assert.equal(report.unanswered, 2);
  assert.deepEqual(report.requests.map((row) => row.number), [2, 1, 3]);
  assert.equal(report.requests[0].waiting_days, 13);
  assert.equal(report.requests[1].answered, false);
  assert.equal(report.requests[2].waiting_days, 1);
});

test('a human reply resets the waiting clock and old answered requests are overdue', () => {
  const report = buildReport([
    issue(4, '2026-10-01T00:00:00Z', [comment('maintainer', '2026-12-06T00:00:00Z')]),
  ], { now, maxDays: 5 });

  assert.equal(report.state, 'overdue');
  assert.equal(report.overdue, 1);
  assert.equal(report.requests[0].age_days, 74);
  assert.equal(report.requests[0].waiting_days, 8);
  assert.match(formatReport(report), /! 1 answered once, then nothing for over 5 days/);
});

test('an empty report is explicit and serializable', () => {
  const report = buildReport([], { now, label: 'from-user', repo: 'owner/repo' });

  assert.equal(report.state, 'none');
  assert.equal(report.oldest_waiting_days, null);
  assert.equal(formatReport(report), 'Nothing waiting: no open `from-user` issues in owner/repo.\n  Either nobody has asked for anything, or nobody has been given a way to.');
});
