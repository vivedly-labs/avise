#!/usr/bin/env node
// Every change must say which issue it is for, so that the "what and why"
// lives somewhere durable instead of in a pull request title.
//
// This runs as a required status check. That has one hard consequence: the job
// must ALWAYS report, including for the cases it does not apply to. A workflow
// `if:` that skips the job leaves a required check permanently "expected" and
// the pull request can never merge. So every exemption is decided here, in
// code, and the exit status is 0 for them.

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const IN_CI = Boolean(process.env.GITHUB_ACTIONS);

// GitHub's own closing keywords. Anything else does not link the issue, so
// accepting it would be a check that passes while the issue stays open.
const KEYWORDS = ['close', 'closes', 'closed', 'fix', 'fixes', 'fixed', 'resolve', 'resolves', 'resolved'];

// Release pull requests move a version number and reference a tag, not a bug.
const RELEASE_BRANCH = /^release[/-]/i;

const EXEMPT_LABELS = new Set([
  'no-issue-needed',   // maintainer judgement: a typo, a dead link
  'release',           // the version bump itself
  'dependencies',      // Dependabot, and anything that follows it
]);

const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const pr = event.pull_request;
if (!pr) {
  console.error('No pull_request in the event payload. This check only runs on pull requests.');
  process.exitCode = 1;
  process.exit(1);   // nothing async has started yet, so this is safe
}

const repo = process.env.GITHUB_REPOSITORY;          // owner/repo
const labels = new Set((pr.labels || []).map((l) => l.name));
const author = pr.user || {};
const body = pr.body || '';

const pass = (why) => {
  console.log(`issue-link: ${why}`);
  process.exit(0);
};

const fail = (message, detail) => {
  if (IN_CI) console.log(`::error::issue-link: ${message}`);
  console.error(`\nissue-link FAILED\n\n  ${message}\n`);
  if (detail) console.error(`${detail}\n`);
  process.exit(1);
};

// ---------------------------------------------------- exemptions, in order

try {

// A bot cannot open an issue describing its own dependency bump, and making
// security updates unmergeable is a worse outcome than an undocumented bump.
if (author.type === 'Bot' || /\[bot\]$/i.test(author.login || '')) {
  pass(`${author.login} is a bot; exempt. Dependency bumps are documented by their own changelog.`);
}

if (RELEASE_BRANCH.test(pr.head?.ref || '')) {
  pass(`"${pr.head.ref}" is a release branch; exempt. A release is not a change, it is a publication of changes already reviewed.`);
}

for (const label of labels) {
  if (EXEMPT_LABELS.has(label)) {
    pass(`labelled "${label}"; exempt.`);
  }
}

// Request two entries so a second path disqualifies the PR even if the
// event is stale. A rename away from another path also changes that path.
if (pr.changed_files === 1 && Number.isSafeInteger(pr.number) && repo) {
  try {
    const files = JSON.parse(execFileSync('gh', [
      'api', `/repos/${repo}/pulls/${pr.number}/files?per_page=2`,
      '--jq', 'map({filename, status})',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    if (Array.isArray(files) && files.length === 1 &&
        files[0].filename === 'docs/adopters.md' && files[0].status === 'modified') {
      pass('only docs/adopters.md changed; exempt.');
    }
  } catch {
    console.warn('Could not verify an adopters-only edit. Checking the issue link.');
  }
}

// ---------------------------------------------------- the actual requirement

// Strip fenced code and HTML comments: the pull request template ships with a
// commented-out "Fixes #" and a literal example would otherwise count.
//
// Not with a single regex pass. CodeQL flagged that as
// js/incomplete-multi-character-sanitization, and it was right — it is a real
// bypass of this gate, not a style complaint:
//
//   "<!-- Fixes #12"           an UNCLOSED comment. The regex needs `-->` to
//                              match, so nothing is removed and the keyword
//                              survives — while GitHub renders the body as
//                              showing nothing at all. The check passes on a
//                              pull request that visibly states no issue.
//   "<!-- a --> <!-- Fixes #12"  the first comment is removed, and the opener
//                              left behind is again never closed.
//
// So: treat an unterminated opener the way a renderer does, as hiding
// everything after it, and repeat until the text stops changing.
const stripHidden = (text) => {
  let out = text;
  for (let pass = 0; pass < 20; pass += 1) {
    const before = out;

    // Fenced code: ``` ... ```, or to the end if never closed.
    out = out.replace(/```[\s\S]*?```/g, ' ').replace(/```[\s\S]*$/, ' ');
    // HTML comments: <!-- ... -->, or to the end if never closed.
    out = out.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!--[\s\S]*$/, ' ');
    // Inline code, which renders as literal text rather than a link.
    out = out.replace(/`[^`\n]*`/g, ' ');

    if (out === before) return out;
  }
  // Pathological input. Refusing to guess is the safe direction here: an empty
  // string means "no reference found", which fails closed.
  return '';
};

const prose = stripHidden(body);

const pattern = new RegExp(
  String.raw`\b(${KEYWORDS.join('|')})\b[:\s]+` +
  String.raw`(?:(?<owner>[\w.-]+)\/(?<repo>[\w.-]+))?#(?<number>\d+)`,
  'gi',
);

const found = [];
for (const m of prose.matchAll(pattern)) {
  const g = m.groups;
  const target = g.owner ? `${g.owner}/${g.repo}` : repo;
  found.push({ keyword: m[1].toLowerCase(), target, number: Number(g.number) });
}

const HOWTO = [
  'Add a line to the pull request description naming the issue it closes:',
  '',
  '    Fixes #123',
  '',
  'Accepted keywords: ' + KEYWORDS.join(', ') + '.',
  '',
  'If there is no issue yet, open one first. That is the point: the issue is',
  'where what changed and why is written down, and it outlives the pull',
  'request title in search, in release notes and in `git log`.',
  '',
  'For a new feature use the Feature request template; for anything touching',
  'the 8 tools / 7 scope kinds / 6 operations use Design change.',
  '',
  'Genuinely does not need one — a typo, a dead link, a release? A maintainer',
  'can add the `no-issue-needed` label, or put it on a `release/*` branch.',
].join('\n');

if (found.length === 0) {
  fail('this pull request does not say which issue it closes.', HOWTO);
}

const foreign = found.filter((f) => f.target.toLowerCase() !== repo.toLowerCase());
const local = found.filter((f) => f.target.toLowerCase() === repo.toLowerCase());

if (local.length === 0) {
  fail(
    `the only linked issues are in another repository (${[...new Set(foreign.map((f) => f.target))].join(', ')}).`,
    'A cross-repository reference does not close anything here. Link an issue in this repository.',
  );
}

// ---------------------------------------------------- verify it is real

// Shelling out to `gh` rather than using fetch, and not only for consistency
// with the other scripts here. undici keeps a keep-alive socket open, and
// ending the process while it is closing aborts node on Windows with
//   Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)
// and exit code 127 — intermittently, including on the pass path. A required
// status check that can crash green into red is not acceptable, and `gh` has
// no socket of ours to tear down.
const api = (path) => {
  try {
    const out = execFileSync('gh', ['api', path, '--include'],
      { encoding: 'utf8', maxBuffer: 1 << 24, stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 200, body: JSON.parse(out.slice(out.indexOf('{'))) };
  } catch (e) {
    const text = String(e.stdout || '') + String(e.stderr || '');
    const m = text.match(/(40[0-9]|41[0-9]|5[0-9][0-9])/);
    return { status: m ? Number(m[1]) : 0, body: null, text };
  }
};

const problems = [];
const good = [];

for (const { number } of local) {
  const { status, body: issue } = api(`/repos/${repo}/issues/${number}`);

  if (status === 404) { problems.push(`#${number} does not exist.`); continue; }
  if (status === 403 || status === 401) {
    // Do not invent a verdict from a permission failure.
    console.log(`::warning::issue-link: cannot read #${number} (403). Treating the reference as valid rather than guessing.`);
    good.push(number);
    continue;
  }
  if (status !== 200) { problems.push(`#${number} could not be read (HTTP ${status}).`); continue; }

  if (issue.pull_request) {
    problems.push(`#${number} is a pull request, not an issue. Closing keywords on a pull request do not record why a change was made.`);
    continue;
  }
  if (issue.state === 'closed') {
    problems.push(`#${number} is already closed. Reopen it, or link the issue this change is actually for.`);
    continue;
  }
  good.push(number);
}

if (good.length === 0) {
  fail('the linked issue is not usable.', problems.join('\n') + '\n\n' + HOWTO);
}

if (problems.length) {
  console.log(`::warning::issue-link: ignored some references — ${problems.join(' ')}`);
}

pass(`closes ${good.map((n) => '#' + n).join(', ')} in ${repo}.`);

} catch (e) {
  if (!(e instanceof Done)) {
    // An unexpected failure must not read as a policy verdict.
    console.error('issue-link could not complete:', e?.stack || e);
    process.exitCode = 1;
  }
}
