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

const MAX_DAYS = Number(process.env.AVISE_REQUEST_MAX_DAYS ?? 5);
const AS_JSON = process.argv.includes('--json');
const LABEL = process.env.AVISE_REQUEST_LABEL ?? 'from-user';
const REPO = process.env.GITHUB_REPOSITORY ?? 'vivedly-labs/avise';
const DAY_MS = 86_400_000;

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

const now = Date.now();
const days = (iso) => Math.floor((now - Date.parse(iso)) / DAY_MS);

// `gh issue list --json comments` gives each comment's author as a bare login
// with no is_bot flag — unlike the issue's own author — so bots have to be
// recognised by name. Getting this wrong in the lenient direction is the whole
// ballgame: `issue-welcome` comments on every new issue within a minute, so
// counting it as a reply would mark every request answered on arrival and this
// script would report a permanently healthy backlog.
const BOT_LOGINS = new Set(['github-actions', 'dependabot', 'github-advanced-security', 'claude']);
const isBot = (login) => login.endsWith('[bot]') || BOT_LOGINS.has(login);

/**
 * A comment by the issue's own author is not a response. Somebody bumping
 * their own unanswered issue is evidence of the problem, not of activity —
 * counting it would make the worst cases look like the healthiest ones.
 *
 * Bots do not count either. A triage label or a welcome comment is not somebody
 * reading what you wrote.
 */
function lastReply(issue) {
  const author = issue.author?.login;
  const replies = (issue.comments ?? []).filter(
    (c) => c.author?.login && c.author.login !== author && !isBot(c.author.login),
  );
  if (replies.length === 0) return null;
  return replies
    .map((c) => c.createdAt)
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
}

const rows = issues.map((issue) => {
  const replied = lastReply(issue);
  return {
    number: issue.number,
    title: issue.title,
    author: issue.author?.login ?? '(unknown)',
    assignee: issue.assignees?.[0]?.login ?? null,
    url: issue.url,
    created_at: issue.createdAt,
    age_days: days(issue.createdAt),
    // Two numbers, because they answer different questions. An issue opened
    // eight weeks ago that a maintainer replied to yesterday is fine. One
    // opened nine days ago that nobody has answered is not.
    answered: replied !== null,
    last_reply_at: replied,
    waiting_days: replied === null ? days(issue.createdAt) : days(replied),
  };
});

// Never answered sorts above merely slow, and within each group the longest
// wait comes first. The default view has to put the worst case on line one or
// nobody reads past it.
rows.sort((a, b) => {
  if (a.answered !== b.answered) return a.answered ? 1 : -1;
  return b.waiting_days - a.waiting_days;
});

const overdue = rows.filter((r) => r.waiting_days > MAX_DAYS);
const unanswered = rows.filter((r) => !r.answered);

const result = {
  state: unanswered.length > 0 ? 'unanswered' : overdue.length > 0 ? 'overdue' : rows.length > 0 ? 'ok' : 'none',
  open: rows.length,
  unanswered: unanswered.length,
  overdue: overdue.length,
  oldest_waiting_days: rows.length > 0 ? Math.max(...rows.map((r) => r.waiting_days)) : null,
  threshold_days: MAX_DAYS,
  label: LABEL,
  repo: REPO,
  requests: rows,
};

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2));
} else if (rows.length === 0) {
  // Not an empty table. An empty table reads like the script is broken, and a
  // header with no rows under it is the one output nobody can interpret.
  console.log(`Nothing waiting: no open \`${LABEL}\` issues in ${REPO}.`);
  console.log('  Either nobody has asked for anything, or nobody has been given a way to.');
} else {
  const plural = rows.length === 1 ? 'request' : 'requests';
  console.log(`${rows.length} open user ${plural} in ${REPO}.  Threshold: ${MAX_DAYS} days waiting.`);
  console.log('');
  const w = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`  ${w('waiting', 9)}${w('age', 6)}${w('issue', 7)}${w('from', 18)}title`);
  for (const r of rows) {
    const mark = !r.answered ? '*' : r.waiting_days > MAX_DAYS ? '!' : ' ';
    console.log(
      `${mark} ${w(`${r.waiting_days}d`, 9)}${w(`${r.age_days}d`, 6)}${w(`#${r.number}`, 7)}` +
        `${w(`@${r.author}`, 18)}${r.title}`,
    );
  }
  console.log('');
  // First reply is the promise; everything after it is upkeep. So "never
  // answered" is called out on its own rather than folded into a slow count.
  if (unanswered.length > 0) {
    console.log(`  * ${unanswered.length} have had no reply from anyone but their author.`);
  }
  const slow = overdue.filter((r) => r.answered).length;
  if (slow > 0) console.log(`  ! ${slow} answered once, then nothing for over ${MAX_DAYS} days.`);
  if (unanswered.length === 0 && overdue.length === 0) {
    console.log(`  All answered inside ${MAX_DAYS} days.`);
  }
  console.log('');
  console.log('  Oldest first. Answer the top line.');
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
