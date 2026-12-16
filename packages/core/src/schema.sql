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

PRAGMA user_version = 2;

-- ---------------------------------------------------------------------------
-- Migration 3 — enforcement counters.
--
-- Additive, and every statement is IF NOT EXISTS, so this file still applies
-- cleanly to an empty database and to a v2 ledger that predates enforcement.
--
-- The events table already records every refusal and every override, so these
-- counters are strictly derived data. They exist because `avise doctor` runs
-- on every install and prints the override rate, and scanning the whole
-- append-only log to show one number would make the command slower the longer
-- the project has been honest. Each counter is incremented in the same
-- transaction as its event, so a drift between the two is itself a finding
-- rather than a rounding error.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS counters (
  name       TEXT PRIMARY KEY,
  value      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

PRAGMA user_version = 3;
