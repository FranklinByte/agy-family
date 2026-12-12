-- Solo-window quota drop-rate calibration & proportional under-reporting audit
CREATE TABLE IF NOT EXISTS quota_solo_baselines (
  pool TEXT PRIMARY KEY,
  remaining_pct REAL NOT NULL,
  reset_at INTEGER,
  observed_at INTEGER NOT NULL,
  member_totals_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quota_solo_samples (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  member_id TEXT NOT NULL,
  member_name TEXT NOT NULL,
  drop_pct REAL NOT NULL,
  delta_usd REAL NOT NULL,
  delta_tokens INTEGER NOT NULL DEFAULT 0,
  usd_per_pct REAL NOT NULL,
  tokens_per_pct REAL NOT NULL DEFAULT 0,
  window_start_at INTEGER NOT NULL,
  window_end_at INTEGER NOT NULL,
  detected_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_time ON quota_solo_samples (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_quota_solo_samples_pool_member ON quota_solo_samples (pool, member_id, detected_at DESC);
