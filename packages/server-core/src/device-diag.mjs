// Device self-check storage (family branch). Clients attach a small `client.diag` object to a sync when it
// changed; the board keeps the latest one per device for the admin view. Everything is re-validated here:
// only known keys, short strings from fixed alphabets, booleans and build labels survive.

// A family build: plain `X.Y.Z` from 1.0.0 up, or the first builds' `X.Y.Z-local.N`.
const LABEL_RE = /^(?:[1-9]\d{0,3}\.\d{1,4}\.\d{1,4}|\d{1,4}\.\d{1,4}\.\d{1,4}-local\.\d{1,6})$/;
const NODE_RE = /^v\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const NAME_RE = /^[a-z][a-z0-9-]{0,23}$/;
const STATUSES = new Set(['verified', 'mismatch', 'unknown', 'unbound']);

export const CREATE_DEVICE_DIAGNOSTICS_SQL = `CREATE TABLE IF NOT EXISTS device_diagnostics (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    diag_json TEXT,
    updated_at INTEGER NOT NULL,
    last_mismatch_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`;

// Last time this device synced while signed into an account the client considers non-family. Its usage in
// that state is not reported, so for the rest of the quota cycle the member's real consumption is unknown
// (see `suspectPeers` in quota reconciliation). Works for every client version, with or without a self-check.
export const MARK_DEVICE_MISMATCH_SQL = `INSERT INTO device_diagnostics (member_id, device_id, updated_at, last_mismatch_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (member_id, device_id) DO UPDATE SET last_mismatch_at = excluded.last_mismatch_at`;

export const UPSERT_DEVICE_DIAG_SQL = `INSERT INTO device_diagnostics (member_id, device_id, diag_json, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT (member_id, device_id) DO UPDATE SET diag_json = excluded.diag_json, updated_at = excluded.updated_at`;

function cleanText(value, max) {
  // Printable characters only; this text is shown to the admin, never interpreted.
  return String(value || '').replace(/[^\x20-\x7E一-鿿]/g, '').slice(0, max);
}

/** Returns a compact, fully validated self-check object, or null when the input is unusable. */
export function sanitizeDeviceDiag(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null;
  const build = LABEL_RE.test(String(raw.build || '')) ? String(raw.build) : '';
  if (!build) return null;
  const acct = raw.acct && typeof raw.acct === 'object' ? raw.acct : {};
  const src = Array.isArray(acct.src)
    ? acct.src
        .slice(0, 8)
        .filter((x) => x && typeof x === 'object' && NAME_RE.test(String(x.s || '')))
        .map((x) => ({ s: String(x.s), m: x.m === null || x.m === undefined ? null : Boolean(x.m) }))
    : [];
  const out = {
    v: 1,
    build,
    channel: raw.channel === 'canary' ? 'canary' : 'stable',
    managed: Boolean(raw.managed),
    autoUpdate: Boolean(raw.autoUpdate),
    acct: {
      status: STATUSES.has(acct.status) ? acct.status : 'unknown',
      primary: NAME_RE.test(String(acct.primary || '')) ? String(acct.primary) : 'none',
      src,
    },
  };
  if (NODE_RE.test(String(raw.node || ''))) out.node = String(raw.node);
  if (typeof raw.hook === 'boolean') out.hook = raw.hook;
  const updErr = cleanText(raw.updErr, 120);
  if (updErr) out.updErr = updErr;
  if (LABEL_RE.test(String(raw.pending || ''))) out.pending = String(raw.pending);
  return out;
}

/** Latest self-check per device as `Map<"member\u0000device", { diag, updatedAt }>`; empty when unavailable. */
export async function loadDeviceDiagnostics(db) {
  const map = new Map();
  try {
    const rows = await db.all('SELECT member_id, device_id, diag_json, updated_at FROM device_diagnostics');
    for (const r of rows || []) {
      try {
        const diag = r.diag_json ? sanitizeDeviceDiag(JSON.parse(r.diag_json)) : null;
        if (diag) map.set(`${r.member_id}\u0000${r.device_id}`, { diag, updatedAt: Number(r.updated_at) || null });
      } catch {
        // Skip unreadable rows.
      }
    }
  } catch {
    // Table not created yet on a board that has not migrated.
  }
  return map;
}
