// Which account a turn was made on, settled right after the turn (family branch, 1.0.17).
//
// A sync reads the signed-in account when it runs, up to a minute after the turn or much later on a computer that was
// asleep. Whoever switched accounts in between (which is exactly what the lock message suggests) had the last family
// turn taken for personal use and never counted, or, coming back, personal turns charged to the family.
//
// So the background worker first does the local half of a sync: it scans, sees who is signed in, and saves the account
// ledger. Nothing is sent. From then on the ledger knows that turn's usage apart from anything later, whatever account
// the next sync finds.

import { join } from 'node:path';
import { buildSyncPayload, normalizeSha256Hex } from '../../core/src/index.mjs';
import { assertCurrentClient, clientConfigDir, readJsonSafe, saveScanFailures, SCAN_FAILURES_FILE, writeJsonAtomic } from './client-state.mjs';
import { withClientSyncLock } from './pending-sync.mjs';

// Another sync on this device does the same settling, so there is no point in waiting long for it.
const CHECKPOINT_LOCK_WAIT_MS = 20_000;

export async function checkpointUsage({ home, cfg, buildFn = buildSyncPayload } = {}) {
  const expectedEmailHash = normalizeSha256Hex(cfg?.expectedEmailHash);
  if (!expectedEmailHash) return { saved: false, reason: 'unbound' }; // Everything counts: nothing to tell apart.
  const dir = clientConfigDir(home);
  return withClientSyncLock(home, async () => {
    assertCurrentClient(cfg, home);
    const { scan, nextAccountLedger, detectedAccount } = await buildFn({
      deviceId: 'checkpoint',
      home,
      fileCache: readJsonSafe(join(dir, 'scan-cache.json')),
      scanFailures: readJsonSafe(join(dir, SCAN_FAILURES_FILE)),
      syncedHashes: readJsonSafe(join(dir, 'synced-hashes.json')),
      accountLedger: readJsonSafe(join(dir, 'account-ledger.json')),
      expectedEmailHash,
      trustHostedSources: Boolean(cfg.trustHostedSources),
      refreshPersonalQuota: false,
    });
    if (!scan.supported) return { saved: false, reason: 'unsupported' };
    assertCurrentClient(cfg, home);
    saveScanFailures(home, scan.nextFailures);
    if (scan.readFailed) return { saved: false, reason: 'incomplete' };
    writeJsonAtomic(join(dir, 'scan-cache.json'), scan.nextCache, 0o600);
    if (nextAccountLedger) writeJsonAtomic(join(dir, 'account-ledger.json'), nextAccountLedger, 0o600, { durable: true });
    rememberAppAccounts(home, detectedAccount, expectedEmailHash);
    return { saved: true };
  }, { maxWaitMs: CHECKPOINT_LOCK_WAIT_MS });
}

/**
 * Runs an upload. When it carried family usage from before a switch, the board was told "family account" for it, so a
 * second, empty one follows at once and says what is true now: this device is on another account.
 */
export async function syncAndSettleAccount(upload) {
  const first = await upload();
  if (!first?.earlierFamilyUsage) return first;
  return (await upload()) || first;
}

// Which of the Antigravity apps on this device were last seen on another account than the family's: true, false, or null
// where the app left no evidence. No address or hash, and it never leaves the device: the between-sync step count uses it
// to leave personal calls out without asking anyone in the middle of a turn.
export const APP_ACCOUNTS_FILE = 'app-accounts.json';

export function rememberAppAccounts(home, detected, expectedEmailHash, now = Date.now()) {
  const expected = normalizeSha256Hex(expectedEmailHash);
  const strict = detected?.strictBySource;
  if (!expected || !strict) return;
  const other = (hash) => (normalizeSha256Hex(hash) ? normalizeSha256Hex(hash) !== expected : null);
  const next = { desktop: other(strict.desktop), ide: other(strict.ide), cli: other(strict.cli) };
  const file = join(clientConfigDir(home), APP_ACCOUNTS_FILE);
  try {
    const prev = readJsonSafe(file);
    if (prev && ['desktop', 'ide', 'cli'].every((k) => prev[k] === next[k])) return;
    writeJsonAtomic(file, { ...next, at: now }, 0o600);
  } catch {
    // Best effort: a call that is not known to be personal is counted.
  }
}
