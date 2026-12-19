// Weekly pool split by time (family branch, 2026-12-19). Each stretch between two readings of the pool is charged
// to whoever was using that pool in that stretch, in proportion to their usage then. A stretch in which nobody
// reported any usage is charged to nobody (没人上报).
//
// It replaces "pool used × your share of the whole week's usage", which kept charging a member who had stopped:
// every later drop was spread over the whole week's usage, so a member idle since Tuesday still went up when the
// pool fell faster than the others' reported usage could explain (ergou060606, 12-17 → 12-19: 25.1% → 26.7% with
// no usage at all).
//
// Inputs: the pool's readings (quota_readings: new lows within a reset window, plus an unchanged reading every
// 10 minutes), the current reading, and the hourly usage buckets. Usage is known per hour, so a bucket counts in a
// stretch in proportion to how much of its hour falls inside it. Usage in the hour of the current reading counts
// before it (as in usage-coverage.mjs); usage in later hours is not part of this split (it is estimated at the
// cycle's rate by the caller).

import { roundPct } from './pricing-format.mjs';

const HOUR = 3_600_000;
const WEEK = 168 * HOUR;
const RESET_TOLERANCE = 10 * 60_000;
// A drop in a stretch with no usage at all is first matched with usage in the hour before it (Google's figure can
// trail the usage, and a reading can come right after an hour boundary) and in the 15 minutes after it (a device's
// clock can be a few minutes off, putting usage just before a reading into the next hour's bucket).
export const TIMELINE_LOOKBACK_MS = HOUR;
export const TIMELINE_LOOKAHEAD_MS = 15 * 60_000;

// The current figure may sit a little above an earlier low (Google's figure creeps back up, 12-18: 17.83% → 18.20%).
// Far above it, the readings and the current figure do not describe the same week: the split by time is not used.
export const TIMELINE_MAX_CREEP_PCT = 2;
// The board switched to this split for weekly cycles that began after 2026-12-19 14:00 (UTC+8): the owner did not want
// shares to change in the middle of a week ("车友会疑惑"), so the week then running (reset 12-19 14:59) kept the old split. A board can set its own
// moment (setting `splitByTimeFromMs`; board two uses 0: its members had barely used their week).
export const SPLIT_BY_TIME_FROM_MS = Date.UTC(2026, 11, 19, 6, 0, 0);

const overlap = (lo, hi, a, b) => Math.max(0, Math.min(hi, b) - Math.max(lo, a));

/**
 * @returns {null | {
 *   consumedPct: number, attributedPct: number, unattributedPct: number, basis: 'usd'|'tokens'|'steps',
 *   stretches: number, startAt: number, endAt: number,
 *   byMember: Map<string, { pct: number, soloPct: number, sharedPct: number, activeDropPct: number, carriedPct: number }>
 * }}
 */
export function attributePoolByTime({ info, readings, buckets, family, classify, costOf, memberIds }) {
  if (!info || !Array.isArray(readings)) return null;
  const remaining = Number(info.remainingPct);
  const endAt = Number(info.observedAt);
  if (!Number.isFinite(remaining) || !(endAt > 0)) return null;
  const consumed = roundPct(Math.max(0, 100 - remaining));
  const resetAt = Number(info.resetAt) || null;
  const startAt = resetAt ? resetAt - WEEK : Number(info.cycleStartMs) || 0;
  if (!(endAt > startAt)) return null;

  // Readings of this pool and reset window, oldest first, ending with the current one.
  const points = [];
  for (const r of readings) {
    if (!r || r.pool !== info.pool) continue;
    const at = Number(r.observed_at);
    const pct = Number(r.remaining_pct);
    if (!(at > startAt) || !(at < endAt) || !Number.isFinite(pct)) continue;
    const rr = Number(r.reset_at) || null;
    if (resetAt && rr && Math.abs(rr - resetAt) > RESET_TOLERANCE) continue;
    points.push([at, pct]);
  }
  points.sort((a, b) => a[0] - b[0]);
  points.push([endAt, remaining]);

  // Stretches with a drop. A reading above the lowest so far is stale (or Google's figure creeping back up): skipped.
  const stretches = [];
  let lowPct = 100;
  let fromAt = startAt;
  for (const [at, pct] of points) {
    if (pct > lowPct + 1e-9) continue;
    if (pct < lowPct - 1e-9) stretches.push({ a: fromAt, b: at, drop: lowPct - pct });
    lowPct = Math.min(lowPct, pct);
    fromAt = at;
  }
  const dropSum = stretches.reduce((s, x) => s + x.drop, 0);
  if (dropSum - consumed > TIMELINE_MAX_CREEP_PCT) return null;
  // The current reading is what the board shows as used: if it crept back above an earlier low, scale to it.
  const scale = dropSum > consumed && dropSum > 0 ? consumed / dropSum : 1;

  // This pool's usage per hour.
  const hours = new Map();
  let usd = 0, tokens = 0, steps = 0;
  const lastHourEnd = Math.floor(endAt / HOUR) * HOUR + HOUR;
  for (const b of buckets || []) {
    if (!memberIds.has(b.member_id)) continue;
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
    list.push({ member: b.member_id, usd: u, tokens: t, steps: s, carried: b.carriedFrom !== undefined });
    hours.set(h, list);
  }
  const basis = usd > 0 ? 'usd' : tokens > 0 ? 'tokens' : 'steps';

  // Each member's usage within [lo, hi): a bucket counts by the part of its hour inside.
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
    if (!m) byMember.set(id, (m = { pct: 0, soloPct: 0, sharedPct: 0, activeDropPct: 0, carriedPct: 0 }));
    return m;
  };
  let unattributed = 0;
  let attributed = 0;
  for (let i = 0; i < stretches.length; i++) {
    const { a, b } = stretches[i];
    const drop = stretches[i].drop * scale;
    // A stretch ending at the current reading takes the rest of that hour (that usage counts before the reading).
    const hi = b === endAt ? Math.max(b, lastHourEnd) : b;
    let users = usageWithin(a, hi);
    if (users.size === 0) users = usageWithin(a - TIMELINE_LOOKBACK_MS, hi + TIMELINE_LOOKAHEAD_MS);
    let total = 0;
    for (const v of users.values()) total += v.w;
    if (!(total > 0)) {
      unattributed += drop;
      continue;
    }
    attributed += drop;
    const solo = users.size === 1;
    for (const [id, v] of users) {
      const part = drop * (v.w / total);
      const m = add(id);
      m.pct += part;
      m.activeDropPct += drop;
      if (solo) m.soloPct += part; else m.sharedPct += part;
      m.carriedPct += drop * (v.carried / total);
    }
  }
  for (const m of byMember.values()) {
    m.pct = roundPct(m.pct);
    m.soloPct = roundPct(m.soloPct);
    m.sharedPct = roundPct(m.sharedPct);
    m.activeDropPct = roundPct(m.activeDropPct);
    m.carriedPct = roundPct(m.carriedPct);
  }
  return {
    consumedPct: consumed,
    attributedPct: roundPct(attributed),
    unattributedPct: roundPct(unattributed),
    basis,
    stretches: stretches.length,
    startAt,
    endAt,
    byMember,
  };
}
