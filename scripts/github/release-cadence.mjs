#!/usr/bin/env node
// Notices when the project has gone quiet.
//
// Public cadence is how a stranger decides whether a project is alive, and
// nothing else in this repository counts it: lifecycle.yml prunes stale
// issues and governance-drift.yml watches the settings. This counts the days
// since the last published release and, once that passes ten, opens an issue
// saying so. It never releases anything: the release workflow is tag-driven
// and a human still cuts the release.
//
// Three properties, each of which a scheduled job gets wrong by default:
//
//  - Idempotent. A run while the issue is open comments on it rather than
//    filing a second one, so a long gap is one issue with a history.
//  - Self-closing. The first run after a release ships closes the issue, so
//    nobody has to tidy up after the thing that was asked for happened.
//  - Honest about nothing. A repository with no published release has no
//    age to compute, and says that instead of "NaN days".
//
// The decision is a pure function, `decide`, exported for the test in
// test/integration/release-cadence.test.ts. Everything that calls `gh` runs
// only when this file is the entry point.
//
//   node scripts/github/release-cadence.mjs            # decide and act
//   node scripts/github/release-cadence.mjs --dry-run  # decide and print only

import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_DAYS = 10;
/** Fixed, because it is how a later run finds the issue an earlier one filed. */
export const TITLE = `No release in over ${MAX_DAYS} days`;
const LABEL = 'area/ci';
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The newest published release, or null.
 *
 * Drafts are not published, so they do not count. Prereleases do: the
 * question is whether anything shipped, not whether it was called stable.
 * Ordered by `published_at` rather than trusting the order the API returned.
 */
export function latestRelease(releases) {
  let best = null;
  for (const r of releases) {
    if (r.draft || !r.published_at) continue;
    const at = Date.parse(r.published_at);
    if (Number.isNaN(at)) continue;
    if (best === null || at > best.at) best = { tag: r.tag_name, at, url: r.html_url ?? null };
  }
  return best;
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * What to do about the cadence issue.
 *
 * @param {{ releases: object[], openIssue: { number: number } | null, now: number }} input
 * @returns {{ action: 'open' | 'comment' | 'close' | 'none', issue?: number, summary: string, body?: string }}
 */
export function decide({ releases, openIssue, now }) {
  const latest = latestRelease(releases);
  if (latest === null) {
    return {
      action: 'none',
      summary: 'This repository has no published release yet, so there is no cadence to measure.',
    };
  }

  const ageMs = now - latest.at;
  const days = Math.floor(ageMs / DAY_MS);
  const link = latest.url ? ` (${latest.url})` : '';
  const summary = `The last release, ${latest.tag}, was published on ${day(latest.at)}: ${plural(days, 'day')} ago.`;

  // Strictly more than ten days: a release exactly ten days old is not late yet.
  if (ageMs > MAX_DAYS * DAY_MS) {
    const body = [
      `There has been no release in ${plural(days, 'day')}. The last one was ${latest.tag}${link}, published on ${day(latest.at)}.`,
      '',
      `Public cadence is how a stranger decides whether this project is alive, and a gap of more than ${MAX_DAYS} days reads as abandoned whatever the commit log says.`,
      '',
      'Nothing is released automatically. Cut a release as usual; the next run of this check closes this issue.',
    ].join('\n');
    return openIssue === null
      ? { action: 'open', summary, body }
      : { action: 'comment', issue: openIssue.number, summary, body };
  }

  if (openIssue !== null) {
    return {
      action: 'close',
      issue: openIssue.number,
      summary,
      body: `${latest.tag}${link} was published on ${day(latest.at)}, so the gap is over. Closing.`,
    };
  }
  return { action: 'none', summary };
}

// ------------------------------------------------------------------ the shell

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 24 });
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const repo =
    process.env.GITHUB_REPOSITORY ||
    gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();

  // Every page, one release per line: the newest *published* release can sit
  // past the first page when a draft created long ago is published today.
  const releases = gh([
    'api', '--paginate', `repos/${repo}/releases?per_page=100`,
    '--jq', '.[] | {tag_name, published_at, draft, html_url}',
  ])
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
  // The search narrows; the exact title decides, so an issue that merely
  // mentions the phrase is never mistaken for this one.
  const found = JSON.parse(
    gh([
      'issue', 'list', '--repo', repo, '--state', 'open', '--label', LABEL,
      '--search', `"${TITLE}" in:title`, '--limit', '200', '--json', 'number,title',
    ]),
  );
  const match = found.find((i) => i.title === TITLE);
  const openIssue = match === undefined ? null : { number: match.number };

  const d = decide({ releases, openIssue, now: Date.now() });
  console.log(`release-cadence: ${d.summary}`);
  const target = d.issue === undefined ? '' : ` #${d.issue}`;
  if (dryRun) {
    console.log(`release-cadence: dry run, would ${d.action}${target}`);
    return;
  }

  switch (d.action) {
    case 'open':
      gh(['issue', 'create', '--repo', repo, '--title', TITLE, '--label', LABEL, '--body', d.body]);
      console.log('release-cadence: opened an issue');
      break;
    case 'comment':
      gh(['issue', 'comment', String(d.issue), '--repo', repo, '--body', d.body]);
      console.log(`release-cadence: commented on${target}`);
      break;
    case 'close':
      gh(['issue', 'close', String(d.issue), '--repo', repo, '--comment', d.body]);
      console.log(`release-cadence: closed${target}`);
      break;
    case 'none':
      break;
  }
}

const entry = process.argv[1];
if (entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2));
}
