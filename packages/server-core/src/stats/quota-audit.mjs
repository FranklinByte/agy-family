// Unclaimed quota drops (family branch), for the owner: stretches of time in which Google's weekly quota for the
// family account went down noticeably but the usage the members' devices reported cannot account for it.
//
// The board does not hand that consumption to anyone (the 25% shares are still worked out as before); it lists each
// such stretch with the evidence the members can discuss: the quota readings before and after, what every member
// reported for that time, and what every device was doing (synced past it with nothing to report, signed in to
// another account, or not synced since). Nothing here is shown on the public board.
//
// Inputs, all recorded by the board itself:
//   quota_readings      every accepted reading of the weekly pools, one series (deduplicated, kept 400 days)
//   quota_reading_log   the archive: every reading every device sent, all four pools, full precision (400 days)
//   device_account_log  per device, which account state its syncs reported and from when to when (kept 60 days)
//   usage_buckets       hourly usage per device and model (already there)

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { computeBucketCostParts } from './pricing-format.mjs';
import { classifyQuotaPoolForModel } from './quota-reconcile.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RESET_TOLERANCE = 10 * MIN;

// Kept long enough to settle a dispute about any past week.
export const QUOTA_READING_RETENTION_MS = 400 * DAY;
export const ACCOUNT_LOG_RETENTION_MS = 60 * DAY;
// An unchanged reading is still stored after this long, so a later drop can be placed in a short stretch of time.
const UNCHANGED_READING_EVERY_MS = 10 * MIN;
// Readings rounded to 0.1% (older clients) cannot support a call below 0.3%; full-precision readings (Google gives
// 7–8 significant digits) can, down to 0.05%.
export const MIN_UNCLAIMED_PCT = 0.3;
export const MIN_UNCLAIMED_PCT_FINE = 0.05;
const isFinePct = (pct) => Math.abs(Number(pct) * 10 - Math.round(Number(pct) * 10)) > 1e-6;
// After this long every device has had its chance to upload; a stretch still unexplained is reported as such.
const SYNC_GRACE_MS = 24 * HOUR;

export const AUDIT_POOLS = [
  { key: 'gemini', reading: 'gemini-weekly', label: 'Gemini' },
  { key: 'thirdParty', reading: '3p-weekly', label: 'Claude' },
];

export const CREATE_QUOTA_READINGS_SQL = `CREATE TABLE IF NOT EXISTS quota_readings (
  pool TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  remaining_pct REAL NOT NULL,
  reset_at INTEGER,
  member_id TEXT,
  PRIMARY KEY (pool, observed_at)
)`;

export const CREATE_QUOTA_READING_LOG_SQL = `CREATE TABLE IF NOT EXISTS quota_reading_log (
  pool TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  remaining_pct REAL NOT NULL,
  reset_at INTEGER,
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (pool, observed_at, member_id, device_id)
)`;
export const CREATE_QUOTA_READING_LOG_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_quota_reading_log_time ON quota_reading_log (observed_at)';

let lastLogPruneAt = 0;

// Readings arrive in two shapes: a synced payload as normalised by the board (flat: geminiWeeklyPct …) and the
// reconciled master quota (nested: gemini.weeklyPct …). Both are read.
const LOG_WINDOWS = [
  { reading: 'gemini-weekly', fam: 'gemini', pct: 'weeklyPct', reset: 'weeklyResetAt', flatPct: 'geminiWeeklyPct', flatReset: 'geminiWeeklyResetAt' },
  { reading: 'gemini-5h', fam: 'gemini', pct: 'fiveHourPct', reset: 'fiveHourResetAt', flatPct: 'gemini5hPct', flatReset: 'gemini5hResetAt' },
  { reading: '3p-weekly', fam: 'thirdParty', pct: 'weeklyPct', reset: 'weeklyResetAt', flatPct: 'thirdPartyWeeklyPct', flatReset: 'thirdPartyWeeklyResetAt' },
  { reading: '3p-5h', fam: 'thirdParty', pct: 'fiveHourPct', reset: 'fiveHourResetAt', flatPct: 'thirdParty5hPct', flatReset: 'thirdParty5hResetAt' },
];

function windowValue(quota, w) {
  const nested = quota[w.fam];
  const rawPct = nested && nested[w.pct] !== undefined ? nested[w.pct] : quota[w.flatPct];
  const rawReset = nested && nested[w.reset] !== undefined ? nested[w.reset] : quota[w.flatReset];
  if (rawPct === null || rawPct === undefined || rawPct === '') return null;
  const pct = Number(rawPct);
  return Number.isFinite(pct) ? { pct, resetAt: Number(rawReset) || null } : null;
}

/**
 * Archives every family-account reading a device sent (all four pools, full precision), so any past drop can be
 * shown later exactly as it was reported. An unchanged value from the same device is stored at most every 10 min.
 * Call only for readings verified to belong to the family account.
 */
export async function archiveQuotaReading(db, quota, { memberId, deviceId = '', now = Date.now() } = {}) {
  // Figures typed in by hand are not readings from Google.
  if (!quota || !memberId || quota.source === 'manual') return;
  for (const w of LOG_WINDOWS) {
    const v = windowValue(quota, w);
    if (!v) continue;
    const { pct, resetAt } = v;
    const at = Number(quota.windowObservedAt?.[w.reading] || quota.observedAt) || now;
    if (at > now + 5 * MIN) continue;
    const last = await db.get(
      'SELECT observed_at, remaining_pct, reset_at FROM quota_reading_log WHERE pool = ? AND member_id = ? AND device_id = ? ORDER BY observed_at DESC LIMIT 1',
      [w.reading, memberId, deviceId],
    );
    if (last && at <= Number(last.observed_at)) continue;
    if (last && Number(last.remaining_pct) === pct && sameReset(Number(last.reset_at) || null, resetAt) && at - Number(last.observed_at) < UNCHANGED_READING_EVERY_MS) continue;
    await db.run(
      'INSERT OR IGNORE INTO quota_reading_log (pool, observed_at, received_at, remaining_pct, reset_at, member_id, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [w.reading, at, now, pct, resetAt, memberId, deviceId],
    );
  }
  if (now - lastLogPruneAt > DAY) {
    lastLogPruneAt = now;
    await db.run('DELETE FROM quota_reading_log WHERE observed_at < ?', [now - QUOTA_READING_RETENTION_MS]);
  }
}

/** The archive for export, oldest first: one row per reading with the member's name and the device's short tag. */
export async function loadQuotaReadingLog(db, { since = 0 } = {}) {
  const rows = (await db.all(
    `SELECT l.pool, l.observed_at, l.received_at, l.remaining_pct, l.reset_at, l.member_id, l.device_id, m.name
     FROM quota_reading_log l LEFT JOIN members m ON m.id = l.member_id WHERE l.observed_at >= ? ORDER BY l.observed_at ASC`,
    [since],
  ).catch(() => [])) || [];
  return rows.map((r) => ({
    pool: r.pool,
    observedAt: Number(r.observed_at),
    receivedAt: Number(r.received_at),
    remainingPct: Number(r.remaining_pct),
    resetAt: Number(r.reset_at) || null,
    member: r.name || r.member_id,
    // Readings the owner's client reports as the plan's master quota are not tied to one device id.
    device: r.device_id === 'owner-console' ? '主号上报' : '#' + String(r.device_id || '').slice(-4),
  }));
}

export const CREATE_DEVICE_ACCOUNT_LOG_SQL = `CREATE TABLE IF NOT EXISTS device_account_log (
  member_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  status TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, device_id, first_at)
)`;

const sameReset = (a, b) => (!a && !b) || (Boolean(a) && Boolean(b) && Math.abs(a - b) <= RESET_TOLERANCE);

/**
 * Stores the weekly pool readings of an accepted master quota. Within one reset window the remaining share only
 * goes down; a higher value is a stale or rounded reading from a slower device and is skipped.
 */
export async function recordQuotaReadings(db, quota, { memberId = null, now = Date.now() } = {}) {
  if (!quota?.configured || quota.source === 'manual') return;
  for (const pool of AUDIT_POOLS) {
    const fam = quota[pool.key];
    const pct = Number(fam?.weeklyPct);
    if (!fam || !Number.isFinite(pct)) continue;
    const resetAt = Number(fam.weeklyResetAt) || null;
    const at = Number(quota.windowObservedAt?.[pool.reading] || quota.observedAt) || 0;
    if (!at || at > now + 5 * MIN) continue;
    const last = await db.get(
      'SELECT observed_at, remaining_pct, reset_at FROM quota_readings WHERE pool = ? ORDER BY observed_at DESC LIMIT 1',
      [pool.reading],
    );
    if (last && at <= Number(last.observed_at)) continue;
    if (last && sameReset(Number(last.reset_at) || null, resetAt)) {
      const prev = Number(last.remaining_pct);
      if (pct > prev) continue;
      if (pct === prev && at - Number(last.observed_at) < UNCHANGED_READING_EVERY_MS) continue;
    }
    await db.run(
      'INSERT OR IGNORE INTO quota_readings (pool, observed_at, remaining_pct, reset_at, member_id) VALUES (?, ?, ?, ?, ?)',
      [pool.reading, at, pct, resetAt, memberId],
    );
  }
  await db.run('DELETE FROM quota_readings WHERE observed_at < ?', [now - QUOTA_READING_RETENTION_MS]);
}

/**
 * Statements that extend (or start) the device's account-state timeline with one sync. They must never fail the
 * sync they ride along with: a second state change within the same millisecond simply replaces the first.
 */
export function deviceAccountStatements({ memberId, deviceId, status, now = Date.now() }) {
  const st = String(status || '').trim();
  if (!memberId || !deviceId || !st) return [];
  const latest = 'SELECT MAX(first_at) FROM device_account_log WHERE member_id = ? AND device_id = ?';
  return [
    {
      sql: `UPDATE device_account_log SET last_at = ? WHERE member_id = ? AND device_id = ? AND status = ? AND first_at = (${latest})`,
      params: [now, memberId, deviceId, st, memberId, deviceId],
    },
    {
      sql: `INSERT INTO device_account_log (member_id, device_id, status, first_at, last_at)
            SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (
              SELECT 1 FROM device_account_log WHERE member_id = ? AND device_id = ? AND status = ? AND first_at = (${latest}))
            ON CONFLICT (member_id, device_id, first_at) DO UPDATE SET status = excluded.status, last_at = excluded.last_at`,
      params: [memberId, deviceId, st, now, now, memberId, deviceId, st, memberId, deviceId],
    },
    { sql: 'DELETE FROM device_account_log WHERE member_id = ? AND device_id = ? AND last_at < ?', params: [memberId, deviceId, now - ACCOUNT_LOG_RETENTION_MS] },
  ];
}

function median(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const round4 = (n) => Math.round((Number(n) || 0) * 10_000) / 10_000;

/**
 * Usage (USD) of one pool that could belong to (start, end]. Readings lag the usage behind them and usage is
 * stored per hour, so every bucket whose hour touches the stretch widened by an hour on each side counts in full:
 * this errs towards "claimed", never towards accusing someone.
 */
function claimedIn(buckets, start, end) {
  const byMember = new Map();
  const byDevice = new Map();
  let total = 0;
  const from = start - HOUR;
  const to = end + HOUR;
  for (const b of buckets) {
    if (b.hour + HOUR <= from || b.hour >= to) continue;
    total += b.usd;
    byMember.set(b.memberId, (byMember.get(b.memberId) || 0) + b.usd);
    const dk = b.memberId + '\u0000' + b.deviceId;
    byDevice.set(dk, (byDevice.get(dk) || 0) + b.usd);
  }
  return { total, byMember, byDevice };
}

/** Consecutive readings of one reset window that went down: { start, end, startPct, endPct, drop, startBy, endBy, resetAt }. */
function declineIntervals(readings) {
  const out = [];
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1];
    const b = readings[i];
    if (!sameReset(a.resetAt, b.resetAt)) continue;
    const drop = a.pct - b.pct;
    if (drop > 0.0001) {
      out.push({ start: a.at, end: b.at, startPct: a.pct, endPct: b.pct, drop: round4(drop), startBy: a.memberId, endBy: b.memberId, resetAt: b.resetAt, index: i });
    }
  }
  return out;
}

/**
 * Consecutive readings of one reset window, grouped into stretches of continuous decline (one stretch per
 * "someone was using it" period). Each stretch: { start, end, startPct, endPct, drop, startBy, endBy }.
 */
function declineStretches(readings) {
  const out = [];
  let cur = null;
  for (let i = 1; i < readings.length; i++) {
    const a = readings[i - 1];
    const b = readings[i];
    if (!sameReset(a.resetAt, b.resetAt)) {
      cur = null;
      continue;
    }
    const drop = a.pct - b.pct;
    if (drop > 0.0001) {
      if (!cur) {
        cur = { start: a.at, end: b.at, startPct: a.pct, endPct: b.pct, startBy: a.memberId, endBy: b.memberId, resetAt: b.resetAt };
        out.push(cur);
      } else {
        cur.end = b.at;
        cur.endPct = b.pct;
        cur.endBy = b.memberId;
      }
      cur.drop = round4(cur.startPct - cur.endPct);
    } else {
      cur = null;
    }
  }
  return out;
}

/**
 * Across every unclaimed stretch (all pools), where each member's devices were: on another account, out of touch,
 * reporting usage, or synced past it with no family usage (which clears them for that stretch). A member who keeps
 * being "on another account" or "out of touch" exactly when quota disappears is the pattern worth a conversation;
 * the per-stretch details stay the evidence.
 */
export function summarizeByMember(members, pools) {
  const out = members.map((m) => ({
    memberId: m.id,
    name: m.name,
    role: m.role,
    stretches: 0,
    unclaimedPct: 0,
    otherAccount: { n: 0, pct: 0 },
    silent: { n: 0, pct: 0 },
    reported: 0,
    clean: 0,
  }));
  const byId = new Map(out.map((x) => [x.memberId, x]));
  for (const pool of pools) {
    for (const st of pool.stretches) {
      if (st.status !== 'unclaimed') continue;
      for (const person of st.people) {
        const row = byId.get(person.memberId);
        if (!row) continue;
        const kinds = new Set(person.devices.map((d) => d.kind));
        row.stretches++;
        row.unclaimedPct += Number(st.unclaimedPct) || 0;
        if (kinds.has('other-account')) {
          row.otherAccount.n++;
          row.otherAccount.pct += Number(st.unclaimedPct) || 0;
        }
        if (kinds.has('silent') || kinds.has('unsynced')) {
          row.silent.n++;
          row.silent.pct += Number(st.unclaimedPct) || 0;
        }
        if (kinds.has('reported')) row.reported++;
        if (kinds.size && [...kinds].every((k) => k === 'clean')) row.clean++;
      }
    }
  }
  for (const row of out) {
    row.unclaimedPct = round2(row.unclaimedPct);
    row.otherAccount.pct = round2(row.otherAccount.pct);
    row.silent.pct = round2(row.silent.pct);
  }
  return out;
}

function deviceNote({ device, usd, pctPerUsd, accountRows, start, end, now, zh }) {
  const tag = '#' + String(device.device_id || '').slice(-4);
  const through = Number(device.through_at) || 0;
  const seen = Number(device.last_seen_at) || 0;
  const during = accountRows.filter((r) => r.last_at >= start - 15 * MIN && r.first_at <= end + 15 * MIN);
  const mismatch = during.some((r) => r.status === 'mismatch');
  const verified = during.some((r) => r.status === 'verified');
  let kind;
  let text;
  if (usd > 0.005) {
    kind = 'reported';
    text = zh
      ? '期间上报 $' + round2(usd) + (pctPerUsd ? '（约 ' + round2(usd * pctPerUsd) + '% 额度）' : '')
      : 'reported $' + round2(usd) + (pctPerUsd ? ' (about ' + round2(usd * pctPerUsd) + '%)' : '');
  } else if (mismatch && !verified) {
    kind = 'other-account';
    text = zh ? '这段时间登录的是非家庭组账号（用量不计入）' : 'signed in to a non-family account at the time';
  } else if (through >= end) {
    kind = 'clean';
    text = zh ? '已同步到这段之后，期间没有家庭组账号的用量' : 'synced past this stretch with no family-account usage in it';
  } else if (seen && seen < start) {
    kind = 'silent';
    text = zh
      ? '这段时间没有联络看板（最后一次 ' + fmtTime(seen) + '）'
      : 'not in touch with the board at the time (last seen ' + fmtTime(seen) + ')';
  } else {
    kind = now - end < SYNC_GRACE_MS ? 'pending' : 'unsynced';
    text = zh
      ? '还没同步到这段之后（最后同步到 ' + (through ? fmtTime(through) : '从未') + '），这段的用量可能还没传上来'
      : 'has not synced past this stretch yet (synced up to ' + (through ? fmtTime(through) : 'never') + ')';
  }
  if (!during.length && kind === 'clean') {
    text += zh ? '（当时的账号状态没有记录）' : ' (account state at the time not recorded)';
  }
  return { tag, platform: device.platform || '', kind, text };
}

function fmtTime(ms) {
  // Beijing time, the family's time zone; the page shows these strings as they are.
  const d = new Date(Number(ms) + 8 * HOUR);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}

/**
 * The owner's report. `lang` only picks the wording of the device notes.
 * Returns { generatedAt, minUnclaimedPct, pools: [{ key, label, readings, from, rate, cycle, stretches }] } where
 * `stretches` lists, newest first, the stretches with an unclaimed part of at least MIN_UNCLAIMED_PCT.
 */
export async function computeUnclaimedDrops(db, { settings = {}, now = Date.now(), lang = 'zh', days = 14 } = {}) {
  const zh = lang !== 'en';
  const since = now - days * DAY;
  // The owner last, as everywhere on the board.
  // Members who handed their seat on (seat-transfer.mjs) within the window count too, for what they used before
  // leaving: without them their hours would look unclaimed. They are only listed for stretches that began before.
  const members = (await db.all(
    "SELECT id, name, role, active, left_at FROM members WHERE active = 1 OR (left_at IS NOT NULL AND left_at >= ?) ORDER BY (role = 'manager') ASC, created_at ASC",
    [since - DAY],
  ).catch(() => db.all("SELECT id, name, role FROM members WHERE active = 1 ORDER BY (role = 'manager') ASC, created_at ASC"))) || [];
  const nameOf = new Map(members.map((m) => [m.id, m.name]));
  const devices = (await db.all(
    `SELECT d.member_id, d.device_id, d.platform, d.last_seen_at, c.through_at FROM member_devices d
     LEFT JOIN device_sync_coverage c ON c.member_id = d.member_id AND c.device_id = d.device_id`,
  )) || [];
  const accountLog = (await db.all('SELECT member_id, device_id, status, first_at, last_at FROM device_account_log WHERE last_at >= ?', [since - DAY]).catch(() => [])) || [];
  const rawBuckets = (await db.all(
    `SELECT member_id, device_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd
     FROM usage_buckets WHERE bucket_hour_ms >= ?`,
    [since - HOUR],
  )) || [];

  const pools = [];
  for (const pool of AUDIT_POOLS) {
    const readings = ((await db.all(
      'SELECT observed_at, remaining_pct, reset_at, member_id FROM quota_readings WHERE pool = ? AND observed_at >= ? ORDER BY observed_at ASC',
      [pool.reading, since],
    ).catch(() => [])) || []).map((r) => ({
      at: Number(r.observed_at), pct: Number(r.remaining_pct), resetAt: Number(r.reset_at) || null, memberId: r.member_id || null,
    }));
    const buckets = [];
    for (const b of rawBuckets) {
      if (!nameOf.has(b.member_id)) continue;
      if (classifyQuotaPoolForModel(normalizeModelName(b.model)) !== pool.key) continue;
      const parts = computeBucketCostParts(b, settings);
      const usd = parts.inputUsd + parts.outputUsd + parts.cacheReadUsd;
      if (usd > 0) buckets.push({ memberId: b.member_id, deviceId: b.device_id || '', hour: Number(b.bucket_hour_ms), usd });
    }
    const stretches = declineStretches(readings).map((x) => ({ ...x, claimed: claimedIn(buckets, x.start, x.end) }));

    // How much quota a dollar of reported usage takes. Only stretches that had reported usage teach it: a stretch
    // nobody reported anything for would otherwise be "explained" by everyone else's usage.
    const taught = stretches.filter((x) => x.claimed.total > 0);
    // Full-precision stretches are usable from much smaller sessions.
    const samples = taught
      .filter((x) => (isFinePct(x.startPct) || isFinePct(x.endPct) ? x.drop >= 0.05 && x.claimed.total >= 0.5 : x.drop >= 0.3 && x.claimed.total >= 3))
      .map((x) => x.drop / x.claimed.total);
    let rate = null;
    if (samples.length >= 3) {
      rate = { pctPerUsd: median(samples), basis: 'median', samples: samples.length };
    } else if (taught.length) {
      const drop = taught.reduce((sum, x) => sum + x.drop, 0);
      const usd = taught.reduce((sum, x) => sum + x.claimed.total, 0);
      if (drop > 0 && usd > 0) rate = { pctPerUsd: drop / usd, basis: 'average', samples: taught.length };
    }
    const k = rate ? rate.pctPerUsd : null;

    // Judge each interval between two readings, then join neighbouring unexplained ones into one stretch.
    const intervals = declineIntervals(readings).map((x) => {
      const claimed = claimedIn(buckets, x.start, x.end);
      const expected = k ? claimed.total * k : 0;
      return { ...x, unexplained: expected < x.drop * 0.5 };
    });
    const groups = [];
    for (const x of intervals) {
      const last = groups[groups.length - 1];
      if (x.unexplained && last && last.lastIndex === x.index - 1 && sameReset(last.resetAt, x.resetAt)) {
        last.end = x.end;
        last.endPct = x.endPct;
        last.endBy = x.endBy;
        last.lastIndex = x.index;
      } else if (x.unexplained) {
        groups.push({ start: x.start, end: x.end, startPct: x.startPct, endPct: x.endPct, startBy: x.startBy, endBy: x.endBy, resetAt: x.resetAt, lastIndex: x.index });
      }
    }

    const flagged = [];
    for (const g of groups) {
      const fine = isFinePct(g.startPct) || isFinePct(g.endPct);
      const drop = fine ? round4(g.startPct - g.endPct) : round1(g.startPct - g.endPct);
      const claimed = claimedIn(buckets, g.start, g.end);
      const claimedPct = k ? claimed.total * k : 0;
      const unclaimed = fine ? round4(drop - claimedPct) : round1(drop - claimedPct);
      if (unclaimed < (fine ? MIN_UNCLAIMED_PCT_FINE : MIN_UNCLAIMED_PCT) || unclaimed < drop * 0.5) continue;
      const people = members.filter((m) => !m.left_at || Number(m.left_at) > g.start).map((m) => {
        const mine = devices.filter((d) => d.member_id === m.id);
        const notes = mine.map((d) => deviceNote({
          device: d,
          usd: claimed.byDevice.get(m.id + '\u0000' + d.device_id) || 0,
          pctPerUsd: k,
          accountRows: accountLog.filter((r) => r.member_id === m.id && r.device_id === d.device_id),
          start: g.start,
          end: g.end,
          now,
          zh,
        }));
        const usd = claimed.byMember.get(m.id) || 0;
        return { memberId: m.id, name: m.name, role: m.role, ...(m.left_at ? { leftAt: Number(m.left_at) } : {}), usd: round2(usd), pct: k ? round2(usd * k) : null, devices: notes };
      });
      const open = people.some((p) => p.devices.some((d) => d.kind === 'pending'));
      flagged.push({
        start: g.start,
        end: g.end,
        startText: fmtTime(g.start),
        endText: fmtTime(g.end),
        startPct: g.startPct,
        endPct: g.endPct,
        dropPct: drop,
        claimedUsd: round2(claimed.total),
        claimedPct: round2(claimedPct),
        unclaimedPct: unclaimed,
        readBy: [nameOf.get(g.startBy) || '', nameOf.get(g.endBy) || ''],
        // `waiting`: a device may still upload usage for this stretch; `unclaimed`: everyone has had the chance.
        status: open ? 'waiting' : 'unclaimed',
        people,
      });
    }

    const cycleResetAt = readings.length ? readings[readings.length - 1].resetAt : null;
    const inCycle = stretches.filter((s) => sameReset(s.resetAt, cycleResetAt));
    const cycleDrop = round4(inCycle.reduce((sum, x) => sum + x.drop, 0));
    // Comparing the whole cycle needs a rate measured on its own (median of reported stretches), not one derived
    // from the same totals.
    const cycleClaimed = rate && rate.basis === 'median' ? round1(inCycle.reduce((sum, x) => sum + x.claimed.total, 0) * k) : null;
    pools.push({
      key: pool.key,
      label: pool.label,
      readings: readings.length,
      from: readings.length ? readings[0].at : null,
      rate: rate ? { pctPerUsd: Math.round(rate.pctPerUsd * 10_000) / 10_000, basis: rate.basis, samples: rate.samples } : null,
      cycle: { resetAt: cycleResetAt, dropPct: cycleDrop, claimedPct: cycleClaimed },
      stretches: flagged.reverse(),
    });
  }
  return { generatedAt: now, minUnclaimedPct: MIN_UNCLAIMED_PCT, minUnclaimedPctFine: MIN_UNCLAIMED_PCT_FINE, pools, members: summarizeByMember(members, pools) };
}
