// A member's own devices, checked (family branch, 2026-12-22): what the page shows under 自检. Only the member who is
// signed in (`/family open`) and the owner get it: whether somebody's guard is in place is nobody else's business. The
// public page works with what it always showed (version, last sync, family account or not).

import { compareSemverStr } from './quota-alerts.mjs';
import { formatShortDeviceTag } from './stats/pricing-format.mjs';

const HOUR = 3_600_000;
// Machines nobody has used for this long are listed as such, not checked.
const RESTING_MS = 7 * 24 * HOUR;

/** One device: `todo` names what the member should do, most important first (empty: nothing). */
export function checkDevice(row, { stable = '', now = Date.now() } = {}) {
  let diag = {};
  try { diag = JSON.parse(row.diag_json || '{}') || {}; } catch { /* nothing known */ }
  const lastSeenAt = Number(row.last_seen_at) || 0;
  const version = String(row.client_version || diag.build || '');
  const guard = diag.hooks ? diag.hooks.pre === 'launcher' || diag.hooks.pre === 'direct' : typeof diag.hook === 'boolean' ? diag.hook : null;
  const failures = (diag.errs || []).filter((e) => e && e.stage === 'sync' && now - Number(e.at) < 24 * HOUR && lastSeenAt - Number(e.at) < 10 * 60_000).length;
  const out = {
    tag: formatShortDeviceTag(row.device_id),
    platform: String(row.platform || ''),
    version,
    lastSeenAt,
    account: diag.acct?.status === 'verified' ? 'family' : diag.acct?.status === 'mismatch' ? 'other' : 'unknown',
    guard,
    autoUpdate: typeof diag.autoUpdate === 'boolean' ? diag.autoUpdate : null,
    unreadable: Number(diag.unreadable) || 0,
    ...(diag.t3 ? { t3: { dirs: Number(diag.t3.dirs) || 0, hooked: Number(diag.t3.hooked) || 0 } } : {}),
    resting: now - lastSeenAt > RESTING_MS,
    todo: [],
  };
  if (out.resting) return out;
  if (guard === false) out.todo.push('guard');
  if (stable && version && compareSemverStr(version, stable) < 0) out.todo.push(out.autoUpdate === false ? 'update-by-hand' : 'update');
  if (out.t3 && out.t3.hooked < out.t3.dirs) out.todo.push('t3');
  if (failures) out.todo.push('sync');
  return out;
}

/** `memberId` null: every member's (the owner). Returns { memberId: [device, …] }, the most recently used first. */
export async function loadSelfChecks(db, { memberId = null, stable = '', now = Date.now() } = {}) {
  const rows = (await db.all(
    `SELECT d.member_id, d.device_id, d.platform, d.client_version, d.last_seen_at, g.diag_json FROM member_devices d
     LEFT JOIN device_diagnostics g ON g.member_id = d.member_id AND g.device_id = d.device_id
     ${memberId ? 'WHERE d.member_id = ?' : ''} ORDER BY d.last_seen_at DESC`,
    memberId ? [memberId] : [],
  )) || [];
  const out = {};
  for (const r of rows) (out[r.member_id] ||= []).push(checkDevice(r, { stable, now }));
  return out;
}

/** What the page never needed: who was seen on another account, and the owner's notes on credits. */
export function withoutSuspects(payload) {
  const pool = (p) => {
    if (!p || typeof p !== 'object' || !('suspectPeers' in p)) return p;
    const { suspectPeers, ...rest } = p;
    return rest;
  };
  const win = (w) => {
    const { suspectMemberIds, suspectMembers, ...rest } = w;
    return rest;
  };
  const out = { ...payload };
  if (Array.isArray(out.members)) {
    out.members = out.members.map((m) => (m.subscriptionUsage
      ? { ...m, subscriptionUsage: { ...m.subscriptionUsage, gemini: pool(m.subscriptionUsage.gemini), thirdParty: pool(m.subscriptionUsage.thirdParty) } } : m));
  }
  if (out.quota?.subscriptionUsage) out.quota = { ...out.quota, subscriptionUsage: { ...out.quota.subscriptionUsage, gemini: pool(out.quota.subscriptionUsage.gemini), thirdParty: pool(out.quota.subscriptionUsage.thirdParty) } };
  if (out.summary?.quotaWindows) out.summary = { ...out.summary, quotaWindows: out.summary.quotaWindows.map(win) };
  if (out.summary?.subscriptionPools) {
    out.summary = { ...out.summary, subscriptionPools: Object.fromEntries(Object.entries(out.summary.subscriptionPools).map(([k, v]) => [k, v && typeof v === 'object' ? win(v) : v])) };
  }
  if (out.creditsReconciliation) {
    const strip = (r) => { if (!r || typeof r !== 'object') return r; const { note, ...rest } = r; return rest; };
    const c = { ...out.creditsReconciliation };
    for (const k of Object.keys(c)) c[k] = Array.isArray(c[k]) ? c[k].map(strip) : strip(c[k]);
    out.creditsReconciliation = c;
  }
  return out;
}
