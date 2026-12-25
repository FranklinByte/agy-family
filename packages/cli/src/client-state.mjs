// State shared by terminal and slash-command joins and syncs.
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  bucketFingerprint, bucketKey, COUNTING_REV, decodeInviteInput, fetchMemberIdentity, getOrCreateSharedDeviceId,
  hasLocalHostedConversationDbs, normalizeSha256Hex, pushSyncPayload, readCountingRev, sameBoardUrl, writeCountingRev,
} from '../../core/src/index.mjs';

import { renameFileAtomic } from '../../core/src/atomic-file.mjs';
import { captureUnconfirmed, pruneReplayRecords, reconcileReplayTotals } from './replay-totals.mjs';
import { cancelPendingSync, pendingScope } from './pending-sync.mjs';

export function clientConfigDir(home = homedir()) {
  return join(home, '.config', 'agy-family');
}

/** `durable`: on the disk before it takes the old file's place, so a power cut leaves one or the other, never an empty file. */
export function writeJsonAtomic(filePath, data, mode = undefined, { durable = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: mode ? 0o700 : undefined });
  if (mode && dir.endsWith(join('.config', 'agy-family'))) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod failures on non-POSIX systems.
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', ...(mode ? { mode } : {}), ...(durable ? { flush: true } : {}) });
  if (mode) {
    try {
      chmodSync(tmpPath, mode);
    } catch {
      // Ignore chmod failures on non-POSIX systems.
    }
  }
  try {
    renameFileAtomic(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}

export function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

// Which conversation databases (or single steps) could not be read so far, and how often: see failureLedger in
// core/scanner.mjs. Saved even when the scan failed, or the tries would never add up. Stays on this device.
export const SCAN_FAILURES_FILE = 'scan-failures.json';
export function saveScanFailures(home, failures) {
  const file = join(clientConfigDir(home), SCAN_FAILURES_FILE);
  try {
    if (failures && Object.keys(failures).length) writeJsonAtomic(file, failures, 0o600);
    else if (existsSync(file)) rmSync(file, { force: true });
  } catch {
    // The next scan counts this try again.
  }
}

// What the board answered to a sync. The upload is already accepted at this point, so a save that fails must not turn
// it into a failed sync (which would be repeated, and the new lock state dropped with it).
export function saveLastResult(home, result) {
  const file = join(clientConfigDir(home), 'last-result.json');
  // An upload the board took only in part does not move the time up to which it has this device's usage.
  const prev = readJsonSafe(file);
  const usageScannedAt = Number(result?.usageScannedAt) || Number(prev?.usageScannedAt) || Number(prev?.localSavedAt) || 0;
  const saved = { ...result, ...(usageScannedAt ? { usageScannedAt } : {}) };
  try {
    writeJsonAtomic(file, saved, 0o600);
  } catch {
    // The lock state below still gets it.
  }
  return saved;
}

// Keep `lock-state.json` fresh whenever ANY sync succeeds (CLI, Stop drain-pending, or /family sync),
// recording local clock (`checkedAt`) and server clock (`serverSyncedAt`) separately so PC clock skew
// can never let an older lock snapshot override a newer unlock from the server.
export function writeLockStateFromSyncResult(res, { cfg, home = homedir(), now = Date.now() } = {}) {
  if (!cfg?.url || !res?.member?.lock || typeof res.member.lock !== 'object') return false;
  try {
    const dir = clientConfigDir(home);
    const lockPath = join(dir, 'lock-state.json');
    const prev = readJsonSafe(lockPath);
    const prevSame =
      prev &&
      prev.url === cfg.url &&
      (!cfg.memberId || !prev.memberId || prev.memberId === cfg.memberId);
    const serverSyncedAt = Number(res.syncedAt) || 0;
    const snap = {
      url: cfg.url,
      memberId: res.member.id || cfg.memberId || (prevSame ? prev.memberId : null) || null,
      role: res.member.role || (prevSame ? prev.role : null) || null,
      checkedAt: now,
      syncedAt: now,
      serverSyncedAt,
      usageAt: Number(res.usageScannedAt) || (prevSame ? Number(prev.usageAt) || 0 : 0) || now,
      lock: res.member.lock,
      serverVersion: typeof res.serverVersion === 'string' ? res.serverVersion : (prevSame ? prev.serverVersion || '' : ''),
      minClientVersion: typeof res.minClientVersion === 'string' ? res.minClientVersion : (prevSame ? prev.minClientVersion || '' : ''),
      quotaMode: res.member.quotaMode,
      quotaStatus: res.member.quotaStatus,
      quotaUsedPct: res.member.quotaUsedPct,
      poolUsedPct: res.member.poolUsedPct,
      quotaPct: res.member.quotaPct,
      resetAt: res.member.resetAt || res.member.lock?.until || null,
      capStatus: res.member.capStatus,
      capReason: res.member.capReason,
      budget: res.member.budget ?? null,
    };
    writeJsonAtomic(lockPath, snap, 0o600);
    return true;
  } catch {
    return false;
  }
}

// Resolve the invite against the board before changing credentials or sending usage.
// Invite URLs issued by older versions do not contain a stable member ID.
export async function joinFamilyBoard(rawInvite, { home = homedir(), now = Date.now(), fetchFn = globalThis.fetch } = {}) {
  const invite = decodeInviteInput(rawInvite);
  const dir = clientConfigDir(home);
  const cfgPath = join(dir, 'client.json');
  const ledgerPath = join(dir, 'account-ledger.json');
  const prev = readJsonSafe(cfgPath) || {};
  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: prev.deviceId });
  const identity = await fetchMemberIdentity({ ...invite, deviceId, fetchFn });
  const sameBoard = sameBoardUrl(prev.url, invite.url);
  let previousId = prev.memberId;
  if (sameBoard && !previousId && existsSync(ledgerPath)) {
    // A legacy config may predate the first confirmed sync. Keep its ledger intact
    // if the previous identity cannot be verified.
    previousId = prev.token === invite.token ? identity.memberId
      : (await fetchMemberIdentity({ url: prev.url, token: prev.token, deviceId, fetchFn })).memberId;
  }
  const sameMember = sameBoard && previousId === identity.memberId;
  const previousBinding = normalizeSha256Hex(prev.expectedEmailHash || readJsonSafe(ledgerPath)?.expectedEmailHash);
  const next = {
    deviceId, url: invite.url, token: invite.token, ...identity,
    viewKey: invite.viewKey || (sameMember ? prev.viewKey : '') || '',
    boardTitle: invite.boardTitle || (sameBoard ? prev.boardTitle : '') || '',
    joinedAt: now,
    syncScope: sameMember && previousBinding === identity.expectedEmailHash ? pendingScope(prev) : randomBytes(16).toString('hex'),
  };
  if (!sameMember || previousBinding !== identity.expectedEmailHash) {
    cancelPendingSync(home);
    for (const file of ['sync-schedule.json', 'synced-hashes.json', 'pending-buckets.json', 'replay-totals.json', 'expired-buckets.json', 'last-payload.json', 'last-result.json', 'last-reminder.json', 'last-version-reminder.json']) {
      rmSync(join(dir, file), { force: true });
    }
  }
  // Conversations that are no longer on this computer were counted for whoever was a member then, not for this one.
  if (!sameMember) {
    const cachePath = join(dir, 'scan-cache.json');
    const cache = readJsonSafe(cachePath);
    const gone = Object.keys(cache || {}).filter((path) => cache[path]?.gone || !existsSync(path));
    if (gone.length) {
      for (const path of gone) delete cache[path];
      writeJsonAtomic(cachePath, cache, 0o600);
    }
  }
  // The ledger says which part of every hour was the member's own account. It is about the family's Google account, not
  // about this membership: someone who leaves and joins again, or installs again, would otherwise be billed for a month of
  // their own use. Only one for another account is of no use here.
  const ledgerFor = normalizeSha256Hex(readJsonSafe(ledgerPath)?.expectedEmailHash);
  if (existsSync(ledgerPath) && (!ledgerFor || (identity.expectedEmailHash && ledgerFor !== identity.expectedEmailHash))) {
    rmSync(ledgerPath, { force: true });
  }
  writeJsonAtomic(cfgPath, next, 0o600, { durable: true });
  return next;
}

export function assertCurrentClient(cfg, home) {
  const current = readJsonSafe(join(clientConfigDir(home), 'client.json'));
  if (!current || current.url !== cfg.url || current.token !== cfg.token || current.joinedAt !== cfg.joinedAt) {
    throw new Error('Family membership changed during sync.');
  }
  return current;
}

// Resolve the binding before reading usage. A response to an upload is too late
// to keep another account's counters and session watermarks on the device.
export async function refreshSyncBinding(cfg, home, deviceId, fetchFn) {
  const identity = await fetchMemberIdentity({ url: cfg.url, token: cfg.token, deviceId, fetchFn });
  const current = assertCurrentClient(cfg, home);
  if (current.memberId && current.memberId !== identity.memberId) throw new Error('Family membership changed during sync.');
  const previous = normalizeSha256Hex(current.expectedEmailHash || cfg.expectedEmailHash);
  const expected = identity.expectedEmailHash || previous;
  if (expected !== previous || !current.memberId) {
    const dir = clientConfigDir(home);
    if (expected !== previous) rmSync(join(dir, 'replay-totals.json'), { force: true });
    if (previous && expected !== previous) {
      rmSync(join(dir, 'account-ledger.json'), { force: true });
      rmSync(join(dir, 'synced-hashes.json'), { force: true });
    }
    writeJsonAtomic(join(dir, 'client.json'), { ...current, memberId: identity.memberId, expectedEmailHash: expected }, 0o600);
  }
  Object.assign(cfg, { memberId: identity.memberId, expectedEmailHash: expected });
}

// Avoid doubling request volume on every periodic sync: only preflight /api/auth/me when the
// client has no memberId yet or believes it is unbound while local hosted DBs exist.
export async function maybeRefreshSyncBinding(cfg, home, deviceId, fetchFn) {
  if (!cfg?.url || !cfg?.token) return;
  const hasBinding = Boolean(normalizeSha256Hex(cfg.expectedEmailHash));
  const dir = clientConfigDir(home);
  const replayPending = existsSync(join(dir, 'pending-buckets.json')) || existsSync(join(dir, 'replay-totals.json')) ||
    readJsonSafe(join(dir, 'last-result.json'))?.blockedByMinVersion;
  if (!replayPending && cfg.memberId && (hasBinding || !hasLocalHostedConversationDbs(home))) return;
  await refreshSyncBinding(cfg, home, deviceId, fetchFn);
}

export function recoveryLimitNotice(count) {
  return count > 0 ? `有 ${count} 个历史小时桶缺少可核实的逐步记录，只能确认累计用量下限，无法确定重叠部分。` : '';
}

export function expiredUsageNotice(count) {
  return count > 0 ? `有 ${count} 个小时桶超出服务端 400 天接收期限，未能补传。已保存在本机 ~/.config/agy-family/expired-buckets.json。` : '';
}

export async function pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes = nextSyncedHashes, scan, home, fetchFn, assertCurrent }) {
  const dir = clientConfigDir(home);
  const path = join(dir, 'synced-hashes.json');
  const pendingPath = join(dir, 'pending-buckets.json');
  const binding = normalizeSha256Hex(cfg.expectedEmailHash);
  const scope = JSON.stringify([pendingScope(cfg), cfg.memberId || '', payload.deviceId, binding]);
  if (payload.recount) {
    // A recount sends what the corrected scan counts. Totals queued or journaled under the old counting would be
    // merged back in at their higher value, so they are dropped: the full scan carries everything still on disk.
    rmSync(pendingPath, { force: true });
    rmSync(join(dir, 'replay-totals.json'), { force: true });
  }
  const saved = readJsonSafe(pendingPath);
  const payloadPath = join(dir, 'last-payload.json');
  const archivePath = join(dir, 'expired-buckets.json');
  const archive = readJsonSafe(archivePath);
  const expired = new Map((archive?.scope === scope ? archive.buckets : []).map(b => [bucketKey(b), b]));
  const pending = new Map();
  if (!saved && !payload.recount) {
    // Upgrade from a CLI that retained its last payload and individual ACK hashes.
    const last = readJsonSafe(join(dir, 'last-result.json'));
    if (last?.blockedByMinVersion && cfg.memberId && (!last.member?.id || last.member.id === cfg.memberId)) {
      const previous = readJsonSafe(payloadPath);
      const sameBinding = binding ? previous?.account?.status === 'verified' && previous.account.emailHash === binding
        : previous?.account?.status === 'unbound';
      if (previous?.deviceId === payload.deviceId && sameBinding && previous.syncedAt >= cfg.joinedAt &&
          previous.syncedAt <= last.versionBlockedAt && Array.isArray(previous.buckets)) {
        const ack = readJsonSafe(path) || {};
        for (const bucket of previous.buckets) {
          if (ack[bucketKey(bucket)] !== bucketFingerprint(bucket)) pending.set(bucketKey(bucket), bucket);
        }
      }
    }
  }
  if (saved?.scope === scope) {
    for (const bucket of saved.buckets) pending.set(bucketKey(bucket), bucket);
  }
  // Only verified local scans may extend a prior device/account observation.
  const canReplay = !binding || (payload.account?.status === 'verified' && payload.account.emailHash === binding);
  const fresh = payload.buckets.filter(bucket => !expired.has(bucketKey(bucket)));
  for (const key of expired.keys()) pending.delete(key);
  const basisPath = join(dir, 'replay-totals.json');
  const savedBasis = readJsonSafe(basisPath);
  const bases = savedBasis?.scope === scope ? savedBasis.buckets : {};
  const saveBasis = () => {
    if (Object.keys(bases).length) writeJsonAtomic(basisPath, { scope, buckets: bases }, 0o600);
    else rmSync(basisPath, { force: true });
  };
  assertCurrent?.();
  const pruned = pruneReplayRecords(bases);
  if (reconcileReplayTotals(fresh, pending, bases, scan, attributedHashes, canReplay) || pruned || (savedBasis && savedBasis.scope !== scope)) saveBasis();
  const checkpoint = () => {
    if (pending.size) writeJsonAtomic(pendingPath, { scope, buckets: [...pending.values()] }, 0o600);
    else rmSync(pendingPath, { force: true });
  };
  assertCurrent?.();
  if (pending.size || saved) checkpoint();

  const deferred = !canReplay && (pending.size > fresh.length ||
    fresh.some(b => bucketFingerprint(b) !== bucketFingerprint(pending.get(bucketKey(b)))));
  const outgoing = { ...payload, buckets: canReplay ? [...pending.values()] : fresh };
  if (deferred) {
    delete outgoing.usageThroughAt;
    outgoing.incompleteSync = true;
  }
  writeJsonAtomic(payloadPath, outgoing, 0o600);
  const confirmed = { ...nextSyncedHashes };
  for (const key of pending.keys()) delete confirmed[key];
  for (const key of expired.keys()) delete confirmed[key];
  let result;
  try {
    result = await pushSyncPayload({
      url: cfg.url, token: cfg.token, payload: outgoing, fetchFn, assertCurrent,
      onBatchAccepted(batch, terminal) {
        let receiptChanged = false;
        for (const bucket of batch) {
          const key = bucketKey(bucket);
          // The ACK covers the current scan as well when we uploaded larger journaled totals.
          const acknowledged = bucketFingerprint(bucket);
          if (canReplay && bases[key] && !bases[key].retain && bucketFingerprint(pending.get(key)) === acknowledged) {
            delete bases[key];
            receiptChanged = true;
          }
          confirmed[key] = nextSyncedHashes[key] ?? acknowledged;
          if (bucketFingerprint(pending.get(key)) === acknowledged) pending.delete(key);
        }
        if (terminal.length) {
          for (const b of terminal) {
            const key = bucketKey(b);
            expired.set(key, pending.get(key));
            if (bases[key]) { delete bases[key]; receiptChanged = true; }
            pending.delete(key);
          }
          // Archive before removing from the retry journal. A crash can only replay an idempotent checkpoint.
          writeJsonAtomic(archivePath, { scope, buckets: [...expired.values()] }, 0o600);
        }
        if (receiptChanged) saveBasis();
        writeJsonAtomic(path, confirmed, 0o600);
        checkpoint();
      },
    });
  } finally {
    if (pending.size) {
      assertCurrent?.();
      if (captureUnconfirmed(bases, pending, scan, attributedHashes, canReplay)) saveBasis();
    }
  }
  // Done with the old counting: the board settled the recount (or predates it), or this client never synced under it.
  const countingDone = payload.recount
    ? result && (result.countingRev === undefined || Number(result.countingRev) >= COUNTING_REV)
    : Number(payload.countingRev) >= COUNTING_REV && result?.ok !== false && !result?.pausedByAccountMismatch;
  if (countingDone && readCountingRev(home) < COUNTING_REV) {
    try { writeCountingRev(home); } catch {}
  }
  return {
    ...result,
    expiredBucketCount: expired.size,
    lowerBoundBucketCount: Object.values(bases).filter(b => !b.rows).length,
    // The board has everything this device had used when the scan began.
    ...(!pending.size && result?.acceptedBuckets === outgoing.buckets.length ? { usageScannedAt: payload.syncedAt } : {}),
    // Done, as far as this device can tell. When the account cannot be recognised no coverage is claimed, and asking again
    // changes nothing: the worker used to go on scanning and uploading for as long as the computer was on. The next turn
    // syncs again anyway. (From upstream 3cdf452.)
    usageSyncComplete: Boolean(!pending.size && result.acceptedBuckets === outgoing.buckets.length &&
      (outgoing.usageThroughAt
        ? result.usageThroughAt === undefined || result.usageThroughAt !== null
        : !deferred && scan && !scan.readFailed && (Number(payload.lookbackDays) || 0) >= 7 && !payload.usageThroughAt)),
  };
}
