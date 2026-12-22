// Weekly pool split by time (family branch). Each stretch between two readings of the pool is charged to whoever was
// using that pool in that stretch, in proportion to their usage then. A stretch in which nobody reported any usage is
// charged to nobody (没人上报).
//
// It replaces "pool used × your share of the whole week's usage", which kept charging a member who had stopped:
// every later drop was spread over the whole week's usage (ergou060606, 12-17 → 12-19: 25.1% → 26.7% with no usage).
//
// Google's figure does not only go down. It drops while requests run and comes part of the way back afterwards: over
// 12-19 → 12-22 the server's own readings rose by 19 points in all while the pool really lost 27. So a low that is
// taken back later was never spent. There are two ways to read the series:
//
//   settled  the server reader's own readings, one every 10 minutes (quota_reading_log). What was really used at a
//            moment is the highest figure seen from then on, so a dip that is refunded charges nobody, and the parts
//            always add up to the current figure. Replayed over 12-19 → 12-22, members who were idle did not move at all.
//   lows     only the new lows of every device's readings (quota_readings), scaled to the current figure. Used for
//            cycles that began before SETTLED_FROM_MS and when there is no server series. (Until 12-22 a current figure
//            more than 2 points above the low switched the whole week back to the old split: six times in three days.)
//
// Usage is known per hour, so a bucket counts in a stretch in proportion to how much of its hour falls inside it.

import { roundPct } from './pricing-format.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 168 * HOUR;
const RESET_TOLERANCE = 10 * 60_000;
// A drop in a stretch with no usage at all is first matched with usage in the hour before it (a reading can come right
// after an hour boundary) and in the 15 minutes after it (a device's clock can be a few minutes off).
export const TIMELINE_LOOKBACK_MS = HOUR;
export const TIMELINE_LOOKAHEAD_MS = 15 * 60_000;
// The board switched to this split for weekly cycles that began after 2026-12-19 14:00 (UTC+8): the owner did not want
// shares to change in the middle of a week ("车友会疑惑"). A board can set its own moment (setting
// `splitByTimeFromMs`; board two uses 0: its members had barely used their week).
export const SPLIT_BY_TIME_FROM_MS = Date.UTC(2026, 11, 19, 6, 0, 0);
// Settled readings and quota weights (Carbon 3x) likewise start with the first cycle that begins after this: board two
// 12-25 20:00, board one 12-26 15:00 (UTC+8).
export const SETTLED_FROM_MS = Date.UTC(2026, 11, 22, 12, 0, 0);
/** The server reader's rows in quota_reading_log. */
export const SERVER_READER_DEVICE = 'owner-console';

/** When the weekly cycle of a window began. */
export function cycleStartOf(info) {
  const resetAt = Number(info?.resetAt) || 0;
  return resetAt ? resetAt - WEEK : Number(info?.cycleStartMs) || 0;
}

const overlap = (lo, hi, a, b) => Math.max(0, Math.min(hi, b) - Math.max(lo, a));

function pointsOf(readings, { pool, startAt, endAt, resetAt }) {
  const points = [];
  for (const r of readings) {
    if (!r || r.pool !== pool) continue;
    const at = Number(r.observed_at);
    const pct = Number(r.remaining_pct);
    if (!(at > startAt) || !(at < endAt) || !Number.isFinite(pct)) continue;
    const rr = Number(r.reset_at) || null;
    if (resetAt && rr && Math.abs(rr - resetAt) > RESET_TOLERANCE) continue;
    points.push([at, pct]);
  }
  return points.sort((a, b) => a[0] - b[0]);
}

/** Stretches with a drop, from the new lows. A reading above the lowest so far only says nothing dropped: skipped. */
function stretchesFromLows(points, startAt) {
  const out = [];
  let low = 100;
  let from = startAt;
  for (const [at, pct] of points) {
    if (pct > low + 1e-9) continue;
    if (pct < low - 1e-9) out.push({ a: from, b: at, drop: low - pct });
    low = Math.min(low, pct);
    from = at;
  }
  return out;
}

/** Stretches with a drop that lasted: at each moment the pool really held the highest figure seen from then on. */
function stretchesSettled(points, startAt) {
  const settled = points.map(([at, pct]) => [at, Math.min(100, pct)]);
  for (let i = settled.length - 2; i >= 0; i--) settled[i][1] = Math.max(settled[i][1], settled[i + 1][1]);
  const out = [];
  let prev = 100;
  let from = startAt;
  for (const [at, pct] of settled) {
    if (pct < prev - 1e-9) out.push({ a: from, b: at, drop: prev - pct });
    prev = pct;
    from = at;
  }
  return out;
}

/**
 * @param {object} o
 * @param {boolean} [o.settled] `readings` is the server reader's full series (see above), not the list of lows.
 * @param {number} [o.dayOffsetMs] the board's time zone, for `daily`.
 * @returns {null | {
 *   consumedPct: number, attributedPct: number, unattributedPct: number, departedPct: number,
 *   basis: 'usd'|'tokens'|'steps', stretches: number, startAt: number, endAt: number,
 *   byMember: Map<string, { pct: number, soloPct: number, sharedPct: number, activeDropPct: number, carriedPct: number,
 *     daily: Record<string, number> }>
 * }} `departedPct` is what members no longer on the board used: charged to them, so to nobody here.
 */
export function attributePoolByTime({ info, readings, buckets, family, classify, costOf, memberIds, settled = false, dayOffsetMs = 8 * HOUR }) {
  if (!info || !Array.isArray(readings)) return null;
  const remaining = Number(info.remainingPct);
  const resetAt = Number(info.resetAt) || null;
  const startAt = cycleStartOf(info);
  let endAt = Number(info.observedAt);
  if (!Number.isFinite(remaining) || !(endAt > 0)) return null;
  if (settled) {
    // `observedAt` is when the current figure was first seen; the server has looked again since.
    for (const r of readings) {
      if (r?.pool === info.pool && Number(r.observed_at) > endAt && Math.abs(Number(r.remaining_pct) - remaining) < 0.1) endAt = Number(r.observed_at);
    }
  }
  if (!(endAt > startAt)) return null;
  const consumed = roundPct(Math.max(0, 100 - remaining));

  const points = pointsOf(readings, { pool: info.pool, startAt, endAt, resetAt });
  points.push([endAt, remaining]);
  const stretches = settled ? stretchesSettled(points, startAt) : stretchesFromLows(points, startAt);
  const dropSum = stretches.reduce((s, x) => s + x.drop, 0);
  // The parts add up to the figure the board shows (lows can go further down than the pool really did).
  const scale = dropSum > consumed && dropSum > 0 ? consumed / dropSum : 1;

  // This pool's usage per hour. Members no longer on the board keep their part: it is not anybody else's.
  const hours = new Map();
  let usd = 0, tokens = 0, steps = 0;
  const lastHourEnd = Math.floor(endAt / HOUR) * HOUR + HOUR;
  for (const b of buckets || []) {
    const h = Number(b.bucket_hour_ms);
    if (!(h + HOUR > startAt) || h >= lastHourEnd) continue;
    if (classify(b.model) !== family) continue;
    const rawUsd = typeof costOf === 'function' ? Number(costOf(b)) : 0;
    const u = Number.isFinite(rawUsd) && rawUsd > 0 ? rawUsd : 0;
    const t = (b.input_tokens || 0) + (b.output_tokens || 0) + (b.cache_read_tokens || 0);
    const s = b.steps || 0;
    if (!u && !t && !s) continue;
    usd += u; tokens += t; steps += s;
    const list = hours.get(h) || [];
    list.push({ member: memberIds.has(b.member_id) ? b.member_id : null, usd: u, tokens: t, steps: s, carried: b.carriedFrom !== undefined });
    hours.set(h, list);
  }
  const basis = usd > 0 ? 'usd' : tokens > 0 ? 'tokens' : 'steps';

  // Each member's usage within [lo, hi): a bucket counts by the part of its hour inside. The key null is everyone who left.
  const usageWithin = (lo, hi) => {
    const out = new Map();
    for (let h = Math.floor(lo / HOUR) * HOUR; h < hi; h += HOUR) {
      const list = hours.get(h);
      if (!list) continue;
      const f = overlap(h, h + HOUR, lo, hi) / HOUR;
      if (!(f > 0)) continue;
      for (const e of list) {
        const w = e[basis] * f;
        if (!(w > 0)) continue;
        const cur = out.get(e.member) || { w: 0, carried: 0 };
        cur.w += w;
        if (e.carried) cur.carried += w;
        out.set(e.member, cur);
      }
    }
    return out;
  };

  const byMember = new Map();
  const add = (id) => {
    let m = byMember.get(id);
    if (!m) byMember.set(id, (m = { pct: 0, soloPct: 0, sharedPct: 0, activeDropPct: 0, carriedPct: 0, daily: {} }));
    return m;
  };
  let unattributed = 0;
  let attributed = 0;
  let departed = 0;
  for (const st of stretches) {
    const drop = st.drop * scale;
    // A stretch ending at the current reading takes the rest of that hour (that usage counts before the reading).
    const hi = st.b === endAt ? Math.max(st.b, lastHourEnd) : st.b;
    let users = usageWithin(st.a, hi);
    if (users.size === 0) users = usageWithin(st.a - TIMELINE_LOOKBACK_MS, hi + TIMELINE_LOOKAHEAD_MS);
    let total = 0;
    for (const v of users.values()) total += v.w;
    if (!(total > 0)) {
      unattributed += drop;
      continue;
    }
    attributed += drop;
    const day = new Date(st.b + dayOffsetMs).toISOString().slice(0, 10);
    for (const [id, v] of users) {
      const part = drop * (v.w / total);
      if (id === null) {
        departed += part;
        continue;
      }
      const m = add(id);
      m.pct += part;
      m.activeDropPct += drop;
      if (users.size === 1) m.soloPct += part; else m.sharedPct += part;
      m.carriedPct += drop * (v.carried / total);
      m.daily[day] = (m.daily[day] || 0) + part;
    }
  }
  for (const m of byMember.values()) {
    for (const k of ['pct', 'soloPct', 'sharedPct', 'activeDropPct', 'carriedPct']) m[k] = roundPct(m[k]);
    for (const k of Object.keys(m.daily)) m.daily[k] = roundPct(m.daily[k]);
  }
  return {
    consumedPct: consumed,
    attributedPct: roundPct(attributed),
    unattributedPct: roundPct(unattributed),
    departedPct: roundPct(departed),
    basis,
    stretches: stretches.length,
    startAt,
    endAt,
    byMember,
  };
}

// --- Usage the figure does not show yet ---------------------------------------------------------------------------

// Google's figure can trail the usage by up to about this long (a Claude session on 12-14 took ~45% of the week before
// the figure moved).
export const READING_LAG_MS = 30 * 60_000;

/**
 * What members used that the pool's figure does not show yet, so a share is judged on what was used.
 *
 * Every server reading comes with a mark: each member's usage of the pool so far this cycle. Over the last half hour the
 * usage grew by some dollars, which at the cycle's rate should have cost some percent; what the figure has not gone down
 * by yet is still to come, and is counted for those whose usage grew. It ends by itself once the figure has caught up or
 * half an hour has passed.
 *
 * @param marks  [{ at, remaining, usage: { memberId: usd } }] of this pool and cycle, any order
 * @param usage  Map memberId → usd this cycle, now
 * @param usedSince  (t) => Map memberId → usd in the hours that end after t: usage of earlier hours that only arrives now
 *   (a device that was offline) is in the figure already
 * @returns {null | { rate: number|null, byMember: Map<string, { usd: number, pct: number }> }} null without a usable mark.
 *   `rate`: percent per dollar up to the mark, untouched by usage still to come (null: too little to tell).
 */
export function usageNotInFigure({ marks, usage, usedSince = () => usage, remaining, now, rateOf }) {
  const list = (marks || []).filter((m) => m && Number(m.at) <= now).sort((a, b) => b.at - a.at);
  if (!list.length || now - list[0].at > READING_LAG_MS) return null;
  // The newest mark at least half an hour old, else the oldest there is (the reader has just started).
  const base = list.find((m) => now - m.at >= READING_LAG_MS) || list[list.length - 1];
  if (now - base.at > 2 * READING_LAG_MS) return null;
  let grown = 0;
  let before = 0;
  const growth = new Map();
  const recent = usedSince(base.at);
  for (const [id, usd] of usage) {
    const g = Math.min(recent.get(id) || 0, Math.max(0, usd - (Number(base.usage?.[id]) || 0)));
    if (g > 0.0001) growth.set(id, g);
    grown += g;
  }
  for (const v of Object.values(base.usage || {})) before += Number(v) || 0;
  const rate = rateOf(Math.max(0, 100 - Number(base.remaining)), before);
  const byMember = new Map();
  if (grown > 0 && rate > 0) {
    const expected = grown * rate;
    const seen = Math.max(0, Number(base.remaining) - remaining);
    const share = Math.max(0, expected - seen) / expected;
    if (share > 0) for (const [id, g] of growth) byMember.set(id, { usd: g * share, pct: g * rate * share });
  }
  return { rate, byMember };
}
