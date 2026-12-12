CREATE TABLE IF NOT EXISTS device_diagnostics (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  diag_json TEXT,
  updated_at INTEGER NOT NULL,
  last_mismatch_at INTEGER,
  PRIMARY KEY (member_id, device_id)
);
