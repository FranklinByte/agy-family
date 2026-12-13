-- Per-device IP history for the owner (family branch); see packages/server-core/src/device-ips.mjs.
CREATE TABLE IF NOT EXISTS device_ip_history (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  country TEXT,
  city TEXT,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  syncs INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (member_id, device_id, ip)
);
