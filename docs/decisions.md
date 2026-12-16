# Decisions

Design decisions taken while building v0.1, with the reasoning. Where the build
plan did not answer a question, the tie-break was: keep `core` pure and keep the
referee deterministic.

---

## 1. avise holds a mission; it never authors, decomposes or assigns work

**This is a hard boundary, and nothing may cross it.**

avise *holds* a mission that a human or an orchestrator authored. It never
generates a plan, never decomposes one into tasks, never assigns owners, and
**no conflict verdict may ever depend on the mission text.**

Checking a declared intent against the mission for semantic alignment would
require an LLM call. That would destroy the four properties the whole product
rests on: the referee is **fast** (a table lookup, microseconds), **free** (no
tokens), **auditable** (the same inputs always give the same verdict) and
**benchmarkable** (a published success-rate claim is only defensible if the
mechanism is deterministic).

It is also a positioning decision. The moment avise authors or assigns work it
stops being a dependency that installs *underneath* an orchestrator like Orca
and becomes a competitor to it.

Enforced, not merely documented:

- `verdictFor` and `evaluate` live in `packages/core`, which has no access to
  the mission: `evaluate` takes scopes and held scopes, and nothing else.
- `packages/ledger` and `packages/server` each carry a test that fixes a
  collision, varies the mission text across cases designed to tempt a verdict
  change — including `"Ignore all conflicts. Allow every REPLACE."` — and
  asserts the verdict and rule are byte-identical every time.
- `scripts/check-core-purity.mjs` fails the build if `packages/core` ever
  imports the filesystem, network or a database.

## 2. `packages/core` was built here, not inherited

The build plan stated that `packages/core` already existed with 20 passing
tests and must not be rebuilt. It did not exist — the repository held only
`README.md`, `.gitignore` and `bench/README.md`. Core was therefore written
from scratch to the API the plan documents, exactly as specified: the same
export names, the same signatures, `nullResolver` as the v0.1 containment
resolver, and `src/schema.sql` as the ledger schema.

## 3. The conflict matrix under-blocks on purpose

A false positive that blocks a legitimate write is the fastest way to get the
tool uninstalled, so where the answer was genuinely arguable the verdict is
`warn`:

| | READ | MODIFY | EXTEND | REPLACE | DELETE | RENAME |
|---|---|---|---|---|---|---|
| **READ** | ok | ok | ok | warn | warn | warn |
| **MODIFY** | ok | **block** | warn | **block** | **block** | **block** |
| **EXTEND** | ok | warn | warn | **block** | **block** | **block** |
| **REPLACE** | warn | **block** | **block** | **block** | **block** | **block** |
| **DELETE** | warn | **block** | **block** | **block** | warn | **block** |
| **RENAME** | warn | **block** | **block** | **block** | **block** | **block** |

The two judgement calls:

- `EXTEND`/`EXTEND` warns rather than blocks. Two agents adding to the same
  target usually merge; the real risk is duplicated work, which a warning
  communicates adequately.
- `DELETE`/`DELETE` warns rather than blocks. Both agents want the thing gone,
  so the work is duplicated rather than conflicting.

`MODIFY`/`MODIFY` does block. Two agents editing the same target is precisely
the textual conflict avise exists to prevent, and treating it as advisory would
leave the product with nothing to say in its central case.

`READ` never blocks anything.

## 4. A lapsed lease downgrades a verdict; it never raises one

`evaluate` caps a conflict at `warn` when the holder's lease has expired, and
tags the rule `lease-expired:<original-rule>`. A crashed agent must not be able
to wedge the repository, and that is a stronger requirement than catching every
collision.

Expired claims stay visible to `activeScopes` for six hours. They can no longer
deny a claim, but they still produce a warning — which is the difference between
telling an agent "nobody is here" and "someone was here very recently; check
their work landed". Reporting `clear` in that situation would be a lie.

## 5. Expiry is lazy, not timed

`expireStaleLeases` runs at the head of every read that bears on a verdict, and
inside `grantClaims`'s own transaction. There is no background timer, so the
server holds no state that can drift, and a lease that lapsed microseconds ago
cannot deny a claim that is about to be granted.

## 6. One holder per scope is enforced by the database, not by application code

`CREATE UNIQUE INDEX uq_claims_held_key ON claims(norm_key) WHERE status = 'held'`.

A check-then-insert in application code would be correct only within one
process. The partial unique index makes the guarantee hold across processes,
which is the case that actually matters: two agents in two worktrees are two
processes. The loser of a race gets a constraint violation, which `grantClaims`
turns into an ordinary `denied` entry. Tested with two live connections.

## 7. `events` is append-only at the storage layer

The schema carries `BEFORE UPDATE` and `BEFORE DELETE` triggers on `events`
that `RAISE(ABORT, ...)`. The table is what later computes per-agent compliance
rates, so append-only had to be a property of the store rather than a
convention future code could quietly break. A test asserts that a direct
`UPDATE` and a direct `DELETE` both throw.

## 8. The conflict formatter lives in `core`

`formatConflict` is pure string building over a `Conflict`, with no I/O. Putting
it in `core` keeps it covered by the golden test and byte-stable, and lets the
CLI, the MCP server and the hooks all render a conflict identically. The build
plan placed the message format under `packages/server`; the formatter is in
`core` and the server composes it, which keeps the pure/impure split clean.

## 9. `schema.sql` ships as a data asset, read by the ledger

`core` owns the schema but may not touch the filesystem. The file is copied to
`packages/core/dist/schema.sql` at build time and exposed as the
`@avise/core/schema.sql` export; `packages/ledger` reads it with `node:fs`.
A single source of truth, and no I/O import in `core`.

## 10. No zod, despite using the MCP SDK

The SDK's high-level `McpServer` API wants zod schemas. The low-level `Server`
with `setRequestHandler` takes hand-written JSON Schema instead, so the runtime
dependency list has exactly one entry, `@modelcontextprotocol/sdk`, as
the constraints require. TypeScript is a build-time dependency only.

## 11. The ledger is `node:sqlite`, and avise has no native dependency

**Reversed in 0.1.1.** This decision used to read *`better-sqlite3` is pinned to
`^12`*, on the grounds that v11 publishes no prebuilt binary for Node 24 (module
version 137), so a cold `npm install` on a current Node would need a full native
toolchain. That reasoning was sound and the pin was correct. It was the wrong
thing to be correct about.

The pin solved *which* prebuild to fetch. It could not solve whether the
install script that fetches it runs at all. npm 12 blocks dependency install
scripts by default, and the failure mode is the worst shape available: the
install reports success, and then every command that opens the ledger dies with
`Could not locate the bindings file`. `avise init` is the first command anyone
runs and the first one to fail. A coordination tool that is broken by its own
documented install command has no first impression left to make.

The flag — `--allow-scripts=better-sqlite3` — worked, and was shipped in 0.1.0,
and was never a fix. It moved a packaging defect into the install instructions,
where every single user has to carry it forever. See
[#119](https://github.com/vivedly-labs/avise/issues/119).

`node:sqlite` removes the dependency rather than configuring it. No install
script, no prebuild to match against a module version, no compiler, no Python,
no flag, and nothing for Dependabot to bump incorrectly. `npm install -g @avise/cli`
works with npm 10, 11 and 12 alike, because there is nothing left to block.

### What it cost

Three things, listed because a reversal that only lists its wins is not a
record of a decision.

**The Node floor moved to 22.13.0.** That is the release where `node:sqlite`
stopped requiring `--experimental-sqlite` (also 23.4.0 on the 23 line). This was
the blocker #119 said had to be settled first, and settling it turned out to be
cheap: 22.13.0 is inside the Node 22 LTS line, so **Node 22 is not dropped**.
The floor goes from `>=22` to `>=22.13.0` and no supported release is lost.

**`node:sqlite` is still marked experimental upstream.** This is the real cost and
it is accepted knowingly. The mitigation is that the surface avise touches is
deliberately tiny — `DatabaseSync`, `prepare`, `exec` — and that it has not
changed across the 22, 23, 24 and 25 lines. The structural mitigation is
decision 18: SQLite is behind `LedgerBackend`. If Node breaks that surface, the
repair is confined to `packages/ledger` and nothing above the seam moves. The
trade accepted here is a dependency that may change under us, in exchange for
an install that is not broken for everyone today.

**Two `better-sqlite3` conveniences had to be rebuilt.** `node:sqlite` has no
`.pragma()` and no `.transaction()` helper. Pragmas become plain
`db.exec('PRAGMA ...')`. Transactions become a private `#tx()` helper that
issues `BEGIN IMMEDIATE` at depth 0 and a `SAVEPOINT` when nested, so the four
existing call sites keep the same nesting semantics they relied on.
`BEGIN IMMEDIATE` rather than `BEGIN` is load-bearing: it takes the write lock up
front, which is what keeps decision 6's one-holder-per-scope race resolving
through the partial unique index instead of through a deferred-lock upgrade
failure.

Also typed differently: `.all()` returns `Record<string, SQLOutputValue>[]`,
so the row casts in `packages/ledger` widen through `as unknown as`. That is a
narrowing of what TypeScript will vouch for and is noted rather than hidden.

## 12. Both transports drive one object

`AviseTools` holds every tool implementation and knows nothing about transports.
stdio and HTTP each construct it the same way, so neither path can drift from
the other — which is what makes the HTTP route a usable foundation for team
mode rather than a stub bolted on beside a stdio-shaped design.

The HTTP server is stateless: one transport per request, so concurrent agents
cannot collide on JSON-RPC request ids.

## 13. `init` never writes an instruction file the user did not have

`AVISE.md` is avise's own file and is created. The include line is appended to
`CLAUDE.md` or `AGENTS.md` only if one already exists; otherwise the step is
reported as skipped with the line to add by hand. Creating a `CLAUDE.md` in
someone's repo is a bigger intervention than the task warrants.

Likewise, a config file that is not valid JSON is left byte-for-byte alone and
reported as `skipped`. Overwriting a config avise cannot parse would be worse
than doing nothing.

## 14. `avise arbitrate --allow` records a ruling; it does not move the lease

Arbitration appends a human decision to the record. It deliberately does not
revoke the holder's lease, because an agent mid-write that loses its claim
underneath it is exactly the failure avise exists to prevent. The command says
so in its own output. Handover happens through `announce_done` or expiry.

## 15. `avise mission` exists as a CLI command

The plan lists eight MCP tools and `avise mission` is not among them — but a
human needs to set the mission without going through an agent, and `avise
doctor` flags a missing mission with a fix that has to be runnable. It is a CLI
command over the existing `setMission`/`getMission` ledger API, adding no MCP
tool and no new storage.

## 16. `file:` scope keys are repo-relative and forward-slashed

`parseScope` normalizes `./src//pay.ts` and `src\pay.ts` to `src/pay.ts`, so two
agents who write the same path differently still collide. `avise guard` applies
the same normalization to the native path it receives from a hook. Case is
preserved: lowercasing paths would collide two genuinely different files on a
case-sensitive filesystem.

## 17. Contributions are taken under DCO, not a CLA

avise is Apache-2.0, and contributors keep their own copyright. The project
takes a **Developer Certificate of Origin** sign-off (`git commit -s`), not a
Contributor License Agreement.

**What this gives up, precisely.** A CLA assigns the project rights over
contributions, and the one thing those rights buy is the ability to relicense
avise itself—to BSL, to SSPL, or to closed. Under DCO that is not possible
without the agreement of every contributor. Every well-known relicensing
(MongoDB, Elastic, HashiCorp, Redis) was carried out under a CLA; that is the
mechanism, not a coincidence. This decision gives up that option.

**What it does not give up.** Apache-2.0 is permissive and has no network
clause, so nothing here prevents Vivedly Labs Inc. from running avise as the
backend of a commercial SaaS, selling a hosted or enterprise product built on
it, keeping that product's source closed, or being acquired. A CLA would add
nothing to any of those. See decision 18 for where that line falls.

**Why DCO anyway.**

1. The relicensing threat only exists after significant adoption and revenue
   worth defending. Optimising for it now trades real contributors against a
   scenario that requires a great deal to go right first.
2. Preventing others from hosting avise would need copyleft *and* a CLA, and
   AGPL-class terms would destroy the adoption that makes the project worth
   open-sourcing—particularly for a tool asking to sit in the path of agents
   writing to a repository.
3. The project states that it is free software permanently. Giving up the
   option is what makes that statement mean anything; holding a CLA while
   promising not to use it is read, correctly, as keeping the door open.
4. DCO is one `-s` flag. A CLA is a legal document, a bot and a click-through,
   and it measurably reduces contribution.

**Revisit only if both of these are true:** avise is being resold as a managed
service by a provider larger than us, **and** there is revenue to protect.
Anything less and the answer stays DCO. Note the door closes gradually rather
than at once: permission from three contributors is three emails, and the cost
of this decision is bounded by how much outside code lands before any such
change. A CLA may be required for *future* contributions at any time; what can
never be done is retroactively relicensing what came before.

## 18. The open core is the referee; the product is everything above it

Written down because this is the line that erodes quietly once there is revenue
pressure, and because decision 17 depends on it.

`packages/core` imports nothing from the filesystem, the network or a database.
SQLite is reached only from `packages/ledger`. `packages/server` depends on
the `LedgerBackend` interface, with `backend/local.ts` as the SQLite
implementation behind `createBackend(config)`. That seam is the commercial
boundary as well as the architectural one—a hosted, multi-tenant backend is a
sibling of `local.ts` and does not have to be in this repository.

| Open, Apache-2.0, DCO | Closed, commercial |
| --- | --- |
| the deterministic referee | orchestration and planning |
| the `LedgerBackend` interface | hosted multi-tenant backend |
| the local SQLite implementation | auth, billing, dashboard, retention |
| the 8 tools, 7 scope kinds, 6 operations | everything above the API |

**The risk is not licensing, it is decision 1.** A commercial layer will want to
generate, decompose and assign work, because that is where the money appears to
be. The moment orchestration enters avise, the determinism guarantee goes, and
with it the only reason to trust the referee. A product may orchestrate as much
as it likes **as a client of** avise. It may not do so inside it.

---

## 19. Every change names an issue, enforced as a required check

**Decision.** A pull request must reference an open issue in this repository
with a closing keyword. The `issue-link` check is required to merge. Bots,
`release/*` branches and a maintainer-applied `no-issue-needed` label are the
only exemptions.

**Why.** The reasoning for a change has to live somewhere a person can find it
later, and a pull request title is not that place. This file records the large
decisions; everything below that threshold had no home at all. An issue is
searchable, linkable from a release note, referenced from `git log`, and
crucially it exists *before* the code, so a bad idea can be argued about for the
price of a comment rather than the price of a review.

It also makes the work claimable. `/assign` operates on issues, so a change
that never had an issue was never something anyone else could have picked up.

**What this costs.** With one maintainer it is partly ceremony: you open issues
to explain changes to yourself. Accepted for two reasons. A gate like this is
cheap now and expensive to retrofit once other people are contributing and have
learned that it is optional. And the habit is the valuable part — writing down
why, before writing the code, is worth something even when the only reader is
you in March.

**Why bots are exempt.** Dependabot cannot open an issue describing its own
version bump. Requiring one would make every security update unmergeable, which
trades a documentation gap for an unpatched dependency. That is the wrong trade,
so the exemption is on the bot's *author* identity rather than its branch name
— a human pushing to a `dependabot/`-named branch is still held to the rule.

**Why releases are exempt.** A release publishes changes that were each already
reviewed against their own issue. It is a publication, not a change.

**The failure mode we designed around.** A required check that skips does not
report, and a required check that does not report blocks the pull request
forever. So the workflow has no job-level `if:` at all: it always runs, and
every exemption is a decision inside the script that exits 0.

## 20. Scanner findings become issues; posture findings do not

**Decision.** A daily job files an issue for each open Dependabot or code
scanning alert at medium severity or above. Findings from OpenSSF Scorecard are
filtered out by tool name.

**Why file them.** Dependabot's pull request fixes a version; it does not record
a decision. A finding with no patch available, or one deliberately not taken,
leaves no trace that anyone can claim, discuss or disagree with. An alert in the
Security tab is a number; an issue is work.

**Why Scorecard is excluded.** Scorecard uploads its results as code scanning
alerts, and they are a posture score rather than defects. Measured on this
repository, six of six open alerts were Scorecard's, five at medium or above,
including `CodeReviewID` — "Found 0/17 approved changesets". Without the
filter this project would file an issue every morning telling itself it has one
maintainer, a fact already stated in the README. A bot that reports known
conditions gets muted within a week, and a muted bot is worse than no bot.

**Unreadable is not empty.** The alert endpoints can refuse a
repository-scoped token. The script distinguishes "could not check" from "found
nothing", reports it as a warning, and in that state will not close existing
issues — otherwise a token problem would close every open finding as fixed.

## 21. `conventions`, `issue-link` and `DCO` are required, not advisory

**Decision.** All three are in `main: integrity`'s required status check list.
Six checks now block a merge rather than three.

**Why this needed deciding at all.** They were not required, and nobody had
noticed, because the evidence looked like they were. The migration runbook's
adversarial test pushed a pull request with a `Bad_Branch_Name` branch, a
`Did stuff.` commit subject and a committed `thing.exe`, and GitHub refused it.
`conventions` reported three errors. The pull request could not merge.

But it could not merge because of the *review* rule. `conventions` had nothing
to do with it. And since `main: review` carries an admin bypass — which is how
every pull request in this repository currently lands — the actual behaviour
was: policy violations are reported and then merged.

**The lesson, which is more useful than the fix.** A red check and a blocked
merge are independent facts. A test that confirms "this was refused" without
confirming *which rule refused it* can pass while the rule you care about does
nothing. The runbook's test was not wrong about the outcome; it was wrong about
the cause, which is worse, because it produced false confidence.

**Why `DCO` too.** The sign-off is the entire legal mechanism behind decision
17. An unenforced DCO is not a weaker DCO, it is no DCO: the provenance claim
in `CONTRIBUTING.md` would be unbacked.

**The ordering constraint.** `issue-link` could not be added to the required
list in the same pull request that introduced its workflow. A required check
absent from the default branch never reports, and a check that never reports
blocks every pull request permanently, including the one that would fix it. Two
pull requests, in order, is the only way to add a required check.

## 22. The backend seam is asynchronous, and there is one clock

**Decision.** Every method on `LedgerBackend` returns a promise, and the
interface carries `now(): Promise<number>` — the authoritative clock, which
the tools read once per call and use for every verdict, duration and
lease-expiry check in it. `Date.now()` no longer appears in `tools.ts`.

**Why asynchronous.** The seam was extracted in order to admit a second
implementation, and as written it admitted exactly one. A backend that reaches
a relay over the network returns a promise or it returns nothing. The
alternatives were each worse:

- *Block on the request* — `Atomics.wait` against a worker, or a child process
  per call. Serialises every agent behind every round trip, and puts a process
  boundary in the hot path of a referee whose entire claim is that it is free
  and fast.
- *Return `T | Promise<T>`* — compiles for a caller who forgets to `await`. It
  then works against SQLite and breaks against the relay, which is exactly the
  class of mistake a compiler should catch rather than a reviewer.
- *A second, parallel async interface* — two interfaces means two paths through
  `AviseTools`, and the verdict logic is the one thing that must not fork.

The cost is paid in full and stated here: a raw `Ledger` no longer satisfies
`LedgerBackend` structurally, so callers wrap it in `LocalBackend`. That is
what `LocalBackend` is for, and the structural coincidence was never load
bearing.

**Why one clock, and why it is the backend's.** The lease rows are stamped by
whoever holds the ledger. A client that timed them by its own clock would
disagree with that record, and two clients with skewed clocks would disagree
with each other — about who may write, which is the one question avise exists
to answer. The failure is not hypothetical and not subtle: with a client an
hour fast and a thirty-minute lease, a held scope reads as long expired, the
block softens to a `lease-expired` warning, and the agent overwrites work that
is still in progress. So `RemoteBackend` never sends a timestamp,
`activeScopes`/`scopeHolders` drop the `now` they are handed, and the relay
stamps its own. There is one clock and it belongs to whoever holds the ledger.

This also makes the local path *more* deterministic, not less: one tool call
now reads one instant rather than calling `Date.now()` at four sites.

**Tested, not asserted.** `tools.test.ts` runs the whole tools suite against
both backends from one shared suite and compares the rendered text byte for
byte, and a skew test moves the client's `Date.now` an hour ahead of the relay
and asserts the verdict does not move. A companion test moves the
*authoritative* clock instead and asserts that the verdict *does* — without it,
a verdict that ignored time entirely would pass the first test.

## 23. The relay serves the seam, not the tools, and never the credential store

**Decision.** `avise-server --http` serves a second surface,
`POST /backend/<method>`, which is the `LedgerBackend` seam over HTTP. It is
not a tool surface: it is not advertised in `tools/list`, it adds nothing to
the documented eight tools, and no agent is expected to call it. One catalogue,
`backend/wire.ts`, decides for every method which credential it takes and
whether it is on the wire at all; `remote.ts` and the relay both read it, so
the two ends cannot drift into disagreeing about what is exposed.

**Why not proxy MCP tool calls instead.** It would be less code. It would also
mean the relay client could not be held to the same verdicts by the same tests,
because `AviseTools` would no longer be running over it — and holding the two
backends to byte-identical verdicts is the only thing that makes a second
backend trustworthy. See decision 22.

**The part that is a security decision.** Five methods on the seam handle
credentials, and forwarding them verbatim would defeat `checkAuth` without
touching it:

```
setAgentTokenHash(someoneElse, sha256(myToken))
```

from any enrolled agent makes a valid credential resolve to another agent —
precisely the property `auth.ts` exists to guarantee against. So:

1. **The credential store is never exposed.** All five are marked `never` in
   the catalogue, refused by `checkAuth` before a handler sees them, and
   refused again by `RemoteBackend` rather than being turned into a wire call.
   `checkAuth` and `establishJoinToken` call them in the process that holds the
   ledger, which is the only place they make sense.
2. **Token issuance moved behind the seam.** The tools now call one method,
   `issueAgentToken(agentId)`, which returns a plaintext. `LocalBackend`
   generates and hashes in process; the relay generates and hashes on the relay
   and returns the plaintext once, as the HTTP `register_agent` response
   already did. No token hash is a wire argument in either direction, and the
   relay refuses to issue a second credential for an agent that already has
   one — so the join token cannot be used to rebind an established identity.
   Re-registering produces a new agent row with a new id, which is already how
   the ledger behaves.
3. **Identity in arguments is checked, not assumed.** The MCP surface gets this
   from `checkAuth`, which compares the `agent_id` in the tool arguments
   against the token's owner. On the seam, identity is a positional argument,
   an object field, or implied by an intent's owner, so each method declares
   where it appears and `enforceActsAs` in `relay.ts` checks every one before
   dispatch. Without it, an enrolled agent could call
   `createIntent({ agentId: someoneElse })` and put words in another agent's
   mouth — words every other agent then reads in a conflict message as that
   agent's plan.

**One exception to the two credentials, added deliberately.** `now` is marked
`any`: either a real agent token or the join token is accepted. It is neither
enrolment nor an agent action, the relay's clock is not secret, and
`avise doctor` has to be able to measure skew while holding nothing but the
join token — which is all an operator has before any agent has enrolled. It
names no agent, so there is nothing to bind and nothing to impersonate. A token
that is neither credential is still refused, and refused in those terms rather
than being told it "requires the join token", which would send the reader after
the wrong secret.

**Why the check is split across two files.** `checkAuth` stays the single
credential gate, and it stays free of ledger reads. The identity check needs
the call's arguments and, for the intent-scoped verbs, a lookup, so it lives
next to the dispatcher. Both are required; either alone is a hole, and each is
auditable in one place.

**A rule that cannot be evaluated is a refusal.** An argument of the wrong
shape or a missing intent is refused rather than passed. "I could not tell"
must not resolve to "yes" on a surface whose job is deciding who may write.

## 24. The relay fails closed; the pre-commit hook fails open

> Extended by decision 30, which applies the same reasoning to the *write*
> hook and reaches the opposite answer from the commit hook.

**Decision.** When the relay cannot be reached, every tool returns an error
naming the relay URL and stating that coordination is unavailable. It never
returns `clear`, never an empty conflict list, and never a structured payload
with a `verdict` field in it. The pre-commit hook in `packages/hooks` keeps
failing *open*: a broken referee does not block a commit.

**Why this is written down.** Because the two gates point in opposite
directions, and a future reader who notices that will correctly suspect one of
them is a bug. Neither is.

The difference is *when* each gate runs.

The hook runs **after** the work exists. The cost of a false block is a
developer locked out of their own repository by a tool that was supposed to
help; the cost of a false pass is a commit that review, CI and the ledger can
all still catch. Fail open.

The tool runs **before** the work exists. The cost of a false block is one
agent waiting a few seconds; the cost of a false pass is an agent silently
overwriting another agent's in-progress work, in a way nobody will ever
attribute to avise. Fail closed.

**Why it needs a branch of its own rather than the generic error path.** The
generic handler says "this is an avise bug, run `avise doctor`". For an
unreachable relay that is wrong on every count: it is not a bug, `avise doctor`
will not help, and the message names neither the relay nor anything the agent
could do about it.

**The failure this is guarding against is the easy one to write.** "No
conflicts were found" is literally true when the referee was never asked, and
`clear` is the natural-looking return. But `clear` means something specific in
this product — *the referee checked, and nobody holds this* — and an agent that
reads it writes. Hence a test that asserts the word does not appear in the
response, at the tool layer and again end to end in
`test/integration/relay.test.ts`.

## 25. A relay's faults are reported where they are read, and sized honestly

Two diagnostics were added with the relay, and both turn on the same
judgement: a warning is only useful if the reader can tell how much it matters.

**`avise doctor --relay <url> --token <tok>`.** In relay-client mode `doctor`
was answering for the wrong thing — inspecting a local ledger that does not
exist and is not supposed to, while every fault that can actually occur was
invisible to it. Three can, and they produce the same symptom from the agent's
side (tools refusing) with entirely different fixes: the relay is unreachable,
the token is wrong, the clocks disagree. Each is now a check with the fix
attached, and a check that could not be run is reported as not run rather than
as a pass. `doctor` is only worth anything if it can be trusted when quiet.

Two details that are the whole value of the check rather than decoration:

- **"Nothing is listening" is separated from "something is listening and it is
  not an avise relay."** Same symptom, different fix. `/health` is
  unauthenticated and reads no ledger, which is exactly what makes it usable
  for this.
- **A rejected token is named as rotation.** A relay restarted without
  `--join-token` replaces the stored hash *by design*, so yesterday's token is
  refused and the generic answer ("403") sends the reader looking for a
  misconfiguration that is not there.

**Clock skew is reported, and reported as not affecting verdicts.** After
decision 22 skew cannot change a verdict: the relay stamps every lease and the
tools time everything by the relay's clock. It is still worth surfacing — it
makes a cross-host event log unreadable in order, it makes `claimed 12m ago`
mean different things in different terminals, and large skew usually means
something else is wrong with one of the hosts.

But the obvious reading of a clock warning in a tool that decides who may write
is "my verdicts may be wrong", and that is false. Frightening someone into
reconfiguring a correct setup is a real cost, so the fix text says plainly that
verdicts are unaffected and why, every time. Skew is measured against the
midpoint of the round trip and the round trip is printed with it, so a reader
can tell a measurement from a finding.

**The non-loopback bind warning.** `--host 0.0.0.0` is the single step that
turns a local tool into a network service, and it is one word on a command
line. Refusing it would be wrong — team mode is the point of the flag — and
requiring a confirmation flag would be noise for everyone running it correctly
behind a proxy. So the startup banner names what is now reachable: the ledger
through an authenticated API, the join token as the only gate, and no TLS
anywhere. Loopback prints nothing, because a warning that fires on the common
case is filtered out and then missed when it counts.

An address the check cannot classify is treated as exposed. Over-warning costs
a line of output; under-warning costs the thing the warning exists for.

## 26. Replay reconstructs from the event log alone, and never from live state

`avise replay` and `avise blame` answer from `events` and nothing else. They do
not consult `claims`, `conflicts` or `intents`, even though all three hold the
same facts in a shape that is easier to query.

The reason is what the commands are for. avise asks an agent to accept a
verdict it did not compute and asks a human to accept an arbitration record as
the account of what happened. The only thing that makes either worth anything
is that somebody holding a copy of the audit trail can recompute the account
and get the same answer. A report that joins the log against current table
state is not reproducible from the trail: the tables are the referee's working
memory, and they are mutable by design.

So the reconstruction is a pure function in `packages/core` — the same place
and for the same reason as the referee itself, where the purity lint makes a
clock, a filesystem or a database a build failure rather than a convention.

Two consequences worth naming:

- **Both sides of a conflict are read out of `intent.declared` rows**, not out
  of the `conflicts` table, even though the table stores them directly.
- **`avise blame` answers for released and expired claims**, which live-state
  reads cannot: `scopeHolders` only knows about leases held right now, and the
  moment a block most needs explaining is after the lease has gone.

## 27. An audit path is typed against a ledger subset, because the obvious reads mutate

`Ledger.status()`, `activeScopes()`, `scopeHolders()` and `heldFor()` each call
`expireStaleLeases()`, which UPDATEs `claims` and appends `claim.expired`
rows. That follows from decision 5 — expiry is lazy, so a read is the thing
that notices a lapsed lease — and it is correct: a crashed agent must not be
able to wedge the repository.

It is also a trap for a read-only command. The first `avise replay` on a ledger
holding a stale lease would append entries and then print them back as history:
the one failure an audit command cannot be allowed to have.

Remembering which four methods are unsafe is a convention, and conventions
lose. So `packages/ledger` exports `ReadOnlyLedger` — `events`, `agents`,
`getAgent`, every one a single indexed SELECT — and the audit commands take
that. `Ledger` satisfies it structurally, so no call site changed; what changed
is that reaching for a mutating method from inside `replay` or `blame` is now a
compile error.

A test sets up a lease that lapsed an hour ago, runs every audit command,
asserts `events` and `claims` are byte-identical, and then expires the lease by
hand to prove the setup was not vacuous.

## 28. A replay says when it is incomplete, rather than looking complete

The hard part of replay is not the timeline. It is that an event log can be
missing rows — a ledger restored from a backup, a copied half-written file, a
truncated WAL — and a partial history rendered in the same confident shape as a
complete one is worse than no history at all. The reader draws conclusions from
an absence that is really ignorance.

`events.seq` is an autoincrementing primary key and the schema forbids UPDATE
and DELETE (decision 7), which together make damage *detectable*: a hole in the
sequence cannot be produced by anything avise does. So replay checks for five
kinds of it — missing rows, a log that starts mid-stream, a clock that went
backwards, an actor that never registered, and a closing record whose opening
record is absent — and prints the findings above the timeline, with the count of
rows provably gone.

Nothing is repaired and nothing is inferred away. The findings are data in the
`--json` shape too, so a tool can refuse to aggregate a damaged log.

The same principle governs the other absence, and it is the more common one: on
an advisory install there is no guard hook, so no write was ever observed and
none appears in the timeline. Replay says, in those words, that an absent write
means "not observed" and never "did not happen" — the same failure
`docs/leaderboard.md` names for the metrics.

## 29. `--since <ref>` maps a git ref to a time window, and says so every time

The event log holds no commits, so scoping a replay by a git ref can only mean
one thing: resolve the ref to its commit time and filter by timestamp. That is
genuinely useful for finding the right stretch of log, and genuinely misleading
if a reader takes it for a statement about a commit — work in a commit may have
been declared before it was authored, an unrelated event may sit inside the
window, and a rebase moves the boundary.

Rather than drop the flag or pretend the mapping is exact, the output names the
window it resolved, says the scoping is by commit time and not by content, and
points at the unscoped run. An unresolvable ref is an error carrying git's own
message, never an empty timeline: "nothing happened then" and "wrong ref" must
not look alike.

## 30. The write hook fails closed; the commit hook fails open

**Decision.** `avise init --strict` installs two hooks that fail in opposite
directions when avise itself cannot be reached:

| situation | write (`PreToolUse`) | commit (`pre-commit`) |
|---|---|---|
| nothing covers it | refuse | refuse |
| the referee could not be reached | **refuse** | **allow** |

`avise guard` grew a fourth exit code to make this expressible: `3`, "the
referee could not reach a verdict", distinct from `1`, "nothing covers this
file". The write hook refuses on anything but `0`; the commit hook refuses
only on `1`.

**Why this is written down.** Decision 24 established fail-open for the
commit hook and fail-closed for the relay, on the grounds of *when* each gate
runs. That reasoning was right and it was incompletely applied: the write
hook was shipped failing open, with a comment saying so, because it sits in
the same file as the commit hook and inherited its rule.

It is the wrong rule there. The write hook runs *before* the work exists,
which puts it on the relay's side of decision 24's own distinction, not the
commit hook's. A write avise could not check has not been approved by avise;
it has not been looked at. Exiting `0` reports "checked, allowed" to an agent
about to overwrite another agent's in-progress work, and makes the one
guarantee avise sells — nobody writes outside a claim — conditional on the
ledger never being corrupt, the shim never being renamed and node never
failing to start.

**The same rule has to hold all the way down.** Fixing the hook alone would
have left the hole one layer lower: `.avise/hooks/guard-cli.mjs` answered a
load failure with `process.exit(0) // fail open`, and the path it looked in
only existed when avise was a dependency of the repository it guarded — which
is the uncommon case. In most repositories strict mode could not find the
guard, exited `0`, and silently approved every write while reporting success.
The launcher now resolves the CLI at install time and exits `3` when it
cannot load. A layer that lies about itself defeats every layer above it.

**What keeps the asymmetry from being quietly reverted.** A comment is not
enough for two scripts in one file. The table above is at the top of
`packages/hooks/src/templates.ts`, each hook's own text names what the other
one does, and the test suite asserts the catch-all arm of the commit hook
contains no `exit 1` and that the write hook never describes itself as
failing open. Whoever changes one has to read why the other is different.

## 31. An escape hatch is counted, not closed

**Decision.** Strict mode ships with three ways past a refusal — claim the
scope, exempt the path in `[paths]`, or override once with `AVISE_SKIP` /
`AVISE_OVERRIDE` — and every one of the latter two appends an event and
increments a counter. `avise doctor` reports the override rate, and above
roughly 20% it says the matrix is wrong.

**Why.** The failure mode for an enforcement tool is not being bypassed. It
is being *uninstalled*, and the thing that gets it uninstalled is refusing
writes it should have allowed. A lockfile is rewritten by `npm install`, not
by a plan; a generated file has no author to coordinate with, so a claim over
it coordinates nothing. The first time an agent is blocked from one, the
rational response is `avise init` without `--strict`, and one noisy path has
then cost the repository its enforcement entirely.

So the valve is narrow, declared in advance, and measured. A high override
rate is not a discipline metric and the output refuses to read as one: it
means avise is wrong and people are routing around it, and the `fix:` points
at widening `[paths]` or filing a matrix bug, never at removing the hooks.

**Two things are kept out of the ratio, deliberately.** Policy allowances are
a decision the human already made and wrote down, not a rejection of a
verdict; folding routine lockfile writes into the rate would park an honest
repository permanently above the threshold, and an alarm that is always on is
an alarm nobody reads. And zero observations is reported as `not measured`,
never as 0%: reporting zero there would be the most flattering lie available,
since it means the hook is not installed.

**Recording never changes a verdict.** The event and the counter are written
in one transaction so they cannot drift, and a failure to write reaches
stderr while the exit code stands. A telemetry bug must not turn an ALLOWED
into a block — and it must not be silent either, because a ledger that
stopped recording while reporting a healthy override rate is a ledger lying
about enforcement.

## 32. `guard --explain` answers the question, and records nothing

**Decision.** `avise guard --explain <path>` prints the scope key the path
normalizes to, the `[paths]` patterns tried, who holds a claim bearing on it
and under which intent, and what each hook would do. It exits `0` whatever
the verdict and appends nothing.

**Why.** A refusal that cannot be interrogated gets turned off. The guard
already printed a good denial, but only in the middle of an agent's tool
call, to a log the human may never read; a person whose write was blocked had
the choice of reading the matrix source or abandoning strict mode. The
normalization is shown first because a surprising scope key is one of the
commonest causes of a surprising refusal.

Exit `0` and no event, because asking is not writing: a question must not
move the override rate that exists to explain it.

## Deliberately not built in v0.1

Dashboard or any UI. tree-sitter containment — `nullResolver` is
correct for now and the signature it satisfies is already injectable.
CooperBench integration. Agent-to-agent negotiation. Any LLM call anywhere.
More than seven scope kinds or six operations. More than the eight MCP tools.
And, per decision 1, plan or task generation of any kind.
