-- Store real-time Antigravity subscription quota snapshots (master account + optional per-member).
CREATE TABLE IF NOT EXISTS subscription_quotas (
  scope TEXT PRIMARY KEY,
  member_id TEXT,
  account_label TEXT,
  plan_tier TEXT,
  gemini_5h_pct REAL,
  gemini_5h_reset_at INTEGER,
  gemini_weekly_pct REAL,
  gemini_weekly_reset_at INTEGER,
  third_party_5h_pct REAL,
  third_party_5h_reset_at INTEGER,
  third_party_weekly_pct REAL,
  third_party_weekly_reset_at INTEGER,
  source TEXT,
  observed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_subscription_quotas_updated ON subscription_quotas (updated_at DESC);
