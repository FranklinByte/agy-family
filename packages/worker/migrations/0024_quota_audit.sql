-- Quota readings and device account timelines for the owner's unclaimed-drop report (family branch);
-- see packages/server-core/src/stats/quota-audit.mjs.
CREATE TABLE IF NOT EXISTS quota_readings (
  pool TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  remaining_pct REAL NOT NULL,
  reset_at INTEGER,
  member_id TEXT,
  PRIMARY KEY (pool, observed_at)
);
CREATE TABLE IF NOT EXISTS device_account_log (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id, first_at)
);
