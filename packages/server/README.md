# @avise/server

The referee behind [avise](https://github.com/vivedly-labs/avise).

This package used to be the MCP server: the eight tools over stdio and HTTP,
plus the relay. All of it has been removed. Agents reach avise through a single
unified platform, built separately, rather than through MCP.

What remains is everything that was never about the protocol, and which the CLI
and the dashboard both depend on:

- `AviseTools` — the eight referee operations themselves. The verdicts, not the
  transport that carried them.
- `dispatch` — calling an operation by name, with its required arguments
  checked before anything reaches the ledger.
- the policy file, which decides lease length and the `on_block` posture.
- path resolution, which finds the repository root and the ledger inside it.
- the local SQLite backend.

The package name is now wider than what it holds. Renaming a published package
is its own decision and is tracked separately.

avise holds a mission; it does not generate, decompose or assign work, and no
conflict verdict depends on mission text. This is a referee, not an
orchestrator.

## License

Apache-2.0
