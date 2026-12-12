-- Anti-tamper odometers & integrity audit log (v0.2.1)

CREATE TABLE IF NOT EXISTS device_odometers (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  max_db_files INTEGER NOT NULL DEFAULT 0,
  max_all_time_steps INTEGER NOT NULL DEFAULT 0,
  max_all_time_tokens INTEGER NOT NULL DEFAULT 0,
  last_db_files INTEGER NOT NULL DEFAULT 0,
  last_all_time_steps INTEGER NOT NULL DEFAULT 0,
  last_all_time_tokens INTEGER NOT NULL DEFAULT 0,
  last_nonzero_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id)
);

CREATE TABLE IF NOT EXISTS integrity_events (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  member_name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warn',
  summary TEXT NOT NULL,
  detected_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_integrity_events_time ON integrity_events (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_integrity_events_member ON integrity_events (member_id, detected_at DESC);
