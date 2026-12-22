// Device self-check storage (family branch). Clients attach a small `client.diag` object to a sync when it
// changed; the board keeps the latest one per device for the admin view. Everything is re-validated here:
// only known keys, short strings from fixed alphabets, booleans and build labels survive.

// A family build: plain `X.Y.Z` from 1.0.0 up, or the first builds' `X.Y.Z-local.N`.
import { scrubDiagnosticText } from '../../core/src/scrub.mjs';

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
    report_json TEXT,
    report_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`;

/** For boards whose table was created before detailed reports existed. */
export const ADD_DEVICE_REPORT_COLUMNS_SQL = [
  'ALTER TABLE device_diagnostics ADD COLUMN report_json TEXT',
  'ALTER TABLE device_diagnostics ADD COLUMN report_at INTEGER',
];

// The owner asked a member's devices for a detailed report (answered by each device once, within a day).
export const CREATE_DIAG_REQUESTS_SQL = `CREATE TABLE IF NOT EXISTS diag_requests (
    member_id TEXT PRIMARY KEY,
    requested_at INTEGER NOT NULL
  )`;
export const DIAG_REQUEST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const MAX_REPORT_BYTES = 48 * 1024;

export const UPSERT_DEVICE_REPORT_SQL = `INSERT INTO device_diagnostics (member_id, device_id, report_json, report_at, updated_at)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (member_id, device_id) DO UPDATE SET report_json = excluded.report_json, report_at = excluded.report_at`;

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
  // Printable characters only, after the privacy filter (a second pass on top of the device's own); this text
  // is shown to the admin, never interpreted.
  // Keeps ASCII, CJK ideographs and CJK / full-width punctuation (（）：，。 etc.).
  return scrubDiagnosticText(String(value || '').replace(/[^\x20-\x7E\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF…\n]/g, ''), { max });
}

const STAGES = new Set(['hook-pre', 'hook-stop', 'statusline', 'sync', 'update', 'launcher', 'notice', 'cli', 'report']);
const CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;

/** Recent client errors carried by a self-check (`diag.errs`), re-validated. */
export function sanitizeDiagErrors(raw, { limit = 6, frames = 3 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const e of raw.slice(0, limit)) {
    if (!e || typeof e !== 'object' || !STAGES.has(e.stage)) continue;
    const msg = cleanText(e.msg, 300);
    const at = Number(e.at);
    if (!msg || !Number.isFinite(at) || at <= 0) continue;
    const item = { at, stage: e.stage, msg, n: Math.max(1, Math.min(1_000_000, Math.floor(Number(e.n) || 1))) };
    if (CODE_RE.test(String(e.code || ''))) item.code = String(e.code);
    const st = Array.isArray(e.st) ? e.st.slice(0, frames).map((f) => cleanText(f, 200)).filter(Boolean) : [];
    if (st.length) item.st = st;
    out.push(item);
  }
  return out;
}

const REPORT_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

/**
 * A detailed diagnostic report, re-validated: plain JSON only (objects, arrays, numbers, booleans, short strings),
 * limited depth, width and size, every string through the privacy filter. Returns null when unusable.
 */
export function sanitizeDiagReport(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null;
  const walk = (value, depth) => {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') return cleanText(value, 300);
    if (depth >= 5) return null;
    if (Array.isArray(value)) return value.slice(0, 30).map((v) => walk(v, depth + 1));
    if (typeof value === 'object') {
      const obj = {};
      for (const [k, v] of Object.entries(value).slice(0, 40)) {
        if (REPORT_KEY_RE.test(k)) obj[k] = walk(v, depth + 1);
      }
      return obj;
    }
    return null;
  };
  const clean = walk(raw, 0);
  const text = JSON.stringify(clean);
  return text.length <= MAX_REPORT_BYTES ? clean : null;
}

const HUB_STATES = new Set(['ok', 'busy', 'none', 'off']);
const HOOK_TARGETS = new Set(['launcher', 'npm-copy', 'other', 'missing']);
const GUARD_WHY = new Set(['budget', 'lock', 'manual', 'cap', 'version']);
const GUARD_WHERE = new Set(['turn', 'mid', 'sub']);
const GUARD_POOLS = new Set(['gemini', 'thirdParty', 'all']);

/** Model calls the share guard stopped on the device in the last 7 days, and the latest one. */
export function sanitizeGuardSummary(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const n = Math.floor(Number(raw.n));
  if (!Number.isFinite(n) || n <= 0) return null;
  const last = raw.last && typeof raw.last === 'object' ? raw.last : null;
  const at = Number(last?.at);
  return {
    n: Math.min(n, 100_000),
    ...(last && Number.isFinite(at) && at > 0
      ? {
          last: {
            at,
            why: GUARD_WHY.has(last.why) ? last.why : 'lock',
            where: GUARD_WHERE.has(last.where) ? last.where : 'turn',
            pool: GUARD_POOLS.has(last.pool) ? last.pool : 'all',
          },
        }
      : {}),
  };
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
      ...(HUB_STATES.has(acct.hub) ? { hub: acct.hub } : {}),
      ...(acct.qw === true ? { qw: true } : {}),
      // The IDE is on the family's account next to a Desktop App on another one (1.0.18): known live, or from its record.
      ...(acct.ideBy === 'live' || acct.ideBy === 'record' ? { ideBy: acct.ideBy } : {}),
    },
  };
  const guard = sanitizeGuardSummary(raw.guard);
  if (guard) out.guard = guard;
  // Steps the client found again in copied conversations (Side Questions) and billed once (1.0.14 on).
  if (Number.isSafeInteger(raw.dup) && raw.dup > 0 && raw.dup < 1e8) out.dup = raw.dup;
  // Conversation files the client cannot read and leaves out (1.0.17): how many, nothing about which.
  if (Number.isSafeInteger(raw.badDbs) && raw.badDbs > 0 && raw.badDbs < 1e6) out.badDbs = raw.badDbs;
  // Code integrity (1.0.13 on): installed code fingerprint, launcher check, where the hooks point. `codeOk` is set by
  // the board itself when it compares the fingerprint with the release's.
  if (/^[a-f0-9]{16}$/.test(String(raw.code || ''))) out.code = String(raw.code);
  if (typeof raw.launcher === 'boolean') out.launcher = raw.launcher;
  if (raw.hooks && typeof raw.hooks === 'object') {
    const target = (x) => (HOOK_TARGETS.has(x) ? x : 'other');
    out.hooks = { pre: target(raw.hooks.pre), stop: target(raw.hooks.stop) };
  }
  // T3 Code agent folders on the device and how many carry the guard hook (1.0.16 on).
  if (raw.t3 && typeof raw.t3 === 'object') {
    const dirs = Number(raw.t3.dirs);
    const hooked = Number(raw.t3.hooked);
    if (Number.isSafeInteger(dirs) && dirs > 0 && dirs < 100 && Number.isSafeInteger(hooked) && hooked >= 0 && hooked <= dirs) {
      out.t3 = { dirs, hooked };
    }
  }
  if (typeof raw.codeOk === 'boolean') out.codeOk = raw.codeOk;
  if (NODE_RE.test(String(raw.node || ''))) out.node = String(raw.node);
  if (typeof raw.hook === 'boolean') out.hook = raw.hook;
  const updErr = cleanText(raw.updErr, 120);
  if (updErr) out.updErr = updErr;
  if (LABEL_RE.test(String(raw.pending || ''))) out.pending = String(raw.pending);
  const errs = sanitizeDiagErrors(raw.errs);
  if (errs.length) out.errs = errs;
  return out;
}

/** Latest self-check per device as `Map<"member\u0000device", { diag, updatedAt }>`; empty when unavailable. */
export async function loadDeviceDiagnostics(db) {
  const map = new Map();
  try {
    let rows;
    try {
      rows = await db.all('SELECT member_id, device_id, diag_json, updated_at, report_at FROM device_diagnostics');
    } catch {
      rows = await db.all('SELECT member_id, device_id, diag_json, updated_at FROM device_diagnostics');
    }
    for (const r of rows || []) {
      try {
        const diag = r.diag_json ? sanitizeDeviceDiag(JSON.parse(r.diag_json)) : null;
        const reportAt = Number(r.report_at) || null;
        if (diag || reportAt) map.set(`${r.member_id}\u0000${r.device_id}`, { diag, updatedAt: Number(r.updated_at) || null, reportAt });
      } catch {
        // Skip unreadable rows.
      }
    }
  } catch {
    // Table not created yet on a board that has not migrated.
  }
  return map;
}
