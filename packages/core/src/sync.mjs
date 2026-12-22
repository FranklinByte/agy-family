// Privacy-safe sync payload builder, delta-bucket differ, and HTTP client.

import { manualRecoveryGuide } from './version-recovery.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { aggregateHourlyBuckets, DEFAULT_LOOKBACK_DAYS, MAX_BUCKET_AGE_MS, MAX_BUCKETS_PER_SYNC } from './buckets.mjs';
import {
  applyAccountAttributionFilter,
  detectLocalActiveAccountHash,
  normalizeSha256Hex,
} from './account.mjs';
import { normalizeBaseUrl } from './invite.mjs';
import { syncPersonalAccountQuota } from './cloud-quota.mjs';
import { extractLocalSubscriptionQuota, readMasterConfig } from './quota.mjs';
import { renameLedgerModels } from './relabel.mjs';
import { scanLocalUsage } from './scanner.mjs';
import { isHostedUsageSource, USAGE_SOURCES } from './usage-sources.mjs';

const DEFAULT_CLIENT_VERSION = '0.7.4';

export function deriveAnonymousDeviceId(seed) {
  const input = String(seed || '').trim() || randomBytes(16).toString('hex');
  return createHash('sha256').update(`agy-family-device:${input}`).digest('hex').slice(0, 16);
}

// Shared per-machine anonymous device ID (~/.config/agy-family/device-id) so repeated CLI
// invocations and Stop hooks on the same computer stay strictly idempotent.
export function getOrCreateSharedDeviceId({ home = homedir(), fallbackId = '', persist = true } = {}) {
  const filePath = join(home, '.config', 'agy-family', 'device-id');
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, 'utf8').trim();
      if (/^[a-zA-Z0-9_-]{8,32}$/.test(existing)) return existing;
    }
  } catch {
    // Fall through to generate a fresh anonymous device ID.
  }

  const nextId =
    typeof fallbackId === 'string' && /^[a-zA-Z0-9_-]{8,32}$/.test(fallbackId.trim())
      ? fallbackId.trim()
      : deriveAnonymousDeviceId();
  if (!persist) return nextId;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      chmodSync(dirname(filePath), 0o700);
    } catch {}
    writeFileSync(filePath, `${nextId}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX systems.
    }
  } catch {
    // Non-fatal if home directory is read-only.
  }
  return nextId;
}

// How the client counts usage. 1 (1.0.14): a step copied into another conversation (Side Question) is billed once.
// 2 (1.0.16): the same for T3 Code and standalone ACP forks, which copy the parent conversation's database.
// A client that moves to a new revision uploads all its buckets once with `recount: true`; the board then takes
// those totals as they are (instead of keeping the higher stored ones) and says so with `countingRev` in its reply.
export const COUNTING_REV = 2;
// How long after its last turn the IDE still says which account this device is on.
const IDE_IN_USE_MS = 24 * 60 * 60 * 1000;
// The ledger correction for Side Question copies belongs to revision 1: only a device coming from revision 0 needs it
// (a device already on revision 1 has had it, or built its ledger without the copies).
const NATIVE_COPY_REV = 1;

export function countingRevPath(home = homedir()) {
  return join(home, '.config', 'agy-family', 'counting-rev.json');
}

export function readCountingRev(home = homedir()) {
  try {
    return Number(JSON.parse(readFileSync(countingRevPath(home), 'utf8').replace(/^\uFEFF/, '')).rev) || 0;
  } catch {
    return 0;
  }
}

export function writeCountingRev(home = homedir(), rev = COUNTING_REV, now = Date.now()) {
  const file = countingRevPath(home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rev, at: now }) + '\n', { mode: 0o600 });
}

export function bucketKey(bucket) {
  return `${bucket.hourMs}|${bucket.source}|${bucket.model}`;
}

export function bucketFingerprint(bucket) {
  return `${bucket.inputTokens}:${bucket.outputTokens}:${bucket.cacheReadTokens}:${bucket.thinkingTokens || 0}:${bucket.steps}:${bucket.estUsd}`;
}

export function diffSyncBuckets(buckets, syncedHashes = null, { fullSync = false } = {}) {
  const prev = syncedHashes && typeof syncedHashes === 'object' ? syncedHashes : {};
  const nextSyncedHashes = {};
  const changed = [];

  for (const b of buckets || []) {
    const key = bucketKey(b);
    const fp = bucketFingerprint(b);
    nextSyncedHashes[key] = fp;
    if (fullSync || prev[key] !== fp) {
      changed.push(b);
    }
  }

  return {
    buckets: changed,
    nextSyncedHashes,
    totalBuckets: (buckets || []).length,
    changedBuckets: changed.length,
  };
}

// How recent a family quota reading must be to be sent while the device itself is on another account.
const QUOTA_FRESH_ON_OTHER_ACCOUNT_MS = 3 * 60_000;

export async function buildSyncPayload({
  deviceId,
  clientKind = 'cli',
  clientVersion = DEFAULT_CLIENT_VERSION,
  buildClientDiag = null,
  home,
  roots = null,
  sourceFilter = 'all',
  reader = null,
  fileCache = null,
  scanFailures = null,
  syncedHashes = null,
  expectedEmailHash = '',
  activeEmailHash = null,
  hintEmail = '',
  ideStateDbPath = '',
  sqlJsModule = null,
  accountLedger = null,
  trustHostedSources = false,
  fullSync = false,
  lookbackDays = DEFAULT_LOOKBACK_DAYS,
  now = Date.now(),
  refreshPersonalQuota = true,
  forcePersonalQuota = false,
  personalQuotaFetch = null,
  readKeyring = undefined,
  freshSystemCredential = false,
} = {}) {
  // Quota is read only through the official agy (probeLiveQuotaViaAgyCli, the status line): calling Google's internal
  // Cloud Code endpoints with the local Antigravity sign-in is using Antigravity's credentials in third-party
  // software, which Google's terms forbid (T3 Code had to remove the same calls; upstream dropped them in 0.7.13).
  // Only a caller that supplies its own transport (tests) still reaches cloud-quota.mjs.
  if (refreshPersonalQuota !== false && typeof personalQuotaFetch === 'function') {
    try {
      const mCfg = !expectedEmailHash ? readMasterConfig({ home }) : null;
      const quotaExpectedHash = normalizeSha256Hex(expectedEmailHash || mCfg?.emailHash || '');
      await syncPersonalAccountQuota({
        home,
        expectedEmailHash: quotaExpectedHash,
        now,
        force: forcePersonalQuota === true,
        fetchFn: personalQuotaFetch || undefined,
        env: personalQuotaFetch ? {} : undefined,
        ...(readKeyring !== undefined ? { readKeyring } : {}),
      });
    } catch {
      // Usage sync must still proceed when the personal quota read fails.
    }
  }
  // Models this version has learnt the name of: first everything that is remembered goes by that name too.
  ({ ledger: accountLedger, hashes: syncedHashes } = renameLedgerModels(accountLedger, syncedHashes));
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  const scan = await scanLocalUsage({
    home,
    roots,
    sourceFilter,
    reader,
    fileCache,
    expectedEmailHash: cleanExpected,
    trustHostedSources: Boolean(trustHostedSources),
    forceRead: fullSync,
    failures: scanFailures,
    now,
  });
  const sinceMs = now - Math.max(1, Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS) * 24 * 60 * 60 * 1000;
  // The Desktop App and the standalone IDE report under one source but each has its own sign-in: kept apart until it is
  // clear whose usage it is (applyAccountAttributionFilter), then sent as one.
  const ideEntries = Array.isArray(scan.ideEntries) ? scan.ideEntries : [];
  const fromIde = new Set(ideEntries);
  const allBuckets = ideEntries.length
    ? [
        ...aggregateHourlyBuckets(scan.entries.filter((e) => !fromIde.has(e)), { sinceMs, now }),
        ...aggregateHourlyBuckets(ideEntries, { sinceMs, now }).map((b) => ({ ...b, app: 'ide' })),
      ]
    : aggregateHourlyBuckets(scan.entries, { sinceMs, now });

  const detected =
    activeEmailHash !== null && activeEmailHash !== undefined
      ? {
          emailHash: normalizeSha256Hex(activeEmailHash) || null,
          source: 'explicit',
          bySource: {
            desktop: normalizeSha256Hex(activeEmailHash) || null,
            cli: normalizeSha256Hex(activeEmailHash) || null,
          },
        }
      : await detectLocalActiveAccountHash({
          home,
          clientKind,
          expectedEmailHash,
          hintEmail,
          ideStateDbPath,
          sqlJsModule,
          now,
          ...(readKeyring !== undefined ? { readSystemCredential: readKeyring } : {}),
          freshSystemCredential,
          ideHub: ideEntries.length > 0,
        });

  const verifiedHosted = Array.isArray(scan.verifiedHostedSources) ? scan.verifiedHostedSources : [];
  // The device counts as on the family's account while the IDE is, also when the Desktop App is open on another one: that
  // is what its usage says. Only an IDE in use counts; one that merely was signed in once does not.
  const ideOnFamily = Boolean(cleanExpected && detected.emailHash && detected.emailHash !== cleanExpected &&
    detected.usageByApp?.ideBy && detected.usageByApp.ide === cleanExpected && ideEntries.some((e) => e.ts > now - IDE_IN_USE_MS));
  const primaryActiveHash = ideOnFamily ? cleanExpected
    : detected.emailHash || (cleanExpected && verifiedHosted.length > 0 ? cleanExpected : null);
  const primarySource = ideOnFamily ? 'ide-state' : detected.emailHash
    ? detected.source || 'none'
    : cleanExpected && verifiedHosted.length > 0
      ? 'hosted-token'
      : detected.source || 'none';
  const activeBySource = { ...(detected.bySource || {}) };
  if (cleanExpected) {
    const cliFallback = detected.bySource?.cli || detected.emailHash || null;
    for (const src of USAGE_SOURCES) {
      if (!isHostedUsageSource(src)) continue;
      if (verifiedHosted.includes(src)) {
        activeBySource[src] = cleanExpected;
      } else if (trustHostedSources) {
        activeBySource[src] = cliFallback;
      }
    }
  }

  // First sync under a new counting revision by a client that synced under the old one: send every bucket so the
  // board can replace what it stored. A fresh install already counts the new way and has nothing to correct.
  const fromCountingRev = readCountingRev(home);
  const recount = sourceFilter === 'all' && fromCountingRev < COUNTING_REV &&
    Boolean(syncedHashes && typeof syncedHashes === 'object' && Object.keys(syncedHashes).length);
  // One-time ledger correction under counting revision 1. A copy that appeared while this device was on another
  // account (a Side Question opened there) raised old hours' raw totals, and the ledger recorded that rise as excluded
  // non-family usage. The copy is no longer counted, so its amount comes out of the exclusions too (never below zero),
  // or the family usage of those hours would come out short by the copy. Flagged in the ledger so a retried recount
  // does not subtract it twice.
  let ledgerForAttribution = accountLedger;
  let ledgerCorrected = false;
  if (recount && fromCountingRev < NATIVE_COPY_REV && accountLedger?.excluded && !(Number(accountLedger.dupCorrectedRev) >= NATIVE_COPY_REV)) {
    const excluded = { ...accountLedger.excluded };
    const copies = Array.isArray(scan.duplicateEntries) && scan.duplicateEntries.length
      ? aggregateHourlyBuckets(scan.duplicateEntries, { sinceMs: 0, now })
      : [];
    for (const c of copies) {
      const key = `${c.hourMs}|${c.source}|${c.model}`;
      const ex = excluded[key];
      if (!ex) continue;
      excluded[key] = {
        in: Math.max(0, (ex.in || 0) - (c.inputTokens || 0)),
        out: Math.max(0, (ex.out || 0) - (c.outputTokens || 0)),
        cache: Math.max(0, (ex.cache || 0) - (c.cacheReadTokens || 0)),
        think: Math.max(0, (ex.think || 0) - (c.thinkingTokens || 0)),
        steps: Math.max(0, (ex.steps || 0) - (c.steps || 0)),
      };
    }
    ledgerForAttribution = { ...accountLedger, excluded };
    ledgerCorrected = true;
  }
  const attr = applyAccountAttributionFilter(allBuckets, {
    expectedEmailHash,
    activeEmailHash: primaryActiveHash || '',
    activeBySource,
    activeByApp: detected.usageByApp || null,
    syncedHashes,
    ledger: ledgerForAttribution,
    // A recount replaces stored totals with what is sent: a few hours alone must not settle it.
    sendEarlierFamilyUsage: !recount,
    now,
  });
  if (attr.nextLedger && (ledgerCorrected || accountLedger?.dupCorrectedRev)) {
    attr.nextLedger.dupCorrectedRev = ledgerCorrected ? NATIVE_COPY_REV : accountLedger.dupCorrectedRev;
  }

  const useDelta = !fullSync && !recount && syncedHashes && typeof syncedHashes === 'object';
  const diff = diffSyncBuckets(attr.buckets, useDelta ? syncedHashes : null, { fullSync: !useDelta });
  const nextSyncedHashes =
    attr.hasMismatchSource && syncedHashes && typeof syncedHashes === 'object'
      ? { ...syncedHashes, ...diff.nextSyncedHashes }
      : diff.nextSyncedHashes;

  const effectiveStatus =
    diff.buckets.length > 0 && cleanExpected && attr.accountStatus === 'mismatch'
      ? 'verified'
      : attr.accountStatus;
  // On account mismatch, send an opaque non-PII sentinel hash (derived only from the board's own expectedEmailHash)
  // so the server reliably marks `mismatch` (including older boards) without exposing the member's unrelated personal
  // account email hash to offline dictionary reversal.
  const mismatchSentinelHash = cleanExpected
    ? createHash('sha256').update(`agy-family-mismatch:${cleanExpected}`).digest('hex')
    : null;
  const effectiveReportedHash =
    diff.buckets.length > 0 && cleanExpected && attr.accountStatus === 'mismatch'
      ? cleanExpected
      : effectiveStatus === 'mismatch'
        ? mismatchSentinelHash
        : cleanExpected ? primaryActiveHash || null : null; // Not bound to an account: no hash of whoever is signed in.

  // The quota cache keeps one slot per account. While this device is on another account, the family slot is only
  // current if it was just read (the saved family sign-in can still read it); otherwise it holds what was read before
  // the switch, and sending that would pass an old family figure off as current, so it stays home.
  const localQuota = extractLocalSubscriptionQuota({
    home,
    expectedEmailHash: cleanExpected,
    now,
  });
  // What goes along is the figures and which bound account they are for: no masked address, no plan name, and nothing at
  // all from a device that is not bound to an account (there is no telling whose figures those are).
  const subscriptionQuota =
    !localQuota || !cleanExpected ||
    (attr.accountStatus === 'mismatch' && !(now - (Number(localQuota.observedAt) || 0) <= QUOTA_FRESH_ON_OTHER_ACCOUNT_MS))
      ? null
      : {
          emailHash: localQuota.emailHash,
          source: localQuota.source,
          isMasterExplicit: localQuota.isMasterExplicit,
          observedAt: localQuota.observedAt,
          buckets: localQuota.buckets,
        };

  // Device self-check for the board's admin view (family branch). Never allowed to break a sync.
  let clientDiag = null;
  if (typeof buildClientDiag === 'function') {
    try {
      clientDiag = buildClientDiag({
        accountStatus: effectiveStatus,
        primarySource,
        surfaces: detected.surfaces || [],
        desktopHub: detected.desktopHub || '',
        quotaWithheld: Boolean(localQuota && cleanExpected && !subscriptionQuota),
        duplicateSteps: Number(scan.duplicateSteps) || 0,
        skippedDbs: Number(scan.skippedDbs) || 0,
        // The IDE counts as the family's next to a Desktop App on another account: how that is known (live / record).
        ideBy: ideOnFamily ? detected.usageByApp.ideBy : '',
      }) || null;
    } catch {
      clientDiag = null;
    }
  }

  const rawPlat = typeof process !== 'undefined' ? process.platform : '';
  const platformLabel = rawPlat === 'darwin' ? 'macOS' : rawPlat === 'win32' ? 'Windows' : rawPlat === 'linux' ? 'Linux' : '';

  const effectiveDeviceId = String(deviceId || deriveAnonymousDeviceId()).slice(0, 32);
  const canSendOdometer = Boolean(scan.complete && !(attr.pausedByMismatch && diff.buckets.length === 0));
  const sessionCutoffMs = now - 30 * 24 * 60 * 60 * 1000;
  // Anonymous per-conversation odometer: hashes `deviceId|source:filename` locally so zero filenames/paths leave the device.
  const sessionWatermarks = canSendOdometer && Array.isArray(scan.fileSummaries)
    ? scan.fileSummaries
        .filter((f) => (Number(f.steps) || 0) >= 2 && (!f.lastTsMs || f.lastTsMs >= sessionCutoffMs))
        .sort((a, b) => (Number(b.lastTsMs) || 0) - (Number(a.lastTsMs) || 0) || (Number(b.steps) || 0) - (Number(a.steps) || 0))
        .slice(0, 64)
        .map((f) => ({
          id: createHash('sha256')
            .update(`${effectiveDeviceId}|${f.session}`)
            .digest('hex')
            .slice(0, 12),
          steps: Math.max(0, Math.floor(Number(f.steps) || 0)),
          tokens: Math.max(0, Math.floor(Number(f.tokens) || 0)),
          lastTsMs: Math.max(0, Math.floor(Number(f.lastTsMs) || 0)),
        }))
    : null;

  const payload = {
    schemaVersion: 1,
    syncMode: useDelta ? 'delta' : 'full',
    countingRev: COUNTING_REV,
    ...(recount ? { recount: true } : {}),
    deviceId: effectiveDeviceId,
    client: {
      kind: clientKind === 'extension' ? 'extension' : 'cli',
      version: String(clientVersion || DEFAULT_CLIENT_VERSION).slice(0, 24),
      ...(platformLabel ? { platform: platformLabel } : {}),
      ...(clientDiag ? { diag: clientDiag } : {}),
    },
    account: {
      emailHash: effectiveReportedHash,
      source: primarySource,
      status: effectiveStatus,
    },
    syncedAt: now,
    ...(scan.complete && ['verified', 'unbound', 'mismatch'].includes(effectiveStatus) && lookbackDays >= 7
      ? { usageThroughAt: now } : {}),
    lookbackDays: Math.max(1, Number(lookbackDays) || DEFAULT_LOOKBACK_DAYS),
    odometer: canSendOdometer ? scan.odometer || { dbFiles: 0, allTimeSteps: 0, allTimeTokens: 0 } : null,
    ...(sessionWatermarks ? { sessionWatermarks } : {}),
    ...(subscriptionQuota ? { subscriptionQuota } : {}),
    buckets: diff.buckets,
  };

  return {
    payload,
    scan,
    nextSyncedHashes,
    attributedHashes: diff.nextSyncedHashes,
    nextAccountLedger: attr.nextLedger,
    detectedAccount: detected,
    stats: {
      totalBuckets: diff.totalBuckets,
      changedBuckets: diff.changedBuckets,
      deltaSaved: Math.max(0, diff.totalBuckets - diff.changedBuckets),
      accountStatus: effectiveStatus,
      pausedByMismatch: attr.pausedByMismatch && diff.buckets.length === 0,
      // This device is on another account now, and the buckets are what it used on the family's before.
      earlierFamilyUsage: Boolean(attr.earlierFamilyBuckets && attr.accountStatus === 'mismatch' && diff.buckets.length),
      skippedHostedDbs: Number(scan.skippedHostedDbs) || 0,
      skippedHostedSources: Array.isArray(scan.skippedHostedSources) ? scan.skippedHostedSources : [],
    },
  };
}

async function postSyncBatch(endpoint, token, payload, fetchFn, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${String(token || '').trim()}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      const err = new Error(json?.error || `Sync failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
      err.status = res.status;
      if (json && typeof json === 'object') {
        if (typeof json.code === 'string') err.code = json.code;
        if (typeof json.minClientVersion === 'string') err.minClientVersion = json.minClientVersion;
        if (typeof json.serverVersion === 'string') err.serverVersion = json.serverVersion;
      }
      if (res.status === 426 || err.code === 'CLIENT_VERSION_TOO_OLD') {
        err.message = manualRecoveryGuide(err.minClientVersion);
      }
      throw err;
    }
    if (json?.ok !== true || !Number.isInteger(json.acceptedBuckets) || json.acceptedBuckets < 0 || json.acceptedBuckets > payload.buckets.length) {
      throw new Error('Invalid sync acknowledgement from board.');
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function pushSyncPayload({ url, token, payload, fetchFn = globalThis.fetch, timeoutMs = 15_000, onBatchAccepted, assertCurrent } = {}) {
  const endpoint = `${normalizeBaseUrl(url)}/api/sync`;
  const { buckets = [], odometer, sessionWatermarks, subscriptionQuota, usageThroughAt, ...common } = payload;
  let acceptedBuckets = 0;
  let integrityBlocked = 0;
  let masterQuotaUpdated = false;
  // Send at least one request for an empty heartbeat. Attach quota/odometer only
  // to the last batch so their alerts are evaluated after all usage has arrived.
  for (let offset = 0; ; offset += MAX_BUCKETS_PER_SYNC) {
    const batch = buckets.slice(offset, offset + MAX_BUCKETS_PER_SYNC);
    const last = offset + batch.length === buckets.length;
    assertCurrent?.();
    // A failed or partially accepted earlier batch cannot be covered by the final one.
    const completeBatch = last && acceptedBuckets === offset && !integrityBlocked;
    const covered = completeBatch && usageThroughAt;
    const body = { ...common, incompleteSync: Boolean(common.incompleteSync || !completeBatch), ...(last ? { odometer, ...(sessionWatermarks ? { sessionWatermarks } : {}), subscriptionQuota } : {}), ...(covered ? { usageThroughAt } : {}), buckets: batch };
    const { acceptedBucketIndexes, integrityBlockedBucketIndexes, ...result } = await postSyncBatch(endpoint, token, body, fetchFn, timeoutMs);
    acceptedBuckets += result.acceptedBuckets;
    integrityBlocked += result.integrityBlocked || 0;
    masterQuotaUpdated ||= Boolean(result.masterQuotaUpdated);
    if (!result.pausedByAccountMismatch && onBatchAccepted) {
      // Older boards return just a count. On a mixed acknowledgement their
      // accepted subset is unknown, so keep that batch pending for the next scan.
      let confirmed = [];
      if (result.acceptedBuckets === batch.length) {
        confirmed = batch;
      } else if (Array.isArray(acceptedBucketIndexes)) {
        const indexes = new Set(acceptedBucketIndexes);
        if (indexes.size !== acceptedBucketIndexes.length || indexes.size !== result.acceptedBuckets ||
          acceptedBucketIndexes.some((i) => !Number.isInteger(i) || i < 0 || i >= batch.length)) {
          throw new Error('Invalid bucket indexes in sync acknowledgement.');
        }
        confirmed = acceptedBucketIndexes.map((i) => batch[i]);
      }
      // Only explicitly unaccepted buckets outside both clocks' retention window are terminal.
      // Count-only mixed ACKs from older boards remain ambiguous.
      let expired = [];
      if (Number.isSafeInteger(result.syncedAt) && result.acceptedBuckets < batch.length &&
          (!result.acceptedBuckets || Array.isArray(acceptedBucketIndexes))) {
        const cutoff = Math.min(Date.now(), result.syncedAt) - MAX_BUCKET_AGE_MS;
        const accepted = new Set(confirmed);
        expired = batch.filter(b => !accepted.has(b) && Number.isSafeInteger(b?.hourMs) && b.hourMs < cutoff);
      }
      // Note: When `result.integrityBlocked > 0` on an accepted batch, the server has already preserved its
      // higher MAX() total in storage. Keep confirming the bucket's current local fingerprint so a deleted or
      // compacted historical conversation never loops forever in `pending-buckets.json`; if local usage in that
      // hour later grows, `diffSyncBuckets` detects the new fingerprint and uploads it automatically.
      assertCurrent?.();
      await onBatchAccepted(confirmed, expired);
    }
    if (last || result.pausedByAccountMismatch) {
      return { ...result, acceptedBuckets, integrityBlocked, masterQuotaUpdated };
    }
  }
}

export async function fetchMemberIdentity({ url, token, deviceId, fetchFn = globalThis.fetch }) {
  if (!token) throw new Error('Invite token is required.');
  const response = await fetchFn(`${normalizeBaseUrl(url)}/api/auth/me`, {
    headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  let identity;
  if (response.ok) {
    const me = await response.json();
    if (!me.authenticated || !me.memberId) throw new Error('Invalid or revoked member invite.');
    identity = { memberId: me.memberId, memberName: me.memberName, expectedEmailHash: me.expectedEmailHash };
  } else if (response.status !== 404) {
    throw new Error(`Cannot verify this invite (HTTP ${response.status}).`);
  }
  if (identity?.expectedEmailHash === undefined) {
    // Older boards identify the member on /auth/me but return the current binding
    // only on /sync. Verify it with an empty heartbeat before scanning any usage.
    const heartbeat = await pushSyncPayload({ url, token, fetchFn, payload: { deviceId, client: { kind: 'cli', version: DEFAULT_CLIENT_VERSION }, incompleteSync: true, buckets: [] } });
    const member = heartbeat.member;
    if (!member?.id || (identity && member.id !== identity.memberId)) throw new Error('Cannot verify member identity.');
    identity = { memberId: member.id, memberName: member.name || identity?.memberName, expectedEmailHash: member.expectedEmailHash };
  }
  const expected = identity.expectedEmailHash;
  if (expected !== null && expected !== '' && !normalizeSha256Hex(expected)) throw new Error('Cannot verify the bound account.');
  return { ...identity, expectedEmailHash: normalizeSha256Hex(expected) };
}

export async function fetchMemberLockStatus({
  url,
  token = '',
  fetchFn = globalThis.fetch,
  timeoutMs = 1200,
} = {}) {
  if (!url || !token) return { ok: false, status: 0 };
  const base = normalizeBaseUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/member/status`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${String(token).trim()}`,
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    if (res.status === 404) return { ok: false, unsupported: true, status: 404 };
    if (!res.ok) return { ok: false, status: res.status };
    const data = await res.json();
    if (!data || data.ok !== true || !data.lock || typeof data.lock !== 'object') {
      return { ok: false, status: res.status };
    }
    return { ok: true, status: res.status, data };
  } catch {
    return { ok: false, status: 0, networkError: true };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBoardSummary({
  url,
  viewKey = '',
  token = '',
  adminKey = '',
  period = 'today',
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const base = normalizeBaseUrl(url);
  const qs = new URLSearchParams({ period });
  const headers = {};
  if (viewKey) headers['X-View-Key'] = String(viewKey).trim();
  if (token) headers.Authorization = `Bearer ${String(token).trim()}`;
  if (adminKey) headers['X-Admin-Key'] = String(adminKey).trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/board?${qs.toString()}`, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: controller.signal,
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json?.error || `Board fetch failed (HTTP ${res.status})`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export async function requestWebLoginTicket({
  url,
  token = '',
  adminKey = '',
  readonly = false,
  ttlSec = 60,
  fetchFn = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const base = normalizeBaseUrl(url);
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${String(token).trim()}`;
  if (adminKey) headers['X-Admin-Key'] = String(adminKey).trim();
  if (!headers.Authorization && !headers['X-Admin-Key']) {
    throw new Error('Not joined or linked to any family board. Run "agy-family join <invite>" or "agy-family host link".');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${base}/api/auth/ticket`, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify({ readonly: Boolean(readonly), ttlSec }),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      throw new Error(json?.error || `Ticket request failed (HTTP ${res.status}): ${text.slice(0, 160)}`);
    }
    if (!json || typeof json !== 'object') {
      throw new Error('Invalid ticket response from board.');
    }
    const ticket = String(json.ticket || '').trim();
    if (!/^agt_[A-Za-z0-9_-]{16,128}$/.test(ticket)) {
      throw new Error('Board returned an invalid login ticket format.');
    }
    const baseParsed = new URL(base);
    if (json.enterUrl !== undefined && json.enterUrl !== null && String(json.enterUrl).trim() !== '') {
      let enterParsed;
      try {
        enterParsed = new URL(String(json.enterUrl));
      } catch {
        throw new Error('Board returned a malformed login URL.');
      }
      if (
        (enterParsed.protocol !== 'http:' && enterParsed.protocol !== 'https:') ||
        enterParsed.origin !== baseParsed.origin ||
        !enterParsed.pathname.endsWith('/auth/enter')
      ) {
        throw new Error('Board returned an untrusted login URL outside the configured board origin.');
      }
    }
    const safeEnterUrl = `${base}/auth/enter?t=${encodeURIComponent(ticket)}`;
    return {
      ...json,
      ticket,
      enterUrl: safeEnterUrl,
    };
  } finally {
    clearTimeout(timer);
  }
}
