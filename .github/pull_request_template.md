## What this changes

<!-- One paragraph. What was wrong or missing, and what this does about it. -->

Fixes #

## How it was verified

<!-- Commands you ran and what they printed. "CI is green" is not enough on its
     own for anything touching the referee or the ledger. -->

- [ ] `npm test` passes locally
- [ ] New or changed behaviour has a test that fails without this change

## Checklist

- [ ] `packages/core` still has no filesystem, network, or database import
- [ ] No new runtime dependency beyond Node built-ins and the existing package allowlist
- [ ] No new MCP tool, scope kind, or operation beyond 13 / 9 / 6; no new contract shape beyond five
- [ ] A design decision this makes is recorded in `docs/decisions.md`
- [ ] No verdict depends on mission text
