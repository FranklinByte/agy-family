// Single-member active-window quota drop-rate calibration & proportional under-reporting audit.
// Captures clean windows where strictly one active member reported new pool usage while all other
// active members were online/verified-idle (not mismatch, not offline), then compares each member's
// median $/1% and tokens/1% against peer baselines to catch Day-1 proportional scaling (e.g. x0.6).

export const SOLO_RATE_WINDOW_DAYS = 30;
export const SOLO_MIN_DROP_PCT = 3;
export const SOLO_MAX_DROP_PCT = 80;
export const SOLO_MAX_BASELINE_AGE_MS = 4 * 3_600_000;
export const SOLO_OTHER_PRE_GRACE_MS = 15 * 60_000;
export const SOLO_OTHER_MAX_STALE_MS = 60 * 60_000;
export const SOLO_OVERLAP_INVALIDATE_MS = 5 * 60_000;

export const SOLO_MIN_SAMPLES_FOR_FLAG = 3;
export const SOLO_MIN_TOTAL_DROP_PCT = 12;
export const SOLO_MIN_PEER_SAMPLES = 3;
export const SOLO_MIN_PEER_USD_PER_PCT = 0.15;
export const SOLO_USD_RATIO_WARN = 0.68;
export const SOLO_TOKENS_RATIO_WARN = 0.75;
export const SOLO_USD_RATIO_SEVERE = 0.50;
export const SOLO_USD_RATIO_HIGH = 0.55;

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

export function medianNumber(values) {
  const nums = (values || [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

/**
 * Pure statistical evaluator over `quota_solo_samples` rows from the rolling window.
 * Compares each member's median $/1% and tokens/1% in each pool independently against peers
 * (excluding the candidate member from their own peer baseline).
 */
export function evaluateSoloRateSamples(rows = [], { windowDays = SOLO_RATE_WINDOW_DAYS } = {}) {
  const safeRows = (rows || []).filter(
    (r) =>
      r &&
      (r.pool === 'gemini' || r.pool === 'thirdParty') &&
      r.member_id &&
      Number(r.drop_pct) > 0 &&
      Number(r.usd_per_pct) > 0,
  );

  const byPool = {
    gemini: [],
    thirdParty: [],
  };
  for (const r of safeRows) byPool[r.pool].push(r);

  const poolsSummary = {};
  const byPoolMember = new Map();
  const memberCandidates = new Map();

  for (const poolKey of ['gemini', 'thirdParty']) {
    const poolRows = byPool[poolKey];
    if (!poolRows.length) continue;

    poolsSummary[poolKey] = {
      samples: poolRows.length,
      medianUsdPerPct: round3(medianNumber(poolRows.map((r) => r.usd_per_pct))),
      medianTokensPerPct: Math.round(medianNumber(poolRows.map((r) => r.tokens_per_pct))),
    };

    const grouped = new Map();
    for (const r of poolRows) {
      let arr = grouped.get(r.member_id);
      if (!arr) {
        arr = [];
        grouped.set(r.member_id, arr);
      }
      arr.push(r);
    }

    for (const [memberId, list] of grouped.entries()) {
      const samples = list.length;
      const dropPctTotal = round1(list.reduce((acc, r) => acc + (Number(r.drop_pct) || 0), 0));
      const usdPerPct = round3(medianNumber(list.map((r) => r.usd_per_pct)));
      const tokensPerPct = Math.round(medianNumber(list.map((r) => r.tokens_per_pct)));
      const latestAt = list.reduce((mx, r) => Math.max(mx, Number(r.detected_at) || 0), 0);

      const peerRows = poolRows.filter((r) => r.member_id !== memberId);
      const peerMemberIds = new Set(peerRows.map((r) => r.member_id));

      let peerUsdPerPct = null;
      let peerTokensPerPct = null;
      let ratio = null;
      let tokensRatio = null;
      let flagged = false;
      let severity = null;

      if (peerRows.length >= SOLO_MIN_PEER_SAMPLES && peerMemberIds.size >= 1) {
        peerUsdPerPct = round3(medianNumber(peerRows.map((r) => r.usd_per_pct)));
        peerTokensPerPct = Math.round(medianNumber(peerRows.map((r) => r.tokens_per_pct)));
        if (peerUsdPerPct > 0) {
          ratio = round2(usdPerPct / peerUsdPerPct);
        }
        if (peerTokensPerPct > 0) {
          tokensRatio = round2(tokensPerPct / peerTokensPerPct);
        } else {
          tokensRatio = ratio;
        }

        const enoughEvidence =
          samples >= SOLO_MIN_SAMPLES_FOR_FLAG &&
          dropPctTotal >= SOLO_MIN_TOTAL_DROP_PCT &&
          peerUsdPerPct >= SOLO_MIN_PEER_USD_PER_PCT;
        const bothLow =
          ratio !== null &&
          ratio <= SOLO_USD_RATIO_WARN &&
          (tokensRatio === null || tokensRatio <= SOLO_TOKENS_RATIO_WARN);
        const severeUsdLow = ratio !== null && ratio <= SOLO_USD_RATIO_SEVERE;

        flagged = Boolean(enoughEvidence && (bothLow || severeUsdLow));
        if (flagged) {
          severity = ratio <= SOLO_USD_RATIO_HIGH && samples >= 4 ? 'high' : 'warn';
        }
      }

      const rec = {
        pool: poolKey,
        memberId,
        samples,
        dropPctTotal,
        usdPerPct,
        tokensPerPct,
        peerSamples: peerRows.length,
        peerMembers: peerMemberIds.size,
        peerUsdPerPct,
        peerTokensPerPct,
        ratio,
        tokensRatio,
        flagged,
        severity,
        latestAt,
      };
      byPoolMember.set(`${poolKey}|${memberId}`, rec);
      let mList = memberCandidates.get(memberId);
      if (!mList) {
        mList = [];
        memberCandidates.set(memberId, mList);
      }
      mList.push(rec);
    }
  }

  const byMemberId = new Map();
  let flaggedCount = 0;
  for (const [memberId, list] of memberCandidates.entries()) {
    list.sort((a, b) => {
      if (a.flagged !== b.flagged) return a.flagged ? -1 : 1;
      if (a.flagged && b.flagged) return (a.ratio ?? 99) - (b.ratio ?? 99);
      return b.samples - a.samples || b.dropPctTotal - a.dropPctTotal;
    });
    const best = list[0];
    byMemberId.set(memberId, best);
    if (best.flagged) flaggedCount += 1;
  }

  return {
    windowDays,
    totalSamples: safeRows.length,
    pools: poolsSummary,
    byMemberId,
    byPoolMember,
    flaggedCount,
  };
}
