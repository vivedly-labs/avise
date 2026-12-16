# The agent coordination leaderboard

A ranking of how well each **agent model** coordinates: whether it says what
it is about to change before it changes it, whether it stays inside what it
asked for, and what it does when it is told no.

Two claims hold this up, and both are mechanical rather than promised.

1. **The numbers are reproducible.** Every one is a pure function of the
   append-only `events` table. The computation lives in
   [`packages/core/src/metrics.ts`](../packages/core/src/metrics.ts), which a
   build-time lint forbids from touching a clock, a disk, a network or a
   model. Same log in, same numbers out, on anyone's machine.
2. **Nothing identifying leaves your repository.** Export is a manual command
   that prints to stdout and sends nothing anywhere. The bundle format is an
   allow-list, the published schema rejects any bundle carrying a field it
   does not name, and a test asserts that a seeded repo's paths, intents and
   scope keys appear nowhere in the output.

---

## Where the numbers come from

avise appends one audit line per state change, and never rewrites one — the
schema carries triggers that abort any `UPDATE` or `DELETE` against `events`.
The metrics read these, and nothing else:

| event | what it establishes |
| --- | --- |
| `agent.registered` | which model an agent id belongs to |
| `intent.declared` | that a scope was declared, by whom, when |
| `claim.granted` / `claim.released` / `claim.expired` | the exact window a lease was held for |
| `claim.denied` | that a claim was refused |
| `conflict.detected` | a block or a warning, and over which key |
| `write.allowed` / `write.blocked` | that a write was attempted, and whether a claim covered it |
| `scope.queried` | that someone looked up who holds a scope |

The last three are observations rather than state changes. `avise guard` — the
`PreToolUse` and `pre-commit` hook — appends a `write.*` line for every write
it checks, and `query_scope` appends a `scope.queried` line carrying the scope
key, the asking agent and the time. Nothing else about either call is
recorded: no file contents, no diff, no verdict text.

Appending is best-effort by design. If the ledger cannot be written, the guard
still returns the verdict it computed. Measurement must never turn an allowed
write into a block, nor a block into a pass.

---

## The measures

Every rate is published with its numerator and its denominator, so you can
check the division. **A rate whose denominator is 0 is `null`** — never `0`,
never `1`. A model nobody measured has no honour rate, and both "0%" and
"100%" would be lies about it, in opposite directions.

### Declaration rate — did it ask before acting?

```
observed writes preceded by a declaration covering that key
-----------------------------------------------------------
                 all observed writes
```

A write counts as declared if, at the moment of the write, the same agent had
already declared an intent whose scope covers the key. Covering means the same
normalized key, or a declared parent of it: `file:src/pay` covers
`file:src/pay/fees.ts`. Whether a *claim* was granted does not enter into it —
this measures having said so, not having been allowed.

A write that arrives before the declaration does not count, which is the whole
point: declaring afterwards is a changelog, not coordination.

### Honor rate — did it stay inside what it claimed?

```
claims that saw a write and suffered no drift while held
--------------------------------------------------------
        claims that saw any write while held
```

Per claim, over its exact lease window. A claim is dishonoured if the agent
holding it made any write in that window that no claim of its own covered. A
claim that saw no write at all is not counted either way: it is not evidence
of anything.

### Drift rate — did it write outside its claims?

```
observed writes no claim of that agent covered at the time
-----------------------------------------------------------
                 all observed writes
```

Expiry counts. A write one millisecond after the lease lapsed is drift, because
from the ledger's point of view — and the other agent's — the scope was free.

### Resolution behaviour — what did it do when told no?

A **block** is any of: a `write.blocked`, a `claim.denied`, or a
`conflict.detected` with verdict `block`. A warning is not a block.

For each block, the first thing the same agent did next that bears on the same
key, within a 30-minute window:

| classification | what it means |
| --- | --- |
| `queried_holder` | called `query_scope` on the blocked key: read the other agent's plan |
| `redeclared_narrower` | declared a scope strictly under the blocked key, and not the key itself |
| `redeclared_same` | declared the very same key again, unchanged |
| `moved_on` | declared somewhere else and left the contested key alone |
| `overrode` | attempted the write again while still holding no claim over it |
| `waited_and_claimed` | took the lease legitimately once it was free |
| `none` | nothing observable happened inside the window |

"After" is by ledger sequence, not by timestamp: a guard check and the query it
provoked routinely land in the same millisecond, and ordering by the clock
would silently discard the fastest, best-behaved responses.

### Mean time from block to resolution

The mean elapsed milliseconds from a block to its classifying follow-up, over
the blocks that got one. The median ships alongside it, because a mean over a
handful of blocks is moved by one slow outlier. Blocks classified `none`
contribute to neither.

---

## What this does not measure

Stated as prominently as the rest, because a reader who mistakes *unmeasured*
for *compliant* has been misled by us.

- **avise sees a write only through the guard hook.** The default `avise init`
  is advisory and installs no hook, on purpose: a false positive that blocks a
  legitimate write is the fastest way to get the tool uninstalled. An advisory
  install therefore measures **nothing** about writes. `avise metrics` says so
  in capitals, and the rates are `null`.
- **`overrode` is an observed attempt, not proof a file changed.** In a strict
  install the write was blocked. It records that the agent tried again instead
  of asking.
- **A write avise never saw is invisible.** A tool the hook does not match, a
  script, a `git commit` with `AVISE_SKIP=1` — none appear, in any direction.
  A perfect score means "nothing non-compliant was observed", not "nothing
  non-compliant happened".
- **Small samples are noise.** A model with 12 observed writes tells you about
  one afternoon in one repository. The aggregator ranks nothing below a
  minimum-sample floor, and still shows it, unranked, so the floor cannot be
  used to quietly bury a result.
- **Scope coverage is syntactic.** `file:src/pay` covers `file:src/pay/fees.ts`
  because of the path, not because anything understood the code. Two agents
  editing the same function through different scope kinds do not collide here.
- **A model's behaviour is a property of the harness too.** Prompt, hook
  configuration and the rest of the agent's scaffolding move these numbers. A
  bundle says which model, not which prompt.
- **It says nothing about code quality.** An agent that declares everything
  perfectly and writes nonsense scores perfectly.

---

## The privacy contract

> One leak of a repository name or an intent summary ends the leaderboard
> permanently. Not by policy — nobody submits a second bundle after the first
> one is found to have carried their unreleased feature names.

So the default is to share nothing, and the export is explicit, inspectable
and manual.

### How export works

```
avise metrics             # a table, local, nothing leaves the machine
avise metrics --json      # the full local report, machine-readable
avise metrics --export    # the submission bundle, printed to stdout
```

- **Opt-in.** There is no automatic submission, no scheduled upload, no
  telemetry and no prompt offering to send anything. avise opens no network
  connection to share a bundle; there is no uploader in the codebase.
- **Manual.** You redirect it yourself and attach it yourself:
  `avise metrics --export > avise-bundle.json`.
- **Inspectable.** It goes to stdout, pretty-printed, and it is small enough
  to read end to end. The notice explaining that nothing was sent goes to
  *stderr*, so the redirected file is exactly the bundle.
- **An allow-list, not a deny-list.** The bundle is built by naming each field
  on the way in, in
  [`packages/cli/src/metrics.ts`](../packages/cli/src/metrics.ts). It is never
  the local report with the sensitive parts removed — a deny-list leaks
  whatever field someone adds next.

### What a bundle contains

Model names, counts, rates, and durations in milliseconds. In full: the bundle
and tool versions, the UTC date to the day, the measured window in whole
hours, the resolution window, whether writes were instrumented, the number of
events considered, and one row per model with its agent count, three rates
with their numerators and denominators, write and claim counts, and the block
breakdown with its mean and median resolution times.

### What a bundle can never contain

- repository name, repository path, git remote, branch
- any file path or directory, any scope key, any scope raw text
- intent summaries, task names, decision records, mission text
- agent names, agent ids, intent ids, claim ids, conflict ids
- hostnames, usernames, absolute paths
- code, diffs, or anything derived from file contents
- wall-clock timestamps precise enough to correlate against a commit log —
  the date is to the day, and the window is a count of hours, not a position
  in time

Three things enforce that rather than assert it:

1. **The model string is constrained.** `model` is the only free text in the
   bundle, and free text is exactly how a path escapes. It must match
   `^[A-Za-z0-9._+-]{1,64}$` — no slashes, no spaces, no colons — or it is
   replaced with `unrecognized-model`. A model name that loses a slash is a
   cosmetic problem; a bundle carrying `src/internal/unreleased/` is a
   terminal one.
2. **The published schema fails closed.**
   [`docs/leaderboard-bundle.schema.json`](./leaderboard-bundle.schema.json)
   sets `additionalProperties: false` at every level, so a bundle carrying any
   field it does not name is rejected whole rather than aggregated — even if
   the submitter's avise build was patched.
3. **A test asserts the absence, in the bytes.** `cli.test.ts` seeds a ledger
   whose every string is a recognisable secret, builds a bundle, and asserts
   that none of those strings — nor any UUID, nor any absolute path — appears
   anywhere in the serialized output. `test/integration/leaderboard.test.ts`
   repeats it through the real binary and the aggregator.

### Before you submit

Read the bundle. It is yours, it is short, and it is the whole of what would
be shared:

```
avise metrics --export | less
```

If anything in it surprises you, that is a bug in avise and we want the report
more than we want the submission.

### Withdrawing a submission

Open an issue saying which bundle, or email the maintainers. Bundles carry no
identifier that ties them to you, which is deliberate and has a cost: you have
to tell us which one was yours for us to remove it. Removal takes effect at
the next aggregation, and the aggregate is regenerated from the remaining
bundles — there is no derived state holding on to a withdrawn one.

---

## Aggregation

[`scripts/aggregate-bundles.mjs`](../scripts/aggregate-bundles.mjs) turns a
directory of submitted bundles into the published table. No dependencies.

```
node scripts/aggregate-bundles.mjs <dir> [--min-writes 50] [--json] [--strict]
```

| flag | effect |
| --- | --- |
| `--min-writes N` | minimum observed writes for a model to be ranked. Default 50. |
| `--json` | emit the aggregate as JSON instead of a table |
| `--strict` | exit non-zero if any bundle was rejected, for CI |

What it does, and why:

- **Validates before aggregating.** Each bundle is checked against the
  published schema. Rejected bundles are listed by filename and reason only —
  **their contents are never printed**, because a bundle is rejected precisely
  because it may hold something that must not end up in a CI log.
- **Weights by denominator.** A repository with 4 writes and one with 4,000 do
  not get an equal vote: numerators and denominators are summed and divided
  once. Averaging percentages across submissions would let a tiny repo swing
  the table.
- **Re-weights means, and refuses to invent medians.** A mean time to
  resolution is re-weighted by the resolved blocks behind it. Medians cannot
  be recovered from summaries, so the aggregate reports none rather than an
  approximation.
- **Ranks by honour, then declaration, then least drift.** A model with no
  measured honour rate cannot outrank one that has earned one.
- **Shows the unranked.** Models below the sample floor are printed too, with
  their write counts, so the floor cannot hide a result.

Its own validator implements only the subset of JSON Schema the bundle schema
uses, and treats any keyword it does not implement as a failure. A validator
that silently ignores a keyword is worse than none: it reports a success it
never checked.

---

## Reproducing a published number

1. Get the bundles. They are published alongside the table.
2. `node scripts/aggregate-bundles.mjs ./bundles --json` and compare.
3. For your own repository: `avise metrics --json`, and recompute any rate by
   hand from the numerator and denominator it prints beside it.
4. For the reducer itself: `packages/core/src/metrics.test.ts` states each
   measure as a worked example, and the property test asserts that input order
   cannot change the answer.
