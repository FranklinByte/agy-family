// What the share guard did on this device, kept locally for the owner (family branch).
//
// Two small append-only logs, so parallel hook processes (one per model call, subagents included) never lose
// each other's lines:
//   - guard-log.jsonl: every model call the guard stopped (when, why, where, which pool, and the figures it used);
//   - hook-times.log: how long each PreInvocation check took.
// The board gets a summary with each self-check (stops in the last 7 days and the latest one) and the details only
// in a detailed report the owner asks for. Nothing here names a person, an account, a path or a conversation.

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { clientConfigDir } from './client-state.mjs';

const GUARD_LOG = 'guard-log.jsonl';
const HOOK_TIMES_LOG = 'hook-times.log';
const GUARD_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const GUARD_MAX_BYTES = 64 * 1024;
const HOOK_TIMES_KEEP_MS = 24 * 60 * 60 * 1000;
const HOOK_TIMES_MAX_BYTES = 96 * 1024;
const WHY = new Set(['budget', 'lock', 'manual', 'cap', 'version']);
const WHERE = new Set(['turn', 'mid', 'sub']);
const POOLS = new Set(['gemini', 'thirdParty', 'all']);

const round = (n, d = 4) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 10 ** d) / 10 ** d : undefined);

function readLines(file) {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

// Append one line; when the file has grown past its cap, first keep only what is still recent.
function appendCapped(file, line, { maxBytes, keep }) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    let size = 0;
    try {
      size = readFileSync(file).length;
    } catch {
      size = 0;
    }
    if (size > maxBytes) {
      const kept = readLines(file).filter(keep);
      writeFileSync(file, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o600 });
    }
    appendFileSync(file, line + '\n', { mode: 0o600 });
  } catch {
    // Losing a record is better than disturbing the member's session.
  }
}

/** One stopped model call. `steps`/`perStep`/`left` are the local count and the board's figures, when they decided. */
export function recordGuardStop({ home = homedir(), now = Date.now(), why, where, pool, steps, perStep, left } = {}) {
  const entry = {
    at: now,
    why: WHY.has(why) ? why : 'lock',
    where: WHERE.has(where) ? where : 'turn',
    pool: POOLS.has(pool) ? pool : 'all',
    ...(Number.isFinite(Number(steps)) ? { steps: Math.max(0, Math.floor(Number(steps))) } : {}),
    ...(round(perStep) !== undefined ? { perStep: round(perStep) } : {}),
    ...(round(left) !== undefined ? { left: round(left) } : {}),
  };
  appendCapped(join(clientConfigDir(home), GUARD_LOG), JSON.stringify(entry), {
    maxBytes: GUARD_MAX_BYTES,
    keep: (l) => {
      try {
        return now - Number(JSON.parse(l).at) < GUARD_KEEP_MS;
      } catch {
        return false;
      }
    },
  });
}

export function readGuardStops(home = homedir(), now = Date.now()) {
  const out = [];
  for (const line of readLines(join(clientConfigDir(home), GUARD_LOG))) {
    try {
      const e = JSON.parse(line);
      const at = Number(e.at);
      if (Number.isFinite(at) && at <= now + 60_000 && now - at < GUARD_KEEP_MS) out.push({ ...e, at });
    } catch {
      // Skip a broken line.
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** For each self-check: how many calls were stopped in the last 7 days, and the latest one. */
export function guardSummary(home = homedir(), now = Date.now()) {
  const recent = readGuardStops(home, now).filter((e) => now - e.at < 7 * 24 * 60 * 60 * 1000);
  if (!recent.length) return null;
  const last = recent[recent.length - 1];
  return { n: recent.length, last: { at: last.at, why: last.why, where: last.where, pool: last.pool } };
}

/** How long one PreInvocation check took, from process start to the answer. */
export function recordHookTiming({ home = homedir(), now = Date.now(), ms } = {}) {
  const v = Math.max(0, Math.round(Number(ms) || 0));
  appendCapped(join(clientConfigDir(home), HOOK_TIMES_LOG), `${now}|${v}`, {
    maxBytes: HOOK_TIMES_MAX_BYTES,
    keep: (l) => now - Number(l.split('|')[0]) < HOOK_TIMES_KEEP_MS,
  });
}

/** Timing over the last 24 hours: count, median, 95th percentile, maximum, and the five slowest checks. */
export function hookTimingStats(home = homedir(), now = Date.now()) {
  const rows = readLines(join(clientConfigDir(home), HOOK_TIMES_LOG))
    .map((l) => l.split('|').map(Number))
    .filter(([at, ms]) => Number.isFinite(at) && Number.isFinite(ms) && now - at < HOOK_TIMES_KEEP_MS && at <= now + 60_000);
  if (!rows.length) return { n: 0 };
  const sorted = rows.map((r) => r[1]).sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return {
    n: rows.length,
    p50: pick(0.5),
    p95: pick(0.95),
    max: sorted[sorted.length - 1],
    slowest: rows.sort((a, b) => b[1] - a[1]).slice(0, 5).map(([at, ms]) => ({ at, ms })),
  };
}

/**
 * For the owner's detailed report: the latest stops, what the board last said was left per pool (and how long ago),
 * how many steps this device has run since, and how long the checks take.
 */
export function collectGuardReport({ home = homedir(), now = Date.now() } = {}) {
  let snap = null;
  try {
    snap = JSON.parse(readFileSync(join(clientConfigDir(home), 'lock-state.json'), 'utf8'));
  } catch {
    snap = null;
  }
  const base = String(Number(snap?.checkedAt || snap?.syncedAt || 0) || 0);
  const steps = { gemini: 0, thirdParty: 0 };
  for (const line of readLines(join(clientConfigDir(home), 'pool-steps.log'))) {
    if (!line.startsWith(base + '|')) continue;
    const pool = line.slice(base.length + 1).split('|')[0];
    if (pool in steps) steps[pool]++;
  }
  const budget = {};
  for (const pool of ['gemini', 'thirdParty']) {
    const b = snap?.budget?.[pool];
    if (b) budget[pool] = { left: round(b.headroomUsd), leftPct: round(b.headroomPct, 2), perStep: round(b.usdPerStep), stepsSince: steps[pool] };
  }
  return {
    stops: readGuardStops(home, now).slice(-20),
    locked: Boolean(snap?.lock?.locked),
    lockPools: Array.isArray(snap?.lock?.lockedPools) ? snap.lock.lockedPools.slice(0, 2) : null,
    figureAgeMin: snap?.checkedAt ? Math.max(0, Math.round((now - Number(snap.checkedAt)) / 60_000)) : null,
    budget: Object.keys(budget).length ? budget : null,
    hookTimes: hookTimingStats(home, now),
  };
}
