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

Every verdict is recorded in an append-only event log, and `avise replay` and
`avise blame` read it back — so a verdict can be audited rather than trusted.
See [docs/audit.md](https://github.com/vivedly-labs/avise/blob/main/docs/audit.md).

`avise init --strict` makes uncovered writes actually fail. The write hook and
the commit hook fail in opposite directions — a write avise could not check is
refused, a commit avise could not check is allowed — and `avise guard` carries
a fourth exit code, `3`, so the two can tell "I said no" from "I could not
look". Ask why before a refusal bites:

```bash
avise guard --explain src/payments.ts
```

Every refusal and every override is counted; `avise doctor` reports the
override rate and says plainly when it is high enough to mean the matrix is
wrong rather than the agents. See
[docs/enforcement.md](https://github.com/vivedly-labs/avise/blob/main/docs/enforcement.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
