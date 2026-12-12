-- Track per-member connected devices, coarse OS platform, last sync IP (admin-only), and Cloudflare edge region.
CREATE TABLE IF NOT EXISTS member_devices (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT,
  client_kind TEXT,
  client_version TEXT,
  last_ip TEXT,
  last_country TEXT,
  last_city TEXT,
  last_seen_at INTEGER NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_member_devices_member ON member_devices (member_id, last_seen_at DESC);
