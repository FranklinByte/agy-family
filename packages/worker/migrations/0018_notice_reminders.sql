ALTER TABLE notices ADD COLUMN remind INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS notice_acks (
  notice_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  acked_at INTEGER NOT NULL,
  PRIMARY KEY (notice_id, member_id)
);
