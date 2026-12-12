CREATE TABLE IF NOT EXISTS device_version_state (
  member_id TEXT NOT NULL, device_id TEXT NOT NULL,
  blocked_version TEXT, blocked_at INTEGER, block_revision INTEGER NOT NULL DEFAULT 0,
  success_version TEXT, success_at INTEGER,
  PRIMARY KEY (member_id, device_id)
);
INSERT OR IGNORE INTO device_version_state (member_id, device_id, success_version, success_at)
SELECT member_id, device_id, client_version, last_seen_at FROM member_devices;
WITH blocks AS (
  SELECT member_id, device_id, MAX(detected_at) AS blocked_at FROM integrity_events
  WHERE kind='version.blocked' GROUP BY member_id, device_id
), ranked AS (
  SELECT b.*, d.device_id IS NOT NULL AS registered, ROW_NUMBER() OVER (
    PARTITION BY b.member_id, d.device_id IS NOT NULL ORDER BY b.blocked_at DESC, b.device_id
  ) AS position FROM blocks b LEFT JOIN member_devices d USING(member_id, device_id)
)
INSERT INTO device_version_state (member_id, device_id, blocked_at, block_revision)
SELECT member_id, device_id, blocked_at, 1 FROM ranked WHERE registered OR position<=8
ON CONFLICT(member_id, device_id) DO UPDATE SET blocked_at=excluded.blocked_at,
  block_revision=1,
  success_at=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_at END,
  success_version=CASE WHEN excluded.blocked_at >= COALESCE(success_at, 0) THEN NULL ELSE success_version END
WHERE block_revision=0;
