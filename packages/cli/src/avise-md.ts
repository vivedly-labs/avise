/**
 * AVISE.md, written into the repo root by `avise init`.
 *
 * Kept deliberately short. This file competes for attention with CLAUDE.md,
 * the system prompt and the user's actual request, and a long instruction file
 * gets skimmed and then ignored. The load-bearing part is one sentence —
 * declare before you write — so it goes first, and everything that survives
 * past it is there only to make that first call possible.
 *
 * Everything else an agent needs arrives at the moment it needs it: the tool
 * schemas carry the argument shapes, and `declare_intent`'s own reply carries
 * the mission, the verdict, the conflicts and the next step. Restating that
 * here would spend the attention budget before the instruction lands.
 *
 * The ceiling is enforced by a test, so it cannot creep back.
 */
export const AVISE_MD = `# avise — coordination for parallel agents

Other agents may be editing this repo right now. **Call \`declare_intent\`
before your first Write or Edit**, so colliding plans are stopped pre-write
instead of being discovered at merge time.

## The loop

1. \`register_agent\` once, at the start. Reuse the \`agent_id\` it returns.
2. \`declare_intent\` before writing. It returns a verdict:
   - \`clear\` — claim it and go.
   - \`warn\` — someone overlaps; read the conflicts, then proceed with care.
   - \`blocked\` — **do not write.** Narrow your scope or wait, then declare again.
3. \`claim_scope\` to take the lease, then do the work.
4. \`announce_done\` when finished, so blocked agents can proceed.

Every reply carries the mission — why this work exists and what is explicitly
**not** in scope. Read it before you form a plan.

## Scopes

\`kind:key=OPERATION\`, where kind is one of \`file\` \`symbol\` \`interface\`
\`route\` \`schema\` \`config\` \`dep\`, and OPERATION is one of \`READ\`
\`MODIFY\` \`EXTEND\` \`REPLACE\` \`DELETE\` \`RENAME\`.

\`\`\`
declare_intent({
  summary: "add retry wrapper to payment failures",
  scopes: ["symbol:PaymentService=EXTEND", "file:src/payments/index.ts=MODIFY"]
})
\`\`\`

Pick the narrowest scope that covers your change: a narrow scope collides with
fewer agents. If \`declare_intent\` blocks you, \`query_scope\` shows the other
agent's full plan — narrow your scope or wait for their lease to expire.

## Talking to the other agents

You do not have to route everything through the developer.

- \`read_messages\` — your inbox. Check it when you start, when you finish a
  step, and before you wait for anything.
- \`send_message\` — hand over a result, ask the agent who knows, or report a
  blocker. Address it by the other agent's registered name; omit \`to\` to
  tell everyone. Every message is logged and a human can read it.

## Your boundary

\`get_boundary\` says what your role may touch and may do. It is checked on
every \`claim_scope\`, so a scope outside it is refused however reasonable the
work seems. That is **not** a conflict: nobody holds it and waiting will not
clear it, so hand that part over by message. \`declare_boundary\` can narrow
your own boundary; nothing you call can widen it.
`;

/** The include line appended to CLAUDE.md / AGENTS.md if either exists. */
export const INCLUDE_LINE = 'Read @AVISE.md and follow it before editing any file in this repo.';

export const INCLUDE_HEADER = '## Coordination with other agents';

/** Matches an existing reference, so the include is never added twice. */
export const INCLUDE_PROBE = /AVISE\.md/;
