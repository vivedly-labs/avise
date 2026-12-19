# bench

Measured against **unmodified upstream CooperBench**, which lives in a sibling
directory and is never vendored or patched. The method is fixed before any run:

- [`PROTOCOL.md`](PROTOCOL.md) — the protocol, committed before the first run.
  Model, harness version, subset and how it was chosen, the four arms, how
  avise is injected, ledger isolation, what counts as success, and what
  invalidates a run.
- [`pins.json`](pins.json) — machine-readable copy of the pinned values. The
  runner refuses to start unless each one is quoted verbatim in `PROTOCOL.md`.

Three scripts, each one command:

| command | what it does |
| --- | --- |
| `npm run bench:select` | freezes `subset-v1.json` from upstream's published subset |
| `npm run bench` | preflight, then the four arms, then evaluation — one run directory |
| `npm run bench:gap -- bench/runs/<id>` | reads that run's eval output and writes `baseline-v1.md` |

## What is here, and what is not

| file | status |
| --- | --- |
| `subset-v1.json` | frozen pair selection, never edited once published. Produced by `bench:select` from the prepared dataset, then committed. |
| `baseline-v1.md` | arm, pairs, passed, success rate. **Written only by `bench:gap`, from a real run.** |
| `failure-taxonomy-v1.md` | failed pairs classified from the harness's own eval fields. Written by `bench:gap --taxonomy`. |

The last two are absent until a run has produced them, and that is deliberate
rather than an omission: a results file in this repository is a claim about
what happened on real hardware, and there is nothing to publish before the
first run. `bench:gap` writes nothing when pointed at a directory with no eval
output.

`bench/runs/` holds run directories and is not committed — trajectories are
large, and they are evidence of one machine's run rather than of the method.
The method is `PROTOCOL.md`.

## The four arms

| arm | harness setting | avise |
| --- | --- | --- |
| `solo` | `--setting solo` | no |
| `coop` | `--setting coop` | no |
| `team` | `--setting team` | no |
| `coop+avise` | `--setting coop` | yes |

`team` is CooperBench's own coordination layer — a lead, members, and a shared
task list — and it is the arm that separates *coordination helps* from *avise
helps*. It is not optional: without it the comparison answers a question
nobody asked. See `PROTOCOL.md` section 6.

## Running it

```sh
pip install cooperbench==0.0.29
git clone https://github.com/cooperbench/CooperBench ../CooperBench
cd ../CooperBench && cooperbench prepare && cd -

npm install && npm run build
npm run bench:select
npm run bench
npm run bench:gap -- bench/runs/<run-id>
```

`npm run bench -- --preflight` checks everything a run needs and stops, which
is the cheapest way to find out whether the pinned harness, the dataset, the
subset and the relay address are all in place.

Smoke test, which is never a baseline:

```sh
npm run bench -- --arm coop+avise --pairs 1
```
