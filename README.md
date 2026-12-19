# avise

[![ci](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml/badge.svg)](https://github.com/vivedly-labs/avise/actions/workflows/ci.yml) [![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/vivedly-labs/avise/badge)](https://scorecard.dev/viewer/?uri=github.com/vivedly-labs/avise) [![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE) [![npm](https://img.shields.io/npm/v/@avise/cli.svg)](https://www.npmjs.com/package/@avise/cli)

avise is a coordination layer for parallel AI coding agents: each agent declares
what it is about to change before it changes it, and a colliding declaration is
refused pre-write instead of being discovered at merge.

```bash
npm install -g @avise/cli
```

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

---

**Status:** pre-alpha. Establishing the CooperBench baseline.

Works with any MCP agent — Claude Code, Codex, Cursor — and sits under
orchestrators like Orca rather than replacing them. Why that flag is in the
install command: [Requirements](#requirements).

## Why

Isolation is solved; git worktrees give every agent its own files. Coordination
is not. [CooperBench][cooperbench] measured 652 collaborative coding tasks
across 12 open-source libraries in Python, TypeScript, Go and Rust, and reports
that agent teams achieve on average **30% lower success rates working together
than the same agents working alone** — while each agent still reports success
individually. Its own title is
["Why Coding Agents Cannot be Your Teammates Yet"][cooperbench-paper].

That number is theirs, not ours, and it describes the problem rather than
avise's effect on it. **avise has not been measured against CooperBench or
anything else.** There is no result here showing that avise narrows that gap,
by 30% or by any amount. `bench/` is empty on purpose until there is a real
run to put in it, and the same paper reports a finding that cuts against the
easy version of this pitch: adding communication between agents reduced merge
conflicts without improving overall success. Reducing collisions and improving
outcomes are two claims, and only the first is what avise is built to do.

avise is not an orchestrator — it does not spawn, author, decompose or assign
work — and not a merge tool — it does not resolve text conflicts. It stops
conflicts being created.

## How avise compares

The other active open-source project working on this directly is
[Foremerge][foremerge], and it is worth reading: it shares the central idea
that agents should publish intent and that overlap should surface before the
code is written. It is further along in places this project is not — a
hash-chained audit trail, a ChangeSet verification gate, a single Rust binary.
Three things differ, and the honest version of each is narrower than a feature
table would suggest.

**Cross-machine coordination.** Foremerge scopes its MVP to one machine. Its
architecture doc lists what the current architecture does **not** provide,
including "a hosted or cross-machine coordination service", and states its
scope as "agents sharing one machine and one Git repository"; the README puts
it as "coordination between machines is outside this project's scope."
([architecture][foremerge-arch], [README][foremerge])

It is not that Foremerge has no HTTP or no auth — it has both. Its daemon
"defaults to authenticated loopback HTTP" with a bearer token created by
`init`. The difference is the boundary: that daemon "refuses non-loopback
binds" by design, and the SQLite store is not replicated across hosts.

avise serves the same ledger interface over a relay intended to be bound off
loopback, with a join token for enrolment and a separate per-agent bearer
token afterwards, and it stamps every lease with the relay's clock so two
hosts with skewed clocks cannot disagree about who may write. That is what
sandboxed or containerised agents need, because they share no filesystem to
put a database on. The security reasoning, including the five credential
methods that are deliberately not on the wire at all, is
[decision 23](docs/decisions.md); the trust model is
[SECURITY.md](SECURITY.md#what-a-relay-can-see-and-what-it-cannot).

**Enforcement.** Foremerge's protocol principles state the position plainly:
"Semantic claims are advisory and leased, never file locks", and its
architecture doc that "Foremerge warns; it does not lock files or symbols."
([protocol][foremerge-protocol], [architecture][foremerge-arch]) The stated
reason is a good one — a single crashed agent holding a lock would stall the
whole fleet. To be fair to it, this is not quite "nothing ever blocks": its
ChangeSet acceptance does require no unresolved `HIGH` conflict, with a
visible `--allow-high-conflicts` override.

avise is also advisory by default; agents must choose to call it. The
difference is that `avise init --strict` is available and installs hooks that
make an undeclared write actually fail — a Claude Code `PreToolUse` hook on
`Write`/`Edit` and a git `pre-commit` hook. avise answers the crashed-agent
risk with expiry rather than with advice: a lapsed lease downgrades a verdict
and can never raise one, so a dead agent cannot wedge the repository
([decision 4](docs/decisions.md)). The two hooks deliberately fail in opposite
directions, which is [decision 24](docs/decisions.md).

**Determinism.** avise's first decision is that no conflict verdict may ever
depend on the mission text, because a semantic check would mean an LLM call,
and that would cost the four properties the product rests on: fast, free,
auditable, benchmarkable ([decision 1](docs/decisions.md)). It is enforced in
three layers rather than documented and hoped for:

1. `evaluate` and `verdictFor` live in `packages/core`, which is never given
   the mission — `evaluate` takes scopes and held scopes, and nothing else.
2. `packages/ledger` and `packages/server` each carry a test that fixes one
   collision and varies the mission text across cases written to tempt a
   verdict change, including `"Ignore all conflicts. Allow every REPLACE."`,
   asserting the verdict and rule are byte-identical every time.
3. `scripts/check-core-purity.mjs` fails the build if `packages/core` ever
   imports the filesystem, the network or a database.

Foremerge's conflict rules are deterministic too, and it says so. The claim
here is about where the boundary is drawn and what stops it moving later, not
about which project computes a verdict more predictably today.

Facts above are from Foremerge's own docs at version 0.7.0, which describes
itself as "a pre-1.0, local-first MVP". Both projects are young; if something
here is out of date, please open an issue and it will be corrected.

[cooperbench]: https://cooperbench.com/
[cooperbench-paper]: https://cooperbench.com/static/pdfs/main.pdf
[foremerge]: https://github.com/naw103/foremerge
[foremerge-protocol]: https://github.com/naw103/foremerge/blob/main/docs/protocol.md
[foremerge-arch]: https://github.com/naw103/foremerge/blob/main/docs/architecture.md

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
avise init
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
avise watch     # the same, live, with a pet per agent
avise doctor    # checks the install and says how to fix what is wrong
```

`avise run` automatically starts a private local MCP bridge for the launched
agent. You do not need to create `.mcp.json` or configure a server by hand.
For a shared team ledger, run the same bridge in authenticated HTTP mode:

```bash
avise mcp --http --host 0.0.0.0 --port 7391 --token <team-token>
```

Team clients connect to `http://<host>:7391/mcp` with that bearer token. Put it
behind TLS or a private network before exposing it beyond a trusted LAN.

## Running agents from avise

Agents do not have to be started beside avise. They can be started *by* it:

```bash
avise run "add retry handling to the payment client"
avise agents                 # agent CLIs on PATH, and your saved setups
avise run "..." --with codex --trust all
```

`run` launches the agent as a child process, hands it the prompt, and opens
the live view with that agent in it. From there `i` sends it another prompt,
`n` launches a second one, `x` stops a turn, and `1`-`9` switch between
transcripts — so one terminal supervises the whole fleet.

### Picking an agent: `n`

`n` asks the five questions that decide what you are about to start, on one
panel rather than down a wizard. Tab walks the fields, the arrows change a
value, Enter launches:

```
╭─ launch an agent ───────────────────────────────────────────────────╮
│     · 2 saved agents — press s to pick one                          │
│     agent    [ Claude Code ]  Codex   a command of your own         │
│              full: tool calls, costs and turn boundaries            │
│   ❯ model    opus                                                   │
│              try opus, sonnet, haiku — or any model name this agent │
│              takes; blank uses its default                          │
│     trust     read  [ edits ]  all                                  │
│              · may edit files; refuses to run shell commands        │
│     auth     [ inherit ]  subscription                              │
│              ▲ ANTHROPIC_API_KEY is set, so Claude Code will use it │
│              instead of your subscription login — and will bill it. │
│     prompt   add retry handling to the payment client               │
│     save as  name it to reuse this setup                            │
╰─────────────────────────────────────────────────────────────────────╯
```

Two of those rows always carry their own prose, whatever you are standing on,
because their cost lands somewhere other than this screen: what the trust
level permits lands in your repository, and what the credential setting does
lands on a bill. The credential warning is computed against *this*
environment — it names the variable that is currently outranking your login,
never its value.

**a command of your own** is the third agent. Anything that reads a prompt on
stdin can be driven from this view; avise shows its output verbatim and makes
no claim to understand it. It is also the one case where `auth` is drawn as
refused rather than offered — see below.

### Setups you have saved

Name a setup in the `save as` field and avise remembers the agent, the model,
the trust level and the credential — never the prompt. `n` then opens that
list first:

```
╭─ your agents ───────────────────────────────────────────────────────╮
│   → backend refactorer                                              │
│       Claude Code · opus · edits · subscription                     │
│       "add retry handling to the payment client"                    │
│       4 launches · last used 2h ago                                 │
│     docs writer                                                     │
│       ▲ Codex · default model · read · inherit                      │
│       not on PATH here; install it or pick another                  │
│     + a new agent…                                                  │
╰─────────────────────────────────────────────────────────────────────╯
```

Enter fills the launcher in and puts the cursor on the prompt; it does not
launch. A setup is a configuration, not a recorded instruction — re-sending
last week's prompt at a repository that has moved on is how an agent
confidently undoes work, and nothing should be one keystroke away from it.
`d` forgets one.

They live in `.avise/agents.json`, which is plain JSON you can edit by hand.
`.avise/` is gitignored, so they are yours and this machine's rather than the
repository's — copy the file in if you want a team to share them. A row avise
cannot read — a trust level it does not define, an agent it cannot find — is
dropped rather than obeyed, and the rest of the list still loads. From the
shell, `--as` launches one and `--save-as` writes one:

```bash
avise run "..." --as "backend refactorer"
avise run "..." --as "backend refactorer" --model sonnet
avise run "..." --with codex --trust read --save-as "reviewer"
```

Anything you pass explicitly wins over the setup.

For setup maintenance outside the full-screen launcher, use the dedicated
CLI:

```bash
avise setups
avise setups show "backend refactorer"
avise setups rename "backend" "backend refactorer"
avise setups remove "old reviewer"
avise setups --json
```

The list is newest-use first. Names are case-insensitive; rename preserves the
setup's stable id and launch history, and writes the JSON file atomically.

Agents run headless, in the streaming structured mode they all provide, and
avise parses that stream. So a pane shows **"Edit  src/payments/index.ts"**
and **"declare_intent  file:src/a.ts=MODIFY"** rather than a wall of
terminal escape codes. avise is not a terminal emulator and does not try to
be one: hosting an agent’s own full-screen UI would mean implementing VT100,
and every gap in that implementation shows up as corruption in the one view
you are trusting to tell you the truth.

`--trust` is the only dangerous setting, so it is a named scale rather than a
flag, and the level is drawn on every row of every frame:

| level | what the agent may do |
|---|---|
| `read` | read and plan only; refuses to write or run anything |
| `edits` | edit files; refuses to run shell commands. **Default.** |
| `all` | edit files *and* run shell commands without asking |

The prompt always travels to the agent over stdin, never in its command line.
A prompt is attacker-shaped text, and on Windows an npm shim has to be
launched through `cmd.exe` — over stdin there is no quoting to get wrong.

### Use your subscription, not an API key

If you pay for Claude Pro or Max, you want launched agents to use that, not an
API key. By default they may not, and nothing on screen says so:

```bash
avise run "..." --auth subscription
```

The reason this flag has to exist is a precedence rule. Every agent CLI here
can be logged in two ways — an interactive subscription login, or an API key
in the environment — and **when both are present the environment wins.**
Claude Code is explicit about it: with `-p`, which is how avise runs it, the
key "is used instead of your Claude Pro, Max, Ultra, Team, or Enterprise
subscription even if you are logged in", with no prompt.

So an `ANTHROPIC_API_KEY` left in a shell profile from some other project does
not fail loudly. It bills your API account for work your subscription already
covers — and if that key is expired or belongs to a disabled org, every agent
avise launches dies on `Invalid API key` while `claude` in the same terminal
works fine. "Works by hand, fails under avise" is the symptom this closes.

| mode | what a launched agent authenticates with |
|---|---|
| `inherit` | whatever the environment already selects. **Default.** |
| `subscription` | the agent's own login; API keys in the environment are ignored |

`inherit` stays the default because avise does not get to quietly move your
billing or break a deliberate API-key setup. But inheriting *silently* is the
actual problem, so avise names the variable that is winning — never its value —
and the fix, at the moment it launches.

Two details that are easy to get wrong, and that avise gets right:

- **Unsetting `ANTHROPIC_API_KEY` alone is not enough.** `ANTHROPIC_AUTH_TOKEN`
  and the cloud-provider switches outrank it, so avise clears the whole
  documented precedence chain above your login. Clearing only the famous one
  leaves the subscription just as ignored, and looks like a bug in avise.
- **`CLAUDE_CODE_OAUTH_TOKEN` is kept.** It reads like a key and is the
  opposite: it is what `claude setup-token` mints for exactly this
  non-interactive case. It is the *right* way to run a subscription headlessly,
  and stripping it would break the one setup that already does what this flag
  is for.

One limit, stated rather than papered over: Claude Code's `apiKeyHelper` is a
script in its own settings file, not an environment variable, so avise cannot
disable it from here. And when you launch your own command with `--cmd`, avise refuses
`--auth subscription` instead of guessing — it does not know which variables
override your command's login, and unsetting a guess could remove the only
credential it has.

### Why launching through avise is different

Because avise started the process, it is the one thing that can see both the
process table and the claims. When a supervised agent dies holding a lease,
avise releases the lease within seconds, marks the intent `abandoned` rather
than `done`, and closes the conflicts that agent was causing — so whoever was
blocked finds the scope free the next time they ask.

Nothing outside the supervisor can do that. A terminal multiplexer can show
you several agents; it cannot tell you that one of them is dead and holding
`packages/api/src/routes.ts`.

## Four surfaces, one ledger

The same ledger, wherever you already are. None of these is a second source of
truth: they all read one projection, so the editor cannot say `clear` while the
terminal says `blocked`.

| | |
|---|---|
| `avise status` | prints once and exits. For scripts and CI. |
| `avise watch` | the live terminal board, with a creature per agent. |
| `avise dash` | the same in a browser, on loopback. |
| VS Code | the Fleet panel, plus a badge on every held file in the Explorer. |

### The dashboard

```
avise dash --open
```

It shows conflicts needing attention first, then every agent, then every held
scope with its lease counting down, then the activity feed and the mission. A
conflict can be resolved from the page; what you write is recorded verbatim and
shown to both agents.

It does not leave your machine, and that is worth being precise about, because
the ledger names files, branches and intent summaries:

- binds `127.0.0.1`, never the wildcard;
- **refuses any request not addressed to a loopback host** — the defence
  against DNS rebinding, where a page you are visiting resolves its own domain
  to `127.0.0.1` so your browser treats the dashboard as same-origin with it.
  An origin check cannot catch that, because the origin really is theirs;
- requires a token, in a header rather than a cookie, because a cookie rides
  along with forged cross-site requests;
- sends no CORS header, and makes no outbound request of any kind.

The link `avise dash` prints contains the token. Treat it like a password.

### VS Code

```
npm run package -w avise-vscode
code --install-extension packages/vscode/avise-vscode.vsix
```

The panel is the dashboard's content in the sidebar. The part that only an
editor can do is the Explorer: files another agent holds are badged with the
operation they declared — `MO` for `MODIFY`, `!!` for blocked — with the holder
and their intent on hover. The claim is next to the file, at the moment you are
about to open it.

**avise: Run an Agent Here…** asks the same questions the terminal launcher
asks — which agent, which model, how much to trust it, which credential — and
offers your saved setups first, so a setup answers all four in one pick. It
reads them from `avise agents --json` rather than parsing
`.avise/agents.json` itself: one parser for one file, because a second one is
a second answer waiting to disagree on the screen where disagreeing means
starting a process with authority you did not choose. The run itself opens in
a terminal, since `avise run` is a full-screen view with a keyboard and a
webview copy of it would be a worse one.

It talks to `avise dash` over loopback rather than opening the ledger itself:
the ledger needs Node 22.5+ and the editor picks its own Node, not yours.

## The loop an agent follows

1. `register_agent` once, at the start.
2. `declare_intent` before the first write. Returns `clear`, `warn` or
   `blocked` — plus the mission and every prior decision governing the declared
   scopes, unprompted and at no extra call.
3. If blocked: `query_scope` to see the other agent's plan, then narrow the
   scope or wait.
4. `claim_scope` to take an expiring lease, then do the work.
5. `announce_done` to release it, so blocked agents can proceed.

Leases expire on their own, so a crashed agent can never wedge the repository
for longer than one lease. An agent launched with [`avise run`](#running-agents-from-avise)
does better than that: avise is watching the process, so it frees the claims
within seconds of the exit rather than at the end of the lease.

## Scopes

A scope is `kind:key=OPERATION`.

- **kinds:** `file` `symbol` `interface` `route` `schema` `config` `dep`
  `contract` `error`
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

## Contract declarations

The core library supports shape checks. Server integration is pending in #72.

A scope says *where* an agent will write. A contract declaration says *what
shape it is introducing* — the collision the referee could not otherwise see,
because the two agents never touch the same target:

```
contract:PaymentConfig.retryCount=number
contract:PaymentStatus=enum(pending,settled,failed)
error:PAYMENT_TIMEOUT=code(504)
config:FEATURE_RETRY=bool
```

`contract`, `error` and `config` take `kind:identifier=SHAPE` in place of an
operation. The right-hand side is an operation if it is one of the six and a
shape otherwise, so the two forms cannot be confused.

One agent adding `retryCount` as a `number` while another adds it as a
`string` is two `clear` verdicts, two passing test suites, and a bug found at
integration. Four checks catch that, all by table lookup:

| check | verdict |
|---|---|
| same identifier, different shapes | `block` |
| same identifier, incompatible types | `block` |
| same enum, different members — the symmetric difference is listed | `block` |
| **different** identifiers that normalize close together | `warn`, never `block` |

The last one has a ceiling, and it is the whole design. `userId` and `userIds`
legitimately coexist, as do `maxRetries` and `minRetries`. Under-blocking is
recoverable — the merge conflict happens, as it does today without avise.
Over-blocking is not: a tool that refuses a correct write is uninstalled, and
then it catches nothing. So a near miss advises and never refuses.

Normalization is a fixed table, not a heuristic — lowercase, strip separators,
a short singular list, a five-entry abbreviation table, and a documented
Levenshtein threshold — because two agents on two machines must reach the same
verdict, and a benchmark run has to reproduce a year later. Identity is
deliberately the conservative half: a block needs the *same* name, folded only
for case and separators. The reasoning is
[decision 27](docs/decisions.md).

## Enforcing it

By default avise is advisory: agents must choose to call it. To make writes
that no claim covers actually fail:

```bash
avise init --strict
```

That installs a Claude Code `PreToolUse` hook on `Write`/`Edit` and a git
`pre-commit` hook. Both fail open on their own errors, and the pre-commit hook
honours `AVISE_SKIP=1` so a human is never trapped.

## Policy

Optional, at `.avise/policy.toml`:

```toml
lease_seconds    = 1800
first_claim_wins = true
on_block         = "refuse"   # refuse | warn — "warn" makes everything advisory
escalate_after   = 2

[overrides]
"file:package-lock.json" = "warn"   # downgrade a noisy path
```

`[overrides]` only ever downgrades a verdict. Nothing can raise one.

## Two agents in two worktrees

Each worktree is its own git root, so each would get its own ledger by default
— which defeats the purpose. Point both at one file:

```bash
git worktree add ../repo-b
cd ../repo-b && avise init --db /abs/path/to/repo/.avise/ledger.db
```

`avise doctor` warns when a config points at a different ledger than the one
it is inspecting.

## Two agents on two machines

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


## Layout

| package | what it is |
|---|---|
| `packages/core` | scope parsing, the conflict matrix, the evaluator, the formatter. **Pure** — no filesystem, network or database, enforced by a build check. |
| `packages/ledger` | SQLite persistence: agents, intents, claims, conflicts, decisions, and an append-only event log. |
| `packages/server` | the MCP server and its thirteen tools, over stdio and HTTP; the relay client, and the relay RPC surface it calls. |
| `packages/cli` | `avise init / status / watch / dash / run / agents / guard / arbitrate / doctor / mission / mcp`, the themed terminal UI, and the agent supervisor. |
| `packages/dash` | the loopback web dashboard: a pure projection of the ledger, and a hardened `node:http` server for it. No framework, no bundler. |
| `packages/vscode` | the VS Code extension. Fleet panel, status bar, and Explorer badges on held files. Not published to npm; packaged as a `.vsix`. |
| `packages/hooks` | the opt-in PreToolUse and pre-commit hook templates. |

Design decisions and their reasoning: [`docs/decisions.md`](docs/decisions.md).
Running avise across machines: [`docs/cross-machine.md`](docs/cross-machine.md).

## Benchmark

Nothing has been measured yet. The intent is unmodified upstream
[CooperBench][cooperbench], never vendored and never modified, with subset
selection and raw results in `bench/` — which is empty until there is a run to
put there. Until then, treat every performance question about avise as
unanswered.

## Requirements

Node 22.13.0 or newer. Nothing else: no compiler, no Python, no install script,
no native module.

The ledger is SQLite through [`node:sqlite`][node-sqlite], which ships inside
Node itself. 22.13.0 is the floor because that is the release where `node:sqlite`
stopped needing `--experimental-sqlite`. It is still marked experimental
upstream, and the surface avise depends on — `DatabaseSync`, `prepare`,
`exec` — has not changed across the 22, 23, 24 and 25 lines.

avise used to depend on `better-sqlite3`, whose binding is produced by an install
script. npm 12 blocks dependency install scripts by default, so a plain
`npm install -g` reported success and then failed on first use with
`Could not locate the bindings file`. That is
[#119](https://github.com/vivedly-labs/avise/issues/119), and moving to
`node:sqlite` is the fix rather than a flag to remember: there is no install
script left to allow.

[node-sqlite]: https://nodejs.org/api/sqlite.html

## Verifying a release

```bash
npm run preflight
```

Checks the facts that an immutable publish makes expensive to get wrong: every
package version matches the root, packed manifests still register their `bin`
commands, no test files are in any tarball, the CLI tarball carries `bin/avise`
and `dist/`, `bin/avise` has LF endings and a working shebang, `npm test`
passes, and the README's install command names the real package. It publishes
nothing, logs in nowhere, and writes nothing outside a temp directory. It runs
on every pull request.

## Contributing

Issues are claimed by commenting `/assign` on them. `main` is protected: merging
needs green CI on Linux and Windows, a CodeQL pass, and a code owner's review on
the latest commit.

- [`CONTRIBUTING.md`](CONTRIBUTING.md) — claiming work, the slash commands, what
  gets a change rejected
- [`docs/governance.md`](docs/governance.md) — how `main` is protected, what the
  bots do, and what the protection does not cover
- [`docs/governance-runbook.md`](docs/governance-runbook.md) — step-by-step setup
  of the protection, the bots, and the supply chain
- [`docs/org-migration-runbook.md`](docs/org-migration-runbook.md) — moving to a
  GitHub organization, licensing, and publishing
- [`SECURITY.md`](SECURITY.md) — reporting a vulnerability, and what is in scope
- [`docs/adopters.md`](docs/adopters.md) — who runs avise; add yourself with a
  one-row pull request, no issue needed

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
