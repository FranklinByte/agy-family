// Member status probe (/api/member/status) and usage/quota sync ingestion (/api/sync).

import { isHostedUsageSource, normalizeUsageSource } from '../../../core/src/usage-sources.mjs';
import {
  MARK_DEVICE_MISMATCH_SQL,
  MAX_REPORT_BYTES,
  sanitizeDeviceDiag,
  sanitizeDiagReport,
  UPSERT_DEVICE_DIAG_SQL,
  UPSERT_DEVICE_REPORT_SQL,
} from '../device-diag.mjs';
import { buildFamilyFeed } from '../family-feed.mjs';
import { ackNotices } from '../notices.mjs';
import { deviceIpStatements } from '../device-ips.mjs';
import { archiveQuotaReading, deviceAccountStatements, maybeRefreshQuotaEvidence, recordQuotaReadings } from '../stats/quota-audit.mjs';

import { MAX_BUCKET_AGE_MS, MAX_BUCKETS_PER_SYNC } from '../../../core/src/buckets.mjs';
import { estimateUsageUsd, isKnownModelRate } from '../../../core/src/pricing.mjs';
import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { isRelabelledHour } from '../relabelled.mjs';
import { clampSyncIntervalSeconds } from '../../../core/src/sync-interval-policy.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { randomId, sha256Hex } from '../crypto.mjs';
import {
  buildSubscriptionQuotaParams,
  extractBearer,
  extractClientGeo,
  extractClientIp,
  inferPublicOrigin,
  jsonRes,
  MAX_DEVICES_PER_MEMBER,
  MAX_STEPS_PER_BUCKET,
  MAX_TOKENS_PER_BUCKET,
  MAX_UNKNOWN_MODELS_PER_SYNC,
  normalizeClientPlatform,
  readJsonBody,
  resolveEffectiveMinClientVersion,
  runBatchedWrites,
  SERVER_VERSION,
  UPSERT_BUCKET_SQL,
  UPSERT_MEMBER_DEVICE_SQL,
  UPSERT_ODOMETER_SQL,
  UPSERT_SUBSCRIPTION_QUOTA_SQL,
} from '../http-utils.mjs';
import {
  compareSemverStr,
  evaluateSessionWatermarks,
  fmtBoardHourZh,
  invalidateOverlappingSoloSamples,
  maybeAlertLowMasterQuota,
  maybeAlertMemberQuotaThresholds,
  maybeAlertQuotaOutliers,
  confirmQuotaOutliers,
  reportQuotaChange,
} from '../quota-alerts.mjs';
import {
  buildBoardPayload,
  classifyQuotaPoolForModel,
  computeMemberCapsSnapshot,
  evaluateMemberLockState,
  getPeriodWindow,
  loadAllSubscriptionQuotas,
  loadMasterSubscriptionQuota,
  loadSettings,
  normalizeMemberLockMode,
  normalizeOverQuotaAction,
  normalizeSubscriptionQuotaPayload,
  roundUsd,
} from '../stats.mjs';
import { acceptedCoverage, recordPoolChanges } from '../usage-coverage.mjs';
import { memberJoinHourMs, UPSERT_PREJOIN_BUCKET_SQL } from '../prejoin-usage.mjs';
import { checkClientIntegrity, recordClientIntegrity } from '../client-integrity.mjs';
import { countingWrites, decideRecount, loadDeviceCounting, recountSummary, REPLACE_BUCKET_SQL, REPLACE_PREJOIN_BUCKET_SQL, RESET_ODOMETER_SQL, SERVER_COUNTING_REV } from '../counting.mjs';
import { endDeviceOverrides, hourCoveredByOverride, loadAccountOverrides, overrideActiveAt, reportsLiveAccount } from '../account-overrides.mjs';
import { sendDedupedAlert } from '../webhooks.mjs';
import { departedSyncState } from '../seat-transfer.mjs';
import { lockToldAt, noteLockTold } from '../lock-told.mjs';

// What the member may still use of each weekly pool (reference dollars, plus the cost of one step), so the client
// can stop mid-turn between syncs. Null for the owner, when the board has no subscription figures, and whenever the
// board would not lock this member anyway (policy other than auto-lock, or the member is set to never lock).
function memberPoolBudget(boardMember, { settings, member } = {}) {
  if (normalizeOverQuotaAction(settings?.overQuotaAction) !== 'auto-lock') return null;
  if (normalizeMemberLockMode(member?.lock_mode) === 'unlocked') return null;
  const su = boardMember?.subscriptionUsage;
  if (!su) return null;
  const pick = (p) => (p && p.available && p.budget ? p.budget : null);
  const out = { gemini: pick(su.gemini), thirdParty: pick(su.thirdParty) };
  return out.gemini || out.thirdParty ? out : null;
}

// Losing this much of all conversations at once is worth the owner's look, however harmless.
const MASS_DELETION_PART = 0.5;

export async function handleSyncRoute({ request, path, now, ctx }) {
  const { db, publicBaseUrl, envDefaults, fetchFn, auth, defer } = ctx;

  // Lightweight Member Lock & Quota Status Check (Bearer member token, used by IDE/App/CLI PreInvocation hook)
  if (request.method === 'GET' && path === '/api/member/status') {
    const statusClientIp = extractClientIp(request);
    const statusBlocked = await auth.checkRateLimit('sync-auth', statusClientIp, now);
    if (statusBlocked) {
      return jsonRes(
        { error: `Too many failed auth attempts. Retry in ${statusBlocked.retrySec}s.` },
        429,
        { 'Retry-After': String(statusBlocked.retrySec) },
      );
    }
    const token = extractBearer(request);
    if (!token) {
      await auth.recordAuthFailure('sync-auth', statusClientIp, now);
      return jsonRes({ error: 'Missing member Bearer token.' }, 401);
    }
    const tokenHash = await sha256Hex(token);
    const member = await db.get('SELECT * FROM members WHERE token_hash = ? AND (active = 1 OR left_at IS NOT NULL)', [tokenHash]);
    if (!member) {
      await auth.recordAuthFailure('sync-auth', statusClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401);
    }
    await auth.clearAuthFailure('sync-auth', statusClientIp);
    if (!member.active) {
      // Handed their seat on (seat-transfer.mjs): nothing is enforced on them any more, so a client still installed
      // is told it is unlocked rather than left holding an old lock.
      return jsonRes(
        {
          ok: true,
          checkedAt: now,
          serverVersion: SERVER_VERSION,
          memberId: member.id,
          name: member.name,
          role: 'member',
          left: true,
          leftAt: Number(member.left_at) || null,
          quotaMode: 'relative',
          quotaStatus: 'ok',
          lock: { locked: false, source: 'none', mode: 'auto', rawMode: 'auto', reason: '' },
        },
        200,
        {},
        { allowCors: false },
      );
    }

    const settings = await loadSettings(db, envDefaults);
    const todayBoard = await buildBoardPayload(db, { period: 'today', envDefaults, now });
    const todayMember = (todayBoard.members || []).find((m) => m.id === member.id) || null;
    const capSnap = await computeMemberCapsSnapshot(db, member, settings, now);
    const resetAt =
      todayMember?.subscriptionUsage?.[todayMember?.limitingQuotaPool || 'gemini']?.resetAt ||
      todayBoard.summary.quotaResetAt ||
      null;
    const lock = evaluateMemberLockState({
      member,
      settings,
      quotaMode: todayBoard.summary.quotaMode,
      quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
      quotaProvisional: Boolean(todayMember?.quotaProvisional),
      quotaPct: todayMember ? todayMember.quotaPct : null,
      subscriptionUsage: todayMember?.subscriptionUsage || null,
      capStatus: capSnap.capStatus,
      capReason: capSnap.capReason,
      resetAt,
      now,
    });
    await noteLockTold(db, member.id, lock.locked && lock.source !== 'manual', now);
    return jsonRes(
      {
        ok: true,
        checkedAt: now,
        serverVersion: SERVER_VERSION,
        minClientVersion: resolveEffectiveMinClientVersion(settings.minClientVersion),
        overQuotaAction: normalizeOverQuotaAction(settings.overQuotaAction),
        memberId: member.id,
        name: member.name,
        role: member.role === 'manager' ? 'manager' : 'member',
        expectedEmailHash: member.expected_email_hash ? String(member.expected_email_hash).trim().toLowerCase() : null,
        accountStatus: member.expected_email_hash ? member.last_account_status || 'unknown' : 'unbound',
        quotaMode: todayBoard.summary.quotaMode,
        quotaPct: todayMember ? todayMember.quotaPct : null,
        poolUsedPct: todayMember ? todayMember.poolUsedPct : 0,
        quotaUsedPct: todayMember ? todayMember.quotaUsedPct : 0,
        quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
        quotaProvisional: Boolean(todayMember?.quotaProvisional),
        limitingQuotaPool: todayMember ? todayMember.limitingQuotaPool : null,
        resetAt,
        capStatus: capSnap.capStatus,
        capReason: capSnap.capReason,
        lock,
        budget: memberPoolBudget(todayMember, { settings, member }),
        family: await buildFamilyFeed(db, member, { envDefaults, fetchFn, now, defer }),
      },
      200,
      {},
      { allowCors: false },
    );
  }

  // A device reports its self-check outside a sync (the sync failed), and/or a detailed report the owner asked
  // for (Bearer member token). Everything is re-validated and filtered again; nothing else is stored.
  if (request.method === 'POST' && path === '/api/member/report') {
    const repClientIp = extractClientIp(request);
    const repBlocked = await auth.checkRateLimit('sync-auth', repClientIp, now);
    if (repBlocked) {
      return jsonRes({ error: `Too many failed auth attempts. Retry in ${repBlocked.retrySec}s.` }, 429, { 'Retry-After': String(repBlocked.retrySec) });
    }
    const repToken = extractBearer(request);
    const repMember = repToken ? await db.get('SELECT id FROM members WHERE token_hash = ? AND active = 1', [await sha256Hex(repToken)]) : null;
    if (!repMember) {
      await auth.recordAuthFailure('sync-auth', repClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401);
    }
    await auth.clearAuthFailure('sync-auth', repClientIp);
    const repBody = await readJsonBody(request, MAX_REPORT_BYTES + 16 * 1024);
    const repDevice = String(repBody?.deviceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    if (!repDevice) return jsonRes({ error: 'Missing valid deviceId.' }, 400);
    // A device that never managed to sync may still report, within the usual per-member device limit.
    const known = await db.get(
      'SELECT (SELECT COUNT(*) FROM member_devices WHERE member_id = ? AND device_id = ?) + (SELECT COUNT(*) FROM device_diagnostics WHERE member_id = ? AND device_id = ?) AS here, (SELECT COUNT(*) FROM device_diagnostics WHERE member_id = ?) AS total',
      [repMember.id, repDevice, repMember.id, repDevice, repMember.id],
    );
    if (!Number(known?.here) && Number(known?.total) >= MAX_DEVICES_PER_MEMBER) {
      return jsonRes({ error: 'Too many devices for this member.' }, 409);
    }
    const repDiag = sanitizeDeviceDiag(repBody?.diag);
    const repReport = repBody?.report === undefined ? null : sanitizeDiagReport(repBody.report);
    if (repBody?.report !== undefined && !repReport) return jsonRes({ error: 'Report is not usable.' }, 413);
    const stmts = [];
    if (repDiag) stmts.push({ sql: UPSERT_DEVICE_DIAG_SQL, params: [repMember.id, repDevice, JSON.stringify(repDiag), now] });
    if (repReport) stmts.push({ sql: UPSERT_DEVICE_REPORT_SQL, params: [repMember.id, repDevice, JSON.stringify({ ...repReport, receivedAt: now }), now, now] });
    if (stmts.length) await runBatchedWrites(db, stmts);
    return jsonRes({ ok: true, diag: Boolean(repDiag), report: Boolean(repReport) }, 200, {}, { allowCors: false });
  }

  // A member confirms must-read notices from the client (Bearer member token): `/family ok`, `agy-family notices ok`
  if (request.method === 'POST' && path === '/api/member/notices/ack') {
    const ackClientIp = extractClientIp(request);
    const ackBlocked = await auth.checkRateLimit('sync-auth', ackClientIp, now);
    if (ackBlocked) {
      return jsonRes(
        { error: `Too many failed auth attempts. Retry in ${ackBlocked.retrySec}s.` },
        429,
        { 'Retry-After': String(ackBlocked.retrySec) },
      );
    }
    const ackToken = extractBearer(request);
    const ackMember = ackToken
      ? await db.get('SELECT id FROM members WHERE token_hash = ? AND active = 1', [await sha256Hex(ackToken)])
      : null;
    if (!ackMember) {
      await auth.recordAuthFailure('sync-auth', ackClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401);
    }
    await auth.clearAuthFailure('sync-auth', ackClientIp);
    const ackBody = await readJsonBody(request, 16 * 1024);
    const acked = await ackNotices(db, ackMember.id, ackBody?.ids, now);
    return jsonRes({ ok: true, acked }, 200, {}, { allowCors: false });
  }

  // Member Usage Sync (Bearer member token)
  if (request.method === 'POST' && path === '/api/sync') {
    const syncClientIp = extractClientIp(request);
    const syncBlocked = await auth.checkRateLimit('sync-auth', syncClientIp, now);
    if (syncBlocked) {
      return jsonRes(
        { error: `Too many failed sync auth attempts. Retry in ${syncBlocked.retrySec}s.` },
        429,
        { 'Retry-After': String(syncBlocked.retrySec) },
      );
    }
    const token = extractBearer(request);
    if (!token) {
      await auth.recordAuthFailure('sync-auth', syncClientIp, now);
      return jsonRes({ error: 'Missing member Bearer token.' }, 401);
    }
    const tokenHash = await sha256Hex(token);
    const member = await db.get('SELECT * FROM members WHERE token_hash = ? AND (active = 1 OR left_at IS NOT NULL)', [tokenHash]);
    if (!member) {
      await auth.recordAuthFailure('sync-auth', syncClientIp, now);
      return jsonRes({ error: 'Invalid or revoked member token.' }, 401);
    }
    await auth.clearAuthFailure('sync-auth', syncClientIp);
    // A member who handed their seat on may still send, for a day and from their own devices, hours up to the
    // hand-over (seat-transfer.mjs). A known token, so no failed-auth count.
    const seatState = departedSyncState(member, now);
    if (seatState.departed && !seatState.open) {
      return jsonRes({ error: '车位已转让：这个邀请码不再同步。', left: true }, 401);
    }

    const body = await readJsonBody(request);
    const deviceId = String(body.deviceId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
    if (!deviceId) return jsonRes({ error: 'Missing valid deviceId.' }, 400);
    if (seatState.departed && !(await db.get('SELECT 1 AS ok FROM member_devices WHERE member_id = ? AND device_id = ?', [member.id, deviceId]))) {
      return jsonRes({ error: '车位已转让：只接受原来的设备补传。', left: true }, 403);
    }

    const buckets = Array.isArray(body.buckets) ? body.buckets : [];
    if (buckets.length > MAX_BUCKETS_PER_SYNC) {
      return jsonRes({ error: `Too many buckets in one sync (max ${MAX_BUCKETS_PER_SYNC}).` }, 400);
    }

    const rawReportedHash = String(body.account?.emailHash || '').trim().toLowerCase();
    const reportedEmailHash = /^[a-f0-9]{64}$/.test(rawReportedHash) ? rawReportedHash : null;
    const reportedAccountStatus = String(body.account?.status || '').trim().toLowerCase();
    const expectedEmailHash = member.expected_email_hash
      ? String(member.expected_email_hash).trim().toLowerCase()
      : null;
    // An owner override ("this device is not on the family account since ...") wins over what the client reports.
    let accountOverrides = expectedEmailHash ? await loadAccountOverrides(db, member.id, deviceId) : [];
    if (accountOverrides.some((o) => o.device_id === deviceId && o.until_at == null) && reportsLiveAccount(body, compareSemverStr)) {
      const ended = await endDeviceOverrides(db, member.id, deviceId, now, `(client ${String(body.client?.version || '').slice(0, 24)} reports the live account; ended automatically)`);
      if (ended) accountOverrides = await loadAccountOverrides(db, member.id, deviceId);
    }
    const accountStatus = !expectedEmailHash
      ? 'unbound'
      : overrideActiveAt(accountOverrides, now)
        ? 'mismatch'
        : reportedEmailHash
          ? reportedEmailHash === expectedEmailHash
            ? 'verified'
            : 'mismatch'
          : reportedAccountStatus === 'mismatch'
            ? 'mismatch'
            : 'unknown';
    const effectiveRawBuckets = accountStatus === 'mismatch' ? [] : buckets;
    // Hours an owner override covers are never counted, but they are acknowledged: otherwise the client keeps resending
    // them, its sync never counts as complete, and a recount never ends (lastboor, 12-19 → 12-22: with the recount open,
    // the alarms for shrunken usage stayed off).
    const keptOutIndexes = new Set(accountOverrides.length
      ? effectiveRawBuckets.flatMap((b, i) => (hourCoveredByOverride(accountOverrides, b?.hourMs) ? [i] : [])) : []);
    // A recently bound member may still have a stale unbound client configuration,
    // or a client may send hosted buckets without verified bound-account status.
    const unverifiedHostedTotals = Boolean(
      expectedEmailHash &&
      (reportedAccountStatus === 'unbound' ||
        (accountStatus !== 'verified' && buckets.some((b) => isHostedUsageSource(b?.source)))),
    );

    const settings = await loadSettings(db, envDefaults);

    // Enforce optional admin-configured minimum client version gate (prevents staying on / downgrading to legacy clients)
    const minClientVer = resolveEffectiveMinClientVersion(settings.minClientVersion);
    const incomingClientVer = String(body.client?.version || '').trim().slice(0, 24);
    if (
      minClientVer &&
      (!incomingClientVer ||
        !/^v?\d+\.\d+\.\d+/i.test(incomingClientVer) ||
        compareSemverStr(incomingClientVer, minClientVer) < 0)
    ) {
      const blockedVersion = safeVersion(incomingClientVer);
      // Keep device state independent of audit retention and six-hour alert deduplication.
      // At most eight unregistered IDs can occupy observation slots for this member.
      const write = await db.run(`INSERT INTO device_version_state (member_id, device_id, blocked_version, blocked_at, block_revision)
        SELECT ?1, ?2, ?3, ?4, 1 WHERE EXISTS (
          SELECT 1 FROM device_version_state WHERE member_id=?1 AND device_id=?2
        ) OR EXISTS (
          SELECT 1 FROM member_devices WHERE member_id=?1 AND device_id=?2
        ) OR (SELECT COUNT(*) FROM device_version_state s WHERE s.member_id=?1 AND NOT EXISTS (
          SELECT 1 FROM member_devices d WHERE d.member_id=s.member_id AND d.device_id=s.device_id
        )) < ?5
        ON CONFLICT(member_id, device_id) DO UPDATE SET
          blocked_version=excluded.blocked_version, blocked_at=excluded.blocked_at,
          block_revision=block_revision+1, success_at=NULL, success_version=NULL
        WHERE excluded.blocked_at >= MAX(COALESCE(blocked_at,0), COALESCE(success_at,0))`,
        [member.id, deviceId, blockedVersion, now, MAX_DEVICES_PER_MEMBER]);
      const recorded = (write?.meta?.changes ?? write?.changes) > 0;
      const recentBlock = recorded && await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'version.blocked' AND detected_at >= ? LIMIT 1`,
        [member.id, deviceId, now - 6 * 3_600_000],
      );
      if (recorded && !recentBlock) {
        const verLbl = incomingClientVer ? `v${incomingClientVer}` : '未知版本';
        await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            randomId('int'),
            member.id,
            member.name,
            deviceId,
            'version.blocked',
            'warn',
            `${member.name} 的设备 #${deviceId.slice(-4)} 使用 ${verLbl} 客户端尝试同步，低于家庭组最低版本门禁 v${minClientVer}，已被拒绝。请提示该成员运行 agy-family update 升级。`,
            now,
          ],
        );
      }
      return jsonRes(
        {
          error: `Client version ${incomingClientVer || 'unknown'} is below the family minimum (v${minClientVer}). Run: agy-family update`,
          code: 'CLIENT_VERSION_TOO_OLD',
          updateRequired: true,
          minClientVersion: minClientVer,
          serverVersion: SERVER_VERSION,
          clientVersion: incomingClientVer || null,
        },
        426,
      );
    }

    // Enforce per-member active device ceiling to prevent random deviceId storage flooding
    const knownDevicesRows = await db.all(
      `SELECT DISTINCT device_id FROM (
         SELECT device_id FROM device_odometers WHERE member_id = ?
         UNION
         SELECT device_id FROM usage_buckets WHERE member_id = ?
         UNION
         SELECT device_id FROM member_devices WHERE member_id = ?
       )`,
      [member.id, member.id, member.id],
    );
    const knownDevices = new Set((knownDevicesRows || []).map((r) => r.device_id));
    if (!knownDevices.has(deviceId) && knownDevices.size >= MAX_DEVICES_PER_MEMBER) {
      const recentDevLimit = await db.get(
        `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'device.limit' AND detected_at >= ? LIMIT 1`,
        [member.id, deviceId, now - 30 * 60_000],
      );
      if (!recentDevLimit) {
        await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [
            randomId('int'),
            member.id,
            member.name,
            deviceId,
            'device.limit',
            'high',
            `${member.name} 尝试从第 ${knownDevices.size + 1} 台新设备同步数据，已超出每人最多 ${MAX_DEVICES_PER_MEMBER} 台的限制并被拦截。可能原因：邀请码被分享给他人或多次重装换机；如属正常换机请在后台重置邀请码。`,
            now,
          ],
        );
      }
      const devDayKey = getPeriodWindow('today', { now, timezoneOffsetMin: settings.timezoneOffsetMin }).dateKey;
      await sendDedupedAlert({
        db,
        alertKey: `device:limit:${member.id}:${devDayKey}`,
        kind: 'integrity.device_limit',
        title: `[${settings.boardTitle}] 成员设备数超出上限（已拦截）`,
        message: `${member.name} 尝试从第 ${knownDevices.size + 1} 台新设备同步（每人上限 ${MAX_DEVICES_PER_MEMBER} 台），系统已拒绝同步。可能原因：邀请码外泄或频繁换机，如属正常换机可在后台重置邀请码。`,
        settings,
        payload: { memberName: member.name, deviceId, maxDevices: MAX_DEVICES_PER_MEMBER },
        now,
        fetchFn,
      });
      return jsonRes(
        { error: `Device limit reached for member (max ${MAX_DEVICES_PER_MEMBER}). Ask your manager to rotate your invite if you switched devices.` },
        429,
      );
    }

    // After a seat hand-over only hours up to it are taken (the rest are left unaccepted).
    const maxAllowedTs = seatState.departed ? seatState.lastHourMs : now + 24 * 60 * 60 * 1000;
    const minAllowedTs = now - MAX_BUCKET_AGE_MS;
    const normalizedBuckets = [];
    // Hours before this member joined: acknowledged so the client stops resending them, stored apart, never counted.
    const prejoinBuckets = [];
    const joinHourMs = memberJoinHourMs(member);
    const unknownModelsSeen = new Set();
    const rateCheckOpts = {
      customPricing: settings.customPricing || null,
      pricingCache: settings.pricingCache || null,
      useLocalSources: false,
    };
    let minHour = Infinity;
    let maxHour = -Infinity;

    for (const [index, b] of effectiveRawBuckets.entries()) {
      if (!b || typeof b !== 'object' || keptOutIndexes.has(index)) continue;
      const hourMs = Math.floor(Number(b.hourMs));
      if (!Number.isFinite(hourMs) || hourMs < minAllowedTs || hourMs > maxAllowedTs) continue;
      const normalizedHour = Math.floor(hourMs / 3_600_000) * 3_600_000;
      const source = normalizeUsageSource(b.source);
      if (expectedEmailHash && (accountStatus !== 'verified' || reportedAccountStatus === 'unbound') && isHostedUsageSource(source)) continue;
      if (isRelabelledHour(body.client, b)) continue;
      let model = normalizeModelName(b.model).replace(/[\x00-\x1f\x7f]/g, '').trim() || 'Unknown';
      if (!isKnownModelRate(model, rateCheckOpts)) {
        if (unknownModelsSeen.size >= MAX_UNKNOWN_MODELS_PER_SYNC && !unknownModelsSeen.has(model)) {
          model = 'Unknown';
        } else {
          unknownModelsSeen.add(model);
        }
      }
      const inputTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.inputTokens) || 0)));
      const outputTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.outputTokens) || 0)));
      const cacheReadTokens = Math.min(MAX_TOKENS_PER_BUCKET * 4, Math.max(0, Math.floor(Number(b.cacheReadTokens) || 0)));
      const thinkingTokens = Math.min(MAX_TOKENS_PER_BUCKET, Math.max(0, Math.floor(Number(b.thinkingTokens) || 0)));
      const steps = Math.min(MAX_STEPS_PER_BUCKET, Math.max(0, Math.floor(Number(b.steps) || 0)));
      if (inputTokens + outputTokens + cacheReadTokens + steps === 0) continue;

      // Server recomputes est_usd via 3-Tier Pricing Engine (custom -> models.dev/litellm cache -> builtin)
      // and NEVER trusts client-supplied estUsd when token counts are zero.
      const hasTokens = inputTokens + outputTokens + cacheReadTokens > 0;
      const serverEstUsd = hasTokens
        ? estimateUsageUsd({
            model,
            input: inputTokens,
            output: outputTokens,
            cacheRead: cacheReadTokens,
            customPricing: settings.customPricing || null,
            pricingCache: settings.pricingCache || null,
            useLocalSources: false,
            fallback: true,
          })
        : 0;
      const estUsd = hasTokens ? Math.max(0, serverEstUsd) : 0;

      if (normalizedHour < joinHourMs) {
        prejoinBuckets.push({ index, normalizedHour, source, model, inputTokens, outputTokens, cacheReadTokens, thinkingTokens, steps, estUsd });
        continue;
      }
      if (normalizedHour < minHour) minHour = normalizedHour;
      if (normalizedHour > maxHour) maxHour = normalizedHour;
      normalizedBuckets.push({
        index,
        normalizedHour,
        source,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        thinkingTokens,
        steps,
        estUsd,
      });
    }

    // Family branch: keep the device's latest self-check for the admin view (sent only when it changed).
    const deviceDiag = sanitizeDeviceDiag(body.client?.diag);
    // Is it the released code, with the hooks in place? Whatever does not match is kept as evidence (after the writes).
    const integrityFindings = deviceDiag ? await checkClientIntegrity(db, deviceDiag) : [];
    // A client that changed how it counts (1.0.14: copied Side Question steps billed once) may replace its stored
    // totals once. See counting.mjs.
    const recountDecision = await decideRecount(db, { body, member, deviceId, deviceDiag, accountStatus, clientVersion: incomingClientVer });
    const recountMode = recountDecision.recount;
    let recountReducedUsd = 0;
    let recountReducedSteps = 0;

    const writeStmts = [];
    for (const pb of prejoinBuckets) {
      writeStmts.push({
        sql: recountMode ? REPLACE_PREJOIN_BUCKET_SQL : UPSERT_PREJOIN_BUCKET_SQL,
        params: [member.id, deviceId, pb.normalizedHour, pb.source, pb.model, pb.inputTokens, pb.outputTokens, pb.cacheReadTokens, pb.thinkingTokens, pb.steps, pb.estUsd, now],
      });
    }
    const acceptedCount = normalizedBuckets.length + prejoinBuckets.length + keptOutIndexes.size;
    const rollbackFindings = [];
    const increasedPools = new Set();
    const bypassIncreasedPools = new Set();
    let bypassHasUnclassified = false;
    // Models the board cannot place in a pool yet (e.g. "Model #1562"): what they added, for a notice instead of an alert.
    const bypassUnknownModels = new Set();
    let bypassUnknownSteps = 0;
    let bypassUnknownUsd = 0;
    const prevMemberLastSeenAt = Number(member.last_seen_at) || 0;
    let addedSteps = 0;
    let addedTokens = 0;
    let addedUsd = 0;
    let maxIncreasedBucketHour = 0;

    // Check existing buckets for monotonic rollback attempts (1 SELECT covering the sync range)
    if (normalizedBuckets.length > 0) {
      const existingRows = await db.all(
        'SELECT bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd FROM usage_buckets WHERE member_id = ? AND device_id = ? AND bucket_hour_ms >= ? AND bucket_hour_ms <= ?',
        [member.id, deviceId, minHour, maxHour],
      );
      const existingMap = new Map();
      // Rows stored under an older name of the same model ("Model #1557" before 1557 was known as Gemini Helium): the
      // client's figure for that hour replaces them, so the hour is not counted under both names.
      const aliasMap = new Map();
      for (const r of existingRows || []) {
        existingMap.set(`${r.bucket_hour_ms}|${r.source}|${r.model}`, r);
        const name = normalizeModelName(r.model);
        if (name === r.model) continue;
        const aliasKey = `${r.bucket_hour_ms}|${r.source}|${name}`;
        aliasMap.set(aliasKey, [...(aliasMap.get(aliasKey) || []), r]);
      }

      for (const nb of normalizedBuckets) {
        const bucketKey = `${nb.normalizedHour}|${nb.source}|${nb.model}`;
        const aliases = aliasMap.get(bucketKey) || [];
        const ex = existingMap.get(bucketKey) || aliases[0];
        const prevTok = ex
          ? Number(ex.input_tokens || 0) + Number(ex.output_tokens || 0) + Number(ex.cache_read_tokens || 0)
          : 0;
        const prevSteps = ex ? Number(ex.steps || 0) : 0;
        const prevEstUsd = ex ? Number(ex.est_usd || 0) : 0;
        const curTok = nb.inputTokens + nb.outputTokens + nb.cacheReadTokens;
        const deltaSteps = Math.max(0, nb.steps - prevSteps);
        const deltaTok = Math.max(0, curTok - prevTok);
        const deltaUsd = Math.max(0, nb.estUsd - prevEstUsd);
        if (deltaSteps > 0 || deltaTok > 0 || deltaUsd > 0) {
          addedSteps += deltaSteps;
          addedTokens += deltaTok;
          addedUsd += deltaUsd;
          if (nb.normalizedHour > maxIncreasedBucketHour) maxIncreasedBucketHour = nb.normalizedHour;
          const bpk = classifyQuotaPoolForModel(normalizeModelName(nb.model));
          if (bpk) bypassIncreasedPools.add(bpk);
          else {
            bypassHasUnclassified = true;
            bypassUnknownModels.add(nb.model);
            bypassUnknownSteps += deltaSteps;
            bypassUnknownUsd += deltaUsd;
          }
        }
        if (curTok >= prevTok + 1000 || nb.estUsd >= prevEstUsd + 0.05) {
          const pk = classifyQuotaPoolForModel(normalizeModelName(nb.model));
          if (pk) increasedPools.add(pk);
        }
        if (ex) {
          const stepDrop = nb.steps < Number(ex.steps || 0);
          const inDrop = nb.inputTokens < Number(ex.input_tokens || 0);
          const outDrop = nb.outputTokens < Number(ex.output_tokens || 0);
          const cacheDrop = nb.cacheReadTokens < Number(ex.cache_read_tokens || 0);
          const thinkingDrop = nb.thinkingTokens < Number(ex.thinking_tokens || 0);
          if (stepDrop || inDrop || outDrop || cacheDrop || thinkingDrop) {
            const prevUsd = estimateUsageUsd({
              model: nb.model,
              input: Number(ex.input_tokens || 0),
              output: Number(ex.output_tokens || 0),
              cacheRead: Number(ex.cache_read_tokens || 0),
              customPricing: settings.customPricing || null,
              pricingCache: settings.pricingCache || null,
              useLocalSources: false,
              fallback: true,
            });
            if (recountMode) {
              // Expected under a recount: this is what the corrected counting takes off.
              // Both sides priced now: the stored est_usd may date from older rates.
              recountReducedUsd += Math.max(0, prevUsd - nb.estUsd);
              recountReducedSteps += Math.max(0, Number(ex.steps || 0) - nb.steps);
            } else rollbackFindings.push({
              index: nb.index,
              hourMs: nb.normalizedHour,
              model: nb.model,
              prevSteps: Number(ex.steps || 0),
              nextSteps: nb.steps,
              prevUsd,
              nextUsd: nb.estUsd,
            });
          }
        }

        writeStmts.push({
          sql: recountMode ? REPLACE_BUCKET_SQL : UPSERT_BUCKET_SQL,
          params: [
            member.id,
            deviceId,
            nb.normalizedHour,
            nb.source,
            nb.model,
            nb.inputTokens,
            nb.outputTokens,
            nb.cacheReadTokens,
            nb.thinkingTokens,
            nb.steps,
            nb.estUsd,
            now,
          ],
        });
        for (const a of aliases) {
          writeStmts.push({
            sql: 'DELETE FROM usage_buckets WHERE member_id = ? AND device_id = ? AND bucket_hour_ms = ? AND source = ? AND model = ?',
            params: [member.id, deviceId, nb.normalizedHour, nb.source, a.model],
          });
        }
      }
    }

    // Check zero-PII device odometer for local DB deletion / history wipe
    // (skipped while paused on a mismatched non-family Google account)
    let odometerShrinkSummary = null;
    let sessionWipeSummary = null;
    let sessionWipeSeverity = 'warn';
    let hasOdometerDbDrop = false;
    // Conversations were deleted on the device since its last sync. That is everybody's right and changes nothing here:
    // what was reported stays counted. A member whose tools create and delete conversations all day collected 13
    // high-risk records in one morning while the pool matched their reports to a fifth of a point (2026-12-25). So a
    // deletion is kept for the record (info: no flag, no alert), and only losing half of all history stands out (warn).
    let chatsDeleted = false;
    let historyLostPart = 0;
    if (!unverifiedHostedTotals && accountStatus !== 'mismatch' && body.odometer && typeof body.odometer === 'object') {
      const dbFiles = Math.max(0, Math.floor(Number(body.odometer.dbFiles) || 0));
      const allTimeSteps = Math.max(0, Math.floor(Number(body.odometer.allTimeSteps) || 0));
      const allTimeTokens = Math.max(0, Math.floor(Number(body.odometer.allTimeTokens) || 0));
      let prevOdo = null;
      try {
        prevOdo = await db.get(
          'SELECT max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens, session_watermarks_json FROM device_odometers WHERE member_id = ? AND device_id = ?',
          [member.id, deviceId],
        );
      } catch {
        prevOdo = await db.get(
          'SELECT max_db_files, max_all_time_steps, max_all_time_tokens, last_db_files, last_all_time_steps, last_all_time_tokens FROM device_odometers WHERE member_id = ? AND device_id = ?',
          [member.id, deviceId],
        );
      }

      const maxDb = Number(prevOdo?.max_db_files || 0);
      const maxSteps = Number(prevOdo?.max_all_time_steps || 0);
      const prevLastDb = Number(prevOdo?.last_db_files ?? maxDb);
      const prevLastSteps = Number(prevOdo?.last_all_time_steps ?? maxSteps);

      if (prevOdo && !recountMode) {
        const dbDrop = maxDb - dbFiles;
        const stepDrop = maxSteps - allTimeSteps;
        const freshDbDrop = prevLastDb - dbFiles;
        const freshStepDrop = prevLastSteps - allTimeSteps;
        chatsDeleted = freshDbDrop >= 1;
        historyLostPart = prevLastSteps > 0 ? freshStepDrop / prevLastSteps : 0;

        // Require real conversation DB deletion (>=2 files w/ >=10 steps, or >=1 file w/ >=25 steps)
        // OR a large step disappearance (>=50 steps AND >=2% of all-time steps) when DB count is unchanged.
        // Avoid raw token-drop triggers because cacheRead makes a single normal turn 200k-400k+ tokens.
        const belowMaxDb = (dbDrop >= 2 && stepDrop >= 10) || (dbDrop >= 1 && stepDrop >= 25);
        const freshDbShrink = freshDbDrop >= 1 && freshStepDrop >= 5;
        hasOdometerDbDrop = belowMaxDb && freshDbShrink;

        const belowMaxStepsOnly = stepDrop >= 50 && (maxSteps > 0 ? stepDrop / maxSteps >= 0.02 : true);
        const freshStepsOnly = freshStepDrop >= 50;
        const hasOdometerStepWipe = !hasOdometerDbDrop && belowMaxStepsOnly && freshStepsOnly;

        if (hasOdometerDbDrop || hasOdometerStepWipe) {
          const recentOdoShrink = historyLostPart < MASS_DELETION_PART
            ? await db.get(
                `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'odometer.shrink' AND detected_at >= ? LIMIT 1`,
                [member.id, deviceId, now - 6 * 60 * 60_000],
              )
            : null;
          if (!recentOdoShrink) {
            odometerShrinkSummary = hasOdometerDbDrop
              ? `${member.name} 本机保存的历史对话文件变少了（对话文件 ${prevLastDb} -> ${dbFiles} 个，累计轮次 ${prevLastSteps} -> ${allTimeSteps}）。可能原因：手动删除了聊天会话、清理了本地缓存或重装客户端。已上报到服务端的历史统计不受影响。`
              : `${member.name} 本机历史对话累计记录大幅减少（对话文件仍为 ${dbFiles} 个，累计轮次 ${prevLastSteps} -> ${allTimeSteps}）。可能原因：批量清理或删改了旧对话内容，或旧版客户端触发了长会话压缩。已上报到服务端的历史统计不受影响。`;
          }
        }
      }

      const sessEval = evaluateSessionWatermarks({
        prevJson: recountMode ? null : (prevOdo?.session_watermarks_json || null),
        incomingSessions: body.sessionWatermarks,
        now,
      });
      if (sessEval.vanishedCount > 0) chatsDeleted = true;
      if (!odometerShrinkSummary && (sessEval.vanishedCount > 0 || sessEval.shrunkenCount > 0)) {
        const recentSess = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'session.wipe' AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, now - 6 * 3_600_000],
        );
        if (!recentSess) {
          const parts = [];
          if (sessEval.vanishedCount > 0) parts.push(`${sessEval.vanishedCount} 个近期活跃会话消失（共 ${sessEval.vanishedSteps} 轮）`);
          if (sessEval.shrunkenCount > 0) parts.push(`${sessEval.shrunkenCount} 个会话步数异常减少（共减少 ${sessEval.shrunkenSteps} 轮）`);
          // A conversation that is still there but shorter was edited. One that is gone was deleted.
          if (sessEval.shrunkenCount > 0) {
            sessionWipeSeverity = 'high';
            sessionWipeSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 检测到单会话记录异常：${parts.join('，')}。即使总步数看似不变或增加，单条历史对话删除也会被匿名会话里程表捕获；已上报到服务端的统计不受影响。`;
          } else {
            sessionWipeSeverity = 'info';
            sessionWipeSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 移除了 ${sessEval.vanishedCount} 个近期对话（共 ${sessEval.vanishedSteps} 轮），通常为侧边栏正常清理；已上报到服务端的统计不受影响。`;
          }
        }
      }

      writeStmts.push({
        sql: recountMode ? RESET_ODOMETER_SQL : UPSERT_ODOMETER_SQL,
        params: [
          member.id,
          deviceId,
          dbFiles,
          allTimeSteps,
          allTimeTokens,
          dbFiles,
          allTimeSteps,
          allTimeTokens,
          normalizedBuckets.length > 0 ? now : null,
          sessEval.nextJson,
          now,
        ],
      });
    }

    // Log integrity events (stored server-side, never overwritable by client).
    // UPSERT_BUCKET_SQL always preserves high-water MAX() values silently; only escalate to a
    // visible risk event / webhook when the rollback is corroborated by DB deletion or represents
    // a material loss (so normal IDE compaction/retry drift never spams false-positive alerts).
    const integrityBlockedCount = rollbackFindings.length;
    let isMaterialRollback = false;
    let rollbackAlertSummary = '';
    if (rollbackFindings.length > 0) {
      const scored = rollbackFindings.map((f) => {
        const usdDrop = Math.max(0, (Number(f.prevUsd) || 0) - (Number(f.nextUsd) || 0));
        const dropRatio = f.prevUsd > 0 ? usdDrop / f.prevUsd : 0;
        const stepDrop = Math.max(0, (Number(f.prevSteps) || 0) - (Number(f.nextSteps) || 0));
        return { ...f, usdDrop, dropRatio, stepDrop };
      });
      scored.sort((a, b) => b.usdDrop - a.usdDrop || b.stepDrop - a.stepDrop);
      const sample = scored[0];
      const totalUsdDrop = scored.reduce((acc, f) => acc + f.usdDrop, 0);
      isMaterialRollback =
        hasOdometerDbDrop ||
        (sample.usdDrop >= 3.0 && sample.dropRatio >= 0.5) ||
        (scored.length >= 2 && totalUsdDrop >= 5.0);

      if (isMaterialRollback) {
        const hourLabel = fmtBoardHourZh(sample.hourMs, settings.timezoneOffsetMin);
        const moreNote = scored.length > 1 ? `，共涉及 ${scored.length} 个时段` : '';
        const severity = chatsDeleted ? 'info' : 'high';
        const causeNote = chatsDeleted
          ? '同一次上报里本机删掉了对话，属于正常清理。'
          : '这次上报里没有删除对话，数值却变小了，原因不明。';
        const candidateSummary = `${member.name} 在 ${hourLabel} 时段的 ${sample.model} 用量记录变小了（从 $${sample.prevUsd.toFixed(2)} / ${sample.prevSteps} 轮 变为 $${sample.nextUsd.toFixed(2)} / ${sample.nextSteps} 轮${moreNote}）。${causeNote}系统已自动保留原数值，不会少算已用额度。`;
        const recentRollbacks =
          ((await db.all(
            `SELECT id, summary, severity, detected_at FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'bucket.rollback' AND detected_at >= ? ORDER BY detected_at DESC LIMIT 20`,
            [member.id, deviceId, now - 24 * 60 * 60_000],
          )) || [])
            // What deletions explain must not use up the room for what nothing explains.
            .filter((r) => severity === 'info' || r.severity !== 'info');
        const sameHourLogged = recentRollbacks.some((r) => String(r.summary || '').includes(hourLabel));
        const dailyCapReached = recentRollbacks.length >= 3;
        if (!sameHourLogged && !dailyCapReached) {
          if (severity !== 'info') rollbackAlertSummary = candidateSummary;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              'bucket.rollback',
              severity,
              candidateSummary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }
    const odometerSeverity = chatsDeleted && historyLostPart < MASS_DELETION_PART ? 'info' : 'warn';
    if (odometerShrinkSummary) {
      writeStmts.push({
        sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [
          randomId('int'),
          member.id,
          member.name,
          deviceId,
          'odometer.shrink',
          odometerSeverity,
          odometerShrinkSummary.slice(0, 400),
          now,
        ],
      });
    }
    if (sessionWipeSummary) {
      writeStmts.push({
        sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [
          randomId('int'),
          member.id,
          member.name,
          deviceId,
          'session.wipe',
          sessionWipeSeverity,
          sessionWipeSummary.slice(0, 400),
          now,
        ],
      });
    }

    const clientKind = body.client?.kind === 'extension' ? 'extension' : 'cli';
    const clientVersion = String(body.client?.version || '').slice(0, 24);
    const clientPlatform = normalizeClientPlatform(body.client?.platform);
    const syncIp = extractClientIp(request);
    const syncGeo = extractClientGeo(request);

    // Detect client payload tamper signatures (zero-token billed steps / implausibly shrunken tokens-per-step)
    let payloadAnomalySummary = '';
    if (accountStatus !== 'mismatch' && normalizedBuckets.length > 0) {
      let batchSteps = 0;
      let batchTokens = 0;
      let zeroTokenHighStepBucket = null;
      for (const nb of normalizedBuckets) {
        const bTok = nb.inputTokens + nb.outputTokens + nb.cacheReadTokens;
        batchSteps += nb.steps;
        batchTokens += bTok;
        if (nb.steps >= 5 && bTok === 0 && !zeroTokenHighStepBucket) {
          zeroTokenHighStepBucket = nb;
        }
      }
      const avgTokPerStep = batchSteps > 0 ? Math.round(batchTokens / batchSteps) : 0;
      if (zeroTokenHighStepBucket || (batchSteps >= 10 && avgTokPerStep < 150)) {
        const recentAnom = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'payload.anomaly' AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, now - 6 * 3_600_000],
        );
        if (!recentAnom) {
          payloadAnomalySummary = zeroTokenHighStepBucket
            ? `${member.name} 的设备 #${deviceId.slice(-4)} 上报了 ${zeroTokenHighStepBucket.steps} 轮 ${zeroTokenHighStepBucket.model} 对话但 Token 数为 0，疑似本地篡改或清空了 Token 统计。`
            : `${member.name} 的设备 #${deviceId.slice(-4)} 上报了 ${batchSteps} 轮对话但总 Token 仅 ${batchTokens}（平均 ${avgTokPerStep} Tokens/轮，远低于正常水平），疑似本地按比例缩水上报数据。`;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              'payload.anomaly',
              'high',
              payloadAnomalySummary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }

    // Detect client version downgrade on the same device & client kind (e.g. rolling back to bypass checks).
    // Logged as info, not risk: with auto-update an older copy still on the machine (the npm-installed one a member
    // types commands into, or a worker started just before the upgrade) can report its older version once. A device
    // that really stays on an old build already shows as "待更新" on the board.
    let observation;
    let versionDowngradeSummary = '';
    if (clientVersion) {
      try {
        const prevDev = await db.get(
          `SELECT d.client_kind, d.client_version, b.blocked_at, b.block_revision, b.success_at, b.success_version FROM (SELECT ? AS member_id, ? AS device_id) k
           LEFT JOIN member_devices d USING (member_id, device_id)
           LEFT JOIN device_version_state b USING (member_id, device_id)`,
          [member.id, deviceId],
        );
        observation = prevDev;
        if (
          prevDev &&
          prevDev.client_kind === clientKind &&
          prevDev.client_version &&
          compareSemverStr(clientVersion, prevDev.client_version) < 0
        ) {
          const recentDown = await db.get(
            `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'version.downgrade' AND detected_at >= ? LIMIT 1`,
            [member.id, deviceId, now - 24 * 3_600_000],
          );
          if (!recentDown) {
            versionDowngradeSummary = `${member.name} 的设备 #${deviceId.slice(-4)}（${clientKind === 'extension' ? '插件' : 'CLI'}）版本从 v${prevDev.client_version} 回退至 v${clientVersion}，可能是手动降级或使用了修改版客户端。`;
            writeStmts.push({
              sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              params: [
                randomId('int'),
                member.id,
                member.name,
                deviceId,
                'version.downgrade',
                'info',
                versionDowngradeSummary.slice(0, 400),
                now,
              ],
            });
          }
        }
      } catch {
        // Ignore when member_devices table is unavailable during partial migration.
      }
    }

    writeStmts.push({
      sql: 'UPDATE members SET last_seen_at = ?, last_client_kind = ?, last_client_version = ?, last_email_hash = COALESCE(?, last_email_hash), last_account_status = ? WHERE id = ?',
      params: [now, clientKind, clientVersion, reportedEmailHash, accountStatus, member.id],
    });
    if (deviceDiag) {
      writeStmts.push({ sql: UPSERT_DEVICE_DIAG_SQL, params: [member.id, deviceId, JSON.stringify(deviceDiag), now] });
    }
    if (accountStatus === 'mismatch') {
      writeStmts.push({ sql: MARK_DEVICE_MISMATCH_SQL, params: [member.id, deviceId, now, now] });
    }
    writeStmts.push({
      sql: UPSERT_MEMBER_DEVICE_SQL,
      params: [
        member.id,
        deviceId,
        clientPlatform,
        clientKind,
        clientVersion,
        syncIp,
        syncGeo.country,
        syncGeo.city,
        now,
        now,
      ],
    });
    writeStmts.push(
      ...deviceIpStatements({ memberId: member.id, deviceId, ip: syncIp, country: syncGeo.country, city: syncGeo.city, now }),
      // Which account this device was on, and when: evidence for the owner's unclaimed-drop report.
      ...deviceAccountStatements({ memberId: member.id, deviceId, status: accountStatus, now }),
    );

    // High-water MAX() values are always preserved in `usage_buckets`. Only withhold coverage
    // (`usageThroughAt`) on a live material rollback touching the current hour, so deleting an
    // old conversation or mild IDE compaction drift never freezes device coverage for 31 days.
    const currentHourMs = Math.floor(now / 3_600_000) * 3_600_000;
    const allRollbacksPastHour = rollbackFindings.length > 0 && rollbackFindings.every((f) => f.hourMs < currentHourMs);
    const blockingRollbackCount =
      rollbackFindings.length > 0 && isMaterialRollback && !allRollbacksPastHour ? rollbackFindings.length : 0;

    const usageThroughAt = unverifiedHostedTotals
      ? null
      : acceptedCoverage(body, { accountStatus, count: acceptedCount, blocked: blockingRollbackCount, now });
    if (usageThroughAt !== null) {
      writeStmts.push({
        sql: `INSERT INTO device_sync_coverage (member_id, device_id, through_at) VALUES (?, ?, ?)
              ON CONFLICT(member_id, device_id) DO UPDATE SET through_at=MAX(through_at, excluded.through_at)`,
        params: [member.id, deviceId, usageThroughAt],
      });
    }
    const lastBatchOfSync = body.incompleteSync === undefined ? usageThroughAt !== null : body.incompleteSync === false;
    let recountSettledNow = false;
    if (recountMode) {
      recountSettledNow = lastBatchOfSync && usageThroughAt !== null;
      writeStmts.push(...countingWrites({ member, deviceId, reducedUsd: recountReducedUsd, reducedSteps: recountReducedSteps, finalize: recountSettledNow, now }));
    } else if (recountDecision.declined && lastBatchOfSync) {
      recountSettledNow = true;
      writeStmts.push(...countingWrites({ member, deviceId, reducedUsd: 0, reducedSteps: 0, finalize: true, now }));
    }
    let masterQuotaUpdated = false;
    const normSubQuota = normalizeSubscriptionQuotaPayload(body.subscriptionQuota, now);
    if (normSubQuota) {
      // Never allow member sync payloads to spoof `source: "manual"` and bypass observedAt monotonic guards.
      normSubQuota.source = 'sync';
      const isMismatch = accountStatus === 'mismatch';
      const isExplicitMaster = Boolean(body.subscriptionQuota?.isMasterExplicit);
      const incomingQuotaHash = String(body.subscriptionQuota?.emailHash || '').trim().toLowerCase();
      const validIncomingHash = /^[a-f0-9]{64}$/.test(incomingQuotaHash) ? incomingQuotaHash : '';
      const boundHash = String(member.expected_email_hash || '').trim().toLowerCase();
      const quotaVerifiedForBound = Boolean(
        boundHash && (validIncomingHash ? validIncomingHash === boundHash : accountStatus === 'verified'),
      );
      const canWriteMemberQuota = boundHash ? quotaVerifiedForBound : !isMismatch;
      const canWriteMasterQuota = boundHash ? quotaVerifiedForBound : (!isMismatch || isExplicitMaster);
      const safeLabel = normSubQuota.accountLabel || member.email_hint || member.name || '';
      const memberRowSource = boundHash ? 'sync-verified' : member.role === 'manager' ? 'sync' : 'sync-unbound';
      // The archive keeps every family-account reading, exactly as the device sent it, for later disputes.
      if (quotaVerifiedForBound || (!boundHash && member.role === 'manager' && canWriteMasterQuota)) {
        try {
          await archiveQuotaReading(db, normSubQuota, { memberId: member.id, deviceId, now });
        } catch {
          // The archive must never fail a sync.
        }
      }
      if (canWriteMemberQuota) {
        writeStmts.push({
          sql: UPSERT_SUBSCRIPTION_QUOTA_SQL,
          params: buildSubscriptionQuotaParams(
            `member:${member.id}`,
            member.id,
            { ...normSubQuota, accountLabel: safeLabel, source: memberRowSource },
            now,
          ),
        });
        if (member.role === 'member' && quotaVerifiedForBound) {
          masterQuotaUpdated = true;
        }
      }
      if (member.role === 'manager' && canWriteMasterQuota) {
        writeStmts.push({
          sql: UPSERT_SUBSCRIPTION_QUOTA_SQL,
          params: buildSubscriptionQuotaParams(
            'master',
            member.id,
            { ...normSubQuota, accountLabel: safeLabel, source: 'sync' },
            now,
          ),
        });
        masterQuotaUpdated = true;
      }
    }

    // Detect locked member bypassing local client PreInvocation hook (3-min grace after lock activation)
    let lockBypassSummary = '';
    if (
      accountStatus !== 'mismatch' &&
      addedSteps >= 1 &&
      (addedUsd >= 0.05 || addedTokens >= 2000)
    ) {
      const LOCK_BYPASS_GRACE_MS = 3 * 60_000;
      const AUTO_LOCK_TOLD_GRACE_MS = 10 * 60_000;
      const lockToldAtMs = await lockToldAt(db, member.id);
      const rawLockMode = normalizeMemberLockMode(member.lock_mode);
      const lockUntilMs = Number(member.lock_until) || null;
      const manualLockedNow = rawLockMode === 'locked' && (!lockUntilMs || lockUntilMs > now);
      const manualUnlockedNow = rawLockMode === 'unlocked' && (!lockUntilMs || lockUntilMs > now);
      const lockedAtMs = Number(member.locked_at) || 0;
      let bypassKindLabel = '';
      // Under a one-pool lock, only models the board does not know went up: it cannot tell which pool they use (the
      // client may well have let them through as the other pool), so that is a notice, not a bypass. (12-19: lastboor,
      // locked on Claude, used Gemini Helium while the board still knew it only as "Model #1557".)
      let bypassUnknownOnly = false;

      if (
        manualLockedNow &&
        (!lockedAtMs || (now >= lockedAtMs + LOCK_BYPASS_GRACE_MS && maxIncreasedBucketHour + 3_600_000 > lockedAtMs))
      ) {
        bypassKindLabel = '管理员手动锁定';
      } else if (
        !manualUnlockedNow &&
        member.role !== 'manager' &&
        normalizeOverQuotaAction(settings.overQuotaAction) === 'auto-lock' &&
        // Its client was told a while ago and has synced since, so what is new now was used after that (lock-told.mjs).
        // The wait covers one long answer that was already being written.
        lockToldAtMs > 0 &&
        now - lockToldAtMs >= AUTO_LOCK_TOLD_GRACE_MS &&
        prevMemberLastSeenAt >= lockToldAtMs &&
        maxIncreasedBucketHour + 3_600_000 > lockToldAtMs
      ) {
        const preBoard = await buildBoardPayload(db, { period: 'today', envDefaults, now });
        const preMember = (preBoard.members || []).find((m) => m.id === member.id) || null;
        const preCaps = await computeMemberCapsSnapshot(db, member, settings, now);
        const preLock = evaluateMemberLockState({
          member,
          settings,
          quotaMode: preBoard.summary.quotaMode,
          quotaStatus: preMember ? preMember.quotaStatus : 'ok',
          quotaProvisional: Boolean(preMember?.quotaProvisional),
          quotaPct: preMember ? preMember.quotaPct : null,
          subscriptionUsage: preMember?.subscriptionUsage || null,
          capStatus: preCaps.capStatus,
          capReason: preCaps.capReason,
          resetAt: preBoard.summary.quotaResetAt || null,
          now,
        });
        if (preLock.locked) {
          const scopedPools = Array.isArray(preLock.lockedPools) && preLock.lockedPools.length > 0 ? preLock.lockedPools : null;
          const lockedPoolIncreased = !scopedPools || scopedPools.some((p) => bypassIncreasedPools.has(p));
          if (lockedPoolIncreased || bypassHasUnclassified) {
            bypassUnknownOnly = !lockedPoolIncreased;
            const poolScopeLabel = scopedPools?.length === 1
              ? (scopedPools[0] === 'thirdParty' ? 'Claude ' : 'Gemini ')
              : '';
            bypassKindLabel = preLock.source === 'auto-cap' ? '超限自动锁定' : `${poolScopeLabel}超额自动锁定`;
          }
        }
      }

      if (bypassKindLabel && bypassUnknownOnly) {
        const recentNotice = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'lock.unknown-model' AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, now - 6 * 3_600_000],
        );
        if (!recentNotice) {
          const models = [...bypassUnknownModels].slice(0, 3).join('、');
          const notice = `${member.name} 的设备 #${deviceId.slice(-4)} 在「${bypassKindLabel}」期间用了看板还不认识的模型（${models}，+${bypassUnknownSteps} 轮 / +$${roundUsd(bypassUnknownUsd).toFixed(2)}）。看板不知道它属于哪个额度池，所以不算绕过锁定；如果是新出的模型，收录后会自动归入对应的池。`;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [randomId('int'), member.id, member.name, deviceId, 'lock.unknown-model', 'info', notice.slice(0, 400), now],
          });
        }
      } else if (bypassKindLabel) {
        const recentBypass = await db.get(
          `SELECT id FROM integrity_events WHERE member_id = ? AND device_id = ? AND kind = 'lock.bypassed' AND detected_at >= ? LIMIT 1`,
          [member.id, deviceId, now - 6 * 3_600_000],
        );
        if (!recentBypass) {
          lockBypassSummary = `${member.name} 的设备 #${deviceId.slice(-4)} 在处于「${bypassKindLabel}」状态期间仍新增消费（+${addedSteps} 轮 / +$${roundUsd(addedUsd).toFixed(2)}），疑似手动禁用/删除了本地 Hook 绕过客户端锁定，或通过未安装 Hook 的入口继续使用。`;
          writeStmts.push({
            sql: 'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            params: [
              randomId('int'),
              member.id,
              member.name,
              deviceId,
              'lock.bypassed',
              'high',
              lockBypassSummary.slice(0, 400),
              now,
            ],
          });
        }
      }
    }

    const prevMasterQuota = masterQuotaUpdated ? await loadMasterSubscriptionQuota(db, now) : null;
    await runBatchedWrites(db, writeStmts);
    if (recountMode && recountSettledNow) {
      // What the recount took off, for the owner (info only: an expected one-off after the upgrade).
      try {
        const totals = await loadDeviceCounting(db, member.id, deviceId);
        if (Number(totals?.reduced_steps) > 0) await db.run(
          'INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [randomId('int'), member.id, member.name, deviceId, 'counting.recount', 'info', recountSummary(member, deviceId, totals).slice(0, 400), now],
        );
      } catch {}
    }
    if (integrityFindings.length) {
      await recordClientIntegrity(db, { member, deviceId, diag: deviceDiag, findings: integrityFindings, settings, now, fetchFn });
    }
    const accepted = acceptedCount;

    if (!masterQuotaUpdated && accountStatus !== 'mismatch' && increasedPools.size > 0) {
      await invalidateOverlappingSoloSamples(db, {
        memberId: member.id,
        prevLastSeenAt: prevMemberLastSeenAt,
        pools: [...increasedPools],
        now,
      });
    }

    if (masterQuotaUpdated) {
      const { masterSubscriptionQuota, outliers } = await loadAllSubscriptionQuotas(db, now);
      await maybeAlertQuotaOutliers({
        db,
        outliers,
        triggeringMember: member,
        settings,
        now,
        fetchFn,
      });
      try {
        await confirmQuotaOutliers({ db, reading: normSubQuota, confirmingMember: member, outliers, now });
      } catch {
        // Clearing a false alarm must never fail a sync.
      }
      await recordPoolChanges(db, prevMasterQuota, masterSubscriptionQuota);
      await recordQuotaReadings(db, masterSubscriptionQuota, { memberId: member.id, now });
      await maybeAlertLowMasterQuota({ db, masterQuota: masterSubscriptionQuota, settings, now, fetchFn });
    }

    const capSnap = await computeMemberCapsSnapshot(db, member, settings, now);

    // Fire deduped integrity webhook alerts
    if (payloadAnomalySummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:payload:${member.id}:${deviceId}:${capSnap.dateKey}`,
        kind: 'integrity.payload_anomaly',
        title: `[${settings.boardTitle}] 检测到异常用量数据上报`,
        message: payloadAnomalySummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId },
        now,
        fetchFn,
      });
    }
    if (versionDowngradeSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:downgrade:${member.id}:${deviceId}:${capSnap.dateKey}`,
        kind: 'integrity.version_downgrade',
        title: `[${settings.boardTitle}] 检测到成员客户端版本回退`,
        message: versionDowngradeSummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId, clientVersion },
        now,
        fetchFn,
      });
    }
    if (rollbackAlertSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:rollback:${member.id}:${capSnap.dateKey}`,
        kind: 'integrity.rollback',
        title: `[${settings.boardTitle}] 检测到历史用量记录异常减少（已自动保留原值）`,
        message: rollbackAlertSummary,
        settings,
        payload: { memberName: member.name, rollbackCount: rollbackFindings.length },
        now,
        fetchFn,
      });
    }
    if (odometerShrinkSummary && odometerSeverity !== 'info') {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:odometer:${member.id}:${capSnap.dateKey}`,
        kind: 'integrity.odometer',
        title: `[${settings.boardTitle}] 检测到成员本地对话记录减少`,
        message: odometerShrinkSummary,
        settings,
        payload: { memberName: member.name },
        now,
        fetchFn,
      });
    }
    if (sessionWipeSummary && sessionWipeSeverity !== 'info') {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:session-wipe:${member.id}:${deviceId}:${capSnap.dateKey}`,
        kind: 'integrity.session_wipe',
        title: `[${settings.boardTitle}] 检测到单个历史会话被删除或篡改`,
        message: sessionWipeSummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId },
        now,
        fetchFn,
      });
    }
    if (lockBypassSummary) {
      await sendDedupedAlert({
        db,
        alertKey: `integrity:lock-bypass:${member.id}:${deviceId}:${capSnap.dateKey}`,
        kind: 'integrity.lock_bypassed',
        title: `[${settings.boardTitle}] 被锁定成员绕过客户端拦截继续使用`,
        message: lockBypassSummary,
        settings,
        payload: { memberId: member.id, memberName: member.name, deviceId, addedSteps, addedUsd: roundUsd(addedUsd) },
        now,
        fetchFn,
      });
    }

    const todayBoard = await buildBoardPayload(db, { period: 'today', envDefaults, now });
    const todayMember = (todayBoard.members || []).find((m) => m.id === member.id) || null;
    const syncResetAt =
      todayMember?.subscriptionUsage?.[todayMember?.limitingQuotaPool || 'gemini']?.resetAt ||
      todayBoard.summary.quotaResetAt ||
      null;
    const effectiveMemberLock = seatState.departed ? { locked: false, source: 'none', mode: 'auto', rawMode: 'auto', reason: '' } : evaluateMemberLockState({
      member,
      settings,
      quotaMode: todayBoard.summary.quotaMode,
      quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
      quotaProvisional: Boolean(todayMember?.quotaProvisional),
      quotaPct: todayMember ? todayMember.quotaPct : null,
      subscriptionUsage: todayMember?.subscriptionUsage || null,
      capStatus: capSnap.capStatus,
      capReason: capSnap.capReason,
      resetAt: syncResetAt,
      now,
    });

    // Fire deduped cap alerts across daily, weekly, and cycle scopes
    const capAlerts = [
      {
        status: capSnap.dailyStatus,
        scope: 'daily',
        keySuffix: capSnap.dateKey,
        labelZh: '日约定上限',
        used: capSnap.dailyUsedUsd,
        cap: capSnap.dailyCapUsd,
        pct: capSnap.dailyPct,
      },
      {
        status: capSnap.weeklyStatus,
        scope: 'weekly',
        keySuffix: capSnap.weekKey,
        labelZh: '近 7 天约定上限',
        used: capSnap.weeklyUsedUsd,
        cap: capSnap.weeklyCapUsd,
        pct: capSnap.weeklyPct,
      },
      {
        status: capSnap.cycleStatus,
        scope: 'cycle',
        keySuffix: capSnap.cycleKey,
        labelZh: '本周期约定上限',
        used: capSnap.cycleUsedUsd,
        cap: capSnap.cycleCapUsd,
        pct: capSnap.cyclePct,
      },
    ];

    for (const ca of capAlerts) {
      if (ca.status !== 'over' && ca.status !== 'warn') continue;
      const isOver = ca.status === 'over';
      const capLockNote =
        isOver && effectiveMemberLock.locked && effectiveMemberLock.source === 'auto-cap'
          ? '（已自动在客户端锁定该成员）'
          : '';
      await sendDedupedAlert({
        db,
        alertKey: `cap:${ca.scope}:${member.id}:${ca.keySuffix}:${ca.status}`,
        kind: `cap.${ca.scope}.${ca.status}`,
        title: `[${settings.boardTitle}] ${ca.labelZh}${isOver ? '已超' : '预警'}`,
        message: `${member.name} ${ca.labelZh}已消耗 $${ca.used.toFixed(2)} / $${ca.cap.toFixed(2)} (${ca.pct}%)${capLockNote}`,
        settings,
        payload: { memberName: member.name, scope: ca.scope, ...capSnap },
        now,
        fetchFn,
      });
    }

    // Fire deduped percentage-quota alert when subscription / pool / custom quota triggers warn or over
    // In subscription mode, when a fresh quota snapshot arrives, evaluate all active members so idle
    // members pushed over their weekly share are alerted immediately without waiting for their own sync.
    const isSubQuotaMode = todayBoard.summary.quotaMode === 'subscription';
    if (masterQuotaUpdated) {
      await reportQuotaChange({ db, board: todayBoard, prevMasterQuota, settings, now, fetchFn });
    }
    const quotaAlertTargets = isSubQuotaMode && (masterQuotaUpdated || usageThroughAt !== null)
      ? (todayBoard.members || [])
      : todayMember
        ? [todayMember]
        : [];
    await maybeAlertMemberQuotaThresholds({
      db,
      todayBoard,
      targetMembers: quotaAlertTargets,
      settings,
      dateKey: capSnap.dateKey,
      weekKey: capSnap.weekKey,
      now,
      fetchFn,
    });

    // Every sync may settle an unclaimed quota drop (a reading, or a device catching up): the records are refreshed
    // every few minutes, after the response where the runtime allows it. Never fails the sync.
    const evidenceRefresh = maybeRefreshQuotaEvidence(db, { settings, now, fetchFn });
    if (defer) defer(evidenceRefresh);
    else await evidenceRefresh;

    // Legacy uploaders withhold coverage after any incomplete ACK, even on their final batch.
    const finalBatch = body.incompleteSync === undefined
      ? usageThroughAt !== null
      : body.incompleteSync === false;
    const version = safeVersion(clientVersion);
    if (version && observation && finalBatch &&
        !unverifiedHostedTotals && accountStatus !== 'mismatch' && !integrityBlockedCount && accepted === buckets.length) {
      // Compare the observed revision as well as time: two requests can start in the same millisecond.
      await db.run(`INSERT INTO device_version_state (member_id, device_id, success_version, success_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(member_id, device_id) DO UPDATE SET
          success_version=excluded.success_version, success_at=excluded.success_at
        WHERE block_revision=? AND excluded.success_at > COALESCE(blocked_at,0)
          AND excluded.success_at >= COALESCE(success_at,0)`,
        [member.id, deviceId, version, now, observation.block_revision ?? 0]);
    }
    // Legacy v0.6.43–v0.7.2 clients refused to confirm `integrityBlocked` buckets in `pending-buckets.json`,
    // trapping them in a permanent 15-minute backoff loop after deleting even a single chat. Once MAX()
    // has safely preserved high-water totals and coverage is accepted (outside 426 recovery), report
    // `integrityBlocked: 0` to those legacy clients so they drain their stuck queue immediately.
    const isVersionRecovering = Boolean(
      observation?.blocked_at && (!observation.success_at || observation.blocked_at > observation.success_at),
    );
    const isLegacyRollbackLoopClient = Boolean(
      integrityBlockedCount > 0 &&
        blockingRollbackCount === 0 &&
        usageThroughAt !== null &&
        !isVersionRecovering &&
        version &&
        compareSemverStr(version, '0.6.43') >= 0 &&
        compareSemverStr(version, '0.7.3') < 0,
    );
    const reportedIntegrityBlocked = isLegacyRollbackLoopClient ? 0 : integrityBlockedCount;
    await noteLockTold(db, member.id, effectiveMemberLock.locked && effectiveMemberLock.source !== 'manual', now);
    return jsonRes({
      ok: true,
      acceptedBuckets: accepted,
      // Counting revision the board holds for this device (the client stops recounting once it matches its own).
      ...(body.countingRev !== undefined
        ? { countingRev: recountSettledNow || recountDecision.settle && !recountMode && !recountDecision.declined ? SERVER_COUNTING_REV : Number(recountDecision.row?.rev) || 0 }
        : {}),
      ...(accepted > 0 && accepted < buckets.length ? { acceptedBucketIndexes: [...normalizedBuckets.concat(prejoinBuckets).map((b) => b.index), ...keptOutIndexes] } : {}),
      pausedByAccountMismatch: accountStatus === 'mismatch',
      masterQuotaUpdated,
      masterSubscriptionQuota: todayBoard.masterSubscriptionQuota,
      integrityBlocked: reportedIntegrityBlocked,
      ...(reportedIntegrityBlocked ? { integrityBlockedBucketIndexes: rollbackFindings.map((r) => r.index) } : {}),
      ...(isLegacyRollbackLoopClient ? { highWaterPreserved: integrityBlockedCount } : {}),
      usageThroughAt,
      syncMode: body.syncMode === 'delta' ? 'delta' : 'full',
      syncedAt: now,
      serverVersion: SERVER_VERSION,
      minClientVersion: minClientVer,
      overQuotaAction: normalizeOverQuotaAction(settings.overQuotaAction),
      boardUrl: inferPublicOrigin(request, publicBaseUrl),
      member: {
        id: member.id,
        name: member.name,
        role: member.role === 'manager' ? 'manager' : 'member',
        expectedEmailHash,
        accountBound: Boolean(expectedEmailHash),
        accountStatus,
        quotaMode: todayBoard.summary.quotaMode,
        quotaPct: todayMember ? todayMember.quotaPct : null,
        isAutoQuota: todayMember ? todayMember.isAutoQuota : true,
        sharePct: todayMember ? todayMember.sharePct : 0,
        poolUsedPct: todayMember ? todayMember.poolUsedPct : 0,
        quotaUsedPct: todayMember ? todayMember.quotaUsedPct : 0,
        quotaStatus: todayMember ? todayMember.quotaStatus : 'ok',
        quotaProvisional: Boolean(todayMember?.quotaProvisional),
        limitingQuotaPool: todayMember ? todayMember.limitingQuotaPool : null,
        resetAt: syncResetAt,
        lock: effectiveMemberLock,
        budget: memberPoolBudget(todayMember, { settings, member }),
        ...capSnap,
      },
      syncIntervalSeconds: clampSyncIntervalSeconds(settings.syncIntervalSeconds),
      family: await buildFamilyFeed(db, member, { envDefaults, fetchFn, now, defer }),
      pool: {
        quotaMode: todayBoard.summary.quotaMode,
        poolTotalCredits: todayBoard.summary.poolTotalCredits,
        poolUsedPct: todayBoard.summary.poolUsedPct,
        todayUsd: todayBoard.summary.totalUsd,
        todayCapUsd: todayBoard.summary.totalCapUsd,
        onlineCount: todayBoard.summary.onlineCount,
        memberCount: todayBoard.summary.memberCount,
      },
    });
  }

  return null;
}
