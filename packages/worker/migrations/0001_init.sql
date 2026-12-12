-- Cloudflare D1 initial migration (identical to packages/server-core/src/schema.mjs)

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#38bdf8',
  token_hash TEXT NOT NULL UNIQUE,
  daily_cap_usd REAL,
  weekly_cap_usd REAL,
  cycle_cap_usd REAL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  last_client_kind TEXT,
  last_client_version TEXT
);

CREATE TABLE IF NOT EXISTS usage_buckets (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  bucket_hour_ms INTEGER NOT NULL,
  source TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  thinking_tokens INTEGER NOT NULL DEFAULT 0,
  steps INTEGER NOT NULL DEFAULT 0,
  est_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id, bucket_hour_ms, source, model)
);

CREATE INDEX IF NOT EXISTS idx_usage_buckets_hour ON usage_buckets (bucket_hour_ms);
CREATE INDEX IF NOT EXISTS idx_usage_buckets_member_hour ON usage_buckets (member_id, bucket_hour_ms);

CREATE TABLE IF NOT EXISTS credit_snapshots (
  id TEXT PRIMARY KEY,
  balance REAL NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  recorded_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_credit_snapshots_time ON credit_snapshots (recorded_at DESC);

CREATE TABLE IF NOT EXISTS alert_log (
  alert_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);
