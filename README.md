# avise

[![ci](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml/badge.svg)](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/vivedly-labs/avise/badge)](https://scorecard.dev/viewer/?uri=github.com/vivedly-labs/avise)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@avise/cli.svg)](https://www.npmjs.com/package/@avise/cli)

**Agents declare what they're about to change, before they change it.**
Colliding plans get blocked pre-write, not discovered at merge.

A coordination layer for parallel coding agents. Works with any MCP agent —
Claude Code, Codex, Cursor — and sits under orchestrators like Orca rather
than replacing them.

**Status:** pre-alpha. Establishing the CooperBench baseline.

## Why

Isolation (git worktrees) is solved. Coordination is not. Published results
show roughly a 30% drop in success when coding agents work together versus
alone, despite each agent reporting success individually.

avise is not an orchestrator — it does not spawn or assign agents — and not a
merge tool — it does not resolve text conflicts. It stops conflicts being
created.

## What a block looks like

```
BLOCKED  symbol:PaymentService

  You declared:   REPLACE
  agent_a holds:  EXTEND  (claimed 12m ago, lease expires in 18m)
  Their intent:   "add retry wrapper to payment failures"
  Rule:           mutation-vs-destructive

  A REPLACE would discard work already in progress on the same target.

  Options:
    1. query_scope("symbol:PaymentService") to see their full plan
    2. Narrow your scope so it does not overlap
    3. Wait for their lease to expire, then re-declare
```

The verdict comes from a 6x6 lookup table. No model call, so it is fast, free,
auditable and benchmarkable.

## Quickstart

From a cold clone:

```bash
git clone <this repo> && cd avise
npm install
npm run build
npm test            # expect: all workspaces pass
```

Then wire it into your own repo:

```bash
cd /path/to/your/repo
node /path/to/avise/packages/cli/bin/avise init
```

`init` detects the agents installed in the repo, merges an `avise` MCP server
entry into each agent's config — backing the file up first and keeping every
server already there — writes `AVISE.md`, and adds `.avise/` to `.gitignore`.
It prints exactly what it changed, and running it twice changes nothing.

Set the mission so agents know why the work exists:

```bash
avise mission set "Cut payment failure rate below 1% this quarter." \
  --constraint "must stay backward compatible with the v1 API" \
  --non-goal   "changing the auth system this sprint"
```

Restart your agent, then watch it:

```bash
avise status    # agents, held scopes, expiring leases, open conflicts
avise doctor    # checks the install and says how to fix what is wrong
avise health    # whether avise is being used, not just installed
```

### Two agents in two worktrees

Each worktree is its own git root, so each would get its own ledger by default
— which defeats the purpose. Point both at one file:

```bash
git worktree add ../repo-b
cd ../repo-b && avise init --db /abs/path/to/repo/.avise/ledger.db
```

`avise doctor` warns when a config points at a different ledger than the one
it is inspecting.

### Two agents on two machines

A shared file no longer works, so the agents share a *relay* instead. One host
runs the server over HTTP; it holds the only ledger.

```bash
# on the host that will hold the ledger
avise-server --http --port 7391 --db /srv/avise/ledger.db
# prints a join token once: that is what agents enrol with
```

Agents whose MCP client speaks the HTTP transport point at `http://host:7391/mcp`
directly. Agents whose client can only launch a local command get the same
relay over stdio:

```bash
avise mcp --relay http://host:7391 --token <join-token>
```

That is a proxy and nothing more. It keeps **no ledger and no cache**: every
call is a round trip, because each one sits beside an LLM call that takes
seconds and a cached "nobody holds this" is a licence to overwrite somebody. It
has no clock of its own either — the relay times every lease, so a laptop whose
clock is an hour out cannot talk itself into a write.

**If the relay cannot be reached, the tools refuse.** They never report
`clear`, because that word means *the referee checked and nobody holds this*,
and an agent that reads it writes. Note that the pre-commit hook goes the other
way and fails open: a commit must not be blocked by a broken referee, but a
write must not be approved by one. The reasoning for both is in
[decision 24](docs/decisions.md).

A relay sees scope names, intent summaries and decisions. It never sees file
contents, diffs or source code — see
[the trust model](SECURITY.md#what-a-relay-can-see-and-what-it-cannot).

Running one for a team, how agents join, and a worked two-host example:
[`docs/cross-machine.md`](docs/cross-machine.md). `avise doctor --relay <url>
--token <tok>` checks reachability, the token and clock skew, each with the fix.

### Enforcing it

By default avise is advisory: agents must choose to call it. To make writes
that no claim covers actually fail:

```bash
avise init --strict
```

That installs a Claude Code `PreToolUse` hook on `Write`/`Edit`, a git
`pre-commit` hook, and a `.avise/policy.toml` exempting the paths nobody
coordinates over — lockfiles, generated output, vendored code.

The two hooks fail in **opposite directions**, and that is the design:

| situation | write | commit |
| --- | --- | --- |
| nothing covers it | **refuse** | **refuse** |
| the referee could not be reached | **refuse** | **allow** |

A write avise could not check is refused, because the referee must not approve
what it could not see. A commit avise could not check is allowed, because a
broken referee must never stop a person from saving their work. `AVISE_SKIP=1`
gets a human past the commit hook, and is recorded.

Before a refusal bites, ask why:

```bash
avise guard --explain src/payments.ts
```

Every refusal and every override is counted, and `avise doctor` reports the
override rate. Above roughly 20% it says plainly that the matrix is wrong —
not that your agents are careless — because the alternative to fixing it is
somebody switching enforcement off.

Full contract, including the guard's exit codes:
[`docs/enforcement.md`](docs/enforcement.md).

## The loop an agent follows

1. `register_agent` once, at the start.
2. `declare_intent` before the first write. Returns `clear`, `warn` or
   `blocked` — plus the mission and every prior decision governing the declared
   scopes, unprompted and at no extra call.
3. If blocked: `query_scope` to see the other agent's plan, then narrow the
   scope or wait.
4. `claim_scope` to take an expiring lease, then do the work.
5. `announce_done` to release it, so blocked agents can proceed.

Leases expire on their own, so a crashed agent can never wedge the repository.

## Auditing it

Every verdict avise ever gave is in an append-only event log, and two commands
read it back:

```bash
avise replay                   # what happened, in order, with durations
avise replay --conflict <id>   # one conflict: both declarations, the rule, the ruling
avise blame src/payments.ts    # who claimed this file, under which intent
```

Both read the ledger and never write to it. Both take `--json`.

This is the answer to "why should I trust the referee?" — you don't have to.
And when the log has holes, because an agent crashed or a ledger was restored
from a backup, `replay` says so above the timeline rather than present a
fragment as the whole story.

Full contract, including what the log does **not** contain:
[`docs/audit.md`](docs/audit.md).

## Seeing it

```bash
avise dash                     # a visual fleet view, in the browser
avise dash --port 7390
avise dash --relay <url> --token <tok>   # the team view, across machines
```

Every agent with its state, the scopes it holds with lease countdowns, the
collisions, and the event log scrubbable backwards. It reads the ledger through
the same seam the tools use, so the cross-machine view is the same code with a
different backend rather than a second feature.

An agent's state is **derived** from the log, because avise never sees a
process — it has no pipe to an agent and no way to ask whether one is alive.
Seven states, each inferred from specific events, with the precedence between
them written down: [`packages/dash/README.md`](packages/dash/README.md).

It is read-only, with one exception. A blocked collision needs a human
decision — two agents want the same scope, and no amount of agent politeness
settles whose work takes priority — so the dash queues those and offers
`avise arbitrate` on each. That is the honest answer to "who resolves it?",
and it is why the view is worth having rather than being a screensaver.

## Is it working?

`doctor` says whether avise is **installed**. Every check it makes passes on a
repository where nobody has declared an intent in a week — which is how a tool
like this one actually dies: not uninstalled, just unused.

```bash
avise health          # six numbers, each with its healthy range
avise health --json   # the same report, for scripting
```

Declares per write, the override rate, active agents, leases that lapsed
instead of being released, conflicts detected against conflicts resolved, and
near-miss warnings issued against warnings acted on. Each line prints the
number, the range it should sit in, and what to do when it is outside it. A
number with nothing behind it reads `not measured`, never a flattering zero.

If declares per write is near zero, the page says what that actually means:
**`AVISE.md` is the likely bug, not the referee.** An agent that never
declares was never told to in a way it acted on.

It is local by construction — no network, no telemetry, nothing phoned home —
and it appends nothing to the ledger it reads. The page may contain paths and
intent summaries, so pasting it is your call and never ours:
[`docs/health.md`](docs/health.md).

## Scopes

A scope is `kind:key=OPERATION`.

- **kinds:** `file` `symbol` `interface` `route` `schema` `config` `dep`
- **operations:** `READ` `MODIFY` `EXTEND` `REPLACE` `DELETE` `RENAME`

```
file:src/payments/index.ts=MODIFY
symbol:PaymentService=EXTEND
route:POST /checkout=EXTEND
schema:orders.status=RENAME
dep:stripe=REPLACE
```

Pick the narrowest scope that covers the change: a narrow scope collides with
fewer agents.

## Policy

Optional, at `.avise/policy.toml`:

```toml
lease_seconds    = 1800
first_claim_wins = true
on_block         = "refuse"   # refuse | warn — "warn" makes everything advisory
escalate_after   = 2

[overrides]
"file:package-lock.json" = "warn"   # downgrade a noisy path

[paths]
"package-lock.json" = "allow"       # needs no claim at all
"dist/**"           = "allow"
```

`[overrides]` only ever downgrades the **verdict** the referee reaches about a
scope two agents both declared. Nothing can raise one.

`[paths]` is a different thing at a different layer: it exempts a **file** from
needing a claim, at the guard. `allow` or `claim`, first match wins, with `*`,
`**` and `?`. An allowed write is allowed with a warning and recorded, never
silently. `avise init --strict` seeds the usual suspects. Which to reach for:
[`docs/enforcement.md`](docs/enforcement.md).

## Layout

| package | what it is |
|---|---|
| `packages/core` | scope parsing, the conflict matrix, the evaluator, the formatter. **Pure** — no filesystem, network or database, enforced by a build check. |
| `packages/ledger` | SQLite persistence: agents, intents, claims, conflicts, decisions, and an append-only event log. |
| `packages/server` | the MCP server and its eight tools, over stdio and HTTP; the relay client, and the relay RPC surface it calls. |
| `packages/cli` | `avise init / status / guard / replay / blame / arbitrate / dash / doctor / mission / mcp`. |
| `packages/dash` | the read-only fleet view, and the activity model derived from the log. **No dependencies at all** — the view must never sit in the referee's path. |
| `packages/hooks` | the opt-in PreToolUse and pre-commit hook templates, and the asymmetry between them. |

What avise will never be, as commitments: [`docs/SCOPE.md`](docs/SCOPE.md).
Design decisions and their reasoning: [`docs/decisions.md`](docs/decisions.md).
Strict mode, the hooks and the override rate: [`docs/enforcement.md`](docs/enforcement.md).
Auditing the event log: [`docs/audit.md`](docs/audit.md).
Running avise across machines: [`docs/cross-machine.md`](docs/cross-machine.md).

## Benchmark

Measured against unmodified upstream CooperBench. Subset selection and raw
results live in `bench/`. The benchmark is never vendored or modified.

## Requirements

Node 22 or newer.

`better-sqlite3` is a native module and installs a prebuilt binary. npm 12
blocks install scripts by default; if `npm install` warns that the script was
blocked, allow it once:

```bash
npm install-scripts approve better-sqlite3
npm install
```

## Contributing

Issues are claimed by commenting `/assign` on them. `main` is protected: merging
needs green CI on Linux and Windows, a CodeQL pass, and a code owner's review on
the latest commit.

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — claiming work, the slash commands, what
  gets a change rejected
- [`docs/SCOPE.md`](docs/SCOPE.md) — the four lines a change must not cross, and
  what to do instead of crossing one
- [`docs/governance.md`](docs/governance.md) — how `main` is protected, what the
  bots do, and what the protection does not cover
- [`docs/governance-runbook.md`](docs/governance-runbook.md) — step-by-step setup
  of the protection, the bots, and the supply chain
- [`docs/org-migration-runbook.md`](docs/org-migration-runbook.md) — moving to a
  GitHub organization, licensing, and publishing
- [`SECURITY.md`](SECURITY.md) — reporting a vulnerability, and what is in scope

## License

Apache-2.0. See [LICENSE](LICENSE).

Contributions are accepted under the [Developer Certificate of
Origin](https://developercertificate.org/): contributors keep their copyright,
and the project cannot be relicensed without their agreement. Sign commits with
`git commit -s`.

Copyright 2026 Vivedly Labs Inc. and the avise contributors.

## Who maintains this

One person, today. Every change still goes through a pull request with CI,
linear history, signed-off commits and the policy checks in
[`docs/governance.md`](docs/governance.md) — but there is no second reviewer, so
nobody reads the code before it lands. OpenSSF Scorecard scores Code-Review low
here, and that is accurate rather than unfair. If that matters for your use,
pin a commit you have read.
