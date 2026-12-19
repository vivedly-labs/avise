-- avise ledger schema, v0.1.
-- Idempotent: safe to run on every open.
-- All timestamps are epoch milliseconds. All ids are UUIDv4 except events.seq.

CREATE TABLE IF NOT EXISTS agents (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  model          TEXT,
  worktree_path  TEXT,
  registered_at  INTEGER NOT NULL,
  last_seen_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agents_name ON agents(name);

CREATE TABLE IF NOT EXISTS intents (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  task        TEXT,
  summary     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (
                status IN ('open', 'blocked', 'warned', 'done', 'abandoned')
              ),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intents_agent  ON intents(agent_id);
CREATE INDEX IF NOT EXISTS idx_intents_status ON intents(status);

-- Every scope an agent declared, whether or not it was granted a claim.
CREATE TABLE IF NOT EXISTS intent_scopes (
  id          TEXT PRIMARY KEY,
  intent_id   TEXT NOT NULL REFERENCES intents(id),
  raw         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  norm_key    TEXT NOT NULL,
  operation   TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intent_scopes_intent ON intent_scopes(intent_id);
CREATE INDEX IF NOT EXISTS idx_intent_scopes_key    ON intent_scopes(norm_key);

-- An advisory, expiring lease over one scope. Leases never block forever:
-- a crashed agent must not be able to wedge the repository.
CREATE TABLE IF NOT EXISTS claims (
  id          TEXT PRIMARY KEY,
  agent_id    TEXT NOT NULL REFERENCES agents(id),
  intent_id   TEXT NOT NULL REFERENCES intents(id),
  raw         TEXT NOT NULL,
  kind        TEXT NOT NULL,
  key         TEXT NOT NULL,
  norm_key    TEXT NOT NULL,
  operation   TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('held', 'released', 'expired')),
  granted_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  released_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_claims_key_status ON claims(norm_key, status);
CREATE INDEX IF NOT EXISTS idx_claims_expiry     ON claims(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_claims_intent     ON claims(intent_id);
CREATE INDEX IF NOT EXISTS idx_claims_agent      ON claims(agent_id);

-- Exactly one agent may hold a given scope at a time. This partial unique
-- index is what makes grantClaims atomic under concurrency: the loser of a
-- race gets a constraint violation, not a second lease.
CREATE UNIQUE INDEX IF NOT EXISTS uq_claims_held_key
  ON claims(norm_key) WHERE status = 'held';

CREATE TABLE IF NOT EXISTS conflicts (
  id                 TEXT PRIMARY KEY,
  norm_key           TEXT NOT NULL,
  verdict            TEXT NOT NULL CHECK (verdict IN ('warn', 'block')),
  rule               TEXT NOT NULL,
  reason             TEXT NOT NULL,
  incoming_agent_id  TEXT NOT NULL,
  incoming_intent_id TEXT,
  incoming_raw       TEXT NOT NULL,
  incoming_operation TEXT NOT NULL,
  holder_agent_id    TEXT NOT NULL,
  holder_intent_id   TEXT,
  holder_raw         TEXT NOT NULL,
  holder_operation   TEXT NOT NULL,
  detected_at        INTEGER NOT NULL,
  resolved_at        INTEGER,
  resolution         TEXT,
  resolved_by        TEXT
);

CREATE INDEX IF NOT EXISTS idx_conflicts_open ON conflicts(resolved_at);
CREATE INDEX IF NOT EXISTS idx_conflicts_key  ON conflicts(norm_key);

-- The project's decision record. The mission is stored here too, under the
-- reserved title '__mission__'; a new mission supersedes rather than
-- overwrites, so history is never lost.
CREATE TABLE IF NOT EXISTS decisions (
  id           TEXT PRIMARY KEY,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL,
  scope_keys   TEXT NOT NULL DEFAULT '[]',
  author_agent TEXT,
  supersedes   TEXT,
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_decisions_title      ON decisions(title);
CREATE INDEX IF NOT EXISTS idx_decisions_supersedes ON decisions(supersedes);

-- Append-only audit log. Never UPDATE or DELETE a row here: this is what
-- later computes per-agent compliance rates.
CREATE TABLE IF NOT EXISTS events (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  at      INTEGER NOT NULL,
  actor   TEXT NOT NULL,
  type    TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT 'null'
);

CREATE INDEX IF NOT EXISTS idx_events_type ON events(type);

-- Enforce append-only at the storage layer, so no future code path can
-- quietly rewrite the audit trail.
CREATE TRIGGER IF NOT EXISTS events_no_update
BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: UPDATE is forbidden');
END;

CREATE TRIGGER IF NOT EXISTS events_no_delete
BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events is append-only: DELETE is forbidden');
END;

-- ---------------------------------------------------------------------------
-- Migration 2 — authentication.
--
-- Additive only, and every statement is IF NOT EXISTS, so this file still
-- applies cleanly to an empty database and to a v1 ledger that predates auth.
-- There is no ALTER TABLE here on purpose: tokens live in their own tables
-- rather than as columns on `agents`, which keeps the migration idempotent and
-- keeps a secret out of every `SELECT * FROM agents`.
-- ---------------------------------------------------------------------------

-- One bearer credential per agent. The token itself is NEVER stored: only its
-- sha256, hex-encoded. A stolen database therefore yields no usable token.
CREATE TABLE IF NOT EXISTS agent_tokens (
  agent_id      TEXT PRIMARY KEY REFERENCES agents(id),
  token_sha256  TEXT NOT NULL,
  issued_at     INTEGER NOT NULL,
  last_used_at  INTEGER
);

-- Lookup is by hash, so authentication is one indexed probe. UNIQUE also means
-- two agents can never share a credential, even through a bug.
CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_tokens_hash ON agent_tokens(token_sha256);

-- Server-wide secrets, hashed the same way. Currently one row, name = 'join':
-- the enrolment token that register_agent requires over HTTP.
CREATE TABLE IF NOT EXISTS server_secrets (
  name          TEXT PRIMARY KEY,
  secret_sha256 TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  rotated_at    INTEGER
);



-- ---------------------------------------------------------------------------
-- Migration 3 — the supervised agent network.
--
-- Three tables, all additive and all IF NOT EXISTS, so this file still applies
-- cleanly to an empty database and to a v2 ledger that predates them.
--
-- They exist because a fleet of agents that cannot address each other is not a
-- team: every result has to travel through the human, who becomes a message
-- bus made of copy and paste. These tables are that bus, with the two
-- properties an unsupervised one would not have -- every message is a row
-- somebody can read afterwards, and every agent's reach is bounded in advance.
-- ---------------------------------------------------------------------------

-- One message from one agent to another, or to the whole fleet.
--
-- `to_agent_id` NULL means a broadcast. `delivered_at` is set by whoever is
-- actually running the recipient: the ledger records that a message exists,
-- but only a supervisor with the process can put it in front of an agent, and
-- the gap between "sent" and "delivered" is exactly the window a human can
-- still intervene in.
CREATE TABLE IF NOT EXISTS messages (
  id            TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL,
  from_agent_id TEXT NOT NULL REFERENCES agents(id),
  to_agent_id   TEXT REFERENCES agents(id),
  kind          TEXT NOT NULL CHECK (
                  kind IN ('ask', 'tell', 'answer', 'handoff', 'broadcast')
                ),
  subject       TEXT NOT NULL,
  body          TEXT NOT NULL,
  sent_at       INTEGER NOT NULL,
  delivered_at  INTEGER,
  read_at       INTEGER,
  -- Set when a human or a policy stopped this message reaching its recipient.
  blocked_at    INTEGER,
  blocked_why   TEXT
);

CREATE INDEX IF NOT EXISTS idx_messages_to      ON messages(to_agent_id, delivered_at);
CREATE INDEX IF NOT EXISTS idx_messages_from    ON messages(from_agent_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread  ON messages(thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_sent    ON messages(sent_at);

-- What one agent is allowed to do, decided once when it joins and never
-- widened by the agent itself.
--
-- This is the answer to an agent that reads its own role description, agrees
-- it is a reviewer, and then opens a pull request anyway. A role prompt is
-- advice; a boundary is a row the referee checks before it grants anything.
-- `allow` and `deny` are JSON arrays of scope patterns ("file:src/**",
-- "route:*"); `actions` is a JSON array of named capabilities the agent may
-- use ("write", "git-push", "spawn-agents", "message").
CREATE TABLE IF NOT EXISTS agent_boundaries (
  agent_id    TEXT PRIMARY KEY REFERENCES agents(id),
  role        TEXT,
  summary     TEXT NOT NULL,
  allow       TEXT NOT NULL DEFAULT '[]',
  deny        TEXT NOT NULL DEFAULT '[]',
  actions     TEXT NOT NULL DEFAULT '[]',
  -- 'seeded' means avise derived it from the role catalog; 'agreed' means the
  -- agent read its own prompt and confirmed or narrowed it. Only the agent
  -- can narrow; neither can widen without the human.
  source      TEXT NOT NULL CHECK (source IN ('seeded', 'agreed', 'human')),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

-- An agent asking avise to put another agent on the team.
--
-- A request, not an action: the agent cannot spawn a process, it can only say
-- what it needs and why. Whoever owns the fleet reads these and launches.
-- That keeps "the orchestrator decided it needs a planner" auditable, and it
-- keeps the decision reversible, which spawning directly would not.
CREATE TABLE IF NOT EXISTS agent_requests (
  id             TEXT PRIMARY KEY,
  requested_by   TEXT NOT NULL REFERENCES agents(id),
  role           TEXT NOT NULL,
  reason         TEXT NOT NULL,
  prompt         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (
                   status IN ('pending', 'launched', 'declined', 'failed')
                 ),
  -- The agent that was launched to satisfy this, once one has registered.
  fulfilled_by   TEXT,
  detail         TEXT,
  requested_at   INTEGER NOT NULL,
  decided_at     INTEGER
);

CREATE INDEX IF NOT EXISTS idx_agent_requests_status ON agent_requests(status);

-- ---------------------------------------------------------------------------
-- Migration 4 — the work ledger.
--
-- Additive and IF NOT EXISTS, like every migration before it.
--
-- This table exists because the fleet's coordination used to happen entirely
-- in `messages`, and prose carries no state. Two agents exchanging "received,
-- no further action needed" are each behaving correctly and the exchange
-- still never terminates, because nothing in a message records that an
-- obligation was discharged -- there is no obligation, only a convention that
-- one replies. A plan posted as rows cannot loop: writing the same completion
-- twice is an UPDATE to the same value, and acknowledgement has no column.
--
-- It is the planner's output, not a general replacement for talking. Agents
-- still message each other for the judgement calls that do not fit in a row;
-- what moved here is the status reporting, which was the traffic that looped.
-- ---------------------------------------------------------------------------

-- One step of the agreed plan.
--
-- `step` is the planner's own numbering and is UNIQUE, which is what makes
-- re-posting a plan idempotent: a planner that posts twice updates its steps
-- rather than creating a second parallel plan nobody can tell from the first.
--
-- `scopes` and `depends_on` are JSON arrays -- avise scope strings, and
-- work-item ids respectively. Keeping the scopes here is what lets the
-- orchestrator size the fleet from the plan's own parallelism instead of
-- reading prose and guessing at it.
CREATE TABLE IF NOT EXISTS work_items (
  id          TEXT PRIMARY KEY,
  step        INTEGER NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL CHECK (
                state IN ('planned', 'assigned', 'claimed', 'in_review', 'done', 'blocked')
              ),
  -- The role the plan says should do this, e.g. 'backend-coder'. Advisory:
  -- the orchestrator hires against it; the referee does not check it.
  role        TEXT,
  assignee    TEXT REFERENCES agents(id),
  scopes      TEXT NOT NULL DEFAULT '[]',
  depends_on  TEXT NOT NULL DEFAULT '[]',
  -- Set when the state becomes 'done': what actually changed.
  result      TEXT,
  -- Set when the state becomes 'blocked': what is needed, and from whom.
  blocker     TEXT,
  posted_by   TEXT NOT NULL REFERENCES agents(id),
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_work_items_state    ON work_items(state);
CREATE INDEX IF NOT EXISTS idx_work_items_assignee ON work_items(assignee);
CREATE INDEX IF NOT EXISTS idx_work_items_updated  ON work_items(updated_at);

PRAGMA user_version = 4;
