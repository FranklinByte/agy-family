// Admin console REST routes (/api/admin/* — strict same-origin, zero wildcard CORS).

import { deviceVersionReports } from '../version-reports.mjs';
import { encodeInviteUri } from '../../../core/src/invite.mjs';
import { clampSyncIntervalSeconds } from '../../../core/src/sync-interval-policy.mjs';
import { safeVersion } from '../../../core/src/version-recovery.mjs';
import { sharedClientBuilds } from '../client-download.mjs';
import { DIAG_REQUEST_MAX_AGE_MS, loadDeviceDiagnostics, sanitizeDeviceDiag, sanitizeDiagReport } from '../device-diag.mjs';
import { loadDeviceIpHistory } from '../device-ips.mjs';
import { sanitizeQuotaWeights } from '../stats/quota-weights.mjs';
import { recordUsageMarks } from '../stats/quota-marks.mjs';
import { SERVER_READER_DEVICE } from '../stats/quota-timeline.mjs';
import { ackIncidents, buildEvidence, keepEvidenceNow, keepRemovedMember, listIncidents, listRemovedMembers, loadRemovedMember, noteReaderSuccess, recordReaderFailure } from '../stats/account-incidents.mjs';
import { listDailyChecks, maybeRunDailyChecks } from '../stats/quota-daily-check.mjs';
import { REMOVED_USAGE_KEEP_MS, ackQuotaEvidence, archiveQuotaReading, loadQuotaReadingLog, maybeRefreshQuotaEvidence, recordQuotaReadings, refreshQuotaEvidence } from '../stats/quota-audit.mjs';
import { createNotice, deleteNotice, listNoticesForAdmin, sanitizeNoticeInput, updateNotice } from '../notices.mjs';
import { randomId, randomToken, sha256Hex } from '../crypto.mjs';
import {
  adminJsonRes,
  ALLOWED_SETTINGS_KEYS,
  buildSubscriptionQuotaParams,
  inferPublicOrigin,
  normalizeMinClientVersionSetting,
  parseMemberEmailInput,
  parseQuotaPctInput,
  readJsonBody,
  RECENT_CLIENT_VERSIONS,
  resolveEffectiveMinClientVersion,
  runBatchedWrites,
  safeDecodeURIComponent,
  SERVER_VERSION,
  UPSERT_SUBSCRIPTION_QUOTA_SQL,
} from '../http-utils.mjs';
import {
  compareSemverStr,
  maybeAlertLowMasterQuota,
  maybeAlertMemberQuotaThresholds,
  reportQuotaChange,
} from '../quota-alerts.mjs';
import { MAX_FAMILY_MEMBERS } from '../schema.mjs';
import {
  buildAdminAuditDiagnostics,
  buildBoardPayload,
  buildEffectivePricingTable,
  checkOfflineMembersAndAlert,
  computeCreditsReconciliation,
  computeMemberCapsSnapshot,
  evaluateMemberLockState,
  getPeriodWindow,
  loadMasterSubscriptionQuota,
  loadSettings,
  normalizeMemberLockMode,
  normalizeSubscriptionQuotaPayload,
  resolveFamilyQuotas,
  sanitizeLockReason,
  syncServerPricingCache,
} from '../stats.mjs';
import { SEAT_SYNC_GRACE_MS } from '../seat-transfer.mjs';
import { deviceCoverageSql, recordPoolChanges } from '../usage-coverage.mjs';
import { dispatchWebhook, sendDedupedAlert, validateWebhookUrl } from '../webhooks.mjs';

function roundQuota1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function validateQuotaPctInput(rawVal) {
  if (rawVal === undefined) return { provided: false, value: undefined, error: '' };
  if (rawVal === null || (typeof rawVal === 'string' && rawVal.trim() === '')) {
    return { provided: true, value: null, error: '' };
  }
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n < 0) {
    return { provided: true, value: null, error: '配额比例必须为 0 到 100 之间的有效数字。' };
  }
  if (n > 100) {
    return { provided: true, value: null, error: '单个成员配额比例不能超过 100%。' };
  }
  return { provided: true, value: parseQuotaPctInput(n), error: '' };
}

function sumPinnedQuota(rows, excludeId = null) {
  let sum = 0;
  for (const r of rows || []) {
    if (!r || !r.active) continue;
    if (excludeId && r.id === excludeId) continue;
    if (r.quota_pct !== null && r.quota_pct !== undefined && r.quota_pct !== '') {
      const n = Number(r.quota_pct);
      if (Number.isFinite(n) && n >= 0) sum += n;
    }
  }
  return roundQuota1(sum);
}

const UPGRADE_COOLDOWN_MS = 30_000;
const upgradeCooldownByDb = new WeakMap();

function sanitizeAdminSettings(settings) {
  const deployHookUrl = String(settings?.deployHookUrl || '').trim();
  return {
    ...settings,
    deployHookUrl,
    deployHookToken: '',
    deployHookConfigured: Boolean(deployHookUrl),
    deployHookTokenConfigured: Boolean(String(settings?.deployHookToken || '').trim()),
  };
}

export async function handleAdminRoute({ request, url, path, now, ctx }) {
  if (!path.startsWith('/api/admin/')) return null;

  const { db, publicBaseUrl, envDefaults, fetchFn, auth, defer, runtime = 'node', serverVersion = SERVER_VERSION } = ctx;
  const authErr = await auth.requireAdmin(request, now, url);
  if (authErr) return authErr;

  if (request.method === 'GET' && path === '/api/admin/overview') {
    const settings = await loadSettings(db, envDefaults);
    const membersRows = await db.all(
      "SELECT id, name, role, color, quota_pct, expected_email_hash, email_hint, email_address, last_account_status, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, last_seen_at, last_client_kind, last_client_version, lock_mode, lock_reason, lock_until, locked_at, left_at, successor_id FROM members ORDER BY CASE WHEN role = 'manager' THEN 0 ELSE 1 END, created_at ASC",
    );
    const resolvedQuotas = resolveFamilyQuotas((membersRows || []).filter((m) => m.active));
    const overviewBoard = await buildBoardPayload(db, { period: 'today', envDefaults, now });
    const boardMemberById = new Map((overviewBoard.members || []).map((bm) => [bm.id, bm]));
    let deviceRows = [];
    try {
      deviceRows = await db.all(deviceCoverageSql);
    } catch {
      deviceRows = [];
    }
    const deviceDiagnostics = await loadDeviceDiagnostics(db);
    const deviceIps = await loadDeviceIpHistory(db);
    // Devices that reported (self-check or detailed report) but never completed a sync are listed too.
    const listedDevices = new Set((deviceRows || []).map((d) => `${d.member_id}\u0000${d.device_id}`));
    for (const key of deviceDiagnostics.keys()) {
      if (listedDevices.has(key)) continue;
      const [memberId, deviceId] = key.split('\u0000');
      const entry = deviceDiagnostics.get(key);
      (deviceRows = deviceRows || []).push({ member_id: memberId, device_id: deviceId, client_version: entry.diag?.build || '', last_seen_at: entry.updatedAt, platform: '', neverSynced: true });
    }
    let diagRequests = new Map();
    try {
      const reqRows = await db.all('SELECT member_id, requested_at FROM diag_requests');
      diagRequests = new Map((reqRows || []).filter((r) => now - Number(r.requested_at) < DIAG_REQUEST_MAX_AGE_MS).map((r) => [r.member_id, Number(r.requested_at)]));
    } catch {
      diagRequests = new Map();
    }
    const devicesByMember = new Map();
    for (const d of deviceRows || []) {
      const list = devicesByMember.get(d.member_id) || [];
      const diagEntry = deviceDiagnostics.get(`${d.member_id}\u0000${d.device_id}`);
      list.push({
        ...(diagEntry?.diag ? { diag: diagEntry.diag, diagAt: diagEntry.updatedAt } : {}),
        ...(diagEntry?.reportAt ? { reportAt: diagEntry.reportAt } : {}),
        deviceId: d.device_id,
        platform: d.platform || '',
        clientKind: d.client_kind || '',
        clientVersion: d.client_version || '',
        lastIp: d.last_ip || '',
        lastCountry: d.last_country || '',
        lastCity: d.last_city || '',
        ipHistory: deviceIps.get(`${d.member_id}\u0000${d.device_id}`) || [],
        lastSeenAt: d.last_seen_at || null,
        firstSeenAt: d.first_seen_at || null,
        usageThroughAt: d.through_at || null,
        ...(d.neverSynced ? { neverSynced: true } : {}),
      });
      devicesByMember.set(d.member_id, list);
    }

    const effectiveMinClientVersion = resolveEffectiveMinClientVersion(settings.minClientVersion);
    const reports = await deviceVersionReports(db, effectiveMinClientVersion);
    const versionDeviceCounts = new Map();
    const versionSet = new Set([SERVER_VERSION, ...RECENT_CLIENT_VERSIONS]);
    for (const d of deviceRows || []) {
      const ver = safeVersion(d.client_version);
      if (ver) {
        versionSet.add(ver);
        versionDeviceCounts.set(ver, (versionDeviceCounts.get(ver) || 0) + 1);
      }
    }
    for (const m of membersRows || []) {
      const ver = safeVersion(m.last_client_version);
      if (ver) versionSet.add(ver);
    }
    const configuredPinnedVer = safeVersion(settings.minClientVersion);
    if (configuredPinnedVer) versionSet.add(configuredPinnedVer);
    const clientVersionOptions = Array.from(versionSet)
      .filter((ver) => safeVersion(ver))
      .sort((a, b) => compareSemverStr(b, a))
      .map((version) => ({
        version,
        deviceCount: versionDeviceCounts.get(version) || 0,
        isServerLatest: version === SERVER_VERSION,
      }));
    const members = await Promise.all((membersRows || []).map(async (m) => {
      const q = resolvedQuotas.get(m.id);
      const bm = boardMemberById.get(m.id) || null;
      const mCaps = m.active ? await computeMemberCapsSnapshot(db, m, settings, now) : { capStatus: 'ok', capReason: '' };
      const mResetAt = bm?.subscriptionUsage?.[bm?.limitingQuotaPool || 'gemini']?.resetAt || overviewBoard.summary.quotaResetAt || null;
      const lock = evaluateMemberLockState({
        member: m,
        settings,
        quotaMode: overviewBoard.summary.quotaMode,
        quotaStatus: bm ? bm.quotaStatus : 'ok',
        quotaProvisional: Boolean(bm?.quotaProvisional),
        quotaPct: q ? q.quotaPct : null,
        subscriptionUsage: bm?.subscriptionUsage || null,
        capStatus: mCaps.capStatus,
        capReason: mCaps.capReason,
        resetAt: mResetAt,
        now,
      });
      return {
        ...m,
        expected_email_hash: m.expected_email_hash || null,
        account_bound: Boolean(m.expected_email_hash),
        account_status: m.expected_email_hash ? m.last_account_status || 'unknown' : 'unbound',
        effective_quota_pct: q ? q.quotaPct : 0,
        is_auto_quota: q ? q.isAutoQuota : m.quota_pct === null || m.quota_pct === undefined,
        lock,
        versionReports: reports.get(m.id) || [],
        devices: devicesByMember.get(m.id) || [],
        // Handed the seat on (seat-transfer.mjs): to whom.
        ...(m.left_at ? { successor_name: (membersRows || []).find((r) => r.id === m.successor_id)?.name || null } : {}),
        ...(diagRequests.has(m.id) ? { diagRequestedAt: diagRequests.get(m.id) } : {}),
      };
    }));
    // Newest client builds, for the device status overview (which devices are behind).
    let clientBuilds = null;
    try {
      clientBuilds = await sharedClientBuilds({ db, repo: envDefaults.clientReleaseRepo, fetchFn, now, defer, wait: true });
    } catch {
      clientBuilds = null;
    }
    const snapshots = await db.all(
      'SELECT id, balance, note, recorded_at FROM credit_snapshots ORDER BY recorded_at DESC LIMIT 20',
    );
    const alerts = await db.all(
      'SELECT alert_key, kind, summary, sent_at FROM alert_log ORDER BY sent_at DESC LIMIT 20',
    );
    let integrityEvents = [];
    try {
      integrityEvents = await db.all(
        'SELECT id, member_id, member_name, kind, severity, summary, detected_at FROM integrity_events ORDER BY detected_at DESC LIMIT 30',
      );
    } catch {
      integrityEvents = [];
    }
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(db, now);
    const auditDiagnostics = await buildAdminAuditDiagnostics(db, {
      members,
      settings,
      masterSubscriptionQuota,
      integrityEvents,
      now,
    });
    return adminJsonRes({
      settings: sanitizeAdminSettings(settings),
      runtime,
      effectiveMinClientVersion,
      clientVersionOptions,
      serverVersion,
      pricingTable: buildEffectivePricingTable(settings),
      masterSubscriptionQuota,
      clientBuilds,
      members,
      maxMembers: MAX_FAMILY_MEMBERS,
      snapshots,
      alerts,
      integrityEvents,
      auditDiagnostics,
    });
  }

  if (request.method === 'POST' && path === '/api/admin/members') {
    const existingRows = await db.all('SELECT id, color, quota_pct, active, left_at FROM members');
    // Members who handed their seat on no longer hold one.
    if ((existingRows || []).filter((r) => !r.left_at).length >= MAX_FAMILY_MEMBERS) {
      return adminJsonRes(
        {
          error: `Google 家庭组最多支持 ${MAX_FAMILY_MEMBERS} 位成员（1 位家庭组管理员 + 5 位家庭成员）。`,
          maxMembers: MAX_FAMILY_MEMBERS,
        },
        400,
      );
    }

    const body = await readJsonBody(request);
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return adminJsonRes({ error: 'Member name is required.' }, 400);
    const role = body.role === 'manager' ? 'manager' : 'member';
    const defaultPalette = ['#0891b2', '#1f8a65', '#3b7dd8', '#8b5cf6', '#6366f1', '#64748b'];
    const usedColors = new Set((existingRows || []).map((r) => String(r.color || '').toLowerCase()));
    const nextAutoColor = defaultPalette.find((c) => !usedColors.has(c)) || defaultPalette[(existingRows || []).length % defaultPalette.length];
    const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? body.color : nextAutoColor;
    const quotaParsed = validateQuotaPctInput(body.quotaPct);
    if (quotaParsed.error) {
      return adminJsonRes({ error: quotaParsed.error }, 400);
    }
    const quotaPct = quotaParsed.provided ? quotaParsed.value : null;
    if (quotaPct !== null) {
      const otherPinnedSum = sumPinnedQuota(existingRows);
      const totalAfter = roundQuota1(otherPinnedSum + quotaPct);
      if (totalAfter > 100) {
        const availableQuotaPct = roundQuota1(Math.max(0, 100 - otherPinnedSum));
        return adminJsonRes(
          {
            error: `成员配额总计不能超过 100%（已有成员已分配 ${otherPinnedSum}%，当前最多还可分配 ${availableQuotaPct}%）。`,
            pinnedSum: otherPinnedSum,
            availableQuotaPct,
            requestedQuotaPct: quotaPct,
          },
          400,
        );
      }
    }
    const emailParsed = await parseMemberEmailInput(body.email);
    const expectedEmailHash = emailParsed.action === 'set' ? emailParsed.hash : null;
    const emailHint = emailParsed.action === 'set' ? emailParsed.hint : null;
    const emailAddress = emailParsed.action === 'set' ? emailParsed.email : null;
    const initAccountStatus = expectedEmailHash ? 'unknown' : 'unbound';
    const dailyCap = body.dailyCapUsd === null || body.dailyCapUsd === undefined ? null : Math.max(0, Number(body.dailyCapUsd));
    const weeklyCap = body.weeklyCapUsd === null || body.weeklyCapUsd === undefined ? null : Math.max(0, Number(body.weeklyCapUsd));
    const cycleCap = body.cycleCapUsd === null || body.cycleCapUsd === undefined ? null : Math.max(0, Number(body.cycleCapUsd));

    // Usage counts from the join time unless the admin names an earlier start (0 = all uploaded history).
    const usageFrom = parseUsageFrom(body.usageFrom) ?? null;
    const id = randomId('mem');
    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);

    const stmts = [];
    // Google Family Group rule: only one family manager per group.
    if (role === 'manager') {
      stmts.push({
        sql: "UPDATE members SET role = 'member' WHERE role = 'manager'",
        params: [],
      });
    }
    stmts.push({
      sql: `INSERT INTO members (id, name, role, color, token_hash, expected_email_hash, email_hint, email_address, last_account_status, quota_pct, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, usage_from)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        id,
        name,
        role,
        color,
        tokenHash,
        expectedEmailHash,
        emailHint,
        emailAddress,
        initAccountStatus,
        quotaPct,
        dailyCap,
        weeklyCap,
        cycleCap,
        now,
        usageFrom,
      ],
    });
    await runBatchedWrites(db, stmts);

    const settings = await loadSettings(db, envDefaults);
    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: expectedEmailHash || '',
    });

    return adminJsonRes(
      {
        ok: true,
        member: {
          id,
          name,
          role,
          color,
          quotaPct,
          accountBound: Boolean(expectedEmailHash),
          emailHint,
          emailAddress,
          dailyCapUsd: dailyCap,
          weeklyCapUsd: weeklyCap,
          cycleCapUsd: cycleCap,
        },
        token,
        inviteUri,
      },
      201,
    );
  }

  // Ask a member's devices for a detailed diagnostic report; each device answers once after its next turn.
  const diagnoseMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/diagnose$/);
  if (diagnoseMatch && (request.method === 'POST' || request.method === 'DELETE')) {
    const id = safeDecodeURIComponent(diagnoseMatch[1]);
    const exists = await db.get('SELECT id FROM members WHERE id = ? AND active = 1', [id]);
    if (!exists) return adminJsonRes({ error: 'Member not found.' }, 404);
    if (request.method === 'DELETE') {
      await db.run('DELETE FROM diag_requests WHERE member_id = ?', [id]);
      return adminJsonRes({ ok: true, requestedAt: null });
    }
    await db.run('INSERT INTO diag_requests (member_id, requested_at) VALUES (?, ?) ON CONFLICT (member_id) DO UPDATE SET requested_at = excluded.requested_at', [id, now]);
    return adminJsonRes({ ok: true, requestedAt: now });
  }

  // One device's latest self-check and detailed report.
  const reportMatch = path.match(/^\/api\/admin\/devices\/([^/]+)\/([^/]+)\/report$/);
  if (reportMatch && request.method === 'GET') {
    const memberId = safeDecodeURIComponent(reportMatch[1]);
    const deviceId = safeDecodeURIComponent(reportMatch[2]);
    let row = null;
    try {
      row = await db.get('SELECT diag_json, updated_at, report_json, report_at FROM device_diagnostics WHERE member_id = ? AND device_id = ?', [memberId, deviceId]);
    } catch {
      row = null;
    }
    if (!row) return adminJsonRes({ error: 'No diagnostics for this device.' }, 404);
    const parse = (text, fn) => {
      try {
        return text ? fn(JSON.parse(text)) : null;
      } catch {
        return null;
      }
    };
    return adminJsonRes({
      memberId,
      deviceId,
      diag: parse(row.diag_json, sanitizeDeviceDiag),
      diagAt: Number(row.updated_at) || null,
      report: parse(row.report_json, sanitizeDiagReport),
      reportAt: Number(row.report_at) || null,
    });
  }

  const rotateMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/rotate$/);
  if (request.method === 'POST' && rotateMatch) {
    const id = safeDecodeURIComponent(rotateMatch[1]);
    const member = await db.get(
      'SELECT id, name, color, expected_email_hash, email_hint FROM members WHERE id = ?',
      [id],
    );
    if (!member) return adminJsonRes({ error: 'Member not found.' }, 404);

    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);
    await runBatchedWrites(db, [
      { sql: 'UPDATE members SET token_hash = ? WHERE id = ?', params: [tokenHash, id] },
      { sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] },
      { sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] },
    ]);

    const settings = await loadSettings(db, envDefaults);
    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: member.name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: member.expected_email_hash || '',
    });
    return adminJsonRes({
      ok: true,
      member: { id: member.id, name: member.name, color: member.color, emailHint: member.email_hint || null },
      token,
      inviteUri,
    });
  }

  if (request.method === 'PUT' && path === '/api/admin/members/quotas') {
    const body = await readJsonBody(request);
    const items = Array.isArray(body?.items) ? body.items : null;
    if (!items || items.length === 0 || items.length > MAX_FAMILY_MEMBERS * 2) {
      return adminJsonRes({ error: '请提供有效的成员配额列表。' }, 400);
    }
    const existingRows = await db.all('SELECT id, quota_pct, active FROM members');
    const byId = new Map((existingRows || []).map((r) => [r.id, r]));
    const updates = new Map();
    for (const item of items) {
      const mid = String(item?.id || '').trim();
      if (!mid || !byId.has(mid)) {
        return adminJsonRes({ error: `未找到成员：${mid || '(empty)'}` }, 404);
      }
      const parsed = validateQuotaPctInput(item.quotaPct);
      if (parsed.error) {
        return adminJsonRes({ error: parsed.error }, 400);
      }
      updates.set(mid, parsed.provided ? parsed.value : null);
    }
    let totalPinned = 0;
    for (const r of existingRows || []) {
      if (!r.active) continue;
      const nextQ = updates.has(r.id) ? updates.get(r.id) : r.quota_pct;
      if (nextQ !== null && nextQ !== undefined && nextQ !== '') {
        const n = Number(nextQ);
        if (Number.isFinite(n) && n >= 0) totalPinned += n;
      }
    }
    totalPinned = roundQuota1(totalPinned);
    if (totalPinned > 100) {
      const overBy = roundQuota1(totalPinned - 100);
      return adminJsonRes(
        {
          error: `成员配额总计不能超过 100%（本次调整后总计 ${totalPinned}%，超出 ${overBy}%）。`,
          pinnedSum: totalPinned,
          overBy,
        },
        400,
      );
    }
    const stmts = Array.from(updates.entries()).map(([mid, q]) => ({
      sql: 'UPDATE members SET quota_pct = ? WHERE id = ?',
      params: [q, mid],
    }));
    if (stmts.length) await runBatchedWrites(db, stmts);
    return adminJsonRes({ ok: true, updated: stmts.length, pinnedSum: totalPinned });
  }

  // Seat transfer (车位转让, seat-transfer.mjs): the member leaves and a new member takes their seat, with the same
  // share and limits; the week's usage so far counts against the seat. Answers with the new member's invite, like
  // adding a member.
  const transferMatch = path.match(/^\/api\/admin\/members\/([^/]+)\/transfer$/);
  if (request.method === 'POST' && transferMatch) {
    const fromId = safeDecodeURIComponent(transferMatch[1]);
    const from = await db.get('SELECT * FROM members WHERE id = ?', [fromId]);
    if (!from) return adminJsonRes({ error: 'Member not found.' }, 404);
    if (!from.active || from.left_at) return adminJsonRes({ error: '只能转让在用成员的车位（已停用或已下车的不行）。' }, 400);
    if (from.role === 'manager') return adminJsonRes({ error: '主号的车位不能转让。' }, 400);
    const body = await readJsonBody(request);
    const name = String(body.name || '').trim().slice(0, 40);
    if (!name) return adminJsonRes({ error: '请填写接替成员的名字。' }, 400);
    const taken = await db.get('SELECT id FROM members WHERE active = 1 AND lower(name) = lower(?)', [name]);
    if (taken) return adminJsonRes({ error: '已有同名的在用成员，请换一个名字。' }, 400);
    const emailParsed = await parseMemberEmailInput(body.email === '' ? undefined : body.email);
    const expectedEmailHash = emailParsed.action === 'set' ? emailParsed.hash : null;
    if (expectedEmailHash && from.expected_email_hash && String(from.expected_email_hash).toLowerCase() === expectedEmailHash) {
      return adminJsonRes({ error: '接替成员的 Gmail 和下车成员的相同：同一个账号不用转让车位。' }, 400);
    }
    const emailHint = emailParsed.action === 'set' ? emailParsed.hint : null;
    const emailAddress = emailParsed.action === 'set' ? emailParsed.email : null;
    const color = /^#[0-9a-fA-F]{6}$/.test(String(body.color || '')) ? body.color : from.color;
    const id = randomId('mem');
    const token = randomToken('agf');
    const tokenHash = await sha256Hex(token);
    await runBatchedWrites(db, [
      {
        // Same share and limits as the seat had; usage counts from now (earlier hours go to the pre-join archive).
        sql: `INSERT INTO members (id, name, role, color, token_hash, expected_email_hash, email_hint, email_address, last_account_status, quota_pct, daily_cap_usd, weekly_cap_usd, cycle_cap_usd, active, created_at, usage_from)
              VALUES (?, ?, 'member', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        params: [id, name, color, tokenHash, expectedEmailHash, emailHint, emailAddress, expectedEmailHash ? 'unknown' : 'unbound',
          from.quota_pct ?? null, from.daily_cap_usd ?? null, from.weekly_cap_usd ?? null, from.cycle_cap_usd ?? null, now, now],
      },
      // The one leaving keeps their history; their token may still send hours up to now for a day.
      { sql: 'UPDATE members SET active = 0, left_at = ?, successor_id = ? WHERE id = ?', params: [now, id, from.id] },
      { sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [from.id] },
      { sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [from.id] },
    ]);
    const settings = await loadSettings(db, envDefaults);
    const origin = inferPublicOrigin(request, publicBaseUrl);
    const inviteUri = encodeInviteUri({
      url: origin,
      token,
      memberName: name,
      boardTitle: settings.boardTitle,
      viewKey: settings.boardViewKey || '',
      expectedEmailHash: expectedEmailHash || '',
    });
    return adminJsonRes(
      {
        ok: true,
        member: { id, name, role: 'member', color, quotaPct: from.quota_pct ?? null, accountBound: Boolean(expectedEmailHash), emailHint, emailAddress },
        from: { id: from.id, name: from.name, leftAt: now, syncUntil: now + SEAT_SYNC_GRACE_MS },
        token,
        inviteUri,
      },
      201,
    );
  }

  const memberMatch = path.match(/^\/api\/admin\/members\/([^/]+)$/);
  if (memberMatch) {
    const id = safeDecodeURIComponent(memberMatch[1]);
    if (request.method === 'PATCH') {
      const existing = await db.get('SELECT * FROM members WHERE id = ?', [id]);
      if (!existing) return adminJsonRes({ error: 'Member not found.' }, 404);
      const body = await readJsonBody(request);
      if (existing.left_at && body.active) {
        return adminJsonRes({ error: '这位成员已下车、车位已转让，不能直接恢复；如需再加入，请新建成员。' }, 400);
      }
      const nextName = body.name !== undefined ? String(body.name).trim().slice(0, 40) || existing.name : existing.name;
      const nextRole =
        body.role !== undefined
          ? body.role === 'manager'
            ? 'manager'
            : 'member'
          : existing.role === 'manager'
            ? 'manager'
            : 'member';
      const nextColor =
        body.color !== undefined && /^#[0-9a-fA-F]{6}$/.test(String(body.color)) ? body.color : existing.color;
      const quotaParsed = validateQuotaPctInput(body.quotaPct);
      if (quotaParsed.error) {
        return adminJsonRes({ error: quotaParsed.error }, 400);
      }
      const nextQuotaPct = quotaParsed.provided ? quotaParsed.value : existing.quota_pct;
      const nextDaily = body.dailyCapUsd === undefined ? existing.daily_cap_usd : body.dailyCapUsd === null ? null : Math.max(0, Number(body.dailyCapUsd));
      const nextWeekly = body.weeklyCapUsd === undefined ? existing.weekly_cap_usd : body.weeklyCapUsd === null ? null : Math.max(0, Number(body.weeklyCapUsd));
      const nextCycle = body.cycleCapUsd === undefined ? existing.cycle_cap_usd : body.cycleCapUsd === null ? null : Math.max(0, Number(body.cycleCapUsd));
      const nextActive = body.active === undefined ? existing.active : body.active ? 1 : 0;

      const quotaOrActivationChanging = quotaParsed.provided || (Boolean(nextActive) && !existing.active);
      if (quotaOrActivationChanging && nextActive && nextQuotaPct !== null && nextQuotaPct !== undefined) {
        const allMembers = await db.all('SELECT id, quota_pct, active FROM members');
        const otherPinnedSum = sumPinnedQuota(allMembers, id);
        const totalAfter = roundQuota1(otherPinnedSum + Number(nextQuotaPct));
        if (totalAfter > 100) {
          const availableQuotaPct = roundQuota1(Math.max(0, 100 - otherPinnedSum));
          const actionMsg =
            !quotaParsed.provided && !existing.active
              ? `无法恢复该成员：其已指定配额 ${nextQuotaPct}% 将使总配额达到 ${totalAfter}%（超过 100%），请先将其配额调至 ${availableQuotaPct}% 以内后再恢复。`
              : `成员配额总计不能超过 100%（其他成员已分配 ${otherPinnedSum}%，当前最多可设为 ${availableQuotaPct}%）。`;
          return adminJsonRes(
            {
              error: actionMsg,
              pinnedSum: otherPinnedSum,
              availableQuotaPct,
              requestedQuotaPct: Number(nextQuotaPct),
            },
            400,
          );
        }
      }

      let nextLockMode = normalizeMemberLockMode(existing.lock_mode);
      if (body.lockMode !== undefined) {
        const rawLm = String(body.lockMode || '').trim().toLowerCase();
        if (!['auto', 'locked', 'unlocked'].includes(rawLm)) {
          return adminJsonRes({ error: 'Invalid lockMode (expected auto, locked, or unlocked).' }, 400);
        }
        nextLockMode = rawLm;
      }
      let nextLockReason = existing.lock_reason || null;
      if (body.lockReason !== undefined) {
        const cleanedReason = sanitizeLockReason(body.lockReason);
        nextLockReason = cleanedReason || null;
      } else if (body.lockMode !== undefined && nextLockMode === 'auto') {
        nextLockReason = null;
      }
      let nextLockUntil = existing.lock_until ? Number(existing.lock_until) : null;
      if (body.lockDurationHours !== undefined) {
        const hrs = Number(body.lockDurationHours);
        nextLockUntil = Number.isFinite(hrs) && hrs > 0 ? Math.round(now + Math.min(8760, hrs) * 3_600_000) : null;
      } else if (body.lockUntil !== undefined) {
        if (body.lockUntil === null || body.lockUntil === '') {
          nextLockUntil = null;
        } else {
          const ts = Number(body.lockUntil);
          if (!Number.isFinite(ts) || ts <= 0) {
            return adminJsonRes({ error: 'Invalid lockUntil timestamp.' }, 400);
          }
          nextLockUntil = Math.round(ts);
        }
      } else if (body.lockMode !== undefined && nextLockMode === 'auto') {
        nextLockUntil = null;
      }
      let nextLockedAt = existing.locked_at ? Number(existing.locked_at) : null;
      if (nextLockMode === 'locked') {
        if (normalizeMemberLockMode(existing.lock_mode) !== 'locked' || !nextLockedAt) {
          nextLockedAt = now;
        }
      } else {
        nextLockedAt = null;
      }

      const emailParsed = await parseMemberEmailInput(body.email);
      let nextExpectedHash = existing.expected_email_hash || null;
      let nextEmailHint = existing.email_hint || null;
      let nextEmailAddress = existing.email_address || null;
      let nextAccountStatus = existing.last_account_status || (nextExpectedHash ? 'unknown' : 'unbound');
      if (emailParsed.action === 'clear') {
        nextExpectedHash = null;
        nextEmailHint = null;
        nextEmailAddress = null;
        nextAccountStatus = 'unbound';
      } else if (emailParsed.action === 'set') {
        nextExpectedHash = emailParsed.hash;
        nextEmailHint = emailParsed.hint;
        nextEmailAddress = emailParsed.email;
        const lastHash = existing.last_email_hash ? String(existing.last_email_hash).trim().toLowerCase() : '';
        nextAccountStatus = lastHash ? (lastHash === nextExpectedHash ? 'verified' : 'mismatch') : 'unknown';
      }

      const stmts = [];
      // Only later uploads follow a changed start; hours already stored stay where they are.
      const nextUsageFrom = parseUsageFrom(body.usageFrom);
      if (nextUsageFrom !== undefined) stmts.push({ sql: 'UPDATE members SET usage_from = ? WHERE id = ?', params: [nextUsageFrom, id] });
      if (nextRole === 'manager') {
        stmts.push({
          sql: "UPDATE members SET role = 'member' WHERE role = 'manager' AND id != ?",
          params: [id],
        });
      }
      stmts.push({
        sql: 'UPDATE members SET name = ?, role = ?, color = ?, expected_email_hash = ?, email_hint = ?, email_address = ?, last_account_status = ?, quota_pct = ?, daily_cap_usd = ?, weekly_cap_usd = ?, cycle_cap_usd = ?, active = ?, lock_mode = ?, lock_reason = ?, lock_until = ?, locked_at = ? WHERE id = ?',
        params: [
          nextName,
          nextRole,
          nextColor,
          nextExpectedHash,
          nextEmailHint,
          nextEmailAddress,
          nextAccountStatus,
          nextQuotaPct,
          nextDaily,
          nextWeekly,
          nextCycle,
          nextActive,
          nextLockMode,
          nextLockReason,
          nextLockUntil,
          nextLockedAt,
          id,
        ],
      });
      if (nextExpectedHash !== (existing.expected_email_hash || null)) {
        stmts.push({ sql: 'DELETE FROM device_odometers WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM device_sync_coverage WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM subscription_quotas WHERE scope = ?', params: [`member:${id}`] });
      }
      if (!nextActive) {
        stmts.push({ sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] });
        stmts.push({ sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] });
      }
      await runBatchedWrites(db, stmts);
      return adminJsonRes({
        ok: true,
        id,
        name: nextName,
        role: nextRole,
        quotaPct: nextQuotaPct,
        accountBound: Boolean(nextExpectedHash),
        emailHint: nextEmailHint,
        emailAddress: nextEmailAddress,
        accountStatus: nextAccountStatus,
        active: Boolean(nextActive),
        lockMode: nextLockMode,
        lockReason: nextLockReason,
        lockUntil: nextLockUntil,
        lockedAt: nextLockedAt,
      });
    }

    if (request.method === 'DELETE') {
      // What they did stays on record for the owner. If that fails, so does the deletion.
      await keepRemovedMember(db, id, { settings: await loadSettings(db, envDefaults), now });
      await runBatchedWrites(db, [
        // The last two weeks of their usage stay as nobody's: without them, what they used of the running week would be
        // billed to the others and even look like quota nobody claimed. Pruned later (quota-audit.mjs).
        { sql: 'DELETE FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms < ?', params: [id, now - REMOVED_USAGE_KEEP_MS] },
        { sql: 'DELETE FROM usage_buckets_prejoin WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_counting WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_odometers WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_sync_coverage WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM account_overrides WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_version_state WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM member_devices WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_diagnostics WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM notice_acks WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM notice_views WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_ip_history WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM device_account_log WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM diag_requests WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM subscription_quotas WHERE scope = ?', params: [`member:${id}`] },
        { sql: 'DELETE FROM web_sessions WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM web_tickets WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM integrity_events WHERE member_id = ?', params: [id] },
        { sql: 'DELETE FROM members WHERE id = ?', params: [id] },
      ]);
      try {
        await db.run('DELETE FROM quota_solo_samples WHERE member_id = ?', [id]);
      } catch {
        // Ignore when table not yet created.
      }
      return adminJsonRes({ ok: true, deleted: id });
    }
  }

  if (request.method === 'PATCH' && path === '/api/admin/settings') {
    const body = await readJsonBody(request);
    if (body && body.webhookUrl !== undefined) {
      const check = validateWebhookUrl(body.webhookUrl);
      if (!check.ok) return adminJsonRes({ error: check.error }, 400);
      body.webhookUrl = check.url;
    }
    if (body && body.deployHookUrl !== undefined) {
      const check = validateWebhookUrl(body.deployHookUrl);
      if (!check.ok) return adminJsonRes({ error: `部署 Hook 地址无效：${check.error}` }, 400);
      body.deployHookUrl = check.url;
      if (!check.url) body.deployHookToken = '';
    }
    if (body && body.clearDeployHookToken === true) {
      body.deployHookToken = '';
    } else if (body && body.deployHookToken !== undefined) {
      const tok = String(body.deployHookToken || '').trim().slice(0, 512);
      if (tok) body.deployHookToken = tok;
      else if (body.deployHookUrl !== '') delete body.deployHookToken;
    }
    if (body && body.poolTotalCredits !== undefined) {
      const n = Number(body.poolTotalCredits);
      body.poolTotalCredits = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    }
    if (body && body.monthlyPlanCost !== undefined) {
      const n = Number(body.monthlyPlanCost);
      body.monthlyPlanCost = Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
    }
    if (body && body.boardAccessMode !== undefined) {
      body.boardAccessMode = body.boardAccessMode === 'cli-only' ? 'cli-only' : 'public';
    }
    if (body && body.maskPublicEmail !== undefined) {
      body.maskPublicEmail = Boolean(body.maskPublicEmail);
    }
    if (body && body.maskPublicIp !== undefined) {
      body.maskPublicIp = Boolean(body.maskPublicIp);
    }
    if (body && body.monthlyPlanCurrency !== undefined) {
      const cur = String(body.monthlyPlanCurrency || 'USD').toUpperCase();
      body.monthlyPlanCurrency = ['USD', 'CNY', 'EUR', 'JPY'].includes(cur) ? cur : 'USD';
    }
    if (body && body.syncIntervalSeconds !== undefined) {
      body.syncIntervalSeconds = clampSyncIntervalSeconds(body.syncIntervalSeconds);
    }
    if (body && body.minClientVersion !== undefined) {
      const normalizedMin = normalizeMinClientVersionSetting(body.minClientVersion);
      if (normalizedMin === null) {
        return adminJsonRes(
          { error: `Invalid minClientVersion format (expected e.g. ${SERVER_VERSION}, latest, or empty).` },
          400,
        );
      }
      // Clients 1.0.0 to 1.0.19 take such a minimum for one they do not meet, whatever their version, and stop working.
      if (/^1\.0\.(?:1?\d)$/.test(String(normalizedMin))) {
        return adminJsonRes({ error: '最低版本要么留空，要么填 1.0.20 或更高：1.0.19 及以前的客户端会把 1.x 的门槛一律当成不达标，所有车友都会被拦住。' }, 400);
      }
      body.minClientVersion = normalizedMin;
    }
    if (body && body.splitByTimeFromMs !== undefined) {
      const raw = body.splitByTimeFromMs;
      if (raw !== null && !(Number.isFinite(Number(raw)) && Number(raw) >= 0)) {
        return adminJsonRes({ error: 'Invalid splitByTimeFromMs (expected a time in ms, 0, or null).' }, 400);
      }
      body.splitByTimeFromMs = raw === null ? null : Math.floor(Number(raw));
    }
    if (body && body.quotaWeights !== undefined) {
      const checked = sanitizeQuotaWeights(body.quotaWeights);
      if (!checked.ok) return adminJsonRes({ error: checked.error }, 400);
      body.quotaWeights = checked.value;
    }
    if (body && body.overQuotaAction !== undefined) {
      const rawAct = String(body.overQuotaAction || '').trim().toLowerCase();
      if (!['notify', 'auto-lock', 'manual-lock'].includes(rawAct)) {
        return adminJsonRes({ error: 'Invalid overQuotaAction (expected notify, auto-lock, or manual-lock).' }, 400);
      }
      body.overQuotaAction = rawAct;
    }
    const stmts = [];
    for (const [k, v] of Object.entries(body || {})) {
      if (!ALLOWED_SETTINGS_KEYS.has(k)) continue;
      stmts.push({
        sql: `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        params: [k, JSON.stringify(v), now],
      });
    }
    await runBatchedWrites(db, stmts);
    const updated = await loadSettings(db, envDefaults);
    return adminJsonRes({
      ok: true,
      settings: sanitizeAdminSettings(updated),
      effectiveMinClientVersion: resolveEffectiveMinClientVersion(updated.minClientVersion),
    });
  }

  if (request.method === 'POST' && path === '/api/admin/master-quota') {
    const body = await readJsonBody(request);
    const norm = normalizeSubscriptionQuotaPayload(body, now);
    if (!norm) {
      return adminJsonRes(
        { error: 'At least one valid subscription quota pool (gemini-5h / gemini-weekly / 3p-5h / 3p-weekly) is required.' },
        400,
      );
    }
    const mgr = await db.get(
      "SELECT id, expected_email_hash, email_address, email_hint, name FROM members WHERE role = 'manager' AND active = 1 LIMIT 1",
    );
    const incomingHashRaw = String(body?.emailHash || '').trim().toLowerCase();
    const incomingHash = /^[a-f0-9]{64}$/.test(incomingHashRaw) ? incomingHashRaw : '';
    const mgrHash = String(mgr?.expected_email_hash || '').trim().toLowerCase();
    if (mgrHash && incomingHash && incomingHash !== mgrHash) {
      return adminJsonRes(
        {
          error:
            'Master subscription quota rejected: active account emailHash does not match the board manager bound email.',
          code: 'MASTER_ACCOUNT_MISMATCH',
        },
        409,
      );
    }
    const normWithLabel = {
      ...norm,
      accountLabel: norm.accountLabel || mgr?.email_address || mgr?.email_hint || mgr?.name || '',
    };
    const prevMasterQuota = await loadMasterSubscriptionQuota(db, now);
    await db.run(
      UPSERT_SUBSCRIPTION_QUOTA_SQL,
      buildSubscriptionQuotaParams('master', mgr?.id || null, normWithLabel, now),
    );
    const settings = await loadSettings(db, envDefaults);
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(db, now);
    await recordPoolChanges(db, prevMasterQuota, masterSubscriptionQuota);
    await recordQuotaReadings(db, masterSubscriptionQuota, { memberId: mgr?.id || null, now });
    try {
      // A board without an owner among its members (board two) archives too: these readings decide the split.
      await archiveQuotaReading(db, normWithLabel, { memberId: mgr?.id || 'server-reader', deviceId: SERVER_READER_DEVICE, now });
      await recordUsageMarks(db, normWithLabel, { settings, now });
    } catch {
      // Neither may fail the update.
    }
    // Readings come every ten minutes: half of that, so none of them is skipped for being a second early.
    await maybeRefreshQuotaEvidence(db, { settings, now, fetchFn, everyMs: 5 * 60_000 });
    if (normWithLabel.source === 'server-agy') {
      try {
        await noteReaderSuccess(db, { settings, now });
      } catch (err) {
        console.error('[agy-family] account incident not closed:', err?.message || err);
      }
      await maybeRunDailyChecks(db, { settings, now });
    }
    await maybeAlertLowMasterQuota({ db, masterQuota: masterSubscriptionQuota, settings, now, fetchFn });
    if (masterSubscriptionQuota?.configured) {
      const todayBoard = await buildBoardPayload(db, { period: 'today', envDefaults, now });
      await reportQuotaChange({ db, board: todayBoard, prevMasterQuota, settings, now, fetchFn });
      if (todayBoard.summary.quotaMode === 'subscription') {
        const dayWin = getPeriodWindow('today', { now, timezoneOffsetMin: settings.timezoneOffsetMin });
        const weekWin = getPeriodWindow('7d', { now, timezoneOffsetMin: settings.timezoneOffsetMin });
        await maybeAlertMemberQuotaThresholds({
          db,
          todayBoard,
          targetMembers: todayBoard.members || [],
          settings,
          dateKey: dayWin.dateKey,
          weekKey: weekWin.dateKey,
          now,
          fetchFn,
        });
      }
    }
    return adminJsonRes({ ok: true, masterSubscriptionQuota });
  }

  if (request.method === 'DELETE' && path === '/api/admin/master-quota') {
    await runBatchedWrites(db, [{ sql: 'DELETE FROM subscription_quotas' }, { sql: 'DELETE FROM quota_pool_changes' }]);
    try {
      await db.run('DELETE FROM quota_solo_baselines');
    } catch {
      // Ignore when table not yet created.
    }
    const masterSubscriptionQuota = await loadMasterSubscriptionQuota(db, now);
    return adminJsonRes({ ok: true, masterSubscriptionQuota });
  }

  if (request.method === 'POST' && path === '/api/admin/credits') {
    const body = await readJsonBody(request);
    const balance = Number(body.balance);
    if (!Number.isFinite(balance) || balance < 0) {
      return adminJsonRes({ error: 'Valid non-negative balance is required.' }, 400);
    }
    const note = String(body.note || '').trim().slice(0, 120);
    const id = randomId('crd');
    await db.run(
      'INSERT INTO credit_snapshots (id, balance, note, recorded_at) VALUES (?, ?, ?, ?)',
      [id, balance, note, now],
    );

    const settings = await loadSettings(db, envDefaults);
    const members = await db.all(
      'SELECT id, name, active, last_seen_at, expected_email_hash, last_account_status FROM members WHERE active = 1',
    );
    const reconciliation = await computeCreditsReconciliation(db, members, settings);

    if (reconciliation.unattributedWarning) {
      const offlineStr = reconciliation.offlineDuringWindow.map((x) => x.name).join(', ') || '无';
      const zeroOnlineStr = (reconciliation.zeroReportedOnlineDuringWindow || []).map((x) => x.name).join(', ') || '无';
      await sendDedupedAlert({
        db,
        alertKey: `credits:unattributed:${id}`,
        kind: 'credits.unattributed',
        title: `[${settings.boardTitle}] 共享 AI Credits 对账异常`,
        message: `共享池减少 ${reconciliation.deltaCredits} Credits（约 $${reconciliation.expectedUsdFromDrop.toFixed(2)}），同窗口全员仅上报 $${reconciliation.reportedUsd.toFixed(2)}。期间离线：${offlineStr}；期间在线但 0 上报：${zeroOnlineStr}`,
        settings,
        payload: { snapshotId: id, reconciliation },
        now,
        fetchFn,
      });
    }

    return adminJsonRes({ ok: true, id, balance, note, recordedAt: now, reconciliation }, 201);
  }

  const creditDeleteMatch = path.match(/^\/api\/admin\/credits\/([^/]+)$/);
  if (request.method === 'DELETE' && creditDeleteMatch) {
    const id = safeDecodeURIComponent(creditDeleteMatch[1]);
    await db.run('DELETE FROM credit_snapshots WHERE id = ?', [id]);
    return adminJsonRes({ ok: true, deleted: id });
  }

  // Stretches where the family quota went down while nobody reported any usage, with the evidence; writes down any
  // new one for good (quota-audit.mjs) and returns every record kept so far.
  if (request.method === 'GET' && path === '/api/admin/quota-audit') {
    const settings = await loadSettings(db, envDefaults);
    const lang = url.searchParams.get('lang') === 'en' ? 'en' : 'zh';
    return adminJsonRes(await refreshQuotaEvidence(db, { settings, now, lang, fetchFn }));
  }

  // The server's own reader could not read the quota: why, in agy's words (account-incidents.mjs).
  if (request.method === 'POST' && path === '/api/admin/quota-reader-failure') {
    const body = await readJsonBody(request);
    const settings = await loadSettings(db, envDefaults);
    return adminJsonRes({ ok: true, ...(await recordReaderFailure(db, { error: String(body?.error || '').slice(0, 6000), settings, now, fetchFn })) });
  }

  // Account incidents with what happened before them, the daily reconciliation, and members who were deleted.
  if (request.method === 'GET' && path === '/api/admin/evidence') {
    const settings = await loadSettings(db, envDefaults);
    await maybeRunDailyChecks(db, { settings, now });
    return adminJsonRes({ ...(await listIncidents(db, now)), daily: await listDailyChecks(db), removed: await listRemovedMembers(db) });
  }
  if (request.method === 'POST' && path === '/api/admin/evidence') {
    const body = await readJsonBody(request);
    const settings = await loadSettings(db, envDefaults);
    if (body?.dryRun) return adminJsonRes({ ok: true, evidence: await buildEvidence(db, { to: now, now, settings }) });
    return adminJsonRes({ ok: true, id: await keepEvidenceNow(db, { note: body?.note, settings, now }) }, 201);
  }
  if (request.method === 'POST' && path === '/api/admin/evidence/ack') {
    await ackIncidents(db, { now });
    return adminJsonRes({ ok: true });
  }
  const removedMatch = path.match(/^\/api\/admin\/removed-members\/([^/]+)$/);
  if (request.method === 'GET' && removedMatch) {
    const record = await loadRemovedMember(db, safeDecodeURIComponent(removedMatch[1]));
    return record ? adminJsonRes(record) : adminJsonRes({ error: 'Not found.' }, 404);
  }

  // The owner has seen the records: the banner on their board goes away, the records stay.
  if (request.method === 'POST' && path === '/api/admin/quota-evidence/ack') {
    await ackQuotaEvidence(db, { now });
    return adminJsonRes({ ok: true });
  }

  // The quota reading archive, for export (the page turns it into a CSV file).
  if (request.method === 'GET' && path === '/api/admin/quota-readings') {
    const days = Math.max(1, Math.min(400, Number(url.searchParams.get('days')) || 30));
    return adminJsonRes({ days, readings: await loadQuotaReadingLog(db, { since: now - days * 86_400_000 }) });
  }

  if (request.method === 'GET' && path === '/api/admin/notices') {
    return adminJsonRes(await listNoticesForAdmin(db, { now }));
  }

  if (request.method === 'POST' && path === '/api/admin/notices') {
    const input = sanitizeNoticeInput(await readJsonBody(request));
    if (input.error) return adminJsonRes({ error: input.error }, 400);
    const created = await createNotice(db, input.value, now);
    if (created.error) return adminJsonRes({ error: created.error }, 400);
    return adminJsonRes({ ok: true, notice: created.notice }, 201);
  }

  const noticeMatch = path.match(/^\/api\/admin\/notices\/([^/]+)$/);
  if (noticeMatch) {
    const noticeId = safeDecodeURIComponent(noticeMatch[1]);
    if (request.method === 'PATCH') {
      const input = sanitizeNoticeInput(await readJsonBody(request), { partial: true });
      if (input.error) return adminJsonRes({ error: input.error }, 400);
      const updated = await updateNotice(db, noticeId, input.value, now);
      if (updated.notFound) return adminJsonRes({ error: '公告不存在，可能已被删除。' }, 404);
      return adminJsonRes({ ok: true, notice: updated.notice });
    }
    if (request.method === 'DELETE') {
      await deleteNotice(db, noticeId);
      return adminJsonRes({ ok: true, deleted: noticeId });
    }
  }

  if (request.method === 'POST' && path === '/api/admin/check-offline') {
    const report = await checkOfflineMembersAndAlert(db, { envDefaults, now, fetchFn });
    return adminJsonRes({ ok: true, ...report });
  }

  const integrityDeleteMatch = path.match(/^\/api\/admin\/integrity\/([^/]+)$/);
  if (request.method === 'DELETE' && integrityDeleteMatch) {
    const id = safeDecodeURIComponent(integrityDeleteMatch[1]);
    await db.run('DELETE FROM integrity_events WHERE id = ?', [id]);
    return adminJsonRes({ ok: true, deleted: id });
  }

  if (request.method === 'POST' && path === '/api/admin/integrity/clear') {
    await db.run('DELETE FROM integrity_events');
    try {
      await db.run('DELETE FROM quota_drop_snapshots');
    } catch {
      // Ignore when table not yet created.
    }
    try {
      await db.run('DELETE FROM quota_solo_samples');
      await db.run('DELETE FROM quota_solo_baselines');
    } catch {
      // Ignore when table not yet created.
    }
    return adminJsonRes({ ok: true, cleared: true });
  }

  if (request.method === 'POST' && path === '/api/admin/pricing-sync') {
    const body = await readJsonBody(request);
    const source = ['auto', 'models.dev', 'litellm'].includes(body?.source) ? body.source : 'auto';
    const res = await syncServerPricingCache(db, { source, force: true, now, fetchFn });
    return adminJsonRes(res, res.ok ? 200 : 502);
  }

  if (request.method === 'POST' && path === '/api/admin/webhook-test') {
    const settings = await loadSettings(db, envDefaults);
    const res = await dispatchWebhook({
      url: settings.webhookUrl,
      webhookType: settings.webhookType,
      title: `[${settings.boardTitle}] Webhook 测试通知`,
      message: 'agy-family 群告警通道配置成功！',
      payload: { kind: 'webhook.test' },
      fetchFn,
    });
    return adminJsonRes(res);
  }

  if (request.method === 'POST' && path === '/api/admin/upgrade') {
    const settings = await loadSettings(db, envDefaults);
    const rawUrl = String(settings.deployHookUrl || '').trim();
    if (!rawUrl) {
      return adminJsonRes(
        { error: '尚未配置部署触发 Hook URL，请先在「配额与规则 → 高级设置」中填写，或直接在终端运行 agy-family update --server。' },
        400,
      );
    }
    const check = validateWebhookUrl(rawUrl);
    if (!check.ok) {
      return adminJsonRes({ error: `部署 Hook 地址安全校验未通过：${check.error}` }, 400);
    }
    const lastTrigger = upgradeCooldownByDb.get(db) || 0;
    const waitMs = UPGRADE_COOLDOWN_MS - (now - lastTrigger);
    if (lastTrigger > 0 && waitMs > 0) {
      const retrySec = Math.max(1, Math.ceil(waitMs / 1000));
      return adminJsonRes(
        { error: `刚刚已触发过部署，请等待 ${retrySec} 秒后再试。`, retrySec },
        429,
        { 'Retry-After': String(retrySec) },
      );
    }
    const token = String(settings.deployHookToken || '').trim();
    const headers = {
      'User-Agent': `agy-family/${serverVersion}`,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const init = { method: 'POST', headers, redirect: 'manual' };
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(10_000);
    }
    let res;
    try {
      res = await fetchFn(check.url, init);
    } catch (err) {
      return adminJsonRes(
        { error: `触发部署 Hook 失败：${err?.name === 'TimeoutError' ? '请求超时（10s）' : '网络连接失败'}` },
        502,
      );
    }
    try {
      await res?.body?.cancel?.();
    } catch {}
    if (!res) {
      return adminJsonRes({ error: '触发部署 Hook 未收到响应。' }, 502);
    }
    if (res.status >= 300 && res.status < 400) {
      return adminJsonRes({ error: '部署 Hook 返回了重定向（出于 SSRF 安全限制已拒绝跟随）。' }, 502);
    }
    if (!res.ok) {
      return adminJsonRes({ error: `部署 Hook 返回 HTTP ${res.status}，请检查 Hook URL 或 Token 是否有效。` }, 502);
    }
    upgradeCooldownByDb.set(db, now);
    let targetHost = '';
    try {
      targetHost = new URL(check.url).hostname;
    } catch {}
    return adminJsonRes({
      ok: true,
      status: res.status,
      targetHost,
      currentVersion: serverVersion,
      triggeredAt: now,
    });
  }

  return null;
}

// usageFrom: a time in ms from which this member's uploads count (0 = all history), null = the join time.
// Anything else is ignored (undefined).
function parseUsageFrom(value) {
  if (value === null) return null;
  if (value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}
