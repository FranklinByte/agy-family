// When a weekly pool's running cycle began (family branch, 2026-12-25).
//
// Google can fill a weekly pool up before its reset and leave the reset time as it was: on 12-25 both families went from
// 35.8% to 99.6% and from 32.4% to 100% between two readings, with the resets still due on 12-26 and that evening. From
// then on everybody has a full pool again, so the shares, the usage shown next to them and every check count from the
// refill. The end of the cycle stays Google's own reset time.
//
// Everything on the board asks here for the start of a weekly cycle; nothing else works it out from the reset time.
//
// A refill is read off the server's own readings (one every ten minutes), never off a member's device. Google's figure
// also creeps back by itself: the largest rise between two readings from 12-19 to 12-25 was 2.5 points.

const MIN = 60_000;
const HOUR = 60 * MIN;
export const WEEK_MS = 168 * HOUR;
const RESET_TOLERANCE = 10 * MIN;
export const REFILL_MIN_RISE = 8;
export const REFILL_MIN_LEVEL = 90;
// A full pool this close to its reset is the reset itself, seen with the old reset time.
const NEAR_RESET_MS = 30 * MIN;
/** The server reader's rows in quota_reading_log. */
export const SERVER_READER_DEVICE = 'owner-console';

const sameReset = (a, b) => Boolean(a) && Boolean(b) && Math.abs(Number(a) - Number(b)) <= RESET_TOLERANCE;

/**
 * Refills in one pool's readings, oldest first. The reading after it has to agree: one odd answer resets nobody's share.
 * @param readings [{ at, pct, resetAt }] of the server, oldest first
 * @returns [{ at, seenAt, resetAt, fromPct, toPct }] `at`: the last reading before it; usage from then on counts anew.
 */
export function refillsIn(readings) {
  const out = [];
  for (let i = 1; i < readings.length - 1; i++) {
    const [a, b, c] = [readings[i - 1], readings[i], readings[i + 1]];
    if (!(b.pct - a.pct >= REFILL_MIN_RISE) || !(b.pct >= REFILL_MIN_LEVEL)) continue;
    if (!sameReset(a.resetAt, b.resetAt) || b.at > b.resetAt - NEAR_RESET_MS) continue;
    if (sameReset(b.resetAt, c.resetAt) && c.pct - a.pct < REFILL_MIN_RISE) continue;
    out.push({ at: a.at, seenAt: b.at, resetAt: b.resetAt, fromPct: a.pct, toPct: b.pct });
  }
  return out;
}

/** The newest refill of each weekly pool in the last eight days: { 'gemini-weekly': refill, '3p-weekly': refill }. */
export async function loadRefills(db, now = Date.now()) {
  const out = {};
  try {
    // Only the readings around a jump: this runs with every request.
    const rows = (await db.all(
      `SELECT pool, a_at, a_pct, a_reset, observed_at, remaining_pct, reset_at, c_at, c_pct, c_reset FROM (
         SELECT pool, observed_at, remaining_pct, reset_at,
           LAG(observed_at) OVER w AS a_at, LAG(remaining_pct) OVER w AS a_pct, LAG(reset_at) OVER w AS a_reset,
           LEAD(observed_at) OVER w AS c_at, LEAD(remaining_pct) OVER w AS c_pct, LEAD(reset_at) OVER w AS c_reset
         FROM quota_reading_log WHERE device_id = ? AND observed_at >= ? AND observed_at <= ? AND pool IN ('gemini-weekly', '3p-weekly')
         WINDOW w AS (PARTITION BY pool ORDER BY observed_at)
       ) WHERE remaining_pct - a_pct >= ? AND c_at IS NOT NULL ORDER BY observed_at`,
      [SERVER_READER_DEVICE, now - WEEK_MS - 24 * HOUR, now + 5 * MIN, REFILL_MIN_RISE],
    )) || [];
    for (const r of rows) {
      const [refill] = refillsIn([
        { at: Number(r.a_at), pct: Number(r.a_pct), resetAt: Number(r.a_reset) || null },
        { at: Number(r.observed_at), pct: Number(r.remaining_pct), resetAt: Number(r.reset_at) || null },
        { at: Number(r.c_at), pct: Number(r.c_pct), resetAt: Number(r.c_reset) || null },
      ]);
      if (refill) out[r.pool] = refill;
    }
  } catch {
    // No archive of readings on this board: the cycle then starts a week before its reset, as it always did.
  }
  return out;
}

/** The refill that began the cycle ending at `resetAt`, or null. */
export function refillOfCycle(refill, resetAt) {
  return refill && sameReset(refill.resetAt, resetAt) ? refill : null;
}

/** When the cycle that ends at `resetAt` began: at its refill, else a week before. 0 without a reset time. */
export function cycleStartAt(resetAt, refill = null) {
  if (!(Number(resetAt) > 0)) return 0;
  return refillOfCycle(refill, resetAt)?.at || Number(resetAt) - WEEK_MS;
}

/** The hour the cycle began in: usage is stored per hour, so what is shown next to a share starts with that hour. */
export function cycleStartHour(resetAt, refill = null) {
  const own = refillOfCycle(refill, resetAt);
  return Math.floor((own ? own.seenAt : cycleStartAt(resetAt)) / HOUR) * HOUR;
}

/**
 * A member's device can go on reporting what it saw before the refill (clients up to 1.0.19 keep the lowest figure of a
 * reset window). Such a figure is old, not forged, and must not stand in for the server's.
 */
export function isFromBeforeRefill(refill, { pct, resetAt }) {
  return Boolean(refillOfCycle(refill, resetAt)) && Number(pct) <= refill.fromPct + 3;
}
