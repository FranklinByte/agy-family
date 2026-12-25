// Unclaimed quota drops (family branch), for the owner: stretches of time in which Google's weekly quota for the
// family account went down noticeably while nobody reported any usage at all (see CLAIM_LOOKBACK_MS for the rule).
// With every member's devices running the client, that is someone using the family account without it.
//
// The board does not hand that consumption to anyone (the 25% shares are still worked out as before); it lists each
// such stretch with the evidence the members can discuss: the quota readings and who read them, the window in which
// nothing was reported, and what every device was doing (synced past it with nothing to report, signed in to
// another account, or not synced since). Each one is also written down for good (quota_evidence). Nothing here is
// shown on the public board.
//
// Inputs, all recorded by the board itself:
//   quota_readings      every accepted reading of the weekly pools, one series that only records new lows within a
//                       reset window (devices send stale cached values, and Google's weekly figure sometimes creeps
//                       back up): so a drop in it is always quota really spent (kept 400 days)
//   quota_reading_log   the archive: every reading every device sent, all four pools, full precision (400 days)
//   device_account_log  per device, which account state its syncs reported and from when to when (kept 400 days)
//   usage_buckets       hourly usage per device and model (already there)

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { classifyQuotaPoolForModel } from './quota-reconcile.mjs';
import { sendDedupedAlert } from '../webhooks.mjs';
import { SERVER_READER_DEVICE, refillOfCycle, refillsIn } from './quota-refills.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const RESET_TOLERANCE = 10 * MIN;

// Kept long enough to settle a dispute about any past week.
export const QUOTA_READING_RETENTION_MS = 400 * DAY;
export const ACCOUNT_LOG_RETENTION_MS = 400 * DAY;
// Usage of a member who was removed from the board: kept this long, so the running week still adds up.
export const REMOVED_USAGE_KEEP_MS = 15 * DAY;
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
    await db.run('DELETE FROM usage_buckets WHERE bucket_hour_ms < ? AND member_id NOT IN (SELECT id FROM members)', [now - REMOVED_USAGE_KEEP_MS]);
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
 * Stores the weekly pool readings of an accepted master quota. Within one reset window only new lows are kept: a
 * higher value is a stale or rounded reading from a slower device, or Google's figure creeping back up (seen on
 * 12-18: 17.83% → 18.20% with nobody using it), and is skipped either way. Unless Google filled the pool up early
 * (quota-refills.mjs): then the lows start anew, from the server's archive for the readings that came in before the
 * refill was certain.
 */
export async function recordQuotaReadings(db, quota, { memberId = null, now = Date.now() } = {}) {
  if (!quota?.configured || quota.source === 'manual') return;
  for (const pool of AUDIT_POOLS) {
    const fam = quota[pool.key];
    const pct = Number(fam?.weeklyPct);
    // A reading may lack a pool: that is no reading of it, not 0%.
    if (!fam || fam.weeklyPct === null || fam.weeklyPct === undefined || !Number.isFinite(pct)) continue;
    const resetAt = Number(fam.weeklyResetAt) || null;
    const at = Number(quota.windowObservedAt?.[pool.reading] || quota.observedAt) || 0;
    if (!at || at > now + 5 * MIN) continue;
    const newest = () => db.get(
      'SELECT observed_at, remaining_pct, reset_at FROM quota_readings WHERE pool = ? ORDER BY observed_at DESC LIMIT 1',
      [pool.reading],
    );
    let last = await newest();
    if (last && at <= Number(last.observed_at)) continue;
    const refill = refillOfCycle(fam.weeklyRefill, resetAt);
    if (refill && last && Number(last.observed_at) < refill.seenAt) {
      const since = (await db.all(
        'SELECT observed_at, remaining_pct, reset_at FROM quota_reading_log WHERE pool = ? AND device_id = ? AND observed_at >= ? AND observed_at < ? ORDER BY observed_at ASC',
        [pool.reading, SERVER_READER_DEVICE, refill.seenAt, at],
      ).catch(() => [])) || [];
      let low = Infinity;
      for (const r of since) {
        if (!(Number(r.remaining_pct) <= low)) continue;
        low = Number(r.remaining_pct);
        await db.run('INSERT OR IGNORE INTO quota_readings (pool, observed_at, remaining_pct, reset_at, member_id) VALUES (?, ?, ?, ?, ?)',
          [pool.reading, Number(r.observed_at), low, Number(r.reset_at) || null, memberId]);
      }
      last = since.length ? await newest() : null;
    }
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

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const round4 = (n) => Math.round((Number(n) || 0) * 10_000) / 10_000;

// The rule (no conversion between dollars and quota anywhere): a drop is unclaimed only when nobody reported any
// usage of that pool from CLAIM_LOOKBACK_MS before the drop began until CLOCK_SLACK_MS after the reading that showed
// it. The devices' clocks differ by minutes, Google's figure may trail the usage a little, and usage is stored per
// hour, so every hour that touches that window counts (in effect 30 to 90 minutes before the drop). Usage after the window cannot be in
// the reading. A stretch in which somebody was using the pool is never judged, however big the drop: how much quota
// a dollar takes varies several-fold from one stretch to the next, too much to accuse anyone with. It was 2 h until
// 2026-12-22 (owner: "两个小时这么久？"). Checked then on both boards, 374 drops, Gemini and Claude: not one would have been
// called unclaimed by mistake with 30 minutes, nor with none at all.
export const CLAIM_LOOKBACK_MS = 30 * MIN;
export const CLOCK_SLACK_MS = 15 * MIN;

/** Whether anything of one pool was reported for an hour touching [from, to), by member and by device. */
function claimedIn(buckets, from, to) {
  const byMember = new Map();
  const byDevice = new Map();
  let total = 0;
  for (const b of buckets) {
    if (b.hour + HOUR <= from || b.hour >= to) continue;
    total += b.weight;
    byMember.set(b.memberId, (byMember.get(b.memberId) || 0) + b.weight);
    const dk = b.memberId + '\u0000' + b.deviceId;
    byDevice.set(dk, (byDevice.get(dk) || 0) + b.weight);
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
 * Across every unclaimed stretch (all pools), where each member's devices were: on another account, out of touch,
 * or synced past it with no family usage (which clears them for that stretch). A member who keeps being "on another
 * account" or "out of touch" exactly when quota disappears is the pattern worth a conversation; the per-stretch
 * details stay the evidence.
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
        // No device at all counts as out of touch: the board knows nothing about what they did.
        if (kinds.has('silent') || kinds.has('unsynced') || !person.devices.length) {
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

function deviceNote({ device, accountRows, from, to, now, zh }) {
  const tag = '#' + String(device.device_id || '').slice(-4);
  const through = Number(device.through_at) || 0;
  const seen = Number(device.last_seen_at) || 0;
  const during = accountRows.filter((r) => r.last_at >= from - 15 * MIN && r.first_at <= to);
  const mismatch = during.some((r) => r.status === 'mismatch');
  const verified = during.some((r) => r.status === 'verified');
  let kind;
  let text;
  if (mismatch && !verified) {
    kind = 'other-account';
    text = zh ? '这段时间登录的是非家庭组账号（它的用量不算家庭额度）' : 'signed in to a non-family account at the time';
  } else if (through >= to) {
    kind = 'clean';
    text = zh ? '已同步过这段时间，期间没有用家庭组账号' : 'synced past this stretch with no family-account usage in it';
  } else if (seen && seen < from) {
    kind = 'silent';
    text = zh
      ? '这段时间没有联络看板（最后一次 ' + fmtTime(seen) + '）'
      : 'not in touch with the board at the time (last seen ' + fmtTime(seen) + ')';
  } else {
    kind = now - to < SYNC_GRACE_MS ? 'pending' : 'unsynced';
    text = zh
      ? '还没同步过这段时间（最后同步到 ' + (through ? fmtTime(through) : '从未') + '），这段的用量可能还没传上来'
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

// A long stretch keeps its first and last readings and an even spread in between.
const STRETCH_READINGS_SHOWN = 12;
function spread(list, n) {
  if (list.length <= n) return list;
  const out = [];
  for (let i = 0; i < n; i++) out.push(list[Math.round((i * (list.length - 1)) / (n - 1))]);
  return out;
}

/** Members, their devices and the devices' account states since `since`, for whereaboutsDuring. */
export async function loadWhereabouts(db, { since }) {
  // The owner last, as everywhere on the board. Members who handed their seat on (seat-transfer.mjs) within the
  // window are listed for the stretches that began before they left.
  const members = (await db.all(
    "SELECT id, name, role, active, left_at, created_at FROM members WHERE active = 1 OR (left_at IS NOT NULL AND left_at >= ?) ORDER BY (role = 'manager') ASC, created_at ASC",
    [since],
  ).catch(() => db.all("SELECT id, name, role, created_at FROM members WHERE active = 1 ORDER BY (role = 'manager') ASC, created_at ASC"))) || [];
  const devices = (await db.all(
    `SELECT d.member_id, d.device_id, d.platform, d.last_seen_at, c.through_at FROM member_devices d
     LEFT JOIN device_sync_coverage c ON c.member_id = d.member_id AND c.device_id = d.device_id`,
  )) || [];
  const accountLog = (await db.all('SELECT member_id, device_id, status, first_at, last_at FROM device_account_log WHERE last_at >= ?', [since]).catch(() => [])) || [];
  return { members, devices, accountLog };
}

/** What every member's devices were doing in [from, to). Members who joined after `end` or left before `start` are left out. */
export function whereaboutsDuring({ members, devices, accountLog }, { from, to, start, end, now = Date.now(), zh = true }) {
  return members
    .filter((m) => (!m.left_at || Number(m.left_at) > start) && (!m.created_at || Number(m.created_at) <= end))
    .map((m) => ({
      memberId: m.id,
      name: m.name,
      role: m.role,
      ...(m.left_at ? { leftAt: Number(m.left_at) } : {}),
      devices: devices.filter((d) => d.member_id === m.id).map((d) => deviceNote({
        device: d,
        accountRows: accountLog.filter((r) => r.member_id === m.id && r.device_id === d.device_id),
        from,
        to,
        now,
        zh,
      })),
    }));
}

/**
 * The owner's report over the last `days`. `lang` only picks the wording of the device notes.
 * Returns { generatedAt, since, rule, pools: [{ key, label, readings, from, stretches }], members } where `stretches`
 * lists, newest first, the unclaimed stretches of at least MIN_UNCLAIMED_PCT (MIN_UNCLAIMED_PCT_FINE for
 * full-precision readings): `waiting` while a device may still upload usage for it, `unclaimed` once every device
 * has had the chance.
 */
export async function computeUnclaimedDrops(db, { settings = {}, now = Date.now(), lang = 'zh', days = 14 } = {}) {
  void settings;
  const zh = lang !== 'en';
  const since = now - days * DAY;
  const ctx = await loadWhereabouts(db, { since: since - DAY });
  const { members } = ctx;
  const nameOf = new Map(((await db.all('SELECT id, name FROM members').catch(() => [])) || []).map((m) => [m.id, m.name]));
  // Everyone's usage counts as a claim, whoever reported it (a removed member's too): this errs towards "claimed".
  const rawBuckets = (await db.all(
    `SELECT member_id, device_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps
     FROM usage_buckets WHERE bucket_hour_ms >= ?`,
    [since - DAY],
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
      // A model the board cannot place counts for every pool.
      const fam = classifyQuotaPoolForModel(normalizeModelName(b.model));
      if (fam && fam !== pool.key) continue;
      const weight = (Number(b.steps) || 0) + (Number(b.input_tokens) || 0) + (Number(b.output_tokens) || 0) +
        (Number(b.cache_read_tokens) || 0) + (Number(b.thinking_tokens) || 0);
      if (weight > 0) buckets.push({ memberId: b.member_id, deviceId: b.device_id || '', hour: Number(b.bucket_hour_ms), weight });
    }

    // Judge each interval between two readings, then join neighbouring unclaimed ones into one stretch.
    const groups = [];
    for (const x of declineIntervals(readings)) {
      if (claimedIn(buckets, x.start - CLAIM_LOOKBACK_MS, x.end + CLOCK_SLACK_MS).total > 0) continue;
      const last = groups[groups.length - 1];
      if (last && last.lastIndex === x.index - 1 && sameReset(last.resetAt, x.resetAt)) {
        last.end = x.end;
        last.endPct = x.endPct;
        last.endBy = x.endBy;
        last.lastIndex = x.index;
      } else {
        groups.push({ start: x.start, end: x.end, startPct: x.startPct, endPct: x.endPct, startBy: x.startBy, endBy: x.endBy, resetAt: x.resetAt, firstIndex: x.index - 1, lastIndex: x.index });
      }
    }

    // The window slides: a stretch that began before it is seen only in part, under another start, and was already
    // written down when it was whole. Judging the rest again would turn one incident into many records.
    const cutOff = Boolean(readings.length && await db.get('SELECT 1 AS x FROM quota_readings WHERE pool = ? AND observed_at < ? LIMIT 1', [pool.reading, since]).catch(() => null));
    // Google's figure dips while requests run and comes back (quota-timeline.mjs). What the server's own readings show
    // as back within three hours was never used by anyone.
    const serverLog = ((await db.all(
      'SELECT observed_at, remaining_pct, reset_at FROM quota_reading_log WHERE pool = ? AND device_id = ? AND observed_at >= ? ORDER BY observed_at ASC',
      [pool.reading, SERVER_READER_DEVICE, since],
    ).catch(() => [])) || []);
    const refills = refillsIn(serverLog.map((r) => ({ at: Number(r.observed_at), pct: Number(r.remaining_pct), resetAt: Number(r.reset_at) || null })));
    const flagged = [];
    for (const g of groups) {
      if (cutOff && g.firstIndex === 0) continue;
      // A refill gives back what was used too: only readings up to it tell a dip.
      const until = Math.min(g.end + 3 * HOUR, ...refills.filter((x) => x.at >= g.end).map((x) => x.at));
      const back = serverLog.reduce((m, r) => (Number(r.observed_at) >= g.end && Number(r.observed_at) <= until && sameReset(Number(r.reset_at) || null, g.resetAt)
        ? Math.max(m, Number(r.remaining_pct)) : m), g.endPct);
      if (back > g.endPct) g.endPct = Math.min(g.startPct, back);
      const fine = isFinePct(g.startPct) || isFinePct(g.endPct);
      const drop = fine ? round4(g.startPct - g.endPct) : round1(g.startPct - g.endPct);
      if (drop < (fine ? MIN_UNCLAIMED_PCT_FINE : MIN_UNCLAIMED_PCT)) continue;
      const from = g.start - CLAIM_LOOKBACK_MS;
      const to = g.end + CLOCK_SLACK_MS;
      const people = whereaboutsDuring(ctx, { from, to, start: g.start, end: g.end, now, zh });
      const open = people.some((p) => p.devices.some((d) => d.kind === 'pending'));
      // Devices that could still have been the ones using it: the evidence says so plainly.
      const unaccounted = [];
      for (const p of people) {
        for (const d of p.devices) if (d.kind === 'silent' || d.kind === 'unsynced') unaccounted.push({ name: p.name, tag: d.tag, kind: d.kind });
        if (!p.devices.length) unaccounted.push({ name: p.name, tag: '', kind: 'no-device' });
      }
      flagged.push({
        id: pool.reading + ':' + g.start,
        pool: pool.key,
        label: pool.label,
        start: g.start,
        end: g.end,
        startText: fmtTime(g.start),
        endText: fmtTime(g.end),
        startPct: g.startPct,
        endPct: g.endPct,
        dropPct: drop,
        // All of it: nothing was reported around it.
        unclaimedPct: drop,
        windowStart: from,
        windowEnd: to,
        windowText: fmtTime(from) + ' – ' + fmtTime(to),
        readBy: [nameOf.get(g.startBy) || '', nameOf.get(g.endBy) || ''],
        readings: spread(readings.slice(g.firstIndex, g.lastIndex + 1), STRETCH_READINGS_SHOWN)
          .map((r) => ({ at: r.at, text: fmtTime(r.at), pct: r.pct, by: nameOf.get(r.memberId) || '' })),
        status: open ? 'waiting' : 'unclaimed',
        unaccounted,
        people,
      });
    }

    pools.push({
      key: pool.key,
      label: pool.label,
      readings: readings.length,
      from: readings.length ? readings[0].at : null,
      stretches: flagged.reverse(),
    });
  }
  return {
    generatedAt: now,
    since,
    rule: { lookbackMin: CLAIM_LOOKBACK_MS / MIN, slackMin: CLOCK_SLACK_MS / MIN, graceHours: SYNC_GRACE_MS / HOUR, days },
    minUnclaimedPct: MIN_UNCLAIMED_PCT,
    minUnclaimedPctFine: MIN_UNCLAIMED_PCT_FINE,
    pools,
    members: summarizeByMember(members, pools),
  };
}

// --- Permanent evidence -------------------------------------------------------------------------------------------
// Every stretch that ends up unclaimed is written down once with everything shown for it, and kept for good (no
// retention): a family member asked to leave over it can be shown exactly what the board saw. While a stretch is
// still inside the report window it is kept up to date (it may grow with the next reading); if late usage makes it
// claimed after all, the record stays but is marked cleared, with the reason.

export const CREATE_QUOTA_EVIDENCE_SQL = `CREATE TABLE IF NOT EXISTS quota_evidence (
  id TEXT PRIMARY KEY,
  pool TEXT NOT NULL,
  start_at INTEGER NOT NULL,
  end_at INTEGER NOT NULL,
  drop_pct REAL NOT NULL,
  evidence_json TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  acked_at INTEGER,
  cleared_at INTEGER,
  cleared_reason TEXT
)`;

// Refreshing the report on every sync would be wasteful: members sync every minute.
export const EVIDENCE_REFRESH_EVERY_MS = 10 * MIN;
const lastRefreshByDb = new WeakMap();

function evidenceRow(r) {
  let evidence = {};
  try {
    evidence = JSON.parse(r.evidence_json || '{}');
  } catch {
    // A damaged record still shows its numbers.
  }
  return {
    id: r.id,
    pool: r.pool,
    start: Number(r.start_at),
    end: Number(r.end_at),
    dropPct: Number(r.drop_pct),
    recordedAt: Number(r.recorded_at),
    recordedText: fmtTime(r.recorded_at),
    updatedAt: Number(r.updated_at),
    ackedAt: Number(r.acked_at) || null,
    clearedAt: Number(r.cleared_at) || null,
    clearedReason: r.cleared_reason || '',
    evidence,
  };
}

/** Every record, newest first. */
export async function listQuotaEvidence(db) {
  const rows = (await db.all('SELECT * FROM quota_evidence ORDER BY start_at DESC').catch(() => [])) || [];
  return rows.map(evidenceRow);
}

/** For the owner's board: how many records nobody has looked at yet, and the newest of them. */
export async function quotaEvidenceSummary(db) {
  const open = (await db.all('SELECT * FROM quota_evidence WHERE cleared_at IS NULL AND acked_at IS NULL ORDER BY start_at DESC').catch(() => [])) || [];
  if (!open.length) return { open: 0, latest: null };
  const latest = evidenceRow(open[0]);
  return {
    open: open.length,
    latest: { id: latest.id, label: latest.evidence.label || '', startText: latest.evidence.startText || '', endText: latest.evidence.endText || '', dropPct: latest.dropPct },
  };
}

/** Marks every open record as seen (the banner on the owner's board goes away; the records stay). */
export async function ackQuotaEvidence(db, { now = Date.now() } = {}) {
  await db.run('UPDATE quota_evidence SET acked_at = ? WHERE acked_at IS NULL', [now]);
}

async function storeQuotaEvidence(db, report, { settings = {}, now, fetchFn }) {
  const live = new Set();
  const flagged = [];
  for (const pool of report.pools) {
    for (const s of pool.stretches) {
      live.add(s.id);
      if (s.status === 'unclaimed') flagged.push(s);
    }
  }
  const existing = new Map(((await db.all('SELECT id, end_at, drop_pct, cleared_at FROM quota_evidence WHERE start_at >= ?', [report.since])) || [])
    .map((r) => [r.id, r]));
  for (const s of flagged) {
    const json = JSON.stringify({ ...s, recordedRule: report.rule });
    const row = existing.get(s.id);
    if (!row) {
      await db.run(
        'INSERT OR IGNORE INTO quota_evidence (id, pool, start_at, end_at, drop_pct, evidence_json, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [s.id, s.pool, s.start, s.end, s.dropPct, json, now, now],
      );
      const title = '[' + (settings.boardTitle || 'agy-family') + '] 发现没人认领的额度下降';
      const message = s.label + ' 周额度 ' + s.startText + ' – ' + s.endText + ' 从 ' + s.startPct + '% 掉到 ' + s.endPct + '%（-' + s.dropPct +
        '%），' + s.windowText + ' 所有车友都没有上报用量。已自动存证，在看板的家庭组管理里查看。';
      try {
        await sendDedupedAlert({ db, alertKey: 'quota-evidence:' + s.id, kind: 'quota.unclaimed', title, message, settings, payload: { id: s.id, pool: s.pool, dropPct: s.dropPct }, now, fetchFn });
      } catch {
        // The record is what matters; a failed push is not retried.
      }
    } else if (row.cleared_at || Number(row.end_at) !== s.end || Number(row.drop_pct) !== s.dropPct) {
      await db.run(
        'UPDATE quota_evidence SET end_at = ?, drop_pct = ?, evidence_json = ?, updated_at = ?, cleared_at = NULL, cleared_reason = NULL WHERE id = ?',
        [s.end, s.dropPct, json, now, s.id],
      );
    }
  }
  for (const [id, row] of existing) {
    if (row.cleared_at || live.has(id)) continue;
    await db.run('UPDATE quota_evidence SET cleared_at = ?, cleared_reason = ? WHERE id = ?', [now, 'claimed-later', id]);
  }
}

/**
 * Works out the report, writes down any new unclaimed stretch (and tells the owner through the board's webhook, if
 * one is set), and returns the report with every record attached as `evidence` and the per-member summary taken
 * from the records that stand.
 */
export async function refreshQuotaEvidence(db, { settings = {}, now = Date.now(), lang = 'zh', fetchFn = globalThis.fetch } = {}) {
  const report = await computeUnclaimedDrops(db, { settings, now, lang });
  await storeQuotaEvidence(db, report, { settings, now, fetchFn });
  lastRefreshByDb.set(db, now);
  const evidence = await listQuotaEvidence(db);
  const standing = evidence.filter((e) => !e.clearedAt);
  const people = new Map();
  for (const e of standing) for (const p of e.evidence.people || []) if (!people.has(p.memberId)) people.set(p.memberId, { id: p.memberId, name: p.name, role: p.role });
  const owners = [...people.values()].sort((a, b) => (a.role === 'manager') - (b.role === 'manager'));
  return {
    ...report,
    evidence,
    members: summarizeByMember(owners, [{ stretches: standing.map((e) => ({ ...e.evidence, status: 'unclaimed', unclaimedPct: e.dropPct })) }]),
  };
}

/**
 * After a sync, and after every reading the server takes (at night nobody syncs): refreshes the records at most every
 * `everyMs`. Never throws.
 */
export async function maybeRefreshQuotaEvidence(db, { settings = {}, now = Date.now(), fetchFn = globalThis.fetch, everyMs = EVIDENCE_REFRESH_EVERY_MS } = {}) {
  const last = lastRefreshByDb.get(db) || 0;
  if (now - last < everyMs && now >= last) return false;
  lastRefreshByDb.set(db, now);
  try {
    await refreshQuotaEvidence(db, { settings, now, fetchFn });
    return true;
  } catch (err) {
    // Records that silently stop being kept would be worse than a line in the server's log.
    console.error('[agy-family] quota evidence refresh failed:', err?.message || err);
    return false;
  }
}
