# Enforcement

What `avise init --strict` actually does, which direction each hook fails in
and why, and the one number that says whether any of it is working.

Advisory mode asks agents to call avise. Strict mode makes an uncovered write
fail. The difference is two hooks, and the whole design is in which way each
of them fails when avise itself is broken.

## The asymmetry

| situation | write (`PreToolUse`) | commit (`pre-commit`) |
| --- | --- | --- |
| a held claim covers it | allow | allow |
| `[paths]` policy exempts it | allow, with a warning | allow, with a warning |
| nothing covers it | **refuse** | **refuse** |
| the referee could not be reached | **refuse** | **allow** |

The last row is the one that matters, and it is the one that is easy to get
backwards.

**A write avise could not check is refused.** The referee must not approve
what it could not see. If the ledger will not open, avise has not decided the
write is fine — it has decided nothing, and exiting 0 would report "checked,
allowed" to an agent about to overwrite someone else's work. The guarantee
avise sells is *nobody writes outside a claim*, not *usually nobody*, and it
cannot be conditional on the ledger never being corrupt, the shim never being
renamed, or node never failing to start.

**A commit avise could not check is allowed.** A broken referee must never
stop a person from saving their work.

The costs are not symmetric in either direction. A refused write costs an
agent one tool call and a message naming exactly what to declare. A refused
commit costs a human something they cannot get back by trying again, in the
moment they were trying to keep it — and the second time that happens for a
reason that was not their fault, avise is uninstalled, and the write hook
goes with it. Over-blocking a commit is how enforcement dies; under-blocking
a write is how it becomes theatre.

## The guard's exit codes

Both hooks consult `avise guard`, so the command has to tell them apart:

| code | meaning | write hook | commit hook |
| --- | --- | --- | --- |
| `0` | allowed — a held claim covers it, or policy exempts the path | allow | allow |
| `1` | refused — a definite "nothing covers this file" | refuse | refuse |
| `2` | usage error — the caller is wrong, not the repository | refuse | allow |
| `3` | undecided — the referee could not reach a verdict | refuse | allow |

`1` and `3` are different answers. `1` means avise looked and said no; `3`
means avise could not look. Neither hook may collapse one into the other, in
either direction. The write hook treats everything but `0` as a refusal; the
commit hook refuses only on `1`.

This holds all the way down. `.avise/hooks/guard-cli.mjs`, the launcher the
write hook shells out to, exits `3` when it cannot load the CLI at all —
never `0`. A launcher that answered a load failure with `0` would be a silent
off-switch for the entire guarantee: every write in the repository approved by
a referee that was never consulted, with nothing anywhere saying so.

## Escape hatches, in order of how little they cost

A refusal with no way out is a refusal that gets the hook deleted, so there
are three, and they are ordered deliberately:

1. **Declare and claim the scope.** One tool call. This is the intended path.
2. **Exempt the path in `[paths]`**, if a claim should never have been needed
   there. Declared in advance, visible in `avise doctor`, and recorded.
3. **`AVISE_OVERRIDE=1`** for one write, or **`AVISE_SKIP=1 git commit`** for
   one commit. Allowed, and counted.

Uninstalling is not on the list. If you are reaching for it, the override rate
below exists so that you do not have to.

Before any of them, ask why:

```bash
avise guard --explain src/payments.ts
```

It prints the scope key the path normalizes to, which `[paths]` patterns were
tried, who holds a claim bearing on it and under what intent, and what each
hook would do. It exits `0` whatever the answer and records nothing: asking
why a write would be refused must not move the metric that exists to explain
it.

## `[paths]`, and how it differs from `[overrides]`

```toml
[paths]
"package-lock.json" = "allow"
"dist/**"           = "allow"
"vendor/**"         = "allow"
```

Two values: `allow` (a write here needs no claim) and `claim` (the default —
it does). The first pattern that matches decides, so the file reads top to
bottom. Patterns support `*`, `**` and `?` against the repo-relative POSIX
path; everything else, `.` included, is literal. A value the parser cannot
read is a warning that `avise doctor` surfaces, and the path still needs a
claim: a typo must never silently widen an exemption.

These exist because strict mode is otherwise all-or-nothing, and the first
thing it blocks is the thing nobody wants to declare a claim for. A lockfile
is rewritten by `npm install`, not by a plan. `dist/` is generated. `vendor/`
is somebody else's code. A generated file has no author to coordinate with,
so a claim over it coordinates nothing — it is paperwork with no counterparty.
The first time an agent is blocked from a lockfile it never meant to edit, the
rational human response is to turn strict mode off for the whole repository,
and one noisy path should not cost a repository its enforcement.

`avise init --strict` seeds the common ones. Every exemption is a hole, so
they are narrow, and each allowed write is recorded: a pattern that fires
constantly is evidence about the pattern.

**`[paths]` is not `[overrides]`.** They sit at different layers and answer
different questions:

- `[overrides]` caps the **verdict** the referee reaches about a scope two
  agents both declared. It only ever downgrades.
- `[paths]` exempts a **file** from needing a claim at all, at the guard.

A policy exemption outranks another agent's claim on the same path, which is
the point: refusing a lockfile write because somebody else's `npm install`
happened to claim it is exactly the noise the valve removes.

## The override rate

The single most important number avise produces:

```
override rate = skips / (skips + refusals)
```

A high override rate **is not a discipline metric**. It does not mean the
humans are careless. It means the matrix is wrong: avise is refusing writes
that should have been allowed, people are routing around it, and the step
after routing around it is uninstalling it. Above roughly 20%, that is an
emergency, and `avise doctor` says so in those terms:

```
  warn  override rate 43% (3 overrides of 7 refusals) — above 20%, which means
        the matrix is wrong, not that people are careless
         fix: Agents are being refused writes they should be allowed, and are
              routing around avise. Run `avise guard --explain <path>` on a path
              that keeps being overridden. ... Do not answer this by removing
              the hooks.
```

Two things are deliberately kept out of that ratio.

**Policy allowances.** A `[paths]` exemption is a decision the human already
made and wrote down, not a rejection of avise's verdict. Counting routine
lockfile writes in the rate would park any honest repository permanently above
the threshold, and an alarm that is always on is an alarm nobody reads. They
are reported, on their own line.

**Zero observations.** No write ever checked is reported as `not measured`,
never as a 0% override rate. Reporting zero there would be the most
flattering possible lie available: it means the hook is not installed.

Every refusal and every override appends an event and increments a counter, in
one transaction, so the two cannot drift. The events are
`write.allowed`, `write.blocked` and `write.override` — readable with
`avise replay` and `avise blame`, like every other verdict avise has ever
given. The counters exist only so `avise doctor`, which runs on every install,
does not have to scan the whole log to print one number.

Recording never changes a verdict. If the append fails, the exit code stands
and the failure goes to stderr: a telemetry bug must not turn an ALLOWED into
a block, nor a refusal into an allowance. Silence would be worse than either —
a ledger that stopped recording while reporting a healthy override rate is a
ledger lying about enforcement.

## What strict mode does not do

- **It does not police people.** A commit with no `AVISE_AGENT_ID` is a human
  commit, and it is allowed with a note saying it was not checked. avise
  coordinates agents.
- **It does not cover writes outside the hooked tools.** A `Bash` heredoc, an
  editor, another agent with no hook installed — none of those are seen. The
  event log therefore measures the writes avise *observed*, which is why
  anything computing a rate from it has to be able to say "not measured".
- **It does not take a lease away from a running agent.** Arbitration records
  a human's ruling; it never moves a claim.

Full contract for the event log, including what it does not contain:
[`audit.md`](audit.md).
