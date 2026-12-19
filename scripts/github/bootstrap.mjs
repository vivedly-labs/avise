#!/usr/bin/env node
// One-time repository setup that the workflows and rulesets assume:
// the labels they reference, and the repository-level settings that no
// ruleset covers.
//
//   node scripts/github/bootstrap.mjs            # show what would change
//   node scripts/github/bootstrap.mjs --apply
//
// Safe to re-run. Needs `gh` authenticated with admin on the repository.

import { execFileSync } from 'node:child_process';

const APPLY = process.argv.includes('--apply');
const repoArg = process.argv.find((a) => a.startsWith('--repo='));

function gh(args, { input, allowFail = false } = {}) {
  try {
    return execFileSync('gh', args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (err) {
    if (allowFail) return null;
    const detail = (err.stderr || err.stdout || err.message || '').toString().trim();
    throw new Error(`gh ${args.join(' ')}\n  ${detail}`);
  }
}

const repo = repoArg
  ? repoArg.split('=')[1]
  : process.env.AVISE_REPO ||
    gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();

// Labels the workflows and CODEOWNERS routing depend on. `area/*` is what the
// daily scan rotates through, so these names and the rotation list in
// .github/workflows/ai-triage.yml have to stay in step.
const LABELS = [
  ['ai-triage', '8250df', 'Filed by the daily automated scan'],
  ['needs-triage', 'ededed', 'Not yet looked at by a maintainer'],
  ['do-not-merge/hold', 'b60205', 'Blocks merge via the hold-check status'],
  ['approved/infra-change', 'fbca04', 'A maintainer has reviewed this change to CI, rulesets or scripts'],
  ['security', 'b60205', 'A security finding, usually filed from a scanner alert'],
  ['no-issue-needed', 'c2e0c6', 'Exempts this pull request from the issue-link check'],
  ['release', '5319e7', 'A version bump and publication, not a change'],
  ['lgtm', '0e8a16', 'Advisory: a maintainer likes it. Not an approval'],
  ['dependencies', '0366d6', 'Dependency or action version bump'],
  // lifecycle.yml applies the first two and exempts the rest from going stale;
  // governance-drift.yml files its issue with lifecycle/frozen and
  // priority/important-soon, and `gh issue create` fails on a label that does
  // not exist. Same colours and wording as the runbook's taxonomy (step 24).
  ['lifecycle/stale', 'eeeeee', 'No activity for 90 days'],
  ['lifecycle/rotten', 'dddddd', 'No activity for 120 days'],
  ['lifecycle/frozen', '0052cc', 'Never auto-close this'],
  ['priority/critical-urgent', 'b60205', 'Drop other work'],
  ['priority/important-soon', 'd93f0b', 'Must ship this cycle'],
  ['triage/accepted', '0e8a16', 'A maintainer has agreed this is real'],
  ['area/core', 'c5def5', 'packages/core — the pure referee'],
  ['area/ledger', 'c5def5', 'packages/ledger — SQLite persistence'],
  ['area/server', 'c5def5', 'packages/server — the MCP server'],
  ['area/cli', 'c5def5', 'packages/cli — the avise command'],
  ['area/hooks', 'c5def5', 'packages/hooks — agent and git hooks'],
  ['area/bench', 'c5def5', 'bench/ — CooperBench harness'],
  ['area/ci', 'c5def5', 'Workflows, rulesets, repository settings'],
  ['area/build', 'c5def5', 'Build, packaging, workspace wiring'],
  ['area/docs', 'c5def5', 'README, docs/, decision records'],
];

// Settings no ruleset can express.
const REPO_SETTINGS = {
  allow_squash_merge: true,
  allow_merge_commit: false,     // required_linear_history would reject these anyway
  allow_rebase_merge: false,
  delete_branch_on_merge: true,
  allow_auto_merge: true,        // queue a merge now, land it when checks pass
  allow_update_branch: true,
  web_commit_signoff_required: true,
  has_wiki: false,               // one less unreviewed surface
};

const steps = [];

const existingLabels = new Set(
  JSON.parse(gh(['api', `repos/${repo}/labels`, '--paginate'])).map((l) => l.name),
);
for (const [name, color, description] of LABELS) {
  if (existingLabels.has(name)) continue;
  steps.push({
    what: `create label ${name}`,
    run: () => gh(['label', 'create', name, '--repo', repo, '--color', color, '--description', description]),
  });
}

const repoNow = JSON.parse(gh(['api', `repos/${repo}`]));
const settingDrift = Object.entries(REPO_SETTINGS).filter(([k, v]) => repoNow[k] !== v);
if (settingDrift.length) {
  steps.push({
    what: `repository settings: ${settingDrift.map(([k, v]) => `${k}=${v}`).join(', ')}`,
    run: () =>
      gh(['api', '--method', 'PATCH', `repos/${repo}`, '--input', '-'], {
        input: JSON.stringify(Object.fromEntries(settingDrift)),
      }),
  });
}

const wf = JSON.parse(gh(['api', `repos/${repo}/actions/permissions/workflow`]));
if (wf.default_workflow_permissions !== 'read' || wf.can_approve_pull_request_reviews !== false) {
  steps.push({
    // A workflow that can approve pull requests can approve its own, which
    // defeats the review rule entirely.
    what: 'Actions default token: read-only, cannot approve pull requests',
    run: () =>
      gh(['api', '--method', 'PUT', `repos/${repo}/actions/permissions/workflow`, '--input', '-'], {
        input: JSON.stringify({
          default_workflow_permissions: 'read',
          can_approve_pull_request_reviews: false,
        }),
      }),
  });
}

const actionsPerms = JSON.parse(gh(['api', `repos/${repo}/actions/permissions`]));
if (actionsPerms.sha_pinning_required !== true) {
  steps.push({
    // Every `uses:` in this repo is already pinned to a commit SHA. This stops
    // an unpinned one slipping in, where a tag could be re-pointed under us.
    what: 'Actions: require third-party actions to be pinned to a SHA',
    run: () =>
      gh(['api', '--method', 'PUT', `repos/${repo}/actions/permissions`, '--input', '-'], {
        input: JSON.stringify({
          enabled: true,
          allowed_actions: actionsPerms.allowed_actions ?? 'all',
          sha_pinning_required: true,
        }),
      }),
  });
}

const sec = repoNow.security_and_analysis ?? {};
const wantSecurity = [
  ['secret_scanning', 'secret scanning'],
  ['secret_scanning_push_protection', 'secret scanning push protection'],
  ['secret_scanning_non_provider_patterns', 'secret scanning for generic patterns'],
  ['secret_scanning_validity_checks', 'secret scanning validity checks'],
].filter(([key]) => sec[key]?.status !== 'enabled');
if (wantSecurity.length) {
  steps.push({
    what: `enable ${wantSecurity.map(([, label]) => label).join(', ')}`,
    run: () =>
      gh(['api', '--method', 'PATCH', `repos/${repo}`, '--input', '-'], {
        input: JSON.stringify({
          security_and_analysis: Object.fromEntries(
            wantSecurity.map(([key]) => [key, { status: 'enabled' }]),
          ),
        }),
      }),
  });
}

steps.push({
  what: 'enable Dependabot alerts and automated security fixes',
  run: () => {
    gh(['api', '--method', 'PUT', `repos/${repo}/vulnerability-alerts`], { allowFail: true });
    gh(['api', '--method', 'PUT', `repos/${repo}/automated-security-fixes`], { allowFail: true });
  },
});

console.log(`repo: ${repo}\n`);
if (steps.length === 0) {
  console.log('Nothing to do — already set up.');
  process.exit(0);
}
for (const step of steps) console.log(`  ${APPLY ? 'applying' : 'would apply'}: ${step.what}`);
if (!APPLY) {
  console.log('\nRe-run with --apply to make these changes.');
  process.exit(0);
}
console.log();
for (const step of steps) {
  step.run();
  console.log(`  done: ${step.what}`);
}
console.log('\nNext: node scripts/github/rulesets.mjs apply');
