#!/usr/bin/env node
// How long has it been since this project last shipped?
//
// Nothing else in this repository would notice it going quiet. The lifecycle
// job prunes stale issues, the governance job watches the settings, the
// quickstart job watches the install path — and all three keep passing on a
// repository that has published nothing for a month.
//
// Public cadence is how a stranger decides whether a project is alive. Three
// weeks with no release reads as abandoned whatever the commit log says, and
// for a pre-alpha somebody is being asked to install *underneath* their agents,
// reading as abandoned is fatal. The failure mode is not neglect. It is that
// nobody is counting.
//
//   node scripts/github/check-release-cadence.mjs
//   AVISE_RELEASE_MAX_DAYS=14 node scripts/github/check-release-cadence.mjs
//   node scripts/github/check-release-cadence.mjs --json
//
// Needs `gh` on PATH and authenticated. Exits 0 whatever the answer, including
// overdue: the issue it leads to is the signal, and a scheduled job that goes
// red every morning until someone cuts a release teaches people to ignore a red
// Actions tab. The caller decides what to do with the verdict.

import { execFileSync } from 'node:child_process';

const MAX_DAYS = Number(process.env.AVISE_RELEASE_MAX_DAYS ?? 10);
const AS_JSON = process.argv.includes('--json');
const REPO = process.env.GITHUB_REPOSITORY ?? 'vivedly-labs/avise';
const DAY_MS = 86_400_000;

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

let releases;
try {
  // The API rather than `gh release list`, because this needs publishedAt and
  // the draft flag, and a draft release is not a release anybody can see.
  releases = JSON.parse(gh(['api', `repos/${REPO}/releases?per_page=20`]));
} catch (err) {
  const detail = (err.stderr || err.message || '').toString().trim();
  console.error(`check-release-cadence: could not read releases for ${REPO}.\n  ${detail}`);
  console.error('  Needs `gh` authenticated with read access to the repository.');
  process.exit(2);
}

const published = releases
  .filter((r) => r.draft !== true && typeof r.published_at === 'string')
  .sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));

const now = Date.now();
const latest = published[0];

/**
 * Three states, not two. A repository with no releases at all must say so:
 * treating "never" as an age would either print a nonsense number of days or,
 * worse, compute a gap from the epoch and read as catastrophically overdue for
 * a reason that has nothing to do with cadence.
 */
const result = latest
  ? {
      state: Math.floor((now - Date.parse(latest.published_at)) / DAY_MS) > MAX_DAYS ? 'overdue' : 'ok',
      days: Math.floor((now - Date.parse(latest.published_at)) / DAY_MS),
      tag: latest.tag_name,
      published_at: latest.published_at,
      url: latest.html_url,
      prerelease: latest.prerelease === true,
      threshold_days: MAX_DAYS,
      repo: REPO,
    }
  : { state: 'never', days: null, tag: null, threshold_days: MAX_DAYS, repo: REPO };

if (AS_JSON) {
  console.log(JSON.stringify(result, null, 2));
} else if (result.state === 'never') {
  console.log(`${REPO} has published no releases at all.`);
  console.log(`  The cadence check has nothing to measure, so it reports this rather than a number.`);
} else {
  const age = `${result.days} day${result.days === 1 ? '' : 's'} ago`;
  console.log(`${REPO} last released ${result.tag} ${age} (${result.published_at}).`);
  console.log(`  Threshold: ${MAX_DAYS} days.  Verdict: ${result.state}.`);
  if (result.prerelease) console.log('  That release is marked a prerelease, which still counts.');
}

if (process.env.GITHUB_OUTPUT) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `state=${result.state}\ndays=${result.days ?? ''}\ntag=${result.tag ?? ''}\n`,
  );
}

process.exit(0);
