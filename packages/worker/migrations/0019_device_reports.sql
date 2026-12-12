ALTER TABLE device_diagnostics ADD COLUMN report_json TEXT;
ALTER TABLE device_diagnostics ADD COLUMN report_at INTEGER;
CREATE TABLE IF NOT EXISTS diag_requests (
  member_id TEXT PRIMARY KEY,
  requested_at INTEGER NOT NULL
);
