# @avise/hooks

Agent hook adapters for avise, so declarations happen without prompting.

The hook adapters for [avise](https://github.com/vivedly-labs/avise).

Wires avise into an agent lifecycle so that scope declaration happens as part of
the tool call rather than because the model remembered to ask. Node stdlib only,
no dependencies.

Two templates, installed by `avise init --strict`, which fail in opposite
directions on purpose:

| situation | `CLAUDE_GUARD_SHIM` (write) | `PRE_COMMIT_HOOK` (commit) |
|---|---|---|
| nothing covers it | refuse | refuse |
| the referee could not be reached | **refuse** | **allow** |

A write avise could not check is refused, because the referee must not approve
what it could not see. A commit avise could not check is allowed, because a
broken referee must never stop a person from saving their work.

They are string templates rather than code the hooks import, so anyone can read
exactly what `--strict` will run before installing it. The reasoning, and the
guard's exit codes, are at the top of `src/templates.ts` and in
[`docs/enforcement.md`](../../docs/enforcement.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
