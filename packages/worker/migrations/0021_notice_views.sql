CREATE TABLE IF NOT EXISTS notice_views (
  notice_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  views INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (notice_id, member_id)
);
