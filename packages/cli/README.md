# avise

Command-line interface for avise: coordination for parallel AI coding agents.

The command-line entry point to [avise](https://github.com/vivedly-labs/avise).

```bash
npm install -g @avise/cli
avise demo         # two agents collide over one symbol; prints the block
avise --help
```

Saved launch setups can also be managed without opening the live view:

```bash
avise setups                         # list setups, newest use first
avise setups show "backend refactorer"
avise setups rename "backend" "backend refactorer"
avise setups remove "old reviewer"
avise setups --json                   # validated data for scripts and tools
```

`remove` accepts `rm` as an alias. Setup names are case-insensitive, and
renaming keeps the setup's launch history and stable id. Changes are written
atomically to `.avise/agents.json`.

## Requirements

Node 22.13.0 or newer, and nothing else. No compiler, no Python, no install
script, no native module: the ledger is SQLite through
[`node:sqlite`](https://nodejs.org/api/sqlite.html), which ships inside Node.
22.13.0 is the floor because that is the release where `node:sqlite` stopped
needing `--experimental-sqlite`.

Earlier versions depended on `better-sqlite3`, and because npm 12 blocks
dependency install scripts by default, a plain `npm install -g` reported success
and then died on first use with `Could not locate the bindings file`. That was
[#119](https://github.com/vivedly-labs/avise/issues/119). The install command
above no longer needs a flag.

Agents declare what they are about to change before they change it. Colliding
plans are blocked pre-write rather than discovered at merge.

## Commands

| command | what it does |
|---|---|
| `avise demo` | Two agents collide over one symbol and the block is printed. A throwaway ledger, removed on the way out: no repo, no config, no agent, no network, no model call. `--keep` leaves the ledger behind. |
| `avise init` | Detects the agents installed here, merges an `avise` MCP server entry into each one's config (backing it up first and keeping every server already there), writes `AVISE.md`, and adds `.avise/` to `.gitignore`. Prints exactly what it changed; a second run changes nothing. |
| `avise status` | Agents, held scopes, leases about to lapse, open conflicts. |
| `avise doctor` | Checks the install and says how to fix what is wrong. |
| `avise mission` | Show or set why this work exists and what is out of scope. |
| `avise guard` | Exit 0 if a held claim covers a file. What the hooks consult. |
| `avise arbitrate` | A human's ruling on one conflict. Appends; never deletes. |
| `avise mcp` | Serve MCP over stdio, proxying to a relay, for clients that cannot speak HTTP. |

### Flags worth knowing

- `--db <path>` — the ledger. Two agents must share one to see each other, which
  in separate git worktrees means passing the same path to each.
- `--mission <goal>` — set the mission during `init` instead of as a second
  command. Takes `--constraint` and `--non-goal`.
- `--global` — let `init` also configure an agent whose only MCP config lives
  outside the repo. Codex is the one that does: it reads `~/.codex/config.toml`
  and nothing project-level. Off by default, and `init` prints the block to
  paste when it skips one.
- `--strict` — also install the hooks that make uncovered writes fail. avise is
  advisory otherwise: agents must choose to call it.

## License

Apache-2.0. See [LICENSE](LICENSE).
