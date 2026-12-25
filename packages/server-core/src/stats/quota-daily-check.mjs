// Daily reconciliation of the Gemini weekly pool (family branch, 2026-12-22), for the owner.
//
// The unclaimed-drop audit (quota-audit.mjs) only speaks when nobody was using the pool, which on a busy board is almost
// never (Gemini, week of 12-19: 22% of the time on one board, 2% on the other). Someone using the family quota without the
// client then hides behind whoever is working at that moment. Over a whole day it shows: what the pool lost against what
// everybody's reported usage should have cost it.
//
// "Should have cost" needs a rate. With Carbon counted 3x (quota-weights.mjs) both family groups lost nearly the same per
// reference dollar, week after week: 0.042 to 0.046 points (12-14 to 12-22). The first three days with the server's own
// readings came out within one point of it (15.4 lost, 15.2 expected; 6.6, 6.9; 5.3, 6.2), rougher readings within about 3.
// So a day is flagged from 4 points and 30% on. A flag is a suspicion, never proof: nobody's share changes, the record says
// who cannot be ruled out, and the page says that a flag on every day means Google changed the quota instead.
//
// Claude is not checked this way: two boards cost 2.2 and 4.0 points per dollar, too far apart to expect anything.

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { computeBucketCostParts } from './pricing-format.mjs';
import { loadWhereabouts, whereaboutsDuring } from './quota-audit.mjs';
import { classifyQuotaPoolForModel } from './quota-reconcile.mjs';
import { SERVER_READER_DEVICE, refillsIn } from './quota-refills.mjs';
import { quotaWeightOf } from './quota-weights.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const POOL = 'gemini-weekly';

export const REFERENCE_RATE = 0.044;
export const SUSPECT_MIN_PCT = 4;
export const SUSPECT_MIN_PART = 0.3;
// A little every day stays below that. Over the last seven judged days single errors even out, so less is telling.
export const WEEK_MIN_PCT = 5;
export const WEEK_MIN_PART = 0.2;
// Readings come every ten minutes. A day with a longer hole than this is not judged.
const MAX_GAP_MS = 90 * MIN;
// Devices get a day to send what they still have before anything is called suspicious.
const GRACE_MS = DAY;
// Recent days are worked out again: late usage arrives, and Google gives dips back.
const REDO_DAYS = 4;
export const DAILY_CHECK_KEEP_MS = 400 * DAY;
const EVERY_MS = HOUR;

export const CREATE_DAILY_CHECKS_SQL = `CREATE TABLE IF NOT EXISTS quota_daily_checks (
  day TEXT PRIMARY KEY,
  start_at INTEGER NOT NULL,
  drop_pct REAL,
  expected_pct REAL,
  status TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  computed_at INTEGER NOT NULL,
  acked_at INTEGER
)`;

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

/**
 * What the pool lost for good in [from, to), over every weekly cycle in it, or null when the readings have a hole there.
 * At each moment the pool held the highest figure seen from then on (dips that come back were never used). A refill by
 * Google in the middle of a week (quota-refills.mjs) ends one cycle and begins the next: it gives back nothing that was used.
 * @param readings [{ at, pct, resetAt }] of the server, oldest first
 */
export function settledLoss(readings, from, to) {
  const cycles = [];
  const refills = new Map(refillsIn(readings).map((x) => [x.seenAt, x]));
  for (const r of readings) {
    const last = cycles.at(-1);
    const refill = refills.get(r.at);
    if (refill && last) {
      last.end = refill.at;
      cycles.push({ resetAt: r.resetAt, start: refill.at, end: r.resetAt, list: [{ at: r.at, pct: r.pct }] });
    } else if (last && Math.abs(last.resetAt - r.resetAt) <= HOUR) last.list.push({ at: r.at, pct: r.pct });
    else cycles.push({ resetAt: r.resetAt, start: r.resetAt - WEEK, end: r.resetAt, list: [{ at: r.at, pct: r.pct }] });
  }
  let loss = 0;
  let covered = 0;
  for (const c of cycles) {
    const lo = Math.max(from, c.start);
    const hi = Math.min(to, c.end);
    if (!(hi > lo)) continue;
    const points = [];
    // A cycle that began inside the window was full when it began.
    if (c.start >= from) points.push({ at: c.start, pct: 100 });
    points.push(...c.list.map((x) => ({ ...x })));
    for (let i = points.length - 2; i >= 0; i--) points[i].pct = Math.max(points[i].pct, points[i + 1].pct);
    // Readings around the edges, and no long hole between.
    const inside = points.filter((p) => p.at >= lo - MAX_GAP_MS && p.at <= hi + MAX_GAP_MS);
    if (!inside.length || inside[0].at > lo + MAX_GAP_MS || inside.at(-1).at < hi - MAX_GAP_MS) return null;
    for (let i = 1; i < inside.length; i++) if (inside[i].at - inside[i - 1].at > MAX_GAP_MS) return null;
    const at = (t) => {
      let before = null;
      for (const p of points) {
        if (p.at >= t) return before ? before.pct + ((p.pct - before.pct) * (t - before.at)) / Math.max(1, p.at - before.at) : p.pct;
        before = p;
      }
      return before.pct;
    };
    loss += Math.max(0, at(lo) - at(hi));
    covered += hi - lo;
  }
  return covered >= to - from - MAX_GAP_MS ? loss : null;
}

/** The verdict on one day. `wait`: a device that was in use that day has not synced past it yet. */
export function judgeDay({ drop, expected, waiting }) {
  if (drop === null) return 'gaps';
  const extra = drop - expected;
  if (extra < Math.max(SUSPECT_MIN_PCT, expected * SUSPECT_MIN_PART)) return 'ok';
  return waiting ? 'wait' : 'suspect';
}

async function computeDay(db, { day, from, to, readings, rows, settings, names, ctx, now }) {
  const rate = Number(settings.quotaReferenceRate) > 0 ? Number(settings.quotaReferenceRate) : REFERENCE_RATE;
  const drop = settledLoss(readings, from, to);
  const used = new Map();
  for (const b of rows) {
    const h = Number(b.bucket_hour_ms);
    if (h < from || h >= to) continue;
    const model = normalizeModelName(b.model);
    // A model the board cannot place may have been Gemini: counted, so it cannot make a day suspicious.
    const family = classifyQuotaPoolForModel(model);
    if (family && family !== 'gemini') continue;
    const c = computeBucketCostParts(b, settings);
    const usd = (c.inputUsd + c.outputUsd + c.cacheReadUsd) * quotaWeightOf(model, settings);
    if (usd > 0) used.set(b.member_id, (used.get(b.member_id) || 0) + usd);
  }
  const usd = [...used.values()].reduce((s, x) => s + x, 0);
  const expected = usd * rate;
  const people = whereaboutsDuring(ctx, { from, to, start: from, end: to, now });
  const waiting = now - to < GRACE_MS && people.some((p) => p.devices.some((d) => d.kind === 'pending'));
  const status = judgeDay({ drop, expected, waiting });
  const detail = {
    rate,
    usd: Math.round(usd * 100) / 100,
    used: [...used].map(([id, x]) => ({ name: names.get(id) || '?', pct: round1(x * rate) })).sort((a, b) => b.pct - a.pct),
    // Only a suspicious day names people: those whose devices cannot be ruled out.
    ...(status === 'suspect' || status === 'wait' ? { people, unaccounted: unaccountedOf(people) } : {}),
  };
  return { day, from, drop: drop === null ? null : round1(drop), expected: round1(expected), status, detail };
}

function unaccountedOf(people) {
  const out = [];
  for (const p of people) {
    if (!p.devices.length) out.push({ name: p.name, tag: '', kind: 'no-device' });
    for (const d of p.devices) if (d.kind === 'silent' || d.kind === 'unsynced' || d.kind === 'other-account') out.push({ name: p.name, tag: d.tag, kind: d.kind });
  }
  return out;
}

const lastRunByDb = new WeakMap();

/** Works out the days that are over and stores them. At most once an hour unless `force`. Never throws. */
export async function maybeRunDailyChecks(db, { settings = {}, now = Date.now(), force = false } = {}) {
  const last = lastRunByDb.get(db) || 0;
  if (!force && now - last < EVERY_MS && now >= last) return false;
  lastRunByDb.set(db, now);
  try {
    const offset = (Number.isFinite(Number(settings.timezoneOffsetMin)) ? Number(settings.timezoneOffsetMin) : 480) * MIN;
    const today = Math.floor((now + offset) / DAY) * DAY - offset;
    const first = Number((await db.get('SELECT MIN(observed_at) AS at FROM quota_reading_log WHERE pool = ? AND device_id = ?', [POOL, SERVER_READER_DEVICE]))?.at) || 0;
    if (!first) return false;
    const have = new Set(((await db.all('SELECT day FROM quota_daily_checks')) || []).map((r) => r.day));
    const days = [];
    for (let from = today - DAY; from >= Math.max(first - DAY, today - 14 * DAY); from -= DAY) {
      const day = new Date(from + offset).toISOString().slice(0, 10);
      if (today - from > REDO_DAYS * DAY && have.has(day)) continue;
      days.push({ day, from, to: from + DAY });
    }
    if (!days.length) return true;
    const since = days.at(-1).from;
    const readings = ((await db.all(
      'SELECT observed_at, remaining_pct, reset_at FROM quota_reading_log WHERE pool = ? AND device_id = ? AND observed_at >= ? AND reset_at IS NOT NULL ORDER BY observed_at ASC',
      [POOL, SERVER_READER_DEVICE, since - WEEK],
    )) || []).map((r) => ({ at: Number(r.observed_at), pct: Number(r.remaining_pct), resetAt: Number(r.reset_at) }));
    const rows = (await db.all(
      'SELECT member_id, device_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens FROM usage_buckets WHERE bucket_hour_ms >= ?',
      [since],
    )) || [];
    const names = new Map(((await db.all('SELECT id, name FROM members')) || []).map((m) => [m.id, m.name]));
    for (const r of (await db.all('SELECT member_id, name FROM removed_member_records').catch(() => [])) || []) if (!names.has(r.member_id)) names.set(r.member_id, r.name);
    const ctx = await loadWhereabouts(db, { since: since - DAY });
    for (const d of days) {
      const x = await computeDay(db, { ...d, readings, rows, settings, names, ctx, now });
      await db.run(
        `INSERT INTO quota_daily_checks (day, start_at, drop_pct, expected_pct, status, detail_json, computed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (day) DO UPDATE SET start_at = excluded.start_at, drop_pct = excluded.drop_pct, expected_pct = excluded.expected_pct,
           status = excluded.status, detail_json = excluded.detail_json, computed_at = excluded.computed_at`,
        [x.day, x.from, x.drop, x.expected, x.status, JSON.stringify(x.detail), now],
      );
    }
    await db.run('DELETE FROM quota_daily_checks WHERE start_at < ?', [now - DAILY_CHECK_KEEP_MS]);
    return true;
  } catch (err) {
    console.error('[agy-family] daily quota check failed:', err?.message || err);
    return false;
  }
}

/** Newest first. `everyDay`: most judged days were over, so the quota itself has probably changed. */
export async function listDailyChecks(db, { days = 30 } = {}) {
  const rows = ((await db.all('SELECT * FROM quota_daily_checks ORDER BY start_at DESC LIMIT ?', [days]).catch(() => [])) || []).map((r) => {
    let detail = {};
    try { detail = JSON.parse(r.detail_json || '{}'); } catch { /* the figures still show */ }
    return {
      day: r.day, start: Number(r.start_at), drop: r.drop_pct === null ? null : Number(r.drop_pct), expected: Number(r.expected_pct) || 0,
      status: r.status, ackedAt: Number(r.acked_at) || null, ...detail,
    };
  });
  // Days from before the server read the quota itself say nothing.
  while (rows.length && rows.at(-1).status === 'gaps') rows.pop();
  const judged = rows.filter((r) => r.drop !== null && r.status !== 'wait').slice(0, 7);
  const everyDay = judged.length >= 4 && judged.filter((r) => r.expected >= 2 && r.drop > r.expected * 1.3).length >= Math.ceil(judged.length * 0.75);
  const drop = round1(judged.reduce((x, r) => x + r.drop, 0));
  const expected = round1(judged.reduce((x, r) => x + r.expected, 0));
  const week = judged.length >= 3 ? { days: judged.length, drop, expected, suspect: drop - expected >= Math.max(WEEK_MIN_PCT, expected * WEEK_MIN_PART) } : null;
  return { rate: REFERENCE_RATE, minPct: SUSPECT_MIN_PCT, minPart: SUSPECT_MIN_PART, everyDay, week, days: rows };
}

/** For the owner's board: the newest suspicious day nobody has looked at, or a week that adds up to too much. */
export async function dailyCheckSummary(db) {
  const list = await listDailyChecks(db, { days: 7 });
  const open = list.days.filter((d) => d.status === 'suspect' && !d.ackedAt);
  if (open.length) return { day: open[0].day, drop: open[0].drop, expected: open[0].expected, everyDay: list.everyDay };
  // Looked at once a day at most.
  return list.week?.suspect && list.days[0] && !list.days[0].ackedAt ? { days: list.week.days, drop: list.week.drop, expected: list.week.expected, everyDay: list.everyDay } : null;
}
