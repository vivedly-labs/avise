#!/usr/bin/env node
// Who asked for something and has not heard back?
//
// A `from-user` label makes a request findable. It does not make it visible,
// and those are different problems. Nothing else in this repository would
// notice a report going unanswered: the lifecycle job prunes stale issues, the
// governance job watches the settings, the cadence check watches releases — and
// every one of them passes on a repository where somebody's report has sat for
// five weeks. The backlog sorts newest-first by default, which is exactly the
// wrong order: the oldest unanswered request is the one whose author has
// already concluded nobody is home.
//
// The failure mode is not neglect. It is that nobody is counting.
//
//   node scripts/github/user-requests.mjs
//   node scripts/github/user-requests.mjs --json
//   AVISE_REQUEST_MAX_DAYS=7 node scripts/github/user-requests.mjs
//
// Needs `gh` on PATH and authenticated. Exits 0 whatever the answer, including
// badly overdue: a scheduled job that goes red every morning until a human
// replies teaches people to ignore a red Actions tab, and this one would be red
// most mornings. Exit 2 means `gh` itself failed, which is a different claim.

import { execFileSync } from 'node:child_process';
import { buildReport, formatReport } from './user-request-report.mjs';

const MAX_DAYS = Number(process.env.AVISE_REQUEST_MAX_DAYS ?? 5);
const AS_JSON = process.argv.includes('--json');
const LABEL = process.env.AVISE_REQUEST_LABEL ?? 'from-user';
const REPO = process.env.GITHUB_REPOSITORY ?? 'vivedly-labs/avise';

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

let issues;
try {
  issues = JSON.parse(
    gh([
      'issue', 'list',
      '--repo', REPO,
      '--label', LABEL,
      '--state', 'open',
      '--limit', '200',
      '--json', 'number,title,author,createdAt,assignees,url,comments',
    ]),
  );
} catch (err) {
  const detail = (err.stderr || err.message || '').toString().trim();
  console.error(`user-requests: could not list ${LABEL} issues for ${REPO}.\n  ${detail}`);
  console.error('  Needs `gh` authenticated with read access to the repository.');
  process.exit(2);
}

const result = buildReport(issues, { now: Date.now(), maxDays: MAX_DAYS, label: LABEL, repo: REPO });

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(formatReport(result));
}

if (process.env.GITHUB_OUTPUT) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `state=${result.state}\nopen=${result.open}\nunanswered=${result.unanswered}\n` +
      `overdue=${result.overdue}\noldest_waiting_days=${result.oldest_waiting_days ?? ''}\n`,
  );
}

// The verdict is the output. What to do about it is the caller's decision.
process.exit(0);
