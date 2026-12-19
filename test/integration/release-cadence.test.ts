/**
 * scripts/github/release-cadence.mjs decides, from the release list and any
 * open cadence issue, whether to open, comment on, close or leave the issue.
 *
 * The decision is pure and tested here, table by table. The `gh` calls around
 * it are a thin shell that only runs when the script is the entry point, so
 * importing it here touches no network and no repository.
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

interface Release {
  tag_name: string;
  published_at: string | null;
  draft?: boolean;
  prerelease?: boolean;
  html_url?: string;
}
interface Decision {
  action: 'open' | 'comment' | 'close' | 'none';
  issue?: number;
  summary: string;
  body?: string;
}
interface Cadence {
  MAX_DAYS: number;
  TITLE: string;
  decide(input: { releases: Release[]; openIssue: { number: number } | null; now: number }): Decision;
}

// dist/ -> integration -> test -> repository root.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const cadence = (await import(
  pathToFileURL(join(root, 'scripts', 'github', 'release-cadence.mjs')).href
)) as Cadence;

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-31T12:00:00Z');
const daysAgo = (d: number): string => new Date(NOW - d * DAY).toISOString();
const release = (tag: string, published: string | null, extra: Partial<Release> = {}): Release => ({
  tag_name: tag,
  published_at: published,
  html_url: `https://example.test/releases/${tag}`,
  ...extra,
});

test('a repository with no published release says so, and files nothing', () => {
  for (const releases of [[], [release('v1.0.0', null, { draft: true })]]) {
    const d = cadence.decide({ releases, openIssue: null, now: NOW });
    assert.equal(d.action, 'none');
    assert.match(d.summary, /no published release/);
    assert.doesNotMatch(d.summary, /NaN|day/);
  }
});

test('ten days is not yet a gap; ten days and a minute is', () => {
  assert.equal(cadence.MAX_DAYS, 10);
  const at = (ms: number) =>
    cadence.decide({ releases: [release('v1.0.0', new Date(NOW - ms).toISOString())], openIssue: null, now: NOW });
  assert.equal(at(9 * DAY).action, 'none');
  assert.equal(at(10 * DAY).action, 'none');
  const late = at(10 * DAY + 60_000);
  assert.equal(late.action, 'open');
  assert.match(late.body ?? '', /v1\.0\.0/);
  assert.match(late.body ?? '', /10 days/);
});

test('a gap with an issue already open comments on it rather than filing a second', () => {
  const d = cadence.decide({ releases: [release('v1.0.0', daysAgo(14))], openIssue: { number: 42 }, now: NOW });
  assert.equal(d.action, 'comment');
  assert.equal(d.issue, 42);
  assert.match(d.body ?? '', /14 days/);
});

test('a release after the gap closes the open issue, naming the release', () => {
  const d = cadence.decide({
    releases: [release('v1.1.0', daysAgo(1)), release('v1.0.0', daysAgo(30))],
    openIssue: { number: 42 },
    now: NOW,
  });
  assert.equal(d.action, 'close');
  assert.equal(d.issue, 42);
  assert.match(d.body ?? '', /v1\.1\.0/);
});

test('the newest published release counts, whatever the order, drafts aside and prereleases included', () => {
  const d = cadence.decide({
    releases: [
      release('v1.0.0', daysAgo(40)),
      release('v2.0.0-draft', daysAgo(0), { draft: true }),
      release('v1.1.0-rc.1', daysAgo(3), { prerelease: true }),
      release('v0.9.0', daysAgo(90)),
      release('broken', 'not a date'),
    ],
    openIssue: null,
    now: NOW,
  });
  assert.equal(d.action, 'none');
  assert.match(d.summary, /v1\.1\.0-rc\.1/);
  assert.match(d.summary, /3 days/);
});

test('the issue title is fixed, so a later run can find the issue an earlier one filed', () => {
  assert.equal(cadence.TITLE, 'No release in over 10 days');
});
