// Counting revisions (family branch).
//
// Stored usage only ever grows: a bucket keeps the highest totals a device reported, so deleting chats cannot shrink
// history. When the client itself fixes how it counts, the stored totals have to come down once. Revision 1 (client
// 1.0.14): a step copied into another conversation (Side Question) is billed once. Revision 2 (client 1.0.16): the
// same for T3 Code / standalone ACP forks, which copy the parent conversation's database. The first sync under the new
// revision carries every bucket and `recount: true`; for that sync the board takes the reported totals as they are,
// skips the rollback and odometer alarms, and records how much came off. Only the released code may do this (its
// fingerprint matches the build's), and only once per device and revision.

import { isReleaseCode, knownClientCodeFp } from './client-download.mjs';
import { UPSERT_BUCKET_SQL } from './http-utils.mjs';
import { PREJOIN_TABLE } from './prejoin-usage.mjs';

export const SERVER_COUNTING_REV = 2;

export const CREATE_DEVICE_COUNTING_SQL = `CREATE TABLE IF NOT EXISTS device_counting (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    reduced_usd REAL NOT NULL DEFAULT 0,
    reduced_steps INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER,
    applied_at INTEGER,
    PRIMARY KEY (member_id, device_id)
  )`;

// Same insert as the high-water upsert, but an existing row takes the reported totals.
export const REPLACE_BUCKET_SQL = `INSERT INTO usage_buckets
  (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id, bucket_hour_ms, source, model)
 DO UPDATE SET
   input_tokens = excluded.input_tokens,
   output_tokens = excluded.output_tokens,
   cache_read_tokens = excluded.cache_read_tokens,
   thinking_tokens = excluded.thinking_tokens,
   steps = excluded.steps,
   est_usd = excluded.est_usd,
   updated_at = excluded.updated_at`;
export const REPLACE_PREJOIN_BUCKET_SQL = REPLACE_BUCKET_SQL.replaceAll('usage_buckets', PREJOIN_TABLE);

// The odometer's high-water marks restart from the recounted values.
export const RESET_ODOMETER_SQL = `INSERT INTO device_odometers
  (member_id, device_id, max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, last_nonzero_at, session_watermarks_json, updated_at)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
 ON CONFLICT (member_id, device_id)
 DO UPDATE SET
   max_db_files = excluded.max_db_files,
   max_all_time_steps = excluded.max_all_time_steps,
   max_all_time_tokens = excluded.max_all_time_tokens,
   last_db_files = excluded.last_db_files,
   last_all_time_steps = excluded.last_all_time_steps,
   last_all_time_tokens = excluded.last_all_time_tokens,
   last_nonzero_at = COALESCE(excluded.last_nonzero_at, device_odometers.last_nonzero_at),
   session_watermarks_json = excluded.session_watermarks_json,
   updated_at = excluded.updated_at`;

if (!UPSERT_BUCKET_SQL.includes('usage_buckets')) throw new Error('bucket upsert changed shape');

export async function loadDeviceCounting(db, memberId, deviceId) {
  try {
    return (await db.get('SELECT rev, reduced_usd, reduced_steps FROM device_counting WHERE member_id = ? AND device_id = ?', [memberId, deviceId])) || null;
  } catch {
    return null;
  }
}

/**
 * Should this sync replace the device's stored totals? Needs the client's request, a revision this device has not
 * applied yet, and the released code: this request's self-check, or the stored one for the same build, compared with
 * the fingerprint the board knows now. Returns { recount, settle }. A build whose code does not match is declined
 * and settled (the client stops asking). While the board does not know the build's fingerprint yet (it learns it
 * from the release manifest within minutes of a publish), nothing is settled and the client asks again next sync.
 */
export async function decideRecount(db, { body, member, deviceId, deviceDiag, accountStatus, clientVersion }) {
  if (body?.recount !== true || !(Number(body?.countingRev) >= SERVER_COUNTING_REV)) return { recount: false, settle: false, row: null };
  const row = await loadDeviceCounting(db, member.id, deviceId);
  if (row && Number(row.rev) >= SERVER_COUNTING_REV) return { recount: false, settle: true, row };
  // On another Google account nothing is uploaded: keep the request open until the family account is back.
  if (accountStatus === 'mismatch') return { recount: false, settle: false, row };
  let diag = deviceDiag;
  if (!diag) {
    try {
      const stored = await db.get('SELECT diag_json FROM device_diagnostics WHERE member_id = ? AND device_id = ?', [member.id, deviceId]);
      diag = stored?.diag_json ? JSON.parse(stored.diag_json) : null;
    } catch {
      diag = null;
    }
  }
  const sameBuild = Boolean(diag && String(diag.build || '') === String(clientVersion || ''));
  let codeOk = sameBuild ? diag.codeOk : undefined;
  if (sameBuild && typeof codeOk !== 'boolean' && diag.code) {
    const known = await knownClientCodeFp(db, diag.build);
    if (known) codeOk = isReleaseCode(known, diag.code);
  }
  if (typeof codeOk !== 'boolean') return { recount: false, settle: false, row };
  return codeOk ? { recount: true, settle: true, row } : { recount: false, settle: true, declined: true, row };
}

/** Add this batch's reductions; on the last batch mark the revision applied. Returns the running totals. */
export function countingWrites({ member, deviceId, reducedUsd, reducedSteps, finalize, now }) {
  const stmts = [{
    sql: `INSERT INTO device_counting (member_id, device_id, rev, reduced_usd, reduced_steps, started_at, applied_at)
          VALUES (?, ?, 0, ?, ?, ?, NULL)
          ON CONFLICT (member_id, device_id) DO UPDATE SET
            reduced_usd = device_counting.reduced_usd + excluded.reduced_usd,
            reduced_steps = device_counting.reduced_steps + excluded.reduced_steps,
            started_at = COALESCE(device_counting.started_at, excluded.started_at)`,
    params: [member.id, deviceId, Math.round(reducedUsd * 10_000) / 10_000, reducedSteps, now],
  }];
  if (finalize) {
    stmts.push({
      sql: 'UPDATE device_counting SET rev = ?, applied_at = ? WHERE member_id = ? AND device_id = ?',
      params: [SERVER_COUNTING_REV, now, member.id, deviceId],
    });
  }
  return stmts;
}

export function recountSummary(member, deviceId, totals) {
  const steps = Math.round(Number(totals?.reduced_steps) || 0);
  const usd = Number(totals?.reduced_usd) || 0;
  const who = `${member.name} 的设备 #${String(deviceId).slice(-4)}`;
  return steps > 0
    ? `${who}升级后改为“同一步只算一次”：复制进新对话的历史（侧边提问、T3 Code 分叉）不再重复计费，已重算，减少 ${steps} 轮、参考 $${usd.toFixed(2)}。`
    : `${who}升级后改为“同一步只算一次”，重算后没有发现重复计费。`;
}
