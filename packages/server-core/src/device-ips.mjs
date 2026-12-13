// Per-device IP history (family branch), for the owner only: every address a device synced from, with when it was
// first and last seen and how many syncs came from it. `member_devices.last_ip` only keeps the latest address, which
// is overwritten on every sync. Shown in 家庭组管理 → 设备状态, never on the public board.

// Entries not seen for this long are dropped; a device keeps at most this many addresses in the owner's view.
export const DEVICE_IP_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const DEVICE_IP_LIST_LIMIT = 30;

export const CREATE_DEVICE_IP_HISTORY_SQL = `CREATE TABLE IF NOT EXISTS device_ip_history (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  ip TEXT NOT NULL,
  country TEXT,
  city TEXT,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  syncs INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (member_id, device_id, ip)
)`;

// Start the history with the address each device last synced from (no-op once those rows exist).
export const SEED_DEVICE_IP_HISTORY_SQL = `INSERT OR IGNORE INTO device_ip_history
  (member_id, device_id, ip, country, city, first_at, last_at, syncs)
  SELECT member_id, device_id, last_ip, last_country, last_city, last_seen_at, last_seen_at, 1
  FROM member_devices
  WHERE last_ip IS NOT NULL AND last_ip != '' AND last_ip != 'local' AND last_seen_at IS NOT NULL`;

const UPSERT_DEVICE_IP_SQL = `INSERT INTO device_ip_history
  (member_id, device_id, ip, country, city, first_at, last_at, syncs)
  VALUES (?, ?, ?, ?, ?, ?, ?, 1)
  ON CONFLICT (member_id, device_id, ip) DO UPDATE SET
    country = CASE WHEN excluded.country != '' THEN excluded.country ELSE device_ip_history.country END,
    city = CASE WHEN excluded.city != '' THEN excluded.city ELSE device_ip_history.city END,
    last_at = MAX(device_ip_history.last_at, excluded.last_at),
    syncs = device_ip_history.syncs + 1`;

const PRUNE_DEVICE_IPS_SQL = 'DELETE FROM device_ip_history WHERE member_id = ? AND device_id = ? AND last_at < ?';

function usableIp(ip) {
  const s = String(ip || '').trim();
  if (!s || s === 'local' || s.length > 64) return '';
  return /^[0-9a-fA-F.:]+$/.test(s) ? s : '';
}

/** Statements that record one sync's address; empty when the request carried no usable client address. */
export function deviceIpStatements({ memberId, deviceId, ip, country = '', city = '', now = Date.now() }) {
  const addr = usableIp(ip);
  if (!addr || !memberId || !deviceId) return [];
  return [
    { sql: UPSERT_DEVICE_IP_SQL, params: [memberId, deviceId, addr, String(country || ''), String(city || ''), now, now] },
    { sql: PRUNE_DEVICE_IPS_SQL, params: [memberId, deviceId, now - DEVICE_IP_RETENTION_MS] },
  ];
}

/** Map of `member\u0000device` → newest-first address list, for the owner's overview. */
export async function loadDeviceIpHistory(db) {
  const out = new Map();
  let rows = [];
  try {
    rows = await db.all(
      'SELECT member_id, device_id, ip, country, city, first_at, last_at, syncs FROM device_ip_history ORDER BY last_at DESC',
    );
  } catch {
    return out;
  }
  for (const r of rows || []) {
    const key = `${r.member_id}\u0000${r.device_id}`;
    const list = out.get(key) || [];
    if (list.length >= DEVICE_IP_LIST_LIMIT) continue;
    list.push({
      ip: r.ip,
      country: r.country || '',
      city: r.city || '',
      firstAt: Number(r.first_at) || null,
      lastAt: Number(r.last_at) || null,
      syncs: Number(r.syncs) || 0,
    });
    out.set(key, list);
  }
  return out;
}
