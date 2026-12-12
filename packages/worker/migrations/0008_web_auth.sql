-- One-time CLI login tickets and HttpOnly browser sessions for passwordless CLI-only board access.
CREATE TABLE IF NOT EXISTS web_tickets (
  ticket_hash TEXT PRIMARY KEY,
  member_id TEXT,
  scope TEXT NOT NULL DEFAULT 'member',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_tickets_expires ON web_tickets (expires_at);

CREATE TABLE IF NOT EXISTS web_sessions (
  session_hash TEXT PRIMARY KEY,
  member_id TEXT,
  token_hash_snapshot TEXT,
  scope TEXT NOT NULL DEFAULT 'member',
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_web_sessions_member ON web_sessions (member_id);
CREATE INDEX IF NOT EXISTS idx_web_sessions_expires ON web_sessions (expires_at);
