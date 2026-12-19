# Auditing the referee

avise asks an agent to accept a verdict it did not compute, and asks you to
accept an arbitration record as the account of what happened. Neither of you
has any reason to on trust.

So don't. Every state change avise makes appends a row to an append-only event
log, and two commands read it back:

```bash
avise replay                   # what happened, in order, with durations
avise replay --since <ref>      # scoped to a git ref, or an <a>..<b> range
avise replay --conflict <id>    # one conflict, end to end
avise blame <path>              # who claimed this scope, under which intent
```

Both read the ledger and never write to it. Both add `--json` for tooling.

This page is the contract: what the log holds, what it does not, and what you
can conclude from each.

---

## What is in the log

One row per state change, in `events`:

| column | what it is |
|---|---|
| `seq` | `INTEGER PRIMARY KEY AUTOINCREMENT`. The only ordering that means anything. |
| `at` | epoch milliseconds. A wall clock — used for durations, never for order. |
| `actor` | the agent id that caused it, or `human`, `system`, `unknown`. |
| `type` | one of the vocabulary below. |
| `payload` | JSON. The fields each type carries are listed below. |

The vocabulary is defined in [`packages/ledger/src/events.ts`](../packages/ledger/src/events.ts)
and is **append-only as an interface**: a name is added, never renamed, so a
report written against last year's log still reads this year's.

### State changes

| type | payload | what it records |
|---|---|---|
| `agent.registered` | `name`, `model`, `worktreePath` | an agent joined. `model` is whatever the agent reported; it is not verified. |
| `agent.token.issued` | `agentId` | a credential exists. **Never its value** — only the sha256 is stored, in a separate table. |
| `intent.declared` | `intentId`, `task`, `summary`, `status`, `scopes` | an agent announced what it is about to do. `scopes` are the raw strings as the agent wrote them. |
| `claim.granted` | `intentId`, `leaseSeconds`, `scopes`, `expiresAt` | an expiring lease was taken. |
| `claim.denied` | `intentId`, `denied[]` with `scope`, `holder`, `expiresAt` | a lease was refused because somebody else held it. |
| `claim.released` | `intentId`, `scopes` | the agent gave the lease up, via `announce_done`. |
| `claim.expired` | `claimId`, `intentId`, `scope`, `grantedAt`, `expiresAt` | the lease lapsed. Nobody took it away: see [decision 5](decisions.md). |
| `conflict.detected` | `conflictId`, `normKey`, `verdict`, `rule`, `incoming`, `holderAgentId`, `holderScope`, `intentId` | the referee refused or warned. **This is the verdict, with the rule that produced it.** |
| `conflict.resolved` | `conflictId`, `resolution` | a human ruled. The actor is who ruled. |
| `decision.added` | `decisionId`, `title`, `scopeKeys`, `supersedes` | a decision record was written. |
| `intent.done` | `intentId`, `changesetSummary`, `released` | the agent declared the work finished. |
| `intent.status` | `intentId`, `status` | an intent moved to `blocked`, `warned` or `abandoned`. |
| `mission.set` | `missionId`, `goal`, `constraints`, `nonGoals`, `supersedes` | the mission changed. A new mission supersedes; the old one is kept. |

### Observations

These three are not state changes. They record what an agent *did*, as opposed
to what it told the ledger, and they are the only reason compliance is
measurable at all.

| type | payload | what it records |
|---|---|---|
| `write.allowed` | `normKey`, `reason`, `claimId` | the guard checked a write and a held claim covered it. `reason` is `claim-exact` or `claim-ancestor` — a claim on a directory above the file. |
| `write.blocked` | `normKey`, `reason`, `heldBy` | the guard checked a write and nothing covered it. `reason` is `unclaimed`, `held-by-other` or `unknown-agent`. |
| `write.override` | `normKey`, `reason`, `override`, `pattern` | the guard would have refused, and the write happened anyway. `override` is `skip` (a human set the verdict aside: `AVISE_SKIP`, `AVISE_OVERRIDE`) or `policy` (a `[paths]` exemption, with the `pattern` that matched). |
| `scope.queried` | `normKey` | somebody called `query_scope`. This is what distinguishes a block an agent investigated from one it ignored. |

The two kinds of `write.override` must not be read as one number. A `skip` is
a human rejecting avise's verdict and is the numerator of the override rate;
a `policy` allowance is a rule the human wrote in advance. `avise doctor`
reports them on separate lines, and
[`enforcement.md`](enforcement.md) says why.

---

## What is **not** in the log

Read this part before you conclude anything from a replay.

**avise sees a write only through the guard hook.** On a default (advisory)
install there is no hook, so the `write.*` events never appear —
and a timeline with no writes in it is not evidence that no agent wrote outside
its claim. It is evidence that nobody looked. `avise replay` says so, in those
words, whenever the log holds no write observation. Install the hook with:

```bash
avise init --strict
```

**A declaration is not a claim.** `intent.declared` is an announcement;
`claim.granted` is a lease. An agent can declare a scope and never be granted
it — refused, abandoned, or narrowed afterwards. `avise blame` lists those
separately, under `DECLARED BUT NEVER CLAIMED`, for exactly this reason.

**An arbitration is not a transfer.** `avise arbitrate --allow` records a human
ruling. It does not move the lease, and avise never takes a claim away from a
running agent — see [decision 14](decisions.md). A replay showing `allow`
followed by the original holder still holding is correct, not a bug.

**A reported model is not a verified one.** `model` is a string an agent passed
to `register_agent`. Nothing checks it.

**Containment is syntactic.** v0.1 matches scopes exactly; `avise blame` also
walks ancestors by path and dotted segment, and marks every such row
`ancestor`. A claim on `file:src/` does cover `file:src/pay.ts` as far as the
referee is concerned, but the holder never named that key, and blame never
blurs the two.

---

## Why the log cannot be quietly edited

`events` has two triggers, in
[`packages/core/src/schema.sql`](../packages/core/src/schema.sql):

```sql
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
  BEGIN SELECT RAISE(ABORT, 'events is append-only: UPDATE is forbidden'); END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events ...
```

No code path in avise can rewrite or remove a row — not application code, not
a future migration that forgets. That is [decision 7](decisions.md), and it is
enforced at the storage layer rather than in a review checklist.

### So what does a gap mean?

It means rows went missing some other way: a ledger restored from a backup, a
copied half-written file, a truncated WAL, a disk that lied. `avise replay`
checks for five kinds of damage over the whole log and prints what it finds
**above** the timeline, because a reader who mistakes a fragment for the whole
story has been misled by us:

| finding | what it means |
|---|---|
| `events-missing` | `seq` jumps. The sequence is an autoincrementing key and nothing may delete a row, so the named count of rows is simply gone. |
| `log-starts-mid-stream` | the first `seq` is not 1. Everything before that point is unknown. |
| `clock-went-backwards` | `at` decreases as `seq` increases. Ordering is still right; every duration printed near it is suspect. |
| `actor-never-registered` | an agent acted with no `agent.registered` anywhere. Its name, model and earlier activity are missing. |
| `close-without-open` | a release, expiry, arbitration or completion whose opening record is absent, so what it closed cannot be reconstructed. |

Nothing is repaired and nothing is inferred away. A timeline with known holes
is still worth reading — labelled as one.

A scoped read (`--since`) never reports its own window edge as damage: the
integrity pass runs over the whole log and only the entries are filtered.

---

## Replay is read-only, and that is tested

A command whose job is to show what happened must not add to it.

There is a real trap here. `Ledger.status()`, `activeScopes()`,
`scopeHolders()` and `heldFor()` all call `expireStaleLeases()`, which UPDATEs
`claims` and appends `claim.expired` rows. That is correct for a coordination
path — a lapsed lease must never wedge the repository — and fatal for an audit
path: the first `avise replay` on a ledger with a stale lease would write
entries and then print them back as history.

So `replay` and `blame` are typed against `ReadOnlyLedger`
([`packages/ledger/src/readonly.ts`](../packages/ledger/src/readonly.ts)), the
subset that provably appends nothing: `events()`, `agents()`, `getAgent()`.
Reaching for a mutating method from inside them is a compile error, not
something a reviewer has to notice.

And there is a test that sets up a lease which lapsed an hour ago — the exact
case where `expireStaleLeases` would fire — runs every audit command, asserts
`events` and `claims` are byte-identical, and then expires the lease by hand to
prove the case was not vacuous.

---

## The limits of `--since <ref>`

The event log holds no commits. A git ref can only be mapped to a point in
time: **the ref's commit time.** `avise replay --since` resolves the ref with
`git`, prints the timestamp it resolved to, and filters by `at`.

That makes it a good way to find the right stretch of log and a bad way to
reason about a commit:

- An event inside the window need not belong to that commit.
- Work committed in a ref may have been declared and claimed *before* it was
  authored, and so fall outside the window.
- A rebase or amend changes commit times, and so changes the window.

`--since a..b` takes the commit times of both ends. The output always names the
window it used; run without `--since` for the whole log.

---

## Worked example

```
$ avise replay --conflict 6fd22ede-e4b5-4ce3-a201-2139285c17b4

CONFLICT  6fd22ede-e4b5-4ce3-a201-2139285c17b4

  BLOCK  file:src/pay.ts  (rule: mutation-vs-destructive)
  detected 2026-12-08T10:59:06Z at sequence 9

  bob  (incoming — this declaration was refused)
    declared as   file:src/pay.ts=DELETE
    operation     DELETE
    intent        "remove the legacy payment path"
    declared at   2026-12-08T10:58:51Z (seq 8), 15s before the conflict

  alice  (holder — this one already had the scope)
    declared as   file:src/pay.ts=MODIFY
    operation     MODIFY
    intent        "refactor payments to the new gateway"
    declared at   2026-12-08T10:35:12Z (seq 5), 24m before the conflict

  RULING  deny: alice got there first
          by human, 6m after detection (2026-12-08T11:05:40Z, seq 12)
          An arbitration records a human ruling. It never moves a lease:
          avise does not take a claim away from a running agent.

  WHAT bob DID NEXT ON THIS SCOPE  2
    SEQ  +AFTER  EVENT          WHAT
    ---  ------  -------------  -----------------------------------------------------
     10     40s  scope.queried  queried file:src/pay.ts
     11      2m  write.blocked  write BLOCKED file:src/pay.ts — held-by-another-agent
```

Every line of that is derived from the event log and nothing else. Hand
somebody a copy of `ledger.db` and they get the same output — which is the only
reason a verdict is worth anything.

---

## See also

- [`docs/decisions.md`](decisions.md) — why the log is shaped this way
- [`docs/governance.md`](governance.md) — how changes to the referee are reviewed
