# Benchmark protocol v1

**This document is committed before any run happens.** That is its whole
purpose. Every choice below — which pairs, which model, which arms, what counts
as a pass, what throws a run away — is made here, with no numbers visible. A
protocol written after the measurement is not a protocol, and a reviewer is
right to discard results produced that way.

The machine-readable copy of every pinned value is [`pins.json`](pins.json).
The runner's preflight refuses to start unless each pin it uses appears
verbatim in this file, so the two cannot drift.

Nothing here is a result. Results live in `baseline-v1.md`, which does not
exist until a real run has produced it.

---

## 1. What is being measured

Published CooperBench results show roughly a 30% drop in success when coding
agents work together versus alone. avise claims that a pre-write coordination
layer recovers part of that drop. The measurement is therefore a difference
between arms on one frozen subset, not an absolute score.

The claim avise is allowed to make from this protocol is narrow and worth
stating before the run, so it cannot be widened afterwards:

> On `subset-v1`, with the pinned model and harness, pairs run under
> `coop+avise` were resolved at rate X against `coop`'s Y and `team`'s Z.

Not "avise makes agents better". Not "avise beats coordination". One subset,
one model, one harness version, one run.

## 2. The harness, unmodified

- Package: `cooperbench`, version **`0.0.29`**, installed from PyPI.
- Upstream: <https://github.com/cooperbench/CooperBench>
- It lives in a **sibling directory**, by default `../CooperBench`, overridable
  with `--harness-dir` or `AVISE_BENCH_HARNESS`.

**CooperBench is never vendored into this repository and never modified.** No
copy of it, no patch on top of it, no fork, nothing from its dataset committed
here. Everything avise needs is passed in through flags the harness already
has. If a run would require editing the harness, the run does not happen and
the requirement becomes an upstream issue instead.

The version is pinned because the harness is on PyPI and moves: a baseline
produced against an unknown version compares nothing. The runner reads the
installed version and **refuses to run** when it is not `0.0.29`. Moving the
pin ends protocol v1 — it does not silently re-base an existing baseline.

The runner also reads `cooperbench run --help` and `cooperbench eval --help`
before anything executes, and refuses when a flag or a setting name this
protocol depends on is absent from the harness's own help text. That is the
mechanism that keeps "unmodified harness" honest: when upstream renames
something, the run stops and says which name went missing, rather than
guessing or quietly dropping a flag.

## 3. Model

- Pinned id: **`anthropic/claude-sonnet-5-5`**, passed to the harness's `-m`.
- Identical across all four arms. An arm run on a different model is not part
  of the same run.

**On "exact version".** The pinned id is a routed name, and the served snapshot
behind it can change without the id changing. This protocol does not pretend
otherwise: the runner records, in each run's `manifest.json`, the pinned id and
whatever model string the harness's own run artifacts report, verbatim. If two
arms in one run report different model strings, the run is invalid (§8) — the
arms would not be comparable, and no table may be published from it.

Sonnet rather than the largest available model: four arms over 50 pairs is 200
pair-runs of two agents each, and the budget is one person's. The arms are
compared with each other, so the level matters less than that it is the same
level everywhere. The number is not comparable to published CooperBench
leaderboard figures on another model, and `baseline-v1.md` says so.

## 4. Agent framework

- Pinned: **`openhands_sdk`**, passed to the harness's `-a`.
- Backend: **`modal`**, passed to `--backend`.

One framework for all four arms, including the arms that do not use avise. This
is the least interesting pin and the easiest one to get wrong: avise is reached
over MCP, so the avise arm needs an MCP-capable agent — and if only that arm
got one, the measured difference would be the agent framework, not
coordination. So every arm pays the same cost. The harness's own eval path
requires the `modal` backend for this framework, which is why the backend is
pinned alongside it rather than chosen per run.

## 5. Subset, and how it was chosen

`subset-v1` is **upstream's published `flash` subset, taken verbatim**: 20
tasks, 50 feature-pairs, across 11 repositories.

The reasoning is the reason it is not our own selection. Any subset we picked,
for any criterion we could articulate, would be a subset picked by people who
already know what avise does well — and no amount of explanation makes that
answerable. Upstream published `flash` without reference to avise, so there is
nothing to argue about. We lose the ability to tune the sample; that is the
point.

`flash` rather than `lite` (26 tasks, 100 pairs) for cost: 50 pairs × 4 arms is
already 200 pair-runs. If a run cannot afford four arms, **the subset shrinks
and the arms do not** (§6).

`bench/select.mjs` freezes it:

```sh
npm run bench:select          # reads the prepared dataset, writes subset-v1.json
```

It records the upstream subset name, the dataset directory revision it read,
and a SHA-256 of the upstream subset file, and it sorts pairs by repo, then
task, then pair, so two people get byte-identical output. It **refuses to
overwrite an existing `subset-v1.json`** without `--force`. Frozen means
frozen: later results are quoted against this file, and its SHA-256 appears in
every manifest and in `baseline-v1.md`.

Pair order is the order in that file, for every arm.

## 6. The arms

Four. In this order, every run:

| arm | harness setting | avise injected |
| --- | --- | --- |
| `solo` | `--setting solo` | no |
| `coop` | `--setting coop` | no |
| `team` | `--setting team` | no |
| `coop+avise` | `--setting coop` | **yes** |

Everything else is held constant by the runner: same model, same framework,
same backend, same subset, same pair order, same concurrency, one harness
invocation per pair.

**`coop+avise` is paired with `coop`, and differs from it in exactly one
thing**: the injected MCP server and its instruction text (§7). That is what
makes the pair a comparison rather than an anecdote.

**`team` is not optional.** CooperBench's `team` setting is itself a
coordination layer — a lead plus members, a Redis-backed shared task list
(`coop-task-create`, `coop-task-list`, `coop-task-claim`,
`coop-task-update`), a shared scratchpad mounted in every container, and
role-specific prompts. Without it, a reviewer asks "compared with what?" and
the answer is "compared with no coordination at all", which is not the question
anyone cares about. `team` is the only arm that separates *coordination helps*
from *avise helps*.

The two layers are not the same shape and the comparison is still the right
one. `team` coordinates by assignment: a lead hands out work and the list
records who claimed what. avise coordinates by declaration: nobody assigns
anything, and a write is refused pre-write when it collides with a scope
somebody else declared. One is a dispatcher, the other a referee — avise is
meant to sit *under* orchestrators rather than replace them. A run where `team`
wins tells us something we need to know; the arm is in the protocol before the
run precisely so that result cannot be dropped after it.

`--arm` and `--pairs` exist on the runner for smoke tests. They do not change
what a full run is, and a run that used them is marked partial in its manifest
and cannot produce a published `baseline-v1.md`.

## 7. Injection method, for the `coop+avise` arm only

The agents run in containers the harness builds. avise reaches them as an MCP
server, over the relay, and nothing about the harness is changed to make that
happen.

Per **feature-pair**:

1. The runner allocates a free port and generates a join token for that pair
   alone, then starts one relay:

   ```sh
   avise-server --http --host <bind> --port <port> \
                --db <run-dir>/ledgers/<repo>-task<id>-f<a>_f<b>/ledger.db \
                --join-token <per-pair token>
   ```

   `--join-token` is passed explicitly so the token is never scraped out of the
   relay's startup banner.

2. The runner renders [`agent-config/avise.json`](agent-config/avise.json) for
   that pair — relay URL, that pair's token, and the avise instruction text —
   and passes the rendered file to the harness with `--agent-config`. The
   entry it declares is the stdio relay client, which keeps no ledger and no
   cache of its own:

   ```sh
   avise mcp --relay http://<host>:<port> --token <join-token>
   ```

3. The instruction text is **not written by hand here.** The runner runs the
   real `avise init` into a throwaway git repository and inlines the `AVISE.md`
   it produces. The arm is therefore testing the contract the product actually
   ships, and the text cannot drift from it.

4. After the harness invocation returns — on success, on failure, and on
   interrupt — the relay is stopped and that ledger is never used again.

**The one part upstream does not document.** `--agent-config` takes a path and
the harness "forwards the file path to your agent without parsing it": the
schema belongs to the agent framework, not to the harness, and it is not
specified on any upstream page. So this protocol does not *assume* the
injection landed. It verifies it:

> For each `coop+avise` pair, the runner counts avise tool calls observed
> against that pair's relay and ledger. **A pair with zero avise tool calls is
> not a result.** It is recorded as `injection-unverified` and excluded from
> both the numerator and the denominator of that arm's success rate.

This check is load-bearing rather than defensive. If the config never reached
the agent, or the relay was unreachable from inside the container, the agents
simply ran as the `coop` arm — and avise's tools refuse rather than report
`clear` when the relay is unreachable ([decision
24](../docs/decisions.md)), so the failure is silent at the agent and can only
be caught here. An arm where every pair is `injection-unverified` publishes no
number at all; it publishes the word *unverified*, and the run is treated as
having told us the injection does not work yet.

## 8. Ledger isolation

**One ledger per feature-pair, torn down after each.**

A ledger is stateful on purpose: registered agents, declared intents, held
claims with leases that have not expired, recorded conflicts, and an
append-only event log. Carried into the next pair, it starts that pair against
scopes claimed by agents that no longer exist, from a repository state that no
longer applies. Default leases are 30 minutes, so on a 50-pair arm most pairs
would spend their life blocking against ghosts. **Every pair after the first
would measure contamination.**

It would also fail in the flattering direction, which is worse: stale claims
produce blocks, and blocks look like avise working. One shared ledger is
sufficient on its own for a reviewer to discard the arm.

So, enforced by the runner rather than by discipline:

- The ledger path contains repo, task and both feature ids, so reuse is
  impossible by construction.
- The runner **asserts the path does not already exist** before the pair
  starts. If it does, the run stops: either a pair is being repeated or the
  naming is wrong, and both are bugs worth seeing.
- One relay process per pair, stopped after it, including on failure and on
  interrupt. No relay outlives its pair.
- The ledger **file is kept** under the run directory as evidence. Teardown
  means never used again, not deleted: the event log is the only record of what
  avise decided during that pair, and the failure taxonomy is built from it.
  `--purge-ledgers` reclaims the space when they are no longer wanted.

## 9. What counts as success

**The harness's criterion, not ours.** We did not write the benchmark and we do
not get to define a pass in it.

From `src/cooperbench/eval/evaluate.py` and `.../eval/sandbox.py`, per feature:

```python
"passed": exit_code == 0 and parsed["passed"] > 0,
```

and per pair:

```python
"both_passed": test1_result["passed"] and test2_result["passed"],
```

So: a feature passes when the hidden-test runner exits 0 and at least one test
passed; a pair is resolved only when **both** features pass. In the `coop` and
`team` settings the tests run on the merged tree, not on either agent's patch
alone — which is exactly the property that makes the benchmark about
coordination.

The field the gap script reads is **`both_passed`** in each pair's `eval.json`.
That is all it reads. It does not parse test output, re-run anything, apply a
threshold of its own, or count a pair as partly passed. A benchmark whose
scorer you can argue with is not a benchmark.

Evaluation is a separate, recorded step: the runner passes `--no-auto-eval` and
then invokes `cooperbench eval` itself, so the eval invocation appears in the
manifest like every other command.

## 10. What invalidates a run

Listed before the run, so a bad run is discarded by rule rather than by
judgement once its numbers are visible. Any one of these and the run publishes
nothing:

1. The installed harness version is not the pinned one.
2. `subset-v1.json`'s SHA-256 does not match the one in the manifest.
3. Two arms report different model strings, or any arm ran on a different
   model, framework, backend, concurrency or pair order.
4. The harness was modified, patched, or run from anywhere but an unmodified
   sibling checkout.
5. A `coop+avise` pair ran against a ledger that was not created for it.
6. The manifest is missing, incomplete, or does not contain the exact argv of
   every harness invocation.
7. The run was narrowed with `--arm` or `--pairs` (valid as a smoke test, never
   as a baseline).
8. Logs from a previous run were overwritten — which the runner prevents, and
   which invalidates the run if it is ever observed anyway.

A run invalidated by one of these is not deleted or quietly re-run. It stays in
`bench/runs/`, and the reason is written down.

## 11. Reproducing a run

```sh
pip install cooperbench==0.0.29
cd ../CooperBench && cooperbench prepare && cd -

npm install && npm run build
npm run bench:select               # writes bench/subset-v1.json (once, then frozen)
npm run bench                      # preflight, four arms, eval; one run directory
npm run bench:gap -- bench/runs/<run-id>
```

Each run writes `bench/runs/<utc-timestamp>-<run-id>/`, created exclusively, so
a second run can never land in the first one's directory. `bench/runs/` is not
committed: trajectories are large and are evidence of one machine's run, not of
the method. The method is this file.
