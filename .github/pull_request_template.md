## What this changes

<!-- One paragraph. What was wrong or missing, and what this does about it. -->

Fixes #

## How it was verified

<!-- Commands you ran and what they printed. "CI is green" is not enough on its
     own for anything touching the referee or the ledger. -->

- [ ] `npm test` passes locally
- [ ] New or changed behaviour has a test that fails without this change

## Scope

<!-- docs/SCOPE.md states four commitments: avise is not an orchestrator, not a
     merge tool, has no LLM in the referee, and generates no plans. Crossing one
     of those needs a Design change issue first, not a pull request. -->

- [ ] This does not cross a line in [`docs/SCOPE.md`](../docs/SCOPE.md) — or it does, and an accepted design-change issue says so

## Checklist

- [ ] `packages/core` still has no filesystem, network, or database import
- [ ] No new runtime dependency (allowed: `better-sqlite3`, `@modelcontextprotocol/sdk`)
- [ ] No new MCP tool, scope kind, or operation beyond the documented 8 / 7 / 6
- [ ] A design decision this makes is recorded in `docs/decisions.md`
- [ ] No verdict depends on mission text
