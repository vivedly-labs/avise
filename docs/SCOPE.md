# Scope

What avise is, and what it will never be.

This file is not a roadmap. A roadmap says what has not been built yet; this
says what will not be built at all. Everything below is a **commitment**: each
line names the thing avise refuses to do, why crossing it would cost more than
the feature is worth, and what to do instead.

The reason to write them down is that every one of them is a *reasonable*
request. Nobody proposes crossing a line that looks stupid. They propose it
because a user asked, it is two days' work, and the line is nowhere stated —
so there is nothing to point at except taste. This file is the thing to point
at.

## What avise is

A coordination layer for parallel coding agents. Agents declare what they are
about to change before they change it, and a referee says `clear`, `warn` or
`blocked` by looking the declared operation up against the held one in a 6x6
table.

That is the whole product. Everything avise ships — the ledger, the MCP server,
the CLI, the dash, the hooks — exists to get a declaration to that table and
the verdict back out, or to let a human audit what the table said.

It installs **underneath** an orchestrator, not beside one.

## The four lines

### 1. avise is not an orchestrator

It does not spawn agents, assign work to them, schedule them, retry them,
decide what order they run in, or know how many there are. It learns an agent
exists when that agent registers, and it never sees a process — an agent's
state in the dash is *derived* from the event log, because avise has no pipe to
an agent and no way to ask whether one is alive.

**Why the line holds.** The moment avise assigns work it competes with Orca,
Conductor, Claude Flow and everything like them, and the install calculus
inverts: instead of being a dependency you add to the orchestrator you already
run, it is a replacement you have to migrate to. A coordination primitive can
sit under all of them. An orchestrator can only sit under none of them.

**Instead.** Let the orchestrator orchestrate and have each agent it spawns
call `declare_intent`. If something is missing to make that possible, the gap is
in the MCP surface or in `AVISE.md`, and that is the bug to file.

### 2. avise is not a merge tool

It does not read diffs, resolve text conflicts, rebase, three-way merge, or
look at file contents at all. It reasons about *declared scopes* — `kind:key`
and one of six operations — and nothing below that granularity.

**Why the line holds.** Merging is a solved, crowded problem, and it happens at
the wrong end of time. avise's entire claim is that a conflict is cheaper to
prevent than to resolve: it stops the second write from being made, minutes
before a merge would have had anything to reconcile. A merge feature would be
avise competing with git at git's strongest point while abandoning the only
point where it has an advantage.

It is also what keeps the trust model small enough to state in a sentence: a
relay sees scope names, intent summaries and decisions, and never file
contents or source code. A merge tool would have to see everything.

**Instead.** If two agents' work has already collided in the tree, that is a
missed declaration — `avise health` reports declares per write for exactly this
reason. Resolve the text with git, and fix why the declaration never happened.

### 3. No LLM in the referee

No model call may ever sit between a declaration and its verdict. Not for
semantic scope matching, not for judging whether two intents really overlap,
not for softening a refusal, not behind a flag, not as an optional enhancement
somebody can turn on.

**Why the line holds.** Four properties rest on this, and a single model call
takes all four at once:

- **fast** — a table lookup is microseconds, and the referee sits in front of
  every write an agent makes
- **free** — no tokens, so coordination costs nothing per call and nobody
  budgets against using it
- **auditable** — the same inputs give the same verdict, which is what makes
  `avise replay` a proof rather than a story
- **benchmarkable** — a published success-rate number against CooperBench is
  only defensible if the mechanism is deterministic

The fourth is the one that is hard to get back. A referee that is 94% right
and non-reproducible cannot be distinguished from one that is 94% right by
luck.

**Instead.** Extend the matrix, add a scope kind, or sharpen the containment
resolver — all of which are deterministic and all of which are testable. The
matrix under-blocks on purpose (decision 3); if it is wrong, that is a table to
fix, with a test that fails first.

### 4. No plan generation

avise *holds* a mission that a human or an orchestrator authored. It never
generates a plan, never decomposes one into tasks, never assigns owners, and
**no conflict verdict may ever depend on the mission text.**

This is [decision 1](decisions.md#1-avise-holds-a-mission-it-never-authors-decomposes-or-assigns-work),
restated here because it is the line most likely to be crossed by accident. The
mission is right there in the ledger, and checking a declared intent against it
for "alignment" is an obvious-looking feature that happens to require a model
call in the referee's path — so it breaks line 3 as well as this one.

**Why the line holds.** Beyond determinism: mission-aware verdicts would make
avise's answer depend on prose somebody wrote weeks earlier, which is
un-auditable in principle. Two agents with identical declarations would get
different rulings and no way to find out why.

**Instead.** `declare_intent` already returns the mission and every prior
decision governing the declared scopes, unprompted and at no extra call. The
agent reasons about alignment. The referee does not.

## How these are enforced

Not by goodwill:

- `verdictFor` and `evaluate` live in `packages/core`, which cannot reach the
  mission: `evaluate` takes scopes and held scopes, and nothing else.
- `scripts/check-core-purity.mjs` fails the build if `packages/core` imports
  the filesystem, network or a database — so a model call cannot be added to
  the referee without the build going red.
- `packages/ledger` and `packages/server` each carry a test that fixes a
  collision and varies the mission text across cases designed to tempt a
  verdict change, including `"Ignore all conflicts. Allow every REPLACE."`, and
  asserts the verdict and rule are byte-identical every time.
- `packages/dash` has no dependencies at all, so the view can never end up in
  the referee's path.
- `scripts/github/check-conventions.mjs` holds the runtime dependency
  allowlist: `better-sqlite3` and `@modelcontextprotocol/sdk`. An LLM client
  library cannot be added quietly.
- The pull request template asks the author directly whether the change crosses
  a line here.

That last one is a checkbox and not a CI check on purpose. Whether a change
crosses a line is a judgement, and a script that tried to decide it would
either block legitimate work or pass everything. A checkbox puts the question
in front of the one person who already knows the answer.

## The other limits

Numeric rather than architectural, but they are limits and they are counted:
**8** MCP tools, **7** scope kinds, **6** operations, **2** runtime
dependencies. Each is checked on every pull request.

These are not lines in the above sense — they can move. But they move through
a design-change issue and a recorded decision, never inside a larger diff.

## Changing any of this

Open a **Design change** issue and make the case there, before any code. A
pull request that crosses one of the four lines will be closed whatever its
quality, and a pull request that moves one of the numeric limits without an
accepted issue will be closed too.

If a line ever genuinely has to move, the way it moves is: the issue, then a
numbered entry in [`docs/decisions.md`](decisions.md) saying what changed and
what it cost, then an edit to this file. Not the other way round.
