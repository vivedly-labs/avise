/**
 * AVISE.md, written into the repo root by `avise init`.
 *
 * Deliberately under 40 lines: a long instruction file gets skimmed, and the
 * one behaviour that matters is declaring before writing.
 */
export const AVISE_MD = `# avise — coordination for parallel agents

Other agents may be editing this repo right now. Declare what you are about to
change **before** you change it, so colliding plans stop pre-write, not at merge.

## Every session

1. \`register_agent\` once. Keep the \`agent_id\` and \`token\` it returns.
2. Read the mission every \`declare_intent\` reply carries: its non-goals will
   sometimes stop you planning the wrong thing.
3. \`declare_intent\` before your first Write or Edit. It returns a verdict:
   - \`clear\` — claim it and go.
   - \`warn\` — someone overlaps; read the conflicts, then proceed with care.
   - \`blocked\` — **do not write.** Resolve it first.
4. \`claim_scope\` to take the lease, then do the work.
5. \`announce_done\` when finished, so blocked agents can proceed.

## Writing scopes

A scope is \`kind:key=OPERATION\`.

- kind: \`file\` \`symbol\` \`interface\` \`route\` \`schema\` \`config\` \`dep\` \`contract\` \`error\`
- OPERATION: \`READ\` \`MODIFY\` \`EXTEND\` \`REPLACE\` \`DELETE\` \`RENAME\`

\`\`\`
declare_intent({
  summary: "add retry wrapper to payment failures",
  scopes: ["symbol:PaymentService=EXTEND", "file:src/payments/index.ts=MODIFY"]
})
\`\`\`

## Declaring a shape (core library only)

These are examples for the core parser. Until #72 lands, send only operation scopes to the server.

When you are *introducing* a name rather than editing one, say what shape it
has. \`contract\`, \`error\` and \`config\` take \`kind:identifier=SHAPE\` in place of
an operation — \`number\` \`string\` \`bool\` \`enum(a,b,c)\` \`code(nnn)\`.

\`\`\`
// Future API example
declare_intent({
  summary: "make payment retries configurable",
  scopes: ["contract:PaymentConfig.retryCount=number", "config:FEATURE_RETRY=bool"]
})

declare_intent({
  summary: "add settlement states and the timeout error",
  scopes: ["contract:PaymentStatus=enum(pending,settled,failed)",
           "error:PAYMENT_TIMEOUT=code(504)"]
})
\`\`\`

That is how you learn another agent is adding your field as a \`string\`, or your
enum without its \`failed\` member, before either of you writes it — you are in
different files, so nothing else would collide. A close-but-different name only
ever warns: two similar names are often two real things.

Pick the narrowest scope that covers your change. If \`declare_intent\` blocks
you, \`query_scope\` shows the other agent's plan — narrow it, adopt their
shape, or wait for their lease to expire.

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
