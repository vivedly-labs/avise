# avise

Command-line interface for avise: coordination for parallel AI coding agents.

The command-line entry point to [avise](https://github.com/vivedly-labs/avise).

```bash
npm install -g @avise/cli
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

## License

Apache-2.0. See [LICENSE](LICENSE).
