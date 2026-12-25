// Shared subscription quota normalization, collaborative anti-rollback reconciliation,
// family percentage share resolution, and pricing-weighted weekly pool attribution.

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { assessQuotaWindows } from '../usage-coverage.mjs';
import { cycleStartAt, isFromBeforeRefill, loadRefills, refillOfCycle } from './quota-refills.mjs';
import { attributePoolByTime, cycleStartOf, SETTLED_FROM_MS, usageNotInFigure } from './quota-timeline.mjs';
import { quotaWeightOf } from './quota-weights.mjs';
import { computeBucketCostParts, DAY_MS, HOUR_MS, roundPct, roundUsd } from './pricing-format.mjs';

const QUOTA_EPOCH_SENTINEL_MS = 86_400_000;

export function normalizePlanTierLabel(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const up = s.toUpperCase();
  if (up === 'ULTRA' || up.includes('ULTRA')) return 'Google AI Ultra';
  if (up === 'PRO' || up.includes('PRO')) return 'Google AI Pro';
  if (up === 'FREE') return 'Free';
  return s.slice(0, 40);
}

// Google reports the remaining share with 7–8 significant digits (e.g. 0.8726823). Keep it to 0.00001% so a single
// session shows up as a change; the page rounds for display.
export function roundQuotaPct(n) {
  return Math.round(Number(n) * 100_000) / 100_000;
}

function parseQuotaPct(bucket, directPct) {
  if (directPct !== undefined && directPct !== null && directPct !== '') {
    const n = Number(directPct);
    if (Number.isFinite(n)) return roundQuotaPct(Math.max(0, Math.min(100, n)));
  }
  if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) return null;
  if (bucket.remainingPct !== undefined && bucket.remainingPct !== null && bucket.remainingPct !== '') {
    const n = Number(bucket.remainingPct);
    if (Number.isFinite(n)) return roundQuotaPct(Math.max(0, Math.min(100, n)));
  }
  const frac = bucket.remainingFraction ?? bucket.remaining_fraction ?? bucket.remaining;
  if (frac !== undefined && frac !== null && frac !== '') {
    const f = Number(frac);
    if (Number.isFinite(f)) {
      const pct = f > 1 && f <= 100 ? f : f * 100;
      return roundQuotaPct(Math.max(0, Math.min(100, pct)));
    }
  }
  return null;
}

function parseQuotaResetAt(bucket, directReset) {
  const raw = directReset ?? bucket?.resetAt ?? bucket?.reset_ts ?? bucket?.resetTime ?? bucket?.reset_time ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms) || ms <= QUOTA_EPOCH_SENTINEL_MS) return null;
  return Math.round(ms);
}

export function normalizeSubscriptionQuotaPayload(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw.buckets && typeof raw.buckets === 'object' ? raw.buckets : raw;
  const g5Obj = b['gemini-5h'] || b.gemini5h || null;
  const gwObj = b['gemini-weekly'] || b.geminiWeekly || null;
  const tp5Obj = b['3p-5h'] || b.thirdParty5h || b.claude5h || null;
  const tpwObj = b['3p-weekly'] || b.thirdPartyWeekly || b.claudeWeekly || null;

  const gemini5hPct = parseQuotaPct(g5Obj, raw.gemini5hPct ?? raw.gemini_5h_pct);
  const gemini5hResetAt = parseQuotaResetAt(g5Obj, raw.gemini5hResetAt ?? raw.gemini_5h_reset_at);
  const geminiWeeklyPct = parseQuotaPct(gwObj, raw.geminiWeeklyPct ?? raw.gemini_weekly_pct);
  const geminiWeeklyResetAt = parseQuotaResetAt(gwObj, raw.geminiWeeklyResetAt ?? raw.gemini_weekly_reset_at);
  const thirdParty5hPct = parseQuotaPct(tp5Obj, raw.thirdParty5hPct ?? raw.third_party_5h_pct ?? raw.claude5hPct);
  const thirdParty5hResetAt = parseQuotaResetAt(tp5Obj, raw.thirdParty5hResetAt ?? raw.third_party_5h_reset_at ?? raw.claude5hResetAt);
  const thirdPartyWeeklyPct = parseQuotaPct(tpwObj, raw.thirdPartyWeeklyPct ?? raw.third_party_weekly_pct ?? raw.claudeWeeklyPct);
  const thirdPartyWeeklyResetAt = parseQuotaResetAt(tpwObj, raw.thirdPartyWeeklyResetAt ?? raw.third_party_weekly_reset_at ?? raw.claudeWeeklyResetAt);

  if (
    gemini5hPct === null &&
    geminiWeeklyPct === null &&
    thirdParty5hPct === null &&
    thirdPartyWeeklyPct === null
  ) {
    return null;
  }

  const rawObs = Number(raw.observedAt ?? raw.updatedAt ?? now);
  const maxFutureObs = now + 5 * 60_000;
  const observedAt = Number.isFinite(rawObs) && rawObs > QUOTA_EPOCH_SENTINEL_MS
    ? Math.min(Math.round(rawObs), maxFutureObs)
    : now;
  const planTier = normalizePlanTierLabel(raw.planTier ?? raw.plan_tier ?? raw.tier ?? '');
  const accountLabel = String(raw.accountLabel ?? raw.account_label ?? raw.maskedEmail ?? '').trim().slice(0, 48);
  const source = String(raw.source || 'sync').trim().slice(0, 24) || 'sync';

  return {
    planTier,
    accountLabel,
    source,
    observedAt,
    gemini5hPct,
    gemini5hResetAt,
    geminiWeeklyPct,
    geminiWeeklyResetAt,
    thirdParty5hPct,
    thirdParty5hResetAt,
    thirdPartyWeeklyPct,
    thirdPartyWeeklyResetAt,
  };
}

function evalQuotaFamily(pct5hRaw, reset5hRaw, pctWkRaw, resetWkRaw, now) {
  const wkNum = pctWkRaw !== null && pctWkRaw !== undefined ? Number(pctWkRaw) : null;
  const h5Num = pct5hRaw !== null && pct5hRaw !== undefined ? Number(pct5hRaw) : null;
  const wkResetAt = resetWkRaw && Number(resetWkRaw) > QUOTA_EPOCH_SENTINEL_MS ? Number(resetWkRaw) : null;
  const h5ResetAt = reset5hRaw && Number(reset5hRaw) > QUOTA_EPOCH_SENTINEL_MS ? Number(reset5hRaw) : null;

  const wkResetDue = Boolean(wkResetAt && wkResetAt <= now);
  const weeklyPct = wkNum !== null && Number.isFinite(wkNum) ? (wkResetDue ? 100 : roundPct(wkNum)) : null;
  const weeklyBlocking = weeklyPct !== null && weeklyPct <= 0.5 && !wkResetDue;

  const h5ResetDue = Boolean(h5ResetAt && h5ResetAt <= now && !weeklyBlocking);
  const fiveHourPct = h5Num !== null && Number.isFinite(h5Num) ? (h5ResetDue ? 100 : roundPct(h5Num)) : null;

  let status = 'unknown';
  if (weeklyBlocking || (weeklyPct !== null && weeklyPct <= 0.5) || (fiveHourPct !== null && fiveHourPct <= 0.5)) {
    status = 'limited';
  } else if ((weeklyPct !== null && weeklyPct <= 20) || (fiveHourPct !== null && fiveHourPct <= 20)) {
    status = 'low';
  } else if (weeklyPct !== null || fiveHourPct !== null) {
    status = 'ok';
  }

  return {
    status,
    fiveHourPct,
    fiveHourResetAt: h5ResetAt && h5ResetAt > now ? h5ResetAt : null,
    fiveHourResetInMs: h5ResetAt && h5ResetAt > now ? h5ResetAt - now : null,
    weeklyPct,
    weeklyResetAt: wkResetAt && wkResetAt > now ? wkResetAt : null,
    weeklyResetInMs: wkResetAt && wkResetAt > now ? wkResetAt - now : null,
  };
}

export function evaluateSubscriptionQuotaRow(row, now = Date.now()) {
  if (!row) {
    return {
      configured: false,
      status: 'unconfigured',
      planTier: '',
      accountLabel: '',
      source: '',
      observedAt: null,
      updatedAt: null,
      stale: false,
      gemini: evalQuotaFamily(null, null, null, null, now),
      thirdParty: evalQuotaFamily(null, null, null, null, now),
    };
  }

  const gemini = evalQuotaFamily(
    row.gemini_5h_pct,
    row.gemini_5h_reset_at,
    row.gemini_weekly_pct,
    row.gemini_weekly_reset_at,
    now,
  );
  const thirdParty = evalQuotaFamily(
    row.third_party_5h_pct,
    row.third_party_5h_reset_at,
    row.third_party_weekly_pct,
    row.third_party_weekly_reset_at,
    now,
  );

  const observedAt = Number(row.observed_at) || Number(row.updated_at) || null;
  const updatedAt = Number(row.updated_at) || observedAt;
  const stale = Boolean(observedAt && now - observedAt > 2 * HOUR_MS);

  const statuses = [gemini.status, thirdParty.status];
  let status = 'ok';
  if (statuses.includes('limited')) status = 'limited';
  else if (statuses.includes('low')) status = 'low';
  else if (statuses.every((s) => s === 'unknown')) status = 'unknown';

  return {
    configured: true,
    status,
    memberId: row.member_id || null,
    planTier: row.plan_tier || '',
    accountLabel: row.account_label || '',
    source: row.source || 'sync',
    observedAt,
    updatedAt,
    stale,
    gemini,
    thirdParty,
  };
}

const TIER_RANK = Object.freeze({
  'Google AI Ultra': 3,
  'Google AI Pro': 2,
  Free: 1,
});

function pickConsensusPlanTier(masterRow, memberEntries) {
  if (masterRow?.plan_tier) return normalizePlanTierLabel(masterRow.plan_tier);
  const votes = new Map();
  for (const e of memberEntries) {
    const tier = normalizePlanTierLabel(e.row?.plan_tier || '');
    if (!tier) continue;
    const prev = votes.get(tier) || { count: 0, latestObserved: 0 };
    prev.count += 1;
    prev.latestObserved = Math.max(prev.latestObserved, e.observedAt);
    votes.set(tier, prev);
  }
  let best = '';
  let bestScore = null;
  for (const [tier, info] of votes.entries()) {
    const rank = TIER_RANK[tier] || 0;
    if (
      !bestScore ||
      info.count > bestScore.count ||
      (info.count === bestScore.count && rank > bestScore.rank) ||
      (info.count === bestScore.count && rank === bestScore.rank && info.latestObserved > bestScore.latestObserved)
    ) {
      best = tier;
      bestScore = { count: info.count, rank, latestObserved: info.latestObserved };
    }
  }
  return best;
}

function filterOutlierCandidates(list, { now, poolKey = '' }) {
  const outliers = [];
  if (!Array.isArray(list) || list.length < 2) {
    return { kept: list || [], outliers };
  }
  const freshMasters = list.filter((c) => c.isMaster && c.observedAt > 0 && now - c.observedAt <= 60 * 60_000);
  const kept = [];
  for (const c of list) {
    if (c.isMaster) {
      kept.push(c);
      continue;
    }
    // 1. Authoritative master guard: if master observed the SAME reset window within 60m AND at/after
    //    (or within 10m of) this member's observation, weekly/5h remaining % cannot jump back UP by >= 25%.
    const conflictingMaster = freshMasters.find(
      (m) => c.observedAt <= m.observedAt + 10 * 60_000 && m.effPct - c.effPct >= 25,
    );
    if (conflictingMaster) {
      outliers.push({
        poolKey,
        memberId: c.memberId,
        memberName: c.memberName,
        claimedPct: roundPct(c.effPct),
        referencePct: roundPct(conflictingMaster.effPct),
        referenceSource: 'master',
        observedAt: c.observedAt,
      });
      continue;
    }
    // 2. Peer consensus guard: if 2+ other distinct members observed within 15m and agree >= 25% higher
    const corroboratingPeers = list.filter(
      (p) =>
        p !== c &&
        p.memberId !== c.memberId &&
        Math.abs(p.observedAt - c.observedAt) <= 15 * 60_000 &&
        p.effPct - c.effPct >= 25,
    );
    if (corroboratingPeers.length >= 2) {
      const medianRef = corroboratingPeers.map((p) => p.effPct).sort((a, b) => a - b)[Math.floor(corroboratingPeers.length / 2)];
      outliers.push({
        poolKey,
        memberId: c.memberId,
        memberName: c.memberName,
        claimedPct: roundPct(c.effPct),
        referencePct: roundPct(medianRef),
        referenceSource: 'peers',
        observedAt: c.observedAt,
      });
      continue;
    }
    kept.push(c);
  }
  return { kept: kept.length > 0 ? kept : list, outliers };
}

function reconcileQuotaBucket(candidates, { now, maxAgeMs, poolKey = '' }) {
  const valid = candidates.filter((c) => c.pct !== null && c.pct !== undefined && Number.isFinite(Number(c.pct)));
  if (valid.length === 0) return { pct: null, resetAt: null, winner: null, outliers: [] };

  const fresh = valid.filter((c) => c.observedAt > 0 && now - c.observedAt <= maxAgeMs);
  const pool = fresh.length > 0 ? fresh : valid;

  const annotated = pool.map((c) => {
    const rawReset = c.resetAt && Number(c.resetAt) > QUOTA_EPOCH_SENTINEL_MS ? Number(c.resetAt) : null;
    const isActiveFuture = Boolean(rawReset && rawReset > now);
    const isExpired = Boolean(rawReset && rawReset <= now);
    return {
      ...c,
      rawReset,
      isActiveFuture,
      isExpired,
      effPct: isExpired ? 100 : Math.max(0, Math.min(100, Number(c.pct))),
    };
  });

  const activeFuture = annotated.filter((c) => c.isActiveFuture);
  if (activeFuture.length > 0) {
    // Pick the active window observed most recently (breaking ties by master priority then later reset),
    // reject physically impossible low-remaining outliers against fresh master/peer consensus,
    // then reconcile monotonically (minimum remaining %) across valid observations in that same reset window (±10 min).
    const newest = [...activeFuture].sort((a, b) => {
      if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      return b.rawReset - a.rawReset;
    })[0];
    // Early-reset guard: when Google resets a pool ahead of an older cached `resetAt` and returns
    // 100% without a `resetTime`, a strictly newer full-reset observation supersedes the stale
    // unexpired active window (while still ignoring <=5m/<=15m propagation races).
    const freshFullResets = annotated.filter(
      (c) =>
        !c.rawReset &&
        c.effPct >= 99.5 &&
        c.observedAt >
          newest.observedAt + (c.isMaster || (c.memberId && c.memberId === newest.memberId) ? 5 * 60_000 : 15 * 60_000),
    );
    if (freshFullResets.length > 0) {
      freshFullResets.sort((a, b) => {
        if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
        if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
        return 0;
      });
      const winner = freshFullResets[0];
      return { pct: winner.effPct, resetAt: null, winner, outliers: [] };
    }
    const sameWindowRaw = activeFuture.filter((c) => Math.abs(c.rawReset - newest.rawReset) <= 10 * 60_000);
    const { kept: sameWindow, outliers } = filterOutlierCandidates(sameWindowRaw, { now, poolKey });
    sameWindow.sort((a, b) => {
      if (Math.abs(a.effPct - b.effPct) > 0.5) return a.effPct - b.effPct;
      if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
      if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
      return b.rawReset - a.rawReset;
    });
    const winner = sameWindow[0];
    return { pct: winner.effPct, resetAt: winner.rawReset, winner, outliers };
  }

  const { kept: filtered, outliers } = filterOutlierCandidates(annotated, { now, poolKey });
  filtered.sort((a, b) => {
    const dt = Math.abs(b.observedAt - a.observedAt);
    if (dt <= 15 * 60_000 && Math.abs(a.effPct - b.effPct) > 0.5) return a.effPct - b.effPct;
    if (b.observedAt !== a.observedAt) return b.observedAt - a.observedAt;
    if (a.isMaster !== b.isMaster) return a.isMaster ? -1 : 1;
    return a.effPct - b.effPct;
  });
  const winner = filtered[0];
  return { pct: winner.effPct, resetAt: winner.rawReset, winner, outliers };
}

// Three missed readings: from then on members' devices count again.
export const SERVER_READING_FRESH_MS = 35 * 60_000;

export function reconcileFamilySubscriptionQuota(allRows = [], membersRaw = [], now = Date.now(), { settledFromMs = SETTLED_FROM_MS, refills = {} } = {}) {
  const rows = Array.isArray(allRows) ? allRows : [];
  const activeMembers = (membersRaw || []).filter((m) => m && (m.active === undefined || Boolean(m.active)));
  const memberById = new Map(activeMembers.map((m) => [m.id, m]));
  const mgrRow = activeMembers.find((m) => m.role === 'manager') || null;

  const masterRow = rows.find((r) => r && r.scope === 'master') || null;
  const memberQuotasById = new Map();
  const eligibleMembers = [];

  for (const r of rows) {
    if (!r || typeof r.scope !== 'string' || !r.scope.startsWith('member:')) continue;
    const mid = r.scope.slice(7);
    const m = memberById.get(mid);
    if (!m) continue;
    const ev = evaluateSubscriptionQuotaRow(r, now);
    if (!ev.configured) continue;
    const isMismatch = m.last_account_status === 'mismatch';
    if (!isMismatch) {
      memberQuotasById.set(mid, ev);
    }

    // Preserve a previously verified family-pool snapshot even if the member later
    // temporarily switches to a non-family account (`mismatch`) or signs out (`unknown`):
    // mismatch/unverified syncs never overwrite `subscription_quotas`, and changing a
    // member's bound email purges their `member:<id>` row.
    const rowSource = String(r.source || 'sync');
    const isVerifiedMemberRow =
      rowSource === 'sync-verified' ||
      (rowSource !== 'sync-unbound' && (m.last_account_status === 'verified' || isMismatch));
    const isEligible =
      (m.role === 'manager' && rowSource !== 'sync-unbound') ||
      (Boolean(m.expected_email_hash) && isVerifiedMemberRow);
    if (isEligible) {
      eligibleMembers.push({
        row: r,
        member: m,
        observedAt: Number(r.observed_at || r.updated_at) || 0,
        updatedAt: Number(r.updated_at || r.observed_at) || 0,
        isMaster: m.role === 'manager',
      });
    }
  }

  const isManualMaster = Boolean(masterRow && masterRow.source === 'manual');
  const manualCutoffMs = isManualMaster ? Number(masterRow.updated_at || masterRow.observed_at || 0) : 0;
  const postManualMembers = isManualMaster
    ? eligibleMembers.filter((e) => e.observedAt > manualCutoffMs)
    : eligibleMembers;

  const authPlanTier = pickConsensusPlanTier(masterRow, postManualMembers);
  const tierAlignedMembers = authPlanTier
    ? postManualMembers.filter((e) => {
        if (e.isMaster) return true;
        const mt = normalizePlanTierLabel(e.row?.plan_tier || '');
        return !mt || mt === authPlanTier;
      })
    : postManualMembers;

  const allSources = [];
  if (masterRow) {
    allSources.push({
      row: masterRow,
      isMaster: true,
      memberId: masterRow.member_id || mgrRow?.id || null,
      memberName: mgrRow?.name || 'Master',
      role: 'manager',
      observedAt: Number(masterRow.observed_at || masterRow.updated_at) || 0,
      updatedAt: Number(masterRow.updated_at || masterRow.observed_at) || 0,
      source: masterRow.source || 'sync',
    });
  }
  for (const e of tierAlignedMembers) {
    // Avoid double-counting the manager's own older `member:<mgr>` row when `scope='master'` is already newer.
    if (masterRow && (e.isMaster || e.member.id === masterRow.member_id) && e.observedAt <= Number(masterRow.observed_at || masterRow.updated_at || 0)) {
      continue;
    }
    allSources.push({
      row: e.row,
      isMaster: e.isMaster,
      memberId: e.member.id,
      memberName: e.member.name,
      role: e.member.role === 'manager' ? 'manager' : 'member',
      observedAt: e.observedAt,
      updatedAt: e.updatedAt,
      source: e.row.source || 'sync',
    });
  }

  if (allSources.length === 0) {
    return {
      masterSubscriptionQuota: evaluateSubscriptionQuotaRow(null, now),
      memberQuotasById,
    };
  }

  // While the server reads the family's quota itself (scripts/server-quota-reader.mjs, every 10 minutes), nothing a
  // member's device says is needed: those figures are often stale, and the lowest one used to stand for the rest of the
  // week. They stay the fallback for when the reader has stopped. Weekly pools switch with their next cycle, so that
  // shares do not shift mid-week; the 5-hour windows, which no share depends on, at once.
  const serverFresh = Boolean(masterRow && masterRow.source === 'server-agy' && now - (Number(masterRow.observed_at) || 0) <= SERVER_READING_FRESH_MS);
  const refillOf = (pctField) => (pctField === 'gemini_weekly_pct' ? refills['gemini-weekly'] : pctField === 'third_party_weekly_pct' ? refills['3p-weekly'] : null) || null;
  const serverAlone = (pctField, resetField) => {
    if (!serverFresh || masterRow[pctField] === null || masterRow[pctField] === undefined) return false;
    if (!pctField.includes('weekly')) return true;
    return (cycleStartAt(masterRow[resetField], refillOf(pctField)) || now) >= settledFromMs;
  };
  const sourcesFor = (pctField, resetField) => {
    if (serverAlone(pctField, resetField)) return allSources.filter((s) => s.row === masterRow);
    const refill = refillOf(pctField);
    return refill ? allSources.filter((s) => s.row === masterRow || !isFromBeforeRefill(refill, { pct: s.row[pctField], resetAt: s.row[resetField] })) : allSources;
  };
  const buildCands = (pctField, resetField) =>
    sourcesFor(pctField, resetField).map((s) => ({
      pct: s.row[pctField],
      resetAt: s.row[resetField],
      observedAt: s.observedAt,
      updatedAt: s.updatedAt,
      isMaster: s.isMaster,
      memberId: s.memberId,
      memberName: s.memberName,
      role: s.role,
      source: s.source,
    }));

  const g5 = reconcileQuotaBucket(buildCands('gemini_5h_pct', 'gemini_5h_reset_at'), { now, maxAgeMs: 12 * HOUR_MS, poolKey: 'gemini-5h' });
  const gw = reconcileQuotaBucket(buildCands('gemini_weekly_pct', 'gemini_weekly_reset_at'), { now, maxAgeMs: 7 * DAY_MS, poolKey: 'gemini-weekly' });
  const c5 = reconcileQuotaBucket(buildCands('third_party_5h_pct', 'third_party_5h_reset_at'), { now, maxAgeMs: 12 * HOUR_MS, poolKey: '3p-5h' });
  const cw = reconcileQuotaBucket(buildCands('third_party_weekly_pct', 'third_party_weekly_reset_at'), { now, maxAgeMs: 7 * DAY_MS, poolKey: '3p-weekly' });
  const outliers = [...(g5.outliers || []), ...(gw.outliers || []), ...(c5.outliers || []), ...(cw.outliers || [])];

  const winners = [g5.winner, gw.winner, c5.winner, cw.winner].filter(Boolean);
  const latestObservedAt = winners.length > 0
    ? Math.max(...winners.map((w) => w.observedAt || 0))
    : Math.max(...allSources.map((s) => s.observedAt || 0));
  const latestUpdatedAt = winners.length > 0
    ? Math.max(...winners.map((w) => w.updatedAt || 0))
    : Math.max(...allSources.map((s) => s.updatedAt || 0));

  const freshContributorsMap = new Map();
  for (const s of allSources) {
    const isFresh = s.observedAt > 0 && now - s.observedAt <= 12 * HOUR_MS;
    if (!isFresh && !winners.some((w) => w.memberId === s.memberId && w.isMaster === s.isMaster)) continue;
    const key = s.memberId || (s.isMaster ? '__master__' : s.memberName);
    const prev = freshContributorsMap.get(key);
    if (!prev || s.observedAt > prev.observedAt) {
      freshContributorsMap.set(key, {
        id: s.memberId || null,
        name: s.memberName,
        role: s.role,
        isMaster: s.isMaster,
        observedAt: s.observedAt,
      });
    }
  }
  const contributors = Array.from(freshContributorsMap.values()).sort((a, b) => b.observedAt - a.observedAt);
  const hasMasterContrib = Boolean(masterRow) || contributors.some((c) => c.isMaster);
  const hasMemberContrib = contributors.some((c) => !c.isMaster);
  const syncMode = hasMemberContrib ? (hasMasterContrib ? 'reconciled' : 'collaborative') : 'master';
  const primaryWinner = g5.winner || gw.winner || c5.winner || cw.winner || allSources[0];

  const mergedRow = {
    scope: 'master',
    member_id: masterRow?.member_id || mgrRow?.id || primaryWinner?.memberId || null,
    account_label: masterRow?.account_label || mgrRow?.email_address || mgrRow?.email_hint || mgrRow?.name || '',
    plan_tier: authPlanTier || masterRow?.plan_tier || '',
    gemini_5h_pct: g5.pct,
    gemini_5h_reset_at: g5.resetAt,
    gemini_weekly_pct: gw.pct,
    gemini_weekly_reset_at: gw.resetAt,
    third_party_5h_pct: c5.pct,
    third_party_5h_reset_at: c5.resetAt,
    third_party_weekly_pct: cw.pct,
    third_party_weekly_reset_at: cw.resetAt,
    source: syncMode === 'master' ? (masterRow?.source || primaryWinner?.source || 'sync') : `family-${syncMode}`,
    observed_at: latestObservedAt || now,
    updated_at: latestUpdatedAt || now,
  };

  const evaluated = evaluateSubscriptionQuotaRow(mergedRow, now);
  // Google filled the pool up before its reset: the cycle counts from there (quota-refills.mjs).
  for (const [family, key] of [['gemini', 'gemini-weekly'], ['thirdParty', '3p-weekly']]) {
    const refill = refillOfCycle(refills[key], evaluated[family]?.weeklyResetAt);
    if (refill) evaluated[family] = { ...evaluated[family], weeklyRefill: refill };
  }
  return {
    masterSubscriptionQuota: {
      ...evaluated,
      syncMode,
      windowObservedAt: { 'gemini-5h': g5.winner?.observedAt, 'gemini-weekly': gw.winner?.observedAt,
        '3p-5h': c5.winner?.observedAt, '3p-weekly': cw.winner?.observedAt },
      contributorCount: contributors.length,
      contributors: contributors.map((c) => ({ name: c.name, role: c.role, observedAt: c.observedAt })),
      latestContributorName: contributors[0]?.name || '',
    },
    memberQuotasById,
    outliers,
  };
}

export async function loadMasterSubscriptionQuota(db, now = Date.now(), membersRaw = null) {
  try {
    const rows = await db.all('SELECT * FROM subscription_quotas');
    const members =
      Array.isArray(membersRaw)
        ? membersRaw
        : await db.all(
            'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
          );
    return reconcileFamilySubscriptionQuota(rows || [], members || [], now, { refills: await loadRefills(db, now) }).masterSubscriptionQuota;
  } catch {
    return evaluateSubscriptionQuotaRow(null, now);
  }
}

export async function loadAllSubscriptionQuotas(db, now = Date.now(), membersRaw = null) {
  try {
    const rows = await db.all('SELECT * FROM subscription_quotas');
    const members =
      Array.isArray(membersRaw)
        ? membersRaw
        : await db.all(
            'SELECT id, name, role, expected_email_hash, email_address, email_hint, last_account_status, active FROM members WHERE active = 1',
          );
    return reconcileFamilySubscriptionQuota(rows || [], members || [], now, { refills: await loadRefills(db, now) });
  } catch {
    return {
      masterSubscriptionQuota: evaluateSubscriptionQuotaRow(null, now),
      memberQuotasById: new Map(),
    };
  }
}

/**
 * Resolve per-member percentage quota allocation across active family members.
 * - Members with explicit `quota_pct > 0` keep their pinned percentage.
 * - Members with explicit `quota_pct === 0` keep `0%` (e.g. web-only members with no Antigravity pool share)
 *   and are excluded from automatic remainder splitting.
 * - Members with `quota_pct == null` (default) automatically split the remaining `(100 - pinnedSum)%` equally.
 * - If pinned percentages exceed 100%, positive shares are normalized proportionally to 100% while `0%` stays `0%`.
 */
export function resolveFamilyQuotas(membersRaw = []) {
  const active = (membersRaw || []).filter((m) => m && (m.active === undefined || Boolean(m.active)));
  const result = new Map();
  if (active.length === 0) return result;

  const entries = active.map((m) => {
    const rawVal = m.quota_pct !== undefined ? m.quota_pct : m.quotaPct;
    const num = rawVal === null || rawVal === undefined || rawVal === '' ? NaN : Number(rawVal);
    const hasCustom = Number.isFinite(num) && num >= 0;
    return {
      id: m.id,
      pinnedPct: hasCustom ? (num === 0 ? 0 : Math.min(100, Math.max(0.1, num))) : null,
      isAutoQuota: !hasCustom,
    };
  });

  const pinned = entries.filter((e) => !e.isAutoQuota);
  const auto = entries.filter((e) => e.isAutoQuota);
  const pinnedSum = pinned.reduce((sum, e) => sum + e.pinnedPct, 0);

  if (pinned.length === 0) {
    const equalShare = roundPct(100 / entries.length);
    for (const e of entries) {
      result.set(e.id, { quotaPct: equalShare, isAutoQuota: true });
    }
    return result;
  }

  if (pinnedSum <= 100) {
    const remaining = Math.max(0, 100 - pinnedSum);
    const autoShare = auto.length > 0 ? roundPct(Math.max(0.1, remaining / auto.length)) : 0;
    for (const e of entries) {
      result.set(e.id, {
        quotaPct: e.isAutoQuota ? autoShare : roundPct(e.pinnedPct),
        isAutoQuota: e.isAutoQuota,
      });
    }
    return result;
  }

  // Pinned sum > 100%: assign auto members a nominal equal weight before normalizing positive shares to 100%.
  const shareableCount = Math.max(1, entries.filter((e) => e.isAutoQuota || e.pinnedPct > 0).length);
  const autoNominal = auto.length > 0 ? Math.max(5, 100 / shareableCount) : 0;
  const weightSum = pinnedSum + auto.length * autoNominal;
  for (const e of entries) {
    const w = e.isAutoQuota ? autoNominal : e.pinnedPct;
    result.set(e.id, {
      quotaPct: roundPct((w / weightSum) * 100),
      isAutoQuota: e.isAutoQuota,
    });
  }
  return result;
}

export function classifyQuotaPoolForModel(rawModel) {
  const s = String(rawModel || '').toLowerCase();
  if (
    s.includes('claude') ||
    s.includes('opus') ||
    s.includes('sonnet') ||
    s.includes('haiku') ||
    s.includes('fable') ||
    s.includes('gpt')
  ) {
    return 'thirdParty';
  }
  return s.includes('gemini') ? 'gemini' : null;
}

/** The owner of the plan (role `manager`): shown on the board like everyone else, never judged against a share. */
export function isQuotaImmune(member) {
  return member?.role === 'manager';
}

/**
 * Derive per-member real weekly subscription quota usage directly from the master / reconciled
 * subscription quota remaining % and each pool's automatic reset window (`weeklyResetAt - 7d`..`now`).
 * - Total allocated share across active members is 100% (manual pins + auto-inherited remainder via `quotasMap`).
 * - When a weekly pool resets back to 100% (or passes `weeklyResetAt`), every member's current-cycle quota
 *   consumption resets automatically to 0% while all historical `usage_buckets` stay intact in the DB.
 */
// How much of a weekly pool one reference dollar of usage takes, as seen in this family. Used until the cycle has
// enough of its own data (the pool dropped >= 1 point against at least this much reported usage).
export const DEFAULT_POOL_PCT_PER_USD = Object.freeze({ gemini: 0.08, thirdParty: 2.9 });
const POOL_RATE_BOUNDS = Object.freeze({ gemini: [0.01, 1], thirdParty: [0.3, 12] });
const POOL_RATE_MIN_SAMPLE_USD = Object.freeze({ gemini: 20, thirdParty: 2 });
const DEFAULT_USD_PER_STEP = Object.freeze({ gemini: 0.05, thirdParty: 0.08 });

export function poolPctPerUsd(poolKey, consumedPct, usd) {
  const [lo, hi] = POOL_RATE_BOUNDS[poolKey] || [0, Infinity];
  const enough = Number(usd) >= (POOL_RATE_MIN_SAMPLE_USD[poolKey] ?? Infinity) && Number(consumedPct) >= 1;
  const rate = enough ? Number(consumedPct) / Number(usd) : DEFAULT_POOL_PCT_PER_USD[poolKey] ?? 0;
  return Math.min(hi, Math.max(lo, rate));
}

export function computeSubscriptionQuotaAllocation({
  masterSubscriptionQuota, buckets = [], membersRaw = [], devices = [], changes = [], quotasMap = new Map(), settings = {}, now = Date.now(),
  readings = null, timelineFromMs = 0, serverReadings = null, usageMarks = null, settledFromMs = Infinity,
} = {}) {
  const members = membersRaw.filter((m) => m && (m.active === undefined || m.active));
  const listCostOf = (b) => {
    const parts = computeBucketCostParts(b, settings);
    return parts.inputUsd + parts.outputUsd + parts.cacheReadUsd;
  };
  const classify = (model) => classifyQuotaPoolForModel(normalizeModelName(model));
  // Some models take more quota than their list price says (quota-weights.mjs). Only shares are weighted, never the
  // reference dollars shown. Starts with the pool's next cycle, like the settled readings.
  const poolCycle = (family) => cycleStartAt(masterSubscriptionQuota?.[family]?.weeklyResetAt, masterSubscriptionQuota?.[family]?.weeklyRefill);
  const weightedPools = new Set(['gemini', 'thirdParty'].filter((family) => poolCycle(family) >= settledFromMs));
  const costOf = weightedPools.size
    ? (b) => listCostOf(b) * (weightedPools.has(classify(b.model)) ? quotaWeightOf(normalizeModelName(b.model), settings) : 1)
    : listCostOf;
  const windows = assessQuotaWindows({ quota: masterSubscriptionQuota, changes, devices, members, buckets, now, quotasMap, classify, costOf });
  // With the pool's readings at hand, each weekly pool is split by time (quota-timeline.mjs): every drop goes to whoever
  // was using the pool when it happened, and a drop with nobody using it goes to nobody. Without them (older databases,
  // callers that pass none) the split is the whole cycle's usage share, as before. A cycle that began before
  // `timelineFromMs` keeps the old split to its end (no change of method in the middle of a week).
  const timelines = {};
  if (Array.isArray(readings)) {
    const memberIds = new Set(members.map((m) => m.id));
    for (const [family, key] of [['gemini', 'gemini-weekly'], ['thirdParty', '3p-weekly']]) {
      const info = windows[key]?.info;
      if (!info) continue;
      const cycleStart = cycleStartOf(info);
      if (!(cycleStart >= timelineFromMs)) continue;
      // From `settledFromMs` on: the server's own readings, when it has any for this cycle.
      const own = cycleStart >= settledFromMs && Array.isArray(serverReadings)
        ? serverReadings.filter((r) => r.pool === key && Number(r.observed_at) > cycleStart) : [];
      const settled = own.length > 0;
      const dayOffsetMs = (Number(settings.timezoneOffsetMin) || 0) * 60_000;
      timelines[key] = attributePoolByTime({ info, readings: settled ? own : readings, settled, buckets, family, classify, costOf, memberIds, dayOffsetMs });
      if (settled && timelines[key] && Array.isArray(usageMarks)) {
        const usedSince = (from) => {
          const out = new Map();
          for (const b of buckets) {
            if (!memberIds.has(b.member_id) || b.bucket_hour_ms + HOUR_MS <= from || b.bucket_hour_ms > now || classify(b.model) !== family) continue;
            out.set(b.member_id, (out.get(b.member_id) || 0) + (Number(costOf(b)) || 0));
          }
          return out;
        };
        timelines[key].unread = usageNotInFigure({
          marks: usageMarks.filter((m) => m.pool === key && Math.abs(Number(m.cycleStart) - cycleStart) <= HOUR_MS),
          usage: usedSince(cycleStart), usedSince, remaining: Number(own[own.length - 1].remaining_pct), now, rateOf: (pct, usd) => poolPctPerUsd(family, pct, usd),
        });
      }
    }
  }
  // Reference dollars per member and pool this cycle, at list price: what the board shows next to a share.
  const listUsd = new Map();
  if (weightedPools.size) {
    for (const b of buckets) {
      const family = classify(b.model);
      const w = family && windows[family === 'gemini' ? 'gemini-weekly' : '3p-weekly'];
      if (!w || b.bucket_hour_ms < w.info.cycleStartMs || b.bucket_hour_ms > now) continue;
      const k = b.member_id + '|' + family;
      listUsd.set(k, (listUsd.get(k) || 0) + (Number(listCostOf(b)) || 0));
    }
  }
  const quotaWindows = Object.values(windows).map((w) => w.info);
  const active = members.length > 0 && quotaWindows.length > 0;
  const weekly = ['gemini-weekly', '3p-weekly'].map((key) => windows[key]?.info).filter(Boolean);
  const weeklyWaitingForDevices = weekly.some((w) => w.reason === 'coverage');
  const primary = [...weekly].sort((a, b) => a.remainingPct - b.remainingPct || a.resetAt - b.resetAt)[0];
  const poolSummary = (info) => info ? { ...info, available: true, consumedPct: roundPct(100 - info.remainingPct),
    ...(timelines[info.pool]?.departedPct ? { departedPct: timelines[info.pool].departedPct } : {}),
    resetInMs: info.resetAt ? Math.max(0, info.resetAt - now) : null } : { available: false };
  const byMemberId = new Map();
  for (const m of members) {
    // The owner (role `manager`) pays for the plan and is not judged against a share: every number is computed as
    // for anyone else, but the verdict is never "over" or "near the limit". ("pending" and "provisional" are not
    // verdicts: they say the figures are still waiting for other devices, and stay as they are.)
    const immune = isQuotaImmune(m);
    const rawQuota = quotasMap.get(m.id)?.quotaPct;
    const isZeroQuota = rawQuota === 0;
    const quota = isZeroQuota ? 0 : Math.max(0.1, rawQuota ?? 100 / members.length);
    const evaluatePool = (poolKey, key) => {
      const w = windows[key];
      if (!w) return { available: false, poolKey };
      const { info, totals, usage } = w;
      const consumed = roundPct(100 - info.remainingPct);
      const denom = totals || info;
      const basis = denom.usd > 0 ? 'usd' : denom.tokens > 0 ? 'tokens' : 'steps';
      const hasUsage = denom[basis] > 0;
      // The pool went down but nobody reported any usage of it this cycle. Nobody is charged for that: each member's
      // share is what they reported (none, so 0%), and the part nobody reported is given as `unreportedPct`. (It used
      // to make every share "待核对" with no figure; the owner's answer, 2026-12-18: 有就有，没有就没有.)
      const unattributedEmpty = consumed > 0 && !hasUsage;
      // Still estimated only while some member's devices have not synced up to the reading.
      const provisional = Boolean(consumed > 0 && info.status === 'pending' && info.reason !== 'no-matching-usage');
      const memberUsage = usage.get(m.id) || { usd: 0, tokens: 0, steps: 0 };
      const weight = hasUsage ? (memberUsage[basis] || 0) / denom[basis] : 0;
      // Usage newer than the pool reading: counted right away at this cycle's rate, so a share is judged on
      // what was used, not on when Google's figure catches up. Once the reading moves past it, it is attributed above.
      const after = w.after || { usage: new Map(), usd: 0, steps: 0 };
      const memberAfter = after.usage.get(m.id) || { usd: 0, steps: 0 };
      const timeline = timelines[key] || null;
      const memberTimeline = timeline ? timeline.byMember.get(m.id) || null : null;
      const unreportedPct = timeline ? timeline.unattributedPct : unattributedEmpty ? consumed : 0;
      const departedPct = timeline ? timeline.departedPct : 0;
      // Usage the figure does not show yet: from the marks taken with every server reading, else by the clock hour.
      const unread = timeline?.unread || null;
      const memberUnread = unread ? unread.byMember.get(m.id) || null : null;
      // The rate of the pool per reference dollar leaves out what nobody reported and what members who left used.
      const ratePctPerUsd = unread ? unread.rate : poolPctPerUsd(poolKey, Math.max(0, consumed - unreportedPct - departedPct), denom.usd || 0);
      const afterUsd = unread ? memberUnread?.usd || 0 : memberAfter.usd;
      const pendingPct = unread ? memberUnread?.pct || 0 : afterUsd > 0 ? afterUsd * ratePctPerUsd : 0;
      const memberPoolPct = timeline
        ? roundPct((memberTimeline?.pct || 0) + pendingPct)
        : unattributedEmpty ? roundPct(pendingPct) : roundPct(consumed * weight + pendingPct);
      const quotaUsedPct = isZeroQuota
        ? (memberPoolPct > 0 ? roundPct(Math.max(100.1, 100 + memberPoolPct)) : 0)
        : roundPct((memberPoolPct / quota) * 100);
      const status = isZeroQuota
        ? (memberPoolPct > 0 ? 'over' : 'ok')
        : quotaUsedPct > 100
          ? 'over'
          : quotaUsedPct >= (Number(settings.warnPct) || 80)
            ? 'warn'
            : 'ok';
      const pendingMembers = provisional && Array.isArray(info.uncoveredMembers) ? info.uncoveredMembers : [];
      // Peers whose consumption in this cycle is unknown (seen on a non-family account). Proportional
      // attribution may then overstate everyone else's share, so auto-lock applies a safety margin.
      const suspectPeers = (info.suspectMemberIds || [])
        .filter((id) => id !== m.id)
        .map((id) => info.suspectMembers[info.suspectMemberIds.indexOf(id)]);
      // What this member may still use of the pool, for the client to enforce between syncs.
      const cycleUsd = memberUsage.usd + memberAfter.usd;
      const cycleSteps = memberUsage.steps + memberAfter.steps;
      const familyUsd = (denom.usd || 0) + after.usd;
      const familySteps = (denom.steps || 0) + after.steps;
      const usdPerStep = cycleSteps >= 10 ? cycleUsd / cycleSteps : familySteps >= 10 ? familyUsd / familySteps : DEFAULT_USD_PER_STEP[poolKey];
      const headroomPct = Math.max(0, quota - memberPoolPct);
      // Part of memberPoolPct used by whoever handed this member their seat this week (seat-transfer.mjs).
      const carried = memberUsage.carried || null;
      const carriedAfterUsd = Number(memberAfter.carriedUsd) || 0;
      const inheritedPct = timeline
        ? roundPct((memberTimeline?.carriedPct || 0) + carriedAfterUsd * ratePctPerUsd)
        : unattributedEmpty || (!carried && !carriedAfterUsd)
          ? 0
          : roundPct((carried && hasUsage ? consumed * ((carried[basis] || 0) / denom[basis]) : 0) + carriedAfterUsd * ratePctPerUsd);
      const inherited = inheritedPct > 0
        ? { pct: inheritedPct, from: [...new Set([...(carried?.from || []), ...(memberAfter.carriedFrom || [])])] }
        : null;
      const budget = immune ? null : {
        ratePctPerUsd: Math.round(ratePctPerUsd * 10_000) / 10_000,
        usdPerStep: Math.round(usdPerStep * 10_000) / 10_000,
        headroomPct: roundPct(headroomPct),
        headroomUsd: roundUsd(headroomPct / ratePctPerUsd),
      };
      return { available: true, poolKey, memberQuotaPct: quota, suspectPeers, pendingUsd: roundUsd(afterUsd), pendingPct: roundPct(pendingPct), budget, poolRemainingPct: info.remainingPct, poolConsumedPct: consumed,
        cycleStartMs: info.cycleStartMs, resetAt: info.resetAt, resetInMs: info.resetAt ? Math.max(0, info.resetAt - now) : null,
        ...(info.refill ? { refilledAt: info.refill.seenAt } : {}),
        memberPoolPct, quotaUsedPct, status: immune && status !== 'pending' ? 'ok' : status, provisional, basis, inherited,
        unreportedPct,
        ...(departedPct ? { departedPct } : {}),
        ...(timeline ? { daily: memberTimeline?.daily || {} } : {}),
        memberUsd: roundUsd(weightedPools.has(poolKey) ? listUsd.get(m.id + '|' + poolKey) || 0 : cycleUsd), memberTokens: memberUsage.tokens, memberSteps: cycleSteps,
        // Pool % per reference USD this cycle: lets the member panel turn a day's usage into a share of the pool.
        ratePctPerUsd: Math.round(ratePctPerUsd * 10_000) / 10_000,
        // The figures behind memberPoolPct, so a member can check the sum on the board. By time: what the pool lost
        // while they were the only one using it, plus their part of what it lost while others used it too, plus usage
        // after the reading at the rate. (Without readings: pool used × their share of the cycle's usage, plus that.)
        audit: {
          method: timeline ? 'timeline' : 'cycle-share',
          ...(timeline ? {
            soloPct: memberTimeline?.soloPct || 0,
            sharedPct: memberTimeline?.sharedPct || 0,
            activeDropPct: memberTimeline?.activeDropPct || 0,
            unreportedPct,
          } : {}),
          readingAt: info.observedAt || null,
          poolConsumedPct: consumed,
          basis,
          memberAmount: basis === 'usd' ? roundUsd(memberUsage.usd || 0) : (memberUsage[basis] || 0),
          familyAmount: basis === 'usd' ? roundUsd(denom.usd || 0) : (denom[basis] || 0),
          sharePct: roundPct(weight * 100),
          afterUsd: roundUsd(afterUsd || 0),
          afterPct: roundPct(pendingPct),
        },
        pendingMembers };
    };
    const gemini = evaluatePool('gemini', 'gemini-weekly');
    const thirdParty = evaluatePool('thirdParty', '3p-weekly');
    const ranked = [gemini, thirdParty].filter((p) => p.available).sort((a, b) => (b.quotaUsedPct ?? -1) - (a.quotaUsedPct ?? -1));
    const limiting = ranked.find((p) => p.status === 'over' || p.status === 'warn') || ranked.find((p) => p.status === 'pending') || ranked[0];
    const isPending = !limiting || limiting.status === 'pending';
    const isProvisional = Boolean(isPending || limiting?.provisional || weeklyWaitingForDevices);
    const pendingMemberSet = new Set();
    for (const p of [gemini, thirdParty]) {
      if (p.available && p.provisional && Array.isArray(p.pendingMembers)) {
        for (const name of p.pendingMembers) pendingMemberSet.add(name);
      }
    }
    if (pendingMemberSet.size === 0 && weeklyWaitingForDevices) {
      for (const w of weekly) {
        if (w.reason === 'coverage' && Array.isArray(w.uncoveredMembers)) {
          for (const name of w.uncoveredMembers) pendingMemberSet.add(name);
        }
      }
    }
    const pendingMembers = Array.from(pendingMemberSet);
    byMemberId.set(m.id, { gemini, thirdParty, limitingPool: limiting?.poolKey ?? null, ...(immune ? { immune: true } : {}),
      poolUsedPct: isPending ? null : limiting.memberPoolPct, quotaUsedPct: isPending ? null : limiting.quotaUsedPct,
      quotaStatus: isPending ? 'pending' : limiting.status, provisional: isProvisional, pendingMembers,
      resetAt: limiting?.resetAt ?? null, resetInMs: limiting?.resetInMs ?? null });
  }
  return { active, quotaWindows, pools: { gemini: poolSummary(windows['gemini-weekly']?.info), thirdParty: poolSummary(windows['3p-weekly']?.info) },
    primaryResetAt: primary?.resetAt ?? null, primaryResetInMs: primary?.resetAt ? Math.max(0, primary.resetAt - now) : null,
    maxPoolConsumedPct: primary ? roundPct(100 - primary.remainingPct) : null, byMemberId };
}

/**
 * Evaluate percentage-first quota status in either:
 * - `'pool'` mode (`poolTotalCredits > 0`): member owns `poolTotalCredits * (quotaPct / 100)` Credits;
 *   `quotaUsedPct` measures how much of their personal slice is consumed (`warn` >= warnPct, `over` >= 100%).
 * - `'relative'` mode (`poolTotalCredits === 0`): compares actual group usage share `sharePct` against
 *   allocated `quotaPct` (`quotaUsedPct = sharePct / quotaPct * 100`).
 *   Avoids false alarms for 1-member groups or negligible group spend (`< $1.00`), and treats `<= 105%` of
 *   allocated share as balanced (`ok`), `105%–125%` as `warn`, and `> 125%` as `over`.
 */
export function evaluateQuotaProgress({
  usedUsd = 0,
  totalUsd = 0,
  quotaPct = 100,
  memberCount = 1,
  poolTotalCredits = 0,
  creditsPerUsd = 100,
  warnPct = 80,
  immune = false,
} = {}) {
  if (immune) {
    // Same numbers as anyone else would get, minus the verdict.
    return { ...evaluateQuotaProgress({ usedUsd, totalUsd, quotaPct, memberCount, poolTotalCredits, creditsPerUsd, warnPct }), quotaStatus: 'ok' };
  }
  const parsedQuota = quotaPct === null || quotaPct === undefined || quotaPct === '' ? 100 : Number(quotaPct);
  const isZeroQuota = Number.isFinite(parsedQuota) && parsedQuota === 0;
  const safeQuota = isZeroQuota ? 0 : Math.max(0.1, Number.isFinite(parsedQuota) && parsedQuota > 0 ? parsedQuota : 100);
  const sharePct = totalUsd > 0 ? roundPct((usedUsd / totalUsd) * 100) : 0;
  const poolCredits = Math.max(0, Number(poolTotalCredits) || 0);
  const rate = Math.max(1, Number(creditsPerUsd) || 100);

  if (poolCredits > 0) {
    const usedCredits = Math.max(0, usedUsd * rate);
    const memberQuotaCredits = isZeroQuota ? 0 : poolCredits * (safeQuota / 100);
    const poolUsedPct = roundPct((usedCredits / poolCredits) * 100);
    const quotaUsedPct = isZeroQuota
      ? (usedCredits > 0 ? roundPct(Math.max(100.1, 100 + poolUsedPct)) : 0)
      : (memberQuotaCredits > 0 ? roundPct((usedCredits / memberQuotaCredits) * 100) : 0);
    const status = isZeroQuota
      ? (usedCredits > 0 ? 'over' : 'ok')
      : quotaUsedPct > 100 ? 'over' : quotaUsedPct >= (Number(warnPct) || 80) ? 'warn' : 'ok';
    return {
      quotaMode: 'pool',
      sharePct,
      poolUsedPct,
      quotaUsedPct,
      quotaStatus: status,
      usedCreditsEst: Math.round(usedCredits),
      quotaCredits: Math.round(memberQuotaCredits),
    };
  }

  if (isZeroQuota) {
    const hasUsed = Number(usedUsd) > 0;
    return {
      quotaMode: 'relative',
      sharePct,
      poolUsedPct: sharePct,
      quotaUsedPct: hasUsed ? roundPct(Math.max(100.1, 100 + sharePct)) : 0,
      quotaStatus: hasUsed ? 'over' : 'ok',
      usedCreditsEst: Math.round(Math.max(0, usedUsd * rate)),
      quotaCredits: null,
    };
  }

  const quotaUsedPct = totalUsd > 0 ? roundPct((sharePct / safeQuota) * 100) : 0;
  let status = 'ok';
  if (memberCount > 1 && totalUsd >= 1.0) {
    if (quotaUsedPct > 125) status = 'over';
    else if (quotaUsedPct > 105) status = 'warn';
  }
  return {
    quotaMode: 'relative',
    sharePct,
    poolUsedPct: sharePct,
    quotaUsedPct,
    quotaStatus: status,
    usedCreditsEst: Math.round(Math.max(0, usedUsd * rate)),
    quotaCredits: null,
  };
}
