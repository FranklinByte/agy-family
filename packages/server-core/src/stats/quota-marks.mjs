// Usage marks (family branch, 2026-12-22): with every reading the server takes of the family's quota, what each member had
// used of each weekly pool so far this cycle. From the last half hour of them the board tells what was used but does not
// show in Google's figure yet (usageNotInFigure in quota-timeline.mjs). Usage itself is stored per hour, too coarse for it:
// everything within the hour of a reading used to count as already in the reading, so a burst could go unseen until the
// next hour. Kept for over a year: they are also the only record of who was using the pool in which ten minutes, which is
// what has to be shown should the account ever be blocked (account-incidents.mjs).

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { carryBucketsToSeatHolders, loadDepartedMembers } from '../seat-transfer.mjs';
import { computeBucketCostParts } from './pricing-format.mjs';
import { classifyQuotaPoolForModel } from './quota-reconcile.mjs';
import { cycleStartAt, loadRefills } from './quota-refills.mjs';
import { SETTLED_FROM_MS } from './quota-timeline.mjs';
import { quotaWeightOf } from './quota-weights.mjs';

const HOUR = 3_600_000;
const KEEP_MS = 400 * 24 * HOUR;

export const CREATE_USAGE_MARKS_SQL = `CREATE TABLE IF NOT EXISTS quota_usage_marks (
  pool TEXT NOT NULL,
  at INTEGER NOT NULL,
  cycle_start INTEGER NOT NULL,
  remaining_pct REAL NOT NULL,
  usage_json TEXT NOT NULL,
  PRIMARY KEY (pool, at)
)`;
export const CREATE_USAGE_MARKS_INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_quota_usage_marks_at ON quota_usage_marks (at)';

/** `reading` is one server reading as normalised by the board (geminiWeeklyPct …). */
export async function recordUsageMarks(db, reading, { settings = {}, now = Date.now(), settledFromMs = SETTLED_FROM_MS } = {}) {
  const pools = [
    { pool: 'gemini-weekly', family: 'gemini', pct: reading?.geminiWeeklyPct, resetAt: reading?.geminiWeeklyResetAt },
    { pool: '3p-weekly', family: 'thirdParty', pct: reading?.thirdPartyWeeklyPct, resetAt: reading?.thirdPartyWeeklyResetAt },
  ].filter((p) => p.pct !== null && p.pct !== undefined && Number.isFinite(Number(p.pct)) && Number(p.resetAt) > now);
  if (!pools.length) return;
  const refills = await loadRefills(db, now);
  for (const p of pools) p.cycleStart = cycleStartAt(p.resetAt, refills[p.pool]);
  const from = Math.min(...pools.map((p) => p.cycleStart));
  const rows = carryBucketsToSeatHolders((await db.all(
    'SELECT member_id, device_id, bucket_hour_ms, model, input_tokens, output_tokens, cache_read_tokens FROM usage_buckets WHERE bucket_hour_ms > ?',
    [from - HOUR],
  )) || [], await loadDepartedMembers(db));
  for (const p of pools) {
    const { cycleStart } = p;
    const usage = {};
    for (const b of rows) {
      if (b.bucket_hour_ms + HOUR <= cycleStart || b.bucket_hour_ms > now) continue;
      const model = normalizeModelName(b.model);
      if (classifyQuotaPoolForModel(model) !== p.family) continue;
      const c = computeBucketCostParts(b, settings);
      const usd = (c.inputUsd + c.outputUsd + c.cacheReadUsd) * (cycleStart >= settledFromMs ? quotaWeightOf(model, settings) : 1);
      if (usd > 0) usage[b.member_id] = (usage[b.member_id] || 0) + usd;
    }
    for (const k of Object.keys(usage)) usage[k] = Math.round(usage[k] * 10_000) / 10_000;
    await db.run('INSERT OR REPLACE INTO quota_usage_marks (pool, at, cycle_start, remaining_pct, usage_json) VALUES (?, ?, ?, ?, ?)',
      [p.pool, now, cycleStart, Number(p.pct), JSON.stringify(usage)]);
  }
  await db.run('DELETE FROM quota_usage_marks WHERE at < ?', [now - KEEP_MS]);
}

export async function loadUsageMarks(db, now = Date.now()) {
  try {
    return ((await db.all('SELECT * FROM quota_usage_marks WHERE at >= ? ORDER BY at', [now - 2 * HOUR])) || []).map((r) => {
      let usage = {};
      try { usage = JSON.parse(r.usage_json || '{}'); } catch { /* a damaged mark counts as empty */ }
      return { pool: r.pool, at: Number(r.at), cycleStart: Number(r.cycle_start), remaining: Number(r.remaining_pct), usage };
    });
  } catch {
    return [];
  }
}
