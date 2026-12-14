// Usage from before a member joined the family is not family usage. A device's first sync uploads
// its whole local history, so those hours are acknowledged (the client must not resend them) but
// kept apart in usage_buckets_prejoin, never in usage_buckets, which every statistic reads.

import { UPSERT_BUCKET_SQL } from './http-utils.mjs';

export const PREJOIN_TABLE = 'usage_buckets_prejoin';

export const CREATE_USAGE_BUCKETS_PREJOIN_SQL = `CREATE TABLE IF NOT EXISTS ${PREJOIN_TABLE} (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    bucket_hour_ms INTEGER NOT NULL,
    source TEXT NOT NULL,
    model TEXT NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    thinking_tokens INTEGER NOT NULL DEFAULT 0,
    steps INTEGER NOT NULL DEFAULT 0,
    est_usd REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id, bucket_hour_ms, source, model)
  )`;

// Same high-water upsert as usage_buckets, aimed at the side table.
export const UPSERT_PREJOIN_BUCKET_SQL = UPSERT_BUCKET_SQL.replaceAll('usage_buckets', PREJOIN_TABLE);

const BUCKET_COLUMNS = 'member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at';
// The hour the member joined in: that whole hour still counts, anything earlier does not.
const JOIN_HOUR_SQL = `(SELECT (COALESCE(m.usage_from, m.created_at) / 3600000) * 3600000 FROM members m WHERE m.id = usage_buckets.member_id)`;

// From when a member's uploads count: usage_from when the admin set one (0 = everything), else the join time.
export function memberJoinHourMs(member) {
  const from = member?.usage_from;
  const at = from !== null && from !== undefined && Number.isFinite(Number(from)) ? Number(from) : Number(member?.created_at);
  if (at === 0) return 0;
  return Number.isFinite(at) && at > 0 ? Math.floor(at / 3_600_000) * 3_600_000 : 0;
}

// One-time move of already stored pre-join hours. Runs only when the side table does not exist yet,
// creating it, copying the rows and removing them from usage_buckets in one batch.
export async function archivePrejoinUsage(db) {
  const exists = await db.get(`SELECT name FROM sqlite_master WHERE type='table' AND name='${PREJOIN_TABLE}'`);
  if (exists) return false;
  const stmts = [
    { sql: CREATE_USAGE_BUCKETS_PREJOIN_SQL, params: [] },
    { sql: `INSERT OR IGNORE INTO ${PREJOIN_TABLE} (${BUCKET_COLUMNS})
        SELECT ${BUCKET_COLUMNS} FROM usage_buckets WHERE bucket_hour_ms < ${JOIN_HOUR_SQL}`, params: [] },
    { sql: `DELETE FROM usage_buckets WHERE bucket_hour_ms < ${JOIN_HOUR_SQL}`, params: [] },
  ];
  if (typeof db.batch === 'function') await db.batch(stmts);
  else for (const s of stmts) await db.run(s.sql, s.params);
  return true;
}
