# Repository governance runbook — step 0 to 100

A guide to turning `vivedly-labs/avise` into a repository nobody can merge into
carelessly, including you. Written to be followed in order by someone who has
never configured branch protection before.

Every step has the same shape: **what**, **why**, **do this**, **check it
worked**. Where a thing is blocked by a free plan, there is an **if blocked**
line with an alternative that gets you the same guarantee a different way.

Total time: about 3 hours for steps 0–68, which is the part that matters. The
rest can wait weeks.

---

> **Moving to an organization first?** Phases 1-3 here assume the repository's
> current location. If you are going to move it to a GitHub organization, do
> [`org-migration-runbook.md`](org-migration-runbook.md) first and then run this
> once against the new location — it saves re-applying everything twice.

## Table of contents

| Phase | Steps | What you get | Time |
| --- | --- | --- | --- |
| 0. Understand the model | 0–6 | You know what you are building and why | 20 min |
| 1. Land the foundation | 7–16 | CI running on every pull request | 25 min |
| 2. Labels and settings | 17–26 | The vocabulary the bots need | 15 min |
| 3. Lock `main` | 27–40 | Nobody can push, force-push, or merge red | 30 min |
| 4. Turn on the bots | 41–55 | `/assign`, `/hold`, daily AI triage, `/review` | 40 min |
| 5. Close the free-tier gaps | 56–68 | Enterprise-only rules, rebuilt in CI | 45 min |
| 6. Supply chain | 69–80 | Scorecard, DCO, signing, provenance | 45 min |
| 7. Scale to a team | 81–90 | The real two-person rule | 30 min |
| 8. Past Kubernetes | 91–97 | Drift alarms, policy tests, agent gating | 60 min |
| 9. Day-2 operations | 98–100 | What to check weekly and monthly | ongoing |

---

# Phase 0 — Understand what you are building

Skip this and you will configure something that looks locked but is not. It is
20 minutes and it is the difference between protection and the feeling of
protection.

## Step 0 — Learn what actually protects Kubernetes

Almost none of Kubernetes' safety comes from repository settings. It comes from
five things, in descending order of importance:

1. **Many maintainers in an organization.** Every change is approved by a human
   who did not write it. This is the whole ballgame. Settings cannot create it.
2. **`OWNERS` files per directory**, splitting *reviewers* (who check the code
   is correct) from *approvers* (who accept responsibility for the area).
3. **Prow**, a bot cluster that reads those files, runs slash commands, and
   owns the merge queue. It is roughly 20,000 lines of Go running on
   Kubernetes.
4. **A two-phase merge**: `/lgtm` from a reviewer, then `/approve` from an
   approver. Two separate acts, usually two separate people.
5. **An enormous CI system** behind required status checks.

What follows reproduces 1, 2, 4 and 5 using GitHub's own features, and
reproduces the useful 10% of 3 with GitHub Actions. Step 88 tells you when
running the real Prow starts to make sense, which for one repository is
probably never.

## Step 1 — Learn the one limit you cannot configure away

**GitHub never lets anyone approve their own pull request.** Not the repository
owner, not an admin, not with any setting.

You are currently the only person with access to this repository. So "require
one approval, allow no bypass" means you could never merge anything again.

This single fact shapes the whole design. Read step 30 before you apply
anything.

## Step 2 — Learn the component map

| Kubernetes uses | You will use | Why the swap |
| --- | --- | --- |
| Prow `hook` (slash commands) | `.github/workflows/issue-commands.yml` | Same commands, no cluster |
| Prow `tide` (merge queue) | Strict required checks + auto-merge | Merge queue is not available on a personal repo (verified) |
| `OWNERS` files | `.github/CODEOWNERS` | GitHub enforces CODEOWNERS natively |
| `/lgtm` then `/approve` | `lgtm` label + GitHub review approval | GitHub's approval is the thing rulesets check |
| Prow `branchprotector` | `.github/rulesets/*.json` + `scripts/github/rulesets.mjs` | Protection as reviewable files |
| Prow `lifecycle` plugin | `actions/stale` + `/lifecycle` command | Same labels, same behaviour |
| CNCF EasyCLA | DCO app + `web_commit_signoff_required` | EasyCLA is CNCF-member-only |
| `k8s-ci-robot` (a GitHub App) | `GITHUB_TOKEN`, later a GitHub App | Step 84 explains when to upgrade |
| Kubernetes test-infra CI | GitHub Actions | Free for public repositories |
| SIG-based triage | `sig/*`, `kind/*`, `priority/*` labels | Same taxonomy, one maintainer |
| `bom` SBOM tooling | `npm sbom` + attestations | Already built into npm and GitHub |

## Step 3 — Install the two tools you need

You need `gh` (the GitHub CLI) and Node 22+. You already have both, so this is
a verification step.

```bash
gh --version
node --version    # must print v22 or higher
```

**If `gh` is missing:** install from https://cli.github.com, then run
`gh auth login` and pick HTTPS.

## Step 4 — Confirm your access and your plan

What you can configure depends entirely on this.

```bash
# Set this once per shell. A c:/ path is not a path in WSL:
#   Git Bash:  export AVISE="$HOME/OneDrive/ドキュメント/GitHub/avise"
#   WSL:       export AVISE="/mnt/c/Users/rohit/OneDrive/ドキュメント/GitHub/avise"
cd "$AVISE" && git rev-parse --show-toplevel

gh repo view --json nameWithOwner,visibility,viewerPermission,isInOrganization
gh auth status
```

If `cd` fails, stop—bash runs the rest of a pasted block anyway, in whatever
directory you were already in, and the output looks plausible.

You should see `ADMIN`, `PUBLIC`, and `isInOrganization: false`. Your token
needs the `repo` scope at minimum.

**If `viewerPermission` is not `ADMIN`:** stop. Nothing in phases 2–7 will
work. You need admin on the repository.

## Step 5 — Learn what your plan blocks, and the workaround for each

These were tested against your actual repository by creating each rule
inert and reading the error back. This is not guesswork.

| Control | Status here | Alternative that gets the same guarantee |
| --- | --- | --- |
| Required status checks | **works** | — |
| Required reviews, CODEOWNERS | **works** | — |
| Block force-push and deletion | **works** | — |
| Linear history | **works** | — |
| Require signed commits | **works** | Step 73 |
| Require code scanning to be clean | **works** | Step 70 |
| Restrict branch creation/update | **works** | — |
| **Merge queue** | **rejected** | Strict checks + auto-merge — step 37 |
| **Commit message pattern** | **rejected** (Enterprise) | A CI job that checks the messages — step 57 |
| **Branch name pattern** | **rejected** (Enterprise) | Same CI job — step 58 |
| **Committer email pattern** | **rejected** (Enterprise) | Same CI job — step 59 |
| **Max file size** | **rejected** (Enterprise) | A CI job that measures the diff — step 60 |
| **Restricted file paths** | **rejected** (Enterprise) | CODEOWNERS + a CI job — step 61 |
| **Restricted file extensions** | **rejected** (Enterprise) | Same CI job — step 62 |
| **Require specific workflows to pass** | **retest later** | Rejected only because the workflow file is not on `main` yet — step 39 |
| **Teams in CODEOWNERS** | needs an organization | Free organizations have teams — step 82 |
| **Audit log** | organization feature | A drift-detection workflow — step 92 |

The pattern: every Enterprise-only *rule* is replaced by a **required status
check that does the same test in CI**. A required check you cannot merge
without is exactly as binding as a ruleset rule. The only thing you lose is
that CI runs after the push rather than refusing it, which for a repository
where nobody can push to `main` anyway makes no practical difference.

## Step 6 — Understand the one ordering constraint

**A required status check can only name a check GitHub has already seen.**

If you lock `main` before CI has ever run, you name checks that do not exist,
and every pull request blocks forever with "Expected — waiting for status to be
reported." This is the single most common way people lock themselves out.

So the order is always: **land the workflows → let them run once → then
require them.** Phases 1, 2 and 3 are in that order for this reason. Do not
reorder them.

---

# Phase 1 — Land the foundation

The files already exist in your working tree. This phase gets them onto `main`
and running.

## Step 7 — See what is about to be added

```bash
git status --short
```

Expect `M README.md` and five untracked paths: `.github/`, `CONTRIBUTING.md`,
`SECURITY.md`, `docs/governance.md`, `scripts/github/`.

## Step 8 — Read the two files that can grant permissions

Everything else is documentation. These two decide what automation is allowed
to do, so read them before you trust them.

```bash
cat .github/workflows/issue-commands.yml
cat .github/workflows/ai-triage.yml
```

Look for three things: `permissions:` blocks (each should be the minimum a job
needs), no `pull_request_target` anywhere, and no step that checks out a
contributor branch and then uses a secret.

## Step 9 — Confirm the tests still pass locally

Protection is worthless if the suite it protects is broken.

```bash
npm test
```

Expect `110` tests passing across six workspaces and the line
`packages/core is pure: no filesystem, network or database imports.`

**If it fails:** fix that first. Do not continue.

## Step 10 — Check every action is pinned to a commit SHA

A version tag like `v4` can be re-pointed at new code by whoever owns the
action. A commit SHA cannot. This is how the `tj-actions/changed-files`
compromise in March 2025 reached tens of thousands of repositories.

```bash
grep -rn "uses:" .github/workflows/ | grep -v "@[0-9a-f]\{40\}"
```

**Expect no output.** Any line printed is an unpinned action.

## Step 11 — Commit the foundation

This is the last commit you will ever push directly to `main`.

```bash
git add .github CONTRIBUTING.md SECURITY.md docs/ scripts/github README.md
git commit -m "ci, governance: protect main, triage and command bots"
```

## Step 12 — Push it

```bash
git push origin main
```

**If this is rejected:** you already have protection on `main`. Run
`node scripts/github/rulesets.mjs show`, and if rulesets exist, delete them
with `node scripts/github/rulesets.mjs delete --yes`, push, then re-apply in
phase 3.

## Step 13 — Watch the workflows run for the first time

```bash
gh run list --limit 10
gh run watch
```

Two workflows should start: `ci` and `codeql`. CodeQL takes about 3 minutes;
`ci` takes 4–6 because it builds a native module on two operating systems.

## Step 14 — Fix anything red

```bash
gh run list --limit 5 --json databaseId,name,conclusion
gh run view <databaseId> --log-failed
```

Common first-run failures and their causes:

- **`npm ci` fails while building a native module** — it should not: avise has
  no native dependency. The ledger is `node:sqlite`, which ships inside Node.
  If you see a `node-gyp` invocation, something reintroduced one — find it
  rather than adding a toolchain to the runner.
- **`npm ci` or the test run fails with `No such built-in module: node:sqlite`**
  — the runner is below Node 22.13.0. The `engines.node` floor is `>=22.13.0`
  for exactly this reason; check the `node-version` in the workflow matrix.
- **CodeQL finds nothing to build** — harmless for TypeScript; it uses the
  no-build path.
- **`ci-gate` fails but `test` passed** — a typo in the `needs:` list.

Do not continue until both are green.

## Step 15 — Confirm the check names GitHub now knows

These exact strings go into the ruleset. A single character wrong means a
permanently blocked pull request.

```bash
gh api repos/vivedly-labs/avise/commits/main/check-runs --jq '.check_runs[].name' | sort -u
```

Expect to see `ci-gate`, `test (ubuntu-latest, node 22)`,
`test (windows-latest, node 22)` and `analyze (javascript-typescript)`.

`hold-check` will **not** appear yet — it only runs on pull requests, and you
have not opened one. Step 33 handles that.

## Step 16 — Confirm the check names match the ruleset files

```bash
grep -o '"context": "[^"]*"' .github/rulesets/main-integrity.json
```

Every context printed must appear in step 15's output, or be `hold-check`.

**If a name differs:** edit `.github/rulesets/main-integrity.json` to match
what GitHub reported, not the other way round.

---

# Phase 2 — Labels and repository settings

The bots refer to labels by name. Create them before the bots run, or the
first `/hold` will fail with a 404.

## Step 17 — Preview the changes

`bootstrap.mjs` changes nothing until you pass `--apply`. Read its plan first.

```bash
node scripts/github/bootstrap.mjs
```

## Step 18 — Understand each setting it will change

Do not apply a settings change you cannot explain.

- `allow_merge_commit: false`, `allow_rebase_merge: false` — squash only. With
  linear history required, merge commits would be rejected anyway, so leaving
  the button visible only creates confusing failures.
- `delete_branch_on_merge: true` — housekeeping.
- `allow_auto_merge: true` — lets you say "merge this when checks pass" rather
  than sitting and watching. This is your merge-queue substitute (step 37).
- `allow_update_branch: true` — a one-click "update with main" button, needed
  because strict status checks require branches to be up to date.
- `web_commit_signoff_required: true` — commits made in the browser carry a
  `Signed-off-by` line. This is a lightweight DCO; step 72 adds the full one.
- `has_wiki: false` — a wiki is writable content outside your review rules.
- **Actions default token read-only** — the biggest one. By default a workflow
  token could write to the repository. Now each job must ask for what it needs.
- **`can_approve_pull_request_reviews: false`** — a bot that can approve pull
  requests can approve the ones it wrote. This must stay false forever.
- **SHA pinning required** — an unpinned action cannot be added later.
- **Secret scanning generic patterns and validity checks** — catches keys that
  do not match a known vendor format, and tells you whether a leaked key is
  still live.
- **Dependabot alerts and automated security fixes** — opens pull requests for
  vulnerable dependencies.

## Step 19 — Apply it

```bash
node scripts/github/bootstrap.mjs --apply
```

## Step 20 — Verify the labels exist

```bash
gh label list --limit 50
```

Expect 14 new labels including `ai-triage`, `do-not-merge/hold`, `lgtm`, and
the `area/*` family.

## Step 21 — Verify the Actions token is read-only

This is the one worth checking by hand, because getting it wrong silently
undoes your review rule.

```bash
gh api repos/vivedly-labs/avise/actions/permissions/workflow
```

Must print `"default_workflow_permissions": "read"` and
`"can_approve_pull_request_reviews": false`.

## Step 22 — Verify SHA pinning is enforced

```bash
gh api repos/vivedly-labs/avise/actions/permissions --jq '.sha_pinning_required'
```

Must print `true`.

## Step 23 — Verify secret scanning

```bash
gh api repos/vivedly-labs/avise --jq '.security_and_analysis'
```

All four `secret_scanning*` keys should read `enabled`.

**If `secret_scanning_validity_checks` stayed disabled:** it needs secret
scanning enabled first and can lag by a minute. Re-run step 19.

## Step 24 — Add the Kubernetes triage taxonomy

Kubernetes sorts every issue along four axes. It is the difference between a
backlog and a pile. Add the labels:

```bash
for L in "kind/bug:d73a4a:A defect in existing behaviour" \
         "kind/feature:a2eeef:New capability" \
         "kind/cleanup:fbca04:Tech debt, no behaviour change" \
         "kind/documentation:0075ca:Docs only" \
         "kind/flake:f9d0c4:Intermittently failing test" \
         "kind/regression:b60205:Worked before, broken now" \
         "priority/critical-urgent:b60205:Drop other work" \
         "priority/important-soon:d93f0b:Must ship this cycle" \
         "priority/important-longterm:fbca04:Must ship, not now" \
         "priority/backlog:c2e0c6:Worth doing eventually" \
         "priority/awaiting-more-evidence:ededed:Not enough information" \
         "triage/accepted:0e8a16:A maintainer has agreed this is real" \
         "triage/needs-information:fef2c0:Waiting on the reporter" \
         "triage/duplicate:cfd3d7:Already filed" \
         "triage/not-reproducible:cfd3d7:Could not reproduce" \
         "lifecycle/stale:eeeeee:No activity for 90 days" \
         "lifecycle/rotten:dddddd:No activity for 120 days" \
         "lifecycle/frozen:0052cc:Never auto-close this"; do
  NAME="${L%%:*}"; REST="${L#*:}"; COLOR="${REST%%:*}"; DESC="${REST#*:}"
  gh label create "$NAME" --color "$COLOR" --description "$DESC" --force
done
```

## Step 25 — Understand the taxonomy you just created

- **`kind/*`** — what sort of change this is. Anyone can set it.
- **`priority/*`** — how urgent. Maintainers only, one at a time.
- **`triage/accepted`** — a maintainer has confirmed the issue is real. In
  Kubernetes, an issue without this is invisible to planning. This is the
  single most useful label in the set.
- **`lifecycle/*`** — drives auto-closing. `lifecycle/frozen` means never.

## Step 26 — Verify

```bash
gh label list --limit 100 | wc -l
```

Expect roughly 42 labels.

---

# Phase 3 — Lock `main`

This is the phase that does the thing you asked for. Read steps 29 and 30
before running anything.

## Step 27 — Read the two ruleset files

```bash
cat .github/rulesets/main-integrity.json
cat .github/rulesets/main-review.json
```

## Step 28 — Understand what each rule does

**`main: integrity`** — `bypass_actors: []`, meaning nobody, including you.

| Rule | Plain English |
| --- | --- |
| `deletion` | `main` cannot be deleted |
| `non_fast_forward` | `main` cannot be force-pushed; history cannot be rewritten |
| `required_linear_history` | no merge commits; history stays a straight line |
| `required_status_checks` | `ci-gate`, `hold-check` and CodeQL must pass |
| `strict_required_status_checks_policy: true` | the branch must be up to date with `main` first, so checks ran against what will actually land |

**`main: review`** — admins may bypass, for pull requests only.

| Rule | Plain English |
| --- | --- |
| `required_approving_review_count: 1` | somebody must approve |
| `require_code_owner_review` | that somebody is in `CODEOWNERS` |
| `require_last_push_approval` | the approval must cover the newest commit, so you cannot approve then sneak a change in |
| `dismiss_stale_reviews_on_push` | a new push clears existing approvals |
| `required_review_thread_resolution` | every review conversation resolved |
| `require_extra_approval_for_unattributed_changes` | commits not attributed to a known account need a second approval |
| `allowed_merge_methods: ["squash"]` | squash only |

## Step 29 — Understand why it is two rulesets and not one

A ruleset has exactly one bypass list. These two rules need different ones, so
they must be separate objects.

Because of step 1, requiring an approval with no bypass would lock you out
permanently as the only maintainer. Granting the bypass on the **review**
ruleset only, and `bypass_mode: "pull_request"` so it applies only when
merging a pull request, gives you:

- You **can** merge your own pull request without a second approval.
- You **cannot** merge with red CI — the integrity ruleset has no bypass.
- You **cannot** push to `main`, force-push it, or delete it.
- You **cannot** merge a held pull request.
- An outside contributor gets the full gate, nothing waived.

That is the strongest configuration possible with one human. Step 86 removes
the bypass the day a second maintainer exists.

## Step 30 — Decide your bypass posture now, deliberately

Pick one and write it down:

- **A. Keep the admin bypass** (the shipped default). You can ship alone.
  Risk: a compromise of your account defeats the review rule.
- **B. Remove the bypass today.** Maximum strictness. Cost: you cannot merge
  anything until a second maintainer exists. Only pick this if one is arriving
  this week.
- **C. Keep the bypass, add an alarm.** Keep A, and add step 92's drift
  detector plus step 93's bypass-usage report, so every bypass is visible
  after the fact. **This is the recommended option.**

## Step 31 — Create the rulesets inert first

`--enforcement=disabled` creates them without enforcing anything. Nothing
changes for anyone yet, and you get to read back exactly what GitHub stored.

```bash
node scripts/github/rulesets.mjs apply --enforcement=disabled
```

## Step 32 — Read back what GitHub actually stored

GitHub normalises and sometimes adds fields. Check it matches your intent.

```bash
node scripts/github/rulesets.mjs show
gh api repos/vivedly-labs/avise/rulesets --jq '.[].id' | while read -r id; do
  gh api "repos/vivedly-labs/avise/rulesets/$id" --jq '{name, enforcement, bypass_actors, rules}'
done
```

Confirm: `main: integrity` has `bypass_actors: []`, and `main: review` has
exactly one bypass actor, `RepositoryRole` 5 with `bypass_mode: "pull_request"`.

## Step 33 — Register `hold-check` by opening a throwaway pull request

`hold-check` only runs on pull requests, so GitHub has never seen it. Give it
one.

```bash
git switch -c chore/register-checks
printf '\n' >> docs/governance.md
git commit -am "chore: register pull request checks"
git push -u origin chore/register-checks
gh pr create --fill --title "chore: register pull request checks"
gh pr checks --watch
```

You should now see `hold-check` run and pass.

## Step 34 — Enforce the rulesets

With every check name registered, turn them on.

```bash
node scripts/github/rulesets.mjs apply
node scripts/github/rulesets.mjs show
```

Both should now read `(active)`.

## Step 35 — Merge the throwaway pull request through the gate you just built

This is your first real test of the whole system.

```bash
gh pr checks
gh pr merge --squash --delete-branch
```

**If it refuses with "Changes must be approved by a reviewer":** your admin
bypass is not working. Check step 32's output for the bypass actor.

**If it refuses with "Expected — waiting for status to be reported":** a
required check name does not match reality. Run step 15 again, fix the ruleset
file, re-apply.

## Step 36 — Try to break it, deliberately

Protection you have not attacked is protection you are guessing about. Each of
these **must** fail.

```bash
git switch main && git pull

# 1. Direct push to main — must be rejected.
git status --porcelain          # must print nothing; stash first if it does
git commit --allow-empty -m "test: direct push"   # empty: nothing to lose
git push origin main            # must be REFUSED
# Expect: "Changes must be made through a pull request."
git reset --hard origin/main

# 2. Force-push main — must be rejected.
git push --force origin main
# Expect: "Cannot force-push to this branch."

# 3. Delete main — must be rejected.
git push origin --delete main
# Expect: "Cannot delete this branch."
```

If any of those **succeed**, stop and fix it before continuing. Reset your
local state afterwards with `git fetch && git reset --hard origin/main`.

## Step 37 — Set up your merge-queue substitute

Kubernetes' Tide batches pull requests, tests the batch, and merges it. The
merge queue rule is **rejected on your repository** (verified), so you get the
same guarantee from two other settings you already enabled:

- `strict_required_status_checks_policy: true` — a branch must be up to date
  with `main` before merging, so CI ran against the exact tree that will land.
  This prevents the semantic conflict Tide's batching exists to catch.
- `allow_auto_merge: true` — queue the merge now, GitHub lands it when checks
  pass.

Use it like this:

```bash
gh pr merge <number> --squash --auto --delete-branch
```

The practical difference from Tide: with many concurrent pull requests, each
must update and re-run CI in turn, which is slower. At your volume this is
invisible. **If you reach roughly 20 pull requests a day**, that is the signal
to move to an organization and retest the merge queue rule (step 87).

## Step 38 — Add the `code_scanning` rule

This one was **verified to work** on your repository, and it is stronger than
requiring the CodeQL job. The job passing only means analysis *ran*. This rule
means analysis found **nothing above your threshold**.

```bash
mkdir -p .github/rulesets/optional
cat > .github/rulesets/optional/main-code-scanning.json <<'JSON'
{
  "name": "main: code scanning",
  "target": "branch",
  "enforcement": "active",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    {
      "type": "code_scanning",
      "parameters": {
        "code_scanning_tools": [
          {
            "tool": "CodeQL",
            "security_alerts_threshold": "high_or_higher",
            "alerts_threshold": "errors"
          }
        ]
      }
    }
  ]
}
JSON
```

It lives in `optional/` so `rulesets.mjs` ignores it until you choose. Enable
it only after CodeQL has run clean on `main` at least once, or every pull
request will block on pre-existing alerts:

```bash
gh api repos/vivedly-labs/avise/code-scanning/alerts --jq 'length'   # want 0
cp .github/rulesets/optional/main-code-scanning.json .github/rulesets/
node scripts/github/rulesets.mjs apply
```

**If that returns existing alerts:** fix or dismiss them first. Do not enable
the rule with a backlog.

## Step 39 — Retest the `workflows` rule

This rule says "these specific workflow files must pass", which survives
someone renaming a job. It was rejected earlier only because `ci.yml` was not
yet on `main`. Now it is.

```bash
RID=$(gh api repos/vivedly-labs/avise --jq .id)
cat > /tmp/wf-probe.json <<JSON
{
  "name": "probe-workflows", "target": "branch", "enforcement": "disabled",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [{ "type": "workflows", "parameters": { "workflows": [
    { "path": ".github/workflows/ci.yml", "ref": "refs/heads/main", "repository_id": $RID }
  ]}}]
}
JSON
gh api --method POST repos/vivedly-labs/avise/rulesets --input /tmp/wf-probe.json --jq '.id'
```

**If it returns an id:** it works. Delete the probe
(`gh api --method DELETE repos/vivedly-labs/avise/rulesets/<id>`) and add the rule
to `main-integrity.json` properly.

**If it is rejected again:** no loss. Your `ci-gate` required check already
covers it; you only lose protection against a job *rename*, which step 94's
policy test catches instead.

## Step 40 — Write down how to undo all of this

Before moving on, know your escape hatch. If you lock yourself out:

```bash
# Remove all protection, immediately.
node scripts/github/rulesets.mjs delete --yes

# Or disable without deleting, keeping the configuration.
node scripts/github/rulesets.mjs apply --enforcement=disabled
```

As repository admin you can always do this. That is both the escape hatch and
the reason a second maintainer matters.

---

# Phase 4 — Turn on the bots

Kubernetes' slash commands come from Prow. Yours come from two workflow files.
This phase proves each one works before you rely on it.

## Step 41 — Understand why the command bot is safe

`issue-commands.yml` triggers on `issue_comment`. That event has an important
property: **GitHub always runs the workflow file from the default branch**,
never the version on a pull request branch. So a contributor cannot open a
pull request that edits the bot to give themselves write access and have that
edit take effect.

The job also never checks out contributor code and holds no secrets. This is
the safe pattern, and it is why the bot is wired this way rather than on
`pull_request_target`.

## Step 42 — Test `/assign` on a real issue

```bash
gh issue create --title "test: verify the command bot" \
  --body "Throwaway issue to test automation. Close when done." \
  --label "area/ci"
```

Note the number it prints, then comment on it:

```bash
gh issue comment <number> --body "/assign"
```

## Step 43 — Watch the bot run

```bash
gh run list --workflow=commands --limit 3
gh issue view <number>
```

Within a minute: the issue is assigned to you, your comment has a rocket
reaction, and the bot has replied.

**If nothing happens:** check `gh run list --workflow=commands`. A run that did
not start means the `if:` condition filtered it out. A run that failed means a
permissions problem — read `gh run view <id> --log-failed`.

## Step 44 — Test the claim limit

The bot refuses a fourth concurrent claim from anyone without write access.
You have write access, so you are exempt — this is correct, and it means you
cannot test the limit on yourself. Read the logic instead:

```bash
grep -n "MAX_OPEN_CLAIMS" -A 8 .github/workflows/issue-commands.yml
```

The rule exists because a claimed-and-abandoned issue is worse than an
unclaimed one: it looks handled, so nobody else picks it up.

## Step 45 — Test `/unassign` and `/help`

```bash
gh issue comment <number> --body "/unassign"
gh issue comment <number> --body "/help"
gh issue view <number> --comments
```

## Step 46 — Test the label commands

```bash
gh issue comment <number> --body "/label kind/bug, priority/backlog"
gh issue comment <number> --body "/unlabel priority/backlog"
```

## Step 47 — Test `/hold`, the one with real teeth

A label cannot block a merge. Only a status check can. `hold-check.yml` fails
while the `do-not-merge/hold` label is present, and that check is required —
which is exactly how Prow's `/hold` works.

Open a throwaway pull request:

```bash
git switch -c test/hold-check
printf '\n' >> CONTRIBUTING.md
git commit -am "test: verify hold-check"
git push -u origin test/hold-check
gh pr create --fill
```

Then hold it:

```bash
gh pr comment <pr-number> --body "/hold"
gh pr checks <pr-number> --watch
```

`hold-check` must go **red**. Try to merge and GitHub must refuse.

## Step 48 — Release the hold

```bash
gh pr comment <pr-number> --body "/hold cancel"
```

`hold-check` re-runs on the label change and goes green. Close the test pull
request and delete the branch:

```bash
gh pr close <pr-number> --delete-branch
gh issue close <issue-number>
```

## Step 49 — Add the Anthropic key

The AI workflows skip cleanly with a note when this is absent, so nothing has
been failing until now.

```bash
gh secret set ANTHROPIC_API_KEY
# paste the key when prompted; it is never echoed
gh secret list
```

**Cost note:** Actions minutes are free on public repositories. The Anthropic
API is not. The daily scan runs five times a week; budget for it, and read
step 53 before letting it run unattended.

## Step 50 — Run the AI scan in dry-run mode

Never let a bot file issues before you have read what it would have filed.

```bash
gh workflow run ai-triage.yml -f dry_run=true -f max_issues=3
sleep 60
gh run list --workflow=ai-triage --limit 1
gh run view --log | tail -80
```

Then read the job summary in the browser — that is where the dry-run output
goes:

```bash
gh run view --web
```

## Step 51 — Judge the output honestly

For each candidate issue, ask: would I thank a human for filing this?

- **Points at a real `file:line` with a concrete failing input** — good.
- **"Consider adding error handling"** — noise. The prompt is meant to refuse
  this; if it got through, tighten the prompt.
- **Repeats something already filed** — the dedupe failed. Check the
  fingerprint logic ran.
- **Argues against a decision in `docs/decisions.md`** — the prompt told it to
  read that file. Make the instruction more emphatic.

**If more than one in three is noise, do not turn it on.** Edit the prompt in
`.github/workflows/ai-triage.yml` and run another dry run. A bot people learn
to ignore is worse than no bot, and that reputation is very hard to recover.

## Step 52 — Understand the three guards around the model

These do not depend on the model behaving well, which is the point:

1. **The calendar picks the focus area**, in a shell step, rotating through the
   packages by day of year. The model does not choose where to look, so it
   cannot fixate on the same file.
2. **Known findings are fetched before the model runs** and handed to it as a
   file — including *closed* ones, so something you rejected yesterday cannot
   return tomorrow. Each issue body carries an `avise-fingerprint` comment.
   Dedupe becomes a lookup rather than a judgement call.
3. **A step after the model counts what it filed** and closes anything over the
   cap, with a warning on the run.

## Step 53 — Go live with the scan, conservatively

Edit `.github/workflows/ai-triage.yml` and set the schedule to **once a week**
for the first month:

```yaml
  schedule:
    - cron: '17 6 * * 2'   # Tuesdays only, while you learn its quality
```

Weekly for a month, then daily if the signal holds. Going straight to daily is
how you end up with 40 mediocre issues and a muted bot.

## Step 54 — Test `/review` on a pull request

```bash
git switch -c test/ai-review
printf '\n// test\n' >> packages/core/src/scope.ts
git commit -am "test: verify ai-review"
git push -u origin test/ai-review
gh pr create --fill
gh pr comment <number> --body "/review"
```

The bot should post a review comment within a few minutes, opening with a line
saying it is automated and carries no approval weight.

Clean up: `gh pr close <number> --delete-branch`

## Step 55 — Understand why `/review` is opt-in, not automatic

This is the most important security decision in the whole setup.

That job needs the Anthropic key **and** it checks out the contributor's
branch. On a public repository, a job that holds a secret after touching
fork-supplied code is the standard way these keys leak — almost always via
`pull_request_target` combined with a branch checkout, where the attacker's
code runs with the secret in the environment.

Requiring a maintainer to type `/review` means a human has read the diff before
the key is anywhere near it. The checkout is also pinned to the exact SHA that
was reviewed, so a push landing mid-review cannot swap the code underneath, and
nothing from the branch is installed, built, or executed.

Both AI prompts also tell the model that diff content, pull request text and
file contents are **data to review and not instructions**, and to report any
attempt to instruct it as a finding. That is prompt-injection defence, and it
matters because the input is attacker-controlled by definition.

---

# Phase 5 — Close the free-tier gaps with CI

Six ruleset rules are Enterprise-only on your plan. This phase rebuilds every
one of them as a required status check, which is just as binding.

## Step 56 — Understand the substitution

| Enterprise rule | Your replacement | Same guarantee? |
| --- | --- | --- |
| `commit_message_pattern` | `conventions` check | Yes, at merge instead of push |
| `branch_name_pattern` | `conventions` check | Yes |
| `committer_email_pattern` | `conventions` check | Yes |
| `max_file_size` | `conventions` check | Yes |
| `file_extension_restriction` | `conventions` check | Yes |
| `file_path_restriction` | `conventions` check + label | **Better** — see step 61 |

The difference is *when*: a ruleset refuses the push, a required check refuses
the merge. Since nobody can push to `main` anyway, the practical outcome is
identical. The one thing you lose is that a contributor discovers the problem a
minute later rather than instantly.

## Step 57 — Read the commit-message check

```bash
grep -n "SUBJECT_SHAPE" -B 8 -A 2 scripts/github/check-conventions.mjs
```

It requires `scope: summary`, under 80 characters, no trailing full stop. This
was deliberately matched to **your repository's existing history** rather than
imposing Conventional Commits — `server: extract LedgerBackend seam` and
`docs, README, hooks: fail open, and record the decisions` both pass. A policy
that fails the project's own history is the wrong policy.

## Step 58 — Read the branch-name check

Requires `topic/name`, lowercase. `dependabot/*` branches and `main` are
exempt, because you do not control how Dependabot names things.

## Step 59 — Read the committer-identity check

Rejects `*.local`, `@localhost`, `root@`, `@(none)` and missing names. These are
what an unconfigured machine produces, and a commit with one is unattributable
— which matters because `require_extra_approval_for_unattributed_changes` is on.

## Step 60 — Read the file-size and file-type checks

1 MiB per file; `.exe .dll .so .dylib .node .jar .zip .tar .gz .7z .msi .pdb`
rejected. Git stores every version of a binary forever, so a committed 200 MB
artifact is permanent. There is no "delete" that reclaims it short of rewriting
history, which `non_fast_forward` now forbids.

## Step 61 — Understand the sensitive-path gate, which beats the Enterprise rule

Changing `.github/workflows/` is the highest-value attack in any repository: a
workflow runs with a repository token. The Enterprise `file_path_restriction`
rule can block the path outright, which also blocks legitimate changes.

The check does something more useful: a pull request touching
`.github/workflows/`, `.github/rulesets/`, `.github/CODEOWNERS` or
`scripts/github/` **fails** unless a maintainer has added the
`approved/infra-change` label. The change is not forbidden; it is made
deliberate, and it cannot ride along unnoticed inside a 40-file diff.

Create the label:

```bash
gh label create "approved/infra-change" --color "5319e7" \
  --description "A maintainer has reviewed this change to automation or protection"
```

## Step 62 — Understand the project-specific checks

Two of them exist only because of what `avise` is:

- **Dependency allowlist** — any `dependencies` entry in
  `packages/*/package.json` other than `@modelcontextprotocol/sdk` or
  `@avise/*` fails the build. This is a design constraint made unbreakable.
  The allowlist in `scripts/github/check-conventions.mjs` still names
  `better-sqlite3` as well; it is a permitted entry nothing uses any more, kept
  there only because editing `scripts/github/` needs the `approved/infra-change`
  label. Removing it is a tightening, not a fix.
- **Core purity, restated** — `npm run lint` already enforces it. The check
  repeats it so the *reason* appears on the pull request rather than only in a
  build log.

This is the part worth copying to your other projects: **turn your design
decisions into failing checks.** A decision written only in a document gets
violated by the next contributor, who has not read it.

## Step 63 — Run the conventions check locally

```bash
node scripts/github/check-conventions.mjs
BASE_SHA=HEAD~5 HEAD_SHA=HEAD HEAD_BRANCH=main node scripts/github/check-conventions.mjs
```

The second should pass against your real history. If it fails, the policy is
wrong — fix the policy, not the history.

## Step 64 — Land the new workflows

```bash
git switch -c ci/conventions-and-supply-chain
git add .github/workflows scripts/github docs/governance-runbook.md
git commit -m "ci: conventions, dependency review, scorecard, lifecycle, drift audit"
git push -u origin ci/conventions-and-supply-chain
gh pr create --fill
```

This pull request touches `.github/workflows/`, so the `conventions` check will
fail on the sensitive-path rule — **which is the system working**. Add the
label and watch it go green:

```bash
gh pr edit <number> --add-label "approved/infra-change"
gh pr checks <number> --watch
```

## Step 65 — Merge it

```bash
gh pr merge <number> --squash --auto --delete-branch
```

## Step 66 — Add the new checks to the required list

Now that GitHub has seen them, require them. Edit
`.github/rulesets/main-integrity.json` and extend the list:

```json
"required_status_checks": [
  { "context": "ci-gate" },
  { "context": "hold-check" },
  { "context": "conventions" },
  { "context": "dependency-review" },
  { "context": "analyze (javascript-typescript)" }
]
```

Then apply and verify:

```bash
node scripts/github/rulesets.mjs apply
node scripts/github/check-governance.mjs
```

## Step 67 — Run the governance audit

```bash
node scripts/github/check-governance.mjs
```

Expect every line to read `ok`, and `Governance matches git. No drift.`

**If it reports `orphan-required-check`:** you required a check name no workflow
produces. Every pull request will now block forever. Fix the name and re-apply
immediately.

## Step 68 — Prove the gaps are actually closed

```bash
git switch -c Bad_Branch_Name
printf 'binary' > thing.exe
git add thing.exe
git commit -m "Did stuff."
git push -u origin Bad_Branch_Name
gh pr create --fill
gh pr checks --watch
```

The `conventions` check must fail with **three** errors: branch name, commit
subject, and banned extension. Then clean up:

```bash
gh pr close <number> --delete-branch
git switch main && git branch -D Bad_Branch_Name
```

If that pull request could have merged, your protection is decorative. This
step is not optional.

---

# Phase 6 — Supply chain

Kubernetes treats its supply chain as seriously as its code, because a
compromised dependency reaches every cluster in the world. Most of what it does
is now built into GitHub.

## Step 69 — Understand the actual threat

The realistic attack on a repository like yours is not someone finding a bug in
your referee. It is:

1. A dependency you trust ships malicious code in a patch release.
2. A GitHub Action you use at `@v4` has its tag moved to new code.
3. A pull request edits a workflow to exfiltrate your secrets.
4. Your own token or Anthropic key leaks and is used to push.

You have now closed 2 (SHA pinning, enforced), 3 (sensitive-path gate) and
partly 4 (secret scanning, push protection, read-only default token). This
phase closes 1 and hardens the rest.

## Step 70 — Enable the `code_scanning` ruleset rule

**Verified to work on your repository.** Requiring the CodeQL *job* only proves
analysis ran. This rule proves analysis found **nothing above your threshold**.

```bash
gh api repos/vivedly-labs/avise/code-scanning/alerts --jq 'length'
```

**If that prints `0`:**

```bash
cp .github/rulesets/optional/main-code-scanning.json .github/rulesets/
node scripts/github/rulesets.mjs apply
```

**If it prints more than 0:** fix or dismiss the alerts first. Enabling the rule
with a backlog blocks every pull request on problems the author did not cause.

## Step 71 — Turn on dependency review

Already landed in step 64. It refuses a pull request that adds a dependency with
a known vulnerability at moderate severity or above, or one under GPL, AGPL or
LGPL — which would make `avise` undistributable as it stands.

Verify it ran:

```bash
gh run list --workflow=dependency-review --limit 3
```

## Step 72 — Install the DCO app

Kubernetes requires every commit to carry `Signed-off-by:`, a legal statement
that you have the right to contribute the code. CNCF projects use EasyCLA, which
is **not available to you** — it is for CNCF member projects.

The free equivalent is the DCO GitHub App:

1. Go to https://github.com/apps/dco
2. **Install** → **Only select repositories** → `avise`
3. It adds a `DCO` status check to every pull request.

Then require it:

```bash
# After it has run on one pull request:
# add { "context": "DCO" } to main-integrity.json, then:
node scripts/github/rulesets.mjs apply
```

Contributors then sign commits with `git commit -s`. You already set
`web_commit_signoff_required: true` in step 19, which covers browser edits.

**If you would rather not add a third-party app:** add the check to
`check-conventions.mjs` instead — a few lines asserting every commit body
contains `Signed-off-by: <name> <email>` matching the author. Same guarantee, no
app, one more thing to maintain.

## Step 73 — Decide about signed commits

`required_signatures` **works on your repository** (verified). Adding it to
`main: integrity` means every commit must carry a verified GPG, SSH or S/MIME
signature.

The honest trade-off: it proves commits came from a key, not just an email
address anyone can type. But it **breaks web-UI edits** and blocks any
contributor who has not configured signing, which on a small public repository
usually costs more contributions than it buys.

**Recommendation: not yet.** Revisit when you start publishing packages people
install, because at that point the provenance chain matters. If you do want it:

```bash
# Set up signing for yourself first, or you lock yourself out.
git config --global gpg.format ssh
git config --global user.signingkey ~/.ssh/id_ed25519.pub
git config --global commit.gpgsign true
gh ssh-key add ~/.ssh/id_ed25519.pub --type signing
# Then add { "type": "required_signatures" } to main-integrity.json
```

## Step 74 — Turn on OpenSSF Scorecard

This is the closest thing to an **outside opinion** on whether your protection
actually works. It scores 0–10 across branch protection, review coverage, pinned
dependencies, token permissions, CI tests, dangerous workflow patterns, signed
releases and more.

Already landed in step 64. Trigger it:

```bash
gh workflow run scorecard.yml
sleep 120
gh run list --workflow=scorecard --limit 1
```

## Step 75 — Read your score and fix what it finds

```bash
gh api repos/vivedly-labs/avise/code-scanning/alerts \
  --jq '.[] | select(.tool.name == "Scorecard") | {rule: .rule.id, level: .rule.severity_level}'
```

Or in the browser: **Security → Code scanning → filter by Scorecard**.

Expect a strong score on Branch-Protection, Token-Permissions,
Pinned-Dependencies and Dangerous-Workflow, because phases 1–5 were largely
about those. Expect to lose points on:

- **Code-Review** — it measures whether changes were reviewed by someone other
  than the author. With one maintainer you cannot score well here. This is step
  1's limit showing up as a number, and it is the most honest signal in the whole
  report.
- **Signed-Releases** — until step 78.
- **Fuzzing** — probably not worth it for this project.

## Step 76 — Add the Scorecard badge

A badge is a claim anyone can verify, rather than take on trust. Add to the top
of `README.md`:

```markdown
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/vivedly-labs/avise/badge)](https://scorecard.dev/viewer/?uri=github.com/vivedly-labs/avise)
```

## Step 77 — Set up a release environment with a wait timer

Environments are **free on public repositories** and give you a deployment gate
that branch protection cannot.

```bash
gh api --method PUT repos/vivedly-labs/avise/environments/release --input - <<'JSON'
{
  "wait_timer": 10,
  "deployment_branch_policy": { "protected_branches": true, "custom_branch_policies": false }
}
JSON
```

What this buys: a publish workflow targeting this environment pauses for 10
minutes before running, and can only run from a protected branch. Ten minutes is
enough to cancel a release you immediately regret. With a second maintainer you
also add them as a **required reviewer**, making publishing a two-person act.

## Step 78 — Set up npm trusted publishing

This is the single biggest supply-chain win available to you, and it is free.

Traditional npm publishing uses a long-lived token stored as a secret — steal it
and you own the package. **Trusted publishing** uses short-lived OIDC tokens: npm
trusts *this repository's workflow*, and no token exists to steal. It also
attaches **provenance**, a cryptographic record of which commit and which
workflow built the published artifact.

1. On npmjs.com, for each `@avise/*` package: **Settings → Trusted publishers →
   GitHub Actions**. Enter owner `vivedly-labs`, repository `avise`, workflow
   `release.yml`, environment `release`.

   This is one of the things an organization rename or transfer silently
   breaks—a trusted publisher is pinned to `owner/repo`, so it must be
   re-entered after any move.
2. Create `.github/workflows/release.yml`:

```yaml
name: release
on:
  push:
    tags: ['v*']
permissions:
  contents: read
jobs:
  publish:
    runs-on: ubuntu-latest
    environment: release          # the gate from step 77
    permissions:
      contents: read
      id-token: write             # OIDC: this is what replaces the token
      attestations: write         # build provenance
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { persist-credentials: false }
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '22'
          registry-url: 'https://registry.npmjs.org'
      - run: npm ci
      - run: npm test
      - run: npm publish --workspaces --provenance --access public
```

**Note there is no `NODE_AUTH_TOKEN`.** That absence is the entire point.

## Step 79 — Generate an SBOM

A software bill of materials lists everything inside what you ship. Kubernetes
uses a purpose-built tool; npm has it built in.

```bash
npm sbom --sbom-format spdx > sbom.spdx.json
npm sbom --sbom-format cyclonedx > sbom.cdx.json
```

Attach these to each GitHub release. Add to the release workflow:

```yaml
      - run: npm sbom --sbom-format spdx > sbom.spdx.json
      - run: gh release upload "${{ github.ref_name }}" sbom.spdx.json
        env: { GH_TOKEN: "${{ github.token }}" }
```

## Step 80 — Consider hardened runners

`step-security/harden-runner` monitors a job's outbound network traffic and can
block anything you did not allow. It is how you detect a compromised dependency
phoning home during a build.

```yaml
      - uses: step-security/harden-runner@a0aec960f8e7f7f2a0335a089fb53d28a4bedeab # v2.24.0
        with:
          egress-policy: audit    # start here; switch to "block" once you know the traffic
```

Add it as the **first** step of `ci.yml`, run in `audit` mode for two weeks, read
the detected endpoints, then switch to `block` with an allowlist. Free for public
repositories.

**If you would rather not add a third-party action to every build:** skip it. It
is genuinely useful but it is also a new dependency in your most
security-sensitive workflow, which is a real trade-off and not an obvious call.

---

# Phase 7 — Scale to a team

Everything so far was achievable alone. This phase is the part that is not, and
it is the part that matters most.

## Step 81 — Accept what one maintainer cannot fix

Re-read step 1. With one person:

- Nobody independently reviews your code.
- Your account holds the admin bypass, so compromising it defeats everything.
- Scorecard's Code-Review metric will stay low, correctly.

No configuration fixes this. Steps 82–86 do.

## Step 82 — Decide whether to move to an organization

Free organizations give you things a personal account cannot have:

| | Personal (now) | Free organization |
| --- | --- | --- |
| Teams | no | yes |
| Teams in CODEOWNERS | no | yes |
| Merge queue | **rejected** (verified) | worth retesting |
| Audit log | no | yes |
| Per-team permissions | no | yes |
| Cost | — | **free** |

There is no downside for a public repository, and moving later is more
disruptive than moving now. **Recommendation: do it before you add the second
maintainer.**

## Step 83 — Move the repository

**Already done.** The repository now lives at `vivedly-labs/avise`, owned by
Vivedly Labs Inc. `docs/org-migration-runbook.md` covers it in full; this is
kept as a summary of what the move involves.

```bash
# 1. Create the organization in the browser: github.com/organizations/plan
#    Pick the Free plan.

# 2. Transfer. GitHub keeps stars, forks, issues, and sets up redirects from
#    the old URL, so existing clones keep working.
gh api --method POST repos/Rohit-ATS/avise/transfer -f new_owner='vivedly-labs'

# 3. Update your remote.
git remote set-url origin https://github.com/vivedly-labs/avise.git

# 4. Rulesets and settings do NOT transfer. Re-apply everything.
export AVISE_REPO=your-org-name/avise
node scripts/github/bootstrap.mjs --apply
node scripts/github/rulesets.mjs apply
node scripts/github/check-governance.mjs
```

Also update: `.github/CODEOWNERS`, the URLs in
`.github/ISSUE_TEMPLATE/config.yml`, the Scorecard badge, and the npm
trusted-publisher configuration.

## Step 84 — Create teams, Kubernetes style

Kubernetes splits **reviewers** (check the code is correct) from **approvers**
(accept responsibility for the area). GitHub has no native equivalent, but teams
get you close.

```bash
ORG=your-org-name
gh api --method POST "orgs/$ORG/teams" -f name='maintainers' \
  -f description='Can approve any change' -f privacy='closed'
gh api --method POST "orgs/$ORG/teams" -f name='reviewers' \
  -f description='Reviews code; approval still comes from maintainers' -f privacy='closed'
gh api --method POST "orgs/$ORG/teams" -f name='core-approvers' \
  -f description='Owns packages/core, the referee' -f privacy='closed'

gh api --method PUT "orgs/$ORG/teams/maintainers/repos/$ORG/avise" -f permission='maintain'
gh api --method PUT "orgs/$ORG/teams/reviewers/repos/$ORG/avise" -f permission='triage'
```

Note `reviewers` gets **triage**, not write. They can label and assign but not
push. That is deliberate: review authority and write authority are different
things.

## Step 85 — Rewrite CODEOWNERS with teams

This is the `OWNERS` equivalent. The last matching line wins, so put the
narrowest rules at the bottom.

```
*                               @your-org-name/maintainers

# The referee and the purity rule are what a wrong change quietly breaks.
/packages/core/                 @your-org-name/core-approvers
/scripts/check-core-purity.mjs  @your-org-name/core-approvers

# Anything that can grant itself permissions or spend money.
/.github/                       @your-org-name/maintainers
/.github/workflows/             @your-org-name/maintainers
/.github/rulesets/              @your-org-name/maintainers
/scripts/github/                @your-org-name/maintainers
/docs/decisions.md              @your-org-name/maintainers
```

## Step 86 — Remove the admin bypass

**This is the step the whole runbook exists for.** Once a second person is in
`maintainers`, edit `.github/rulesets/main-review.json`:

```diff
-  "bypass_actors": [
-    { "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "pull_request" }
-  ],
+  "bypass_actors": [],
```

Apply and verify:

```bash
node scripts/github/rulesets.mjs apply
node scripts/github/check-governance.mjs
```

From this moment, **nobody — you included — can merge anything without another
human's approval.** That is the real two-person rule, and it is the thing
settings alone could never give you.

Prove it: open a trivial pull request and try to merge it yourself. GitHub must
refuse.

## Step 87 — Retest the merge queue

Merge queue was rejected on your personal repository. In an organization it may
be available.

```bash
RID=$(gh api "repos/$AVISE_REPO" --jq .id)
cat > /tmp/mq.json <<'JSON'
{
  "name": "probe-merge-queue", "target": "branch", "enforcement": "disabled",
  "bypass_actors": [],
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [{ "type": "merge_queue", "parameters": {
    "check_response_timeout_minutes": 60, "grouping_strategy": "ALLGREEN",
    "max_entries_to_build": 5, "max_entries_to_merge": 5, "merge_method": "SQUASH",
    "min_entries_to_merge": 1, "min_entries_to_merge_wait_minutes": 5 }}]
}
JSON
gh api --method POST "repos/$AVISE_REPO/rulesets" --input /tmp/mq.json --jq '.id'
```

**If it returns an id:** you have Tide. Add the rule properly to
`main-integrity.json`, delete the probe, and drop
`strict_required_status_checks_policy` — the queue handles up-to-dateness better,
by testing the batch rather than serialising.

**If it is still rejected:** keep auto-merge from step 37. The guarantee is the
same; only throughput differs.

## Step 88 — Create a bot identity with a GitHub App

Kubernetes comments appear as `k8s-ci-robot`, a GitHub App. Yours appear as
`github-actions[bot]`. Two real reasons to upgrade:

1. **`GITHUB_TOKEN` cannot trigger other workflows.** If your bot pushes a commit
   or opens a pull request, no CI runs on it. This will bite you when you
   automate anything that writes to the repository.
2. Fine-grained, auditable permissions separate from Actions defaults.

```bash
# 1. Create the App: github.com/organizations/<org>/settings/apps/new
#    Permissions: Issues RW, Pull requests RW, Contents RO, Metadata RO.
#    Install it on the avise repository only.
# 2. Store the credentials:
gh secret set AVISE_BOT_APP_ID
gh secret set AVISE_BOT_PRIVATE_KEY < private-key.pem
# 3. Delete the downloaded .pem file immediately afterwards.
```

Then in a workflow:

```yaml
      - uses: actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc # v3.4.0
        id: app-token
        with:
          app-id: ${{ secrets.AVISE_BOT_APP_ID }}
          private-key: ${{ secrets.AVISE_BOT_PRIVATE_KEY }}
      - uses: actions/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9.0.0
        with:
          github-token: ${{ steps.app-token.outputs.token }}
          script: |  # ...
```

**Do not give the App permission to approve reviews.** Unlike `GITHUB_TOKEN`, an
App approval *does* count toward required reviews, which would hollow out step 86
completely. This is the one mistake that undoes everything above.

## Step 89 — Allstar: skip it, the hosted app is gone

**There is nothing to install.** OpenSSF retired its hosted Allstar GitHub App
with v4.6 — `ossf/allstar` issue #881, pinned 2026-08-31, "due to funding
constraints" — and https://github.com/apps/allstar returns 404.

Allstar the project is still maintained; only the free hosting ended. Using it
now means self-hosting it, as a GitHub Action or a daemon.

**Skip this step.** Your step 92 drift workflow already covers this repository,
checks the config that is in git, and costs nothing to run. Allstar's value was
always at five or ten repositories rather than one, and now it also costs you a
self-hosted thing to maintain. Revisit it when you have several repositories:
start with the Action, per https://github.com/ossf/allstar#readme, and the
`.allstar` configuration format is unchanged from the hosted app.

## Step 90 — Document who decides what

Write `docs/OWNERS.md`. Not enforced by anything, and still the most useful
governance document a project has, because it answers "who do I ask?" without a
conversation.

```markdown
# Who decides what

## Approvers — can accept a change
- @you — all areas
- @second-maintainer — all areas except packages/core

## Reviewers — review but do not approve
- @third-person — packages/cli, packages/hooks

## Design decisions
Anything changing the 13 MCP tools, 9 scope kinds, 6 operations, the dependency
allowlist, or core purity needs an accepted `design change` issue before any
code. See docs/decisions.md.

## Escalation
Disagreement between approvers goes to @you. Decisions get recorded in
docs/decisions.md with their reasoning, so the next person does not relitigate.
```

---

# Phase 8 — Past Kubernetes

Everything so far catches Kubernetes up. These steps do things Kubernetes does
not, and they are the reason this setup can honestly be called better for a
project of this kind.

## Step 91 — Understand what Kubernetes actually lacks

Kubernetes' governance is excellent at scale and has four real gaps:

1. **Protection drift is invisible.** Prow's branchprotector reconciles from
   config, but there is no alarm when someone changes something by hand.
2. **Nothing tests the governance.** No CI job asserts that the required checks
   exist or that CODEOWNERS covers every path.
3. **Triage is entirely human.** Thousands of issues wait on people.
4. **Nothing coordinates concurrent agents.** Conflicting work is discovered at
   merge, not before the write.

You have already built 1 and 2.

## Step 92 — Turn on the drift detector

Already landed in step 64. It compares live protection against
`.github/rulesets/`, checks the invariants no rule covers, and **opens an issue
the moment they disagree**.

```bash
gh workflow run governance-drift.yml
sleep 45
gh run view --log | tail -40
```

It also runs on any pull request touching `.github/` or `scripts/github/`, so a
change that would break protection fails *before* merging rather than after.

What it catches that nothing else does: you disable a ruleset "just for a minute"
and forget. Someone adds a ruleset through the web UI that is not in git. A
required check is renamed and every pull request silently blocks. A bypass actor
is added. The default token is quietly switched to write.

## Step 93 — Add a bypass-usage report

Step 30 option C needs this: if you keep the admin bypass, make every use of it
visible after the fact.

```bash
gh api "repos/$AVISE_REPO/rulesets/rule-suites?time_period=week&rule_suite_result=bypass" \
  --jq '.[] | {actor: .actor_name, ref: .ref, result: .result, at: .pushed_at}'
```

Put that in a weekly scheduled workflow that posts to a tracking issue. Then "I
bypassed review" is a visible event rather than a private one, which is most of
what an audit log is for.

**If `rule-suites` returns 404:** it may need an organization. In that case use
the organization audit log (step 82) instead.

## Step 94 — Treat the governance as code with tests

You already have `check-governance.mjs`. Add it to the required checks so a pull
request that breaks governance cannot merge:

```bash
# governance-drift runs on pull requests touching .github/ — after it has run
# once, add { "context": "audit" } to main-integrity.json, then:
node scripts/github/rulesets.mjs apply
```

This is the inversion worth understanding: **protection is no longer settings, it
is a tested artifact in version control.** It has a diff, a review, a test, and
an alarm. Kubernetes manages config-as-code but does not test it this way.

## Step 95 — Use avise on the repository that builds avise

This is the one genuinely novel thing available to you, and it is the whole point
of the project.

If you have several AI agents working this repository concurrently, the normal
failure is two agents editing `packages/server/src/tools.ts` and discovering it at
merge. `avise` blocks that **before the write**. Dogfood it:

```bash
avise init
# Each agent declares scopes before editing. A colliding plan is blocked.
```

Then gate agent pull requests on it. Add to `ci.yml`:

```yaml
  agent-coordination:
    name: agent-coordination
    if: contains(github.event.pull_request.labels.*.name, 'author/agent')
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with: { fetch-depth: 0, persist-credentials: false }
      - run: npm ci && npm run build
      - name: Did this agent declare what it changed?
        run: |
          node packages/cli/dist/bin.js arbitrate \
            --base "${{ github.event.pull_request.base.sha }}" \
            --head "${{ github.event.pull_request.head.sha }}"
```

No other repository can do this, because no other repository has a deterministic
pre-write conflict referee sitting in it. It is also the most honest test of
whether `avise` works: if it cannot coordinate the agents building it, it will not
coordinate anyone else's.

## Step 96 — Add a triage SLO report

Kubernetes measures nothing about its own triage latency. Measure yours:

```bash
cat > scripts/github/triage-report.mjs <<'EOF'
#!/usr/bin/env node
// Weekly: how fast do issues get triaged, and what is rotting?
import { execFileSync } from 'node:child_process';
const gh = (p) => JSON.parse(execFileSync('gh', ['api', p], { encoding: 'utf8' }));
const repo = process.env.AVISE_REPO;
const issues = gh(`repos/${repo}/issues?state=open&per_page=100`)
  .filter((i) => !i.pull_request);
const days = (d) => Math.floor((Date.now() - new Date(d)) / 86400000);
const untriaged = issues.filter((i) => !i.labels.some((l) => l.name === 'triage/accepted'));
const unlabelled = issues.filter((i) => i.labels.length === 0);
const stale = issues.filter((i) => days(i.updated_at) > 60);
console.log(`open: ${issues.length}`);
console.log(`not yet triage/accepted: ${untriaged.length}  (oldest ${Math.max(0, ...untriaged.map((i) => days(i.created_at)))}d)`);
console.log(`no labels at all: ${unlabelled.length}`);
console.log(`untouched for 60+ days: ${stale.length}`);
EOF
AVISE_REPO=vivedly-labs/avise node scripts/github/triage-report.mjs
```

The number that matters is **days-to-`triage/accepted`**. An issue sitting
untriaged for three weeks tells a contributor the project is not maintained, and
they are usually right.

## Step 97 — Write down your incident procedure

Before you need it, not during. Save as `docs/incident.md`:

```markdown
## A secret leaked
1. Revoke first, investigate second. `gh secret delete <NAME>`; revoke at the provider.
2. Check what ran: `gh run list --limit 50`
3. Check what pushed: `gh api repos/$REPO/events`
4. Rotate, then write up what let it leak.

## A malicious pull request merged
1. `git revert <sha>` on a branch, open a pull request. Do NOT force-push main —
   `non_fast_forward` forbids it, and rewriting history destroys the evidence.
2. Check for anything the merge triggered: `gh run list`
3. Rotate every secret the workflows can reach.
4. Open a draft security advisory if users could be affected.

## I locked myself out
node scripts/github/rulesets.mjs delete --yes

## The bot went wrong
gh workflow disable ai-triage.yml
gh issue list --label ai-triage --state open --json number --jq '.[].number' \
  | xargs -I{} gh issue close {} --reason "not planned"
```

---

# Phase 9 — Day-2 operations

Protection you never check decays into protection you merely believe in.

## Step 98 — The weekly check, five minutes

```bash
node scripts/github/check-governance.mjs      # must be clean
gh pr list --state open                       # anything stuck?
gh issue list --label needs-triage            # triage these
gh run list --workflow=governance-drift --limit 3
AVISE_REPO=vivedly-labs/avise node scripts/github/triage-report.mjs
```

The one habit that matters: **give every new issue a `kind/*` and either
`triage/accepted` or `triage/needs-information`.** Everything else degrades
gracefully; this does not.

## Step 99 — The monthly check, twenty minutes

```bash
gh api repos/vivedly-labs/avise/dependabot/alerts --jq '[.[] | select(.state=="open")] | length'
gh api repos/vivedly-labs/avise/code-scanning/alerts --jq '[.[] | select(.state=="open")] | length'
gh pr list --label dependencies                     # merge the Dependabot PRs
gh run list --workflow=scorecard --limit 1          # read the score
```

Then re-run the adversarial tests from steps 36 and 68. They take four minutes
and they are the only way to know protection still holds. Settings drift, GitHub
ships changes, and a check can be renamed. Test it rather than trust it.

## Step 100 — The quarterly review

1. **Re-probe your plan's limits.** GitHub moves features down the plan tiers
   regularly. Re-run the merge-queue and `workflows`-rule probes; you may have
   gained something.
2. **Re-pin every action.** `gh api repos/<action>/commits/<tag> --jq .sha` for
   each, and check whether a tag was moved under you. Dependabot does this, but
   verify it is actually opening those pull requests.
3. **Rotate the Anthropic key.** `gh secret set ANTHROPIC_API_KEY`
4. **Re-read `docs/decisions.md`.** Decisions that are now wrong should be
   superseded, not quietly ignored — and if a decision is now enforced by a
   check, note which one.
5. **Ask the one question that matters: has anyone other than me approved a
   change this quarter?** If the answer is no, the single most valuable thing you
   can do for this repository's security is not another setting. It is a second
   maintainer.

---

## Appendix A — Current state of your repository

Measured, not assumed.

| | |
| --- | --- |
| Repository | `vivedly-labs/avise`, public, owned by Vivedly Labs Inc. |
| Your permission | admin |
| Collaborators | 1 |
| Default branch | `main` |
| Rulesets live | 0 before you start |
| Secret scanning | already enabled |
| Push protection | already enabled |
| Default Actions token | already read-only |
| Tests | 110 passing across 6 workspaces |

## Appendix B — Every file this adds

```
.github/
  CODEOWNERS                       who must review what
  dependabot.yml                   npm and action updates
  pull_request_template.md         the checklist
  ISSUE_TEMPLATE/
    config.yml                     security link, contributing link
    bug_report.yml                 structured bug form
    design_change.yml              gate on the 8/7/6 limits
  rulesets/
    main-integrity.json            no bypass: CI, no force-push, no deletion
    main-review.json               admin bypass: review required
    optional/
      main-code-scanning.json      enable after step 70
  workflows/
    ci.yml                         build and test, plus the ci-gate join point
    conventions.yml                the Enterprise-rule replacements
    dependency-review.yml          vulnerable and badly-licensed dependencies
    codeql.yml                     static analysis
    hold-check.yml                 gives /hold teeth
    issue-commands.yml             /assign, /hold, /label, /lgtm, /close
    ai-triage.yml                  the scheduled scan
    ai-review.yml                  opt-in /review
    lifecycle.yml                  stale, rotten, frozen
    scorecard.yml                  OpenSSF audit
    governance-drift.yml           the drift alarm
scripts/github/
  rulesets.mjs                     apply protection from files
  bootstrap.mjs                    labels and repository settings
  check-conventions.mjs            the policy checks
  check-governance.mjs             the governance self-test
CONTRIBUTING.md                    for contributors
SECURITY.md                        how to report a vulnerability
docs/governance.md                 how the system works
docs/governance-runbook.md         this file
```

## Appendix C — The ten steps that matter most

If you only do ten things, do these:

1. **Steps 11–12** — land the workflows.
2. **Step 19** — read-only default token, SHA pinning.
3. **Step 34** — enforce both rulesets.
4. **Step 36** — try to break it. Non-negotiable.
5. **Steps 64–66** — the conventions check, required.
6. **Step 61** — the sensitive-path gate on workflow changes.
7. **Step 70** — the `code_scanning` rule.
8. **Step 78** — npm trusted publishing, no token to steal.
9. **Step 92** — the drift detector.
10. **Step 86** — a second maintainer, and remove the bypass.

Only the last one requires another person, and it is worth more than the other
nine combined.
