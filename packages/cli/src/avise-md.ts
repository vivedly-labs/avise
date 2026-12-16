/**
 * AVISE.md, written into the repo root by `avise init`.
 *
 * Deliberately under 40 lines: a long instruction file gets skimmed, and the
 * one behaviour that matters is declaring before writing.
 */
export const AVISE_MD = `# avise — coordination for parallel agents

Other agents may be editing this repo right now. Declare what you are about to
change **before** you change it, so colliding plans are stopped pre-write
instead of being discovered at merge time.

## Every session

1. \`register_agent\` once, at the start. Keep the \`agent_id\` it returns, and the
   \`token\` alongside it if you are talking to a server over HTTP.
2. \`get_mission\` or read the mission in any \`declare_intent\` reply. It says why
   this work exists and what is explicitly **not** in scope. Read it before you
   form a plan — the non-goals will sometimes stop you planning the wrong thing.
3. \`declare_intent\` before your first Write or Edit. It returns a verdict:
   - \`clear\` — claim it and go.
   - \`warn\` — someone overlaps; read the conflicts, then proceed with care.
   - \`blocked\` — **do not write.** Resolve it first.
4. \`claim_scope\` to take the lease, then do the work.
5. \`announce_done\` when finished, so blocked agents can proceed.

## Writing scopes

A scope is \`kind:key=OPERATION\`.

- kind: \`file\` \`symbol\` \`interface\` \`route\` \`schema\` \`config\` \`dep\`
- OPERATION: \`READ\` \`MODIFY\` \`EXTEND\` \`REPLACE\` \`DELETE\` \`RENAME\`

\`\`\`
declare_intent({
  summary: "add retry wrapper to payment failures",
  scopes: ["symbol:PaymentService=EXTEND", "file:src/payments/index.ts=MODIFY"]
})

declare_intent({
  summary: "drop the legacy checkout route and its handler",
  scopes: ["route:POST /v1/checkout=DELETE", "file:src/routes/checkout.ts=DELETE"]
})
\`\`\`

Pick the narrowest scope that covers your change: a narrow scope collides with
fewer agents. If \`declare_intent\` blocks you, \`query_scope\` shows the other
agent's full plan — narrow your scope or wait for their lease to expire.

## If a write is refused

A hook may refuse a Write or Edit outright. The message names the scope key it
wanted and how to claim it: do that rather than working around it. To find out
why before it happens: \`avise guard --explain <path>\`.

A refusal you believe is wrong is worth saying so. Every one is counted, and a
high override rate is read as avise being wrong, not you.
`;

/** The include line appended to CLAUDE.md / AGENTS.md if either exists. */
export const INCLUDE_LINE = 'Read @AVISE.md and follow it before editing any file in this repo.';

export const INCLUDE_HEADER = '## Coordination with other agents';

/** Matches an existing reference, so the include is never added twice. */
export const INCLUDE_PROBE = /AVISE\.md/;
