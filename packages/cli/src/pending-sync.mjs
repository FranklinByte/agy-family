// Stop hooks may run in different processes. A single durable row coalesces turns;
// acknowledging its revision can never delete a turn queued during an upload.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadSqliteSync } from '../../core/src/quiet-sqlite-warning.mjs';
import { claimAutoSyncSlot, resolveSyncIntervalSeconds } from '../../core/src/sync-interval.mjs';

const stateDir = (home) => join(home, '.config', 'agy-family');

function openLocalDb(home, name) {
  const { DatabaseSync } = loadSqliteSync();
  const dir = stateDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  return db;
}

// No network or asynchronous work inside a queue transaction.
function queue(home, create, fn) {
  if (!create && !existsSync(join(stateDir(home), 'pending-sync.db'))) return;
  const db = openLocalDb(home, 'pending-sync.db');
  try {
    db.exec(`PRAGMA busy_timeout=2000; BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY CHECK (id = 1), scope TEXT,
        revision TEXT, worker TEXT, pid INTEGER, lease_until INTEGER DEFAULT 0, failures INTEGER DEFAULT 0, retry_at INTEGER DEFAULT 0)`);
    const result = fn(db, db.prepare('SELECT * FROM pending WHERE id = 1').get());
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }
}

export function cancelPendingSync(home = homedir()) {
  queue(home, false, (db) => db.exec('DELETE FROM pending'));
}

export function pendingScope(cfg) {
  if (!cfg?.url || !cfg.token) return null;
  return cfg.syncScope || createHash('sha256').update(JSON.stringify([cfg.url.replace(/\/+$/, ''), cfg.token])).digest('hex');
}

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

export function wakePendingSync({ home, cfg, cliPath, executable = process.execPath, spawnFn = spawn, enqueue = false }) {
  const scope = pendingScope(cfg);
  if (!scope || !cliPath) return;
  if (enqueue) {
    queue(home, true, (db, row) => {
      if (row && row.scope !== scope) db.exec('DELETE FROM pending');
      db.prepare(`INSERT INTO pending (id, scope, revision) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, retry_at=0`).run(scope, randomUUID());
    });
  }
  queue(home, false, (db, row) => {
    if (!row || row.scope !== scope || (row.lease_until > Date.now() && alive(row.pid))) return;
    const worker = randomUUID();
    // If spawning fails the committed revision stays available on the next hook/CLI entry.
    try {
      const child = spawnFn(executable, [cliPath, 'drain-pending', worker], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on?.('error', () => {});
      child.unref();
      db.prepare('UPDATE pending SET worker=?, pid=?, lease_until=? WHERE id=1').run(worker, child.pid || null, Date.now() + 120_000);
    } catch { /* Queued for recovery. */ }
  });
}

// `shouldExit`: checked before each round. When it says yes (this process was just upgraded), the worker lets go
// of the queue without dropping any pending work, so a worker running the new build can take over at once.
// `checkpoint`: local work to do right after every turn, before any waiting for the sync interval or a retry (it settles
// which account the turn was made on, see usage-checkpoint.mjs). The waits are cut shorter so a turn that ends while the
// worker is waiting is settled within a few seconds.
const CHECKPOINT_POLL_MS = 3_000;
const CHECKPOINT_RETRIES = 5;
export async function drainPendingSync({ home = homedir(), worker, getConfig, sync, checkpoint = null, now = Date.now, wait = sleep, shouldExit = () => false }) {
  if (!worker) return;
  const readOwn = () => queue(home, false, (db, row) => {
    if (row?.worker !== worker) return null;
    db.prepare('UPDATE pending SET lease_until=? WHERE worker=?').run(Date.now() + 120_000, worker);
    return row;
  });
  let settledRevision = null;
  let settleTries = 0;
  for (;;) {
    if (shouldExit()) {
      queue(home, false, (db) => db.prepare('UPDATE pending SET worker=NULL, pid=NULL, lease_until=0 WHERE worker=?').run(worker));
      return 'handoff';
    }
    const row = readOwn();
    if (!row) return;
    const cfg = getConfig();
    if (pendingScope(cfg) !== row.scope) {
      queue(home, false, (db) => db.prepare('DELETE FROM pending WHERE worker=?').run(worker));
      return;
    }
    if (checkpoint && row.revision !== settledRevision) {
      let settled = null;
      try { settled = await checkpoint(cfg); } catch { /* The sync itself settles it, later. */ }
      if (settled?.reason === 'incomplete' && settleTries < CHECKPOINT_RETRIES) {
        settleTries += 1; // A conversation database was busy: once more after the wait below.
      } else {
        settledRevision = row.revision;
        settleTries = 0;
        continue; // Time has passed: look at the queue again.
      }
    }
    let delay = row.retry_at - now();
    const waitingBackoff = delay > 0;
    if (delay <= 0) {
      const slot = claimAutoSyncSlot({ home, now: now() });
      if (!slot.claimed) delay = slot.lastAutoSyncAt + slot.intervalSeconds * 1000 - now();
    }
    if (delay > 0) {
      await wait(Math.min(delay, checkpoint ? CHECKPOINT_POLL_MS : waitingBackoff ? 5_000 : 30_000));
      continue;
    }
    let complete = false;
    const renew = setInterval(() => { try { readOwn(); } catch { /* Next checkpoint verifies ownership. */ } }, 30_000);
    try {
      const assertCurrent = () => {
        if (!readOwn() || pendingScope(getConfig()) !== row.scope) throw new Error('Pending sync was cancelled.');
      };
      complete = (await sync(cfg, assertCurrent))?.usageSyncComplete === true;
    } catch { /* Network interruption: keep both the marker and acknowledged bucket hashes. */ }
    finally { clearInterval(renew); }
    queue(home, false, (db) => {
      if (complete) {
        db.prepare('DELETE FROM pending WHERE worker=? AND revision=?').run(worker, row.revision);
        db.prepare('UPDATE pending SET failures=0, retry_at=0 WHERE worker=?').run(worker);
      } else {
        const base = resolveSyncIntervalSeconds({ home }) * 1000;
        const backoff = Math.max(base, Math.min(15 * 60_000, base * 2 ** Math.min(row.failures, 8)));
        db.prepare('UPDATE pending SET failures=failures+1, retry_at=? WHERE worker=?').run(now() + backoff, worker);
      }
    });
  }
}

// Manual, watch, slash and background sync share the account ledger and checkpoints.
// SQLite releases this separate writer lock automatically if the uploader exits.
export async function withClientSyncLock(home, run, { maxWaitMs = Infinity } = {}) {
  const db = openLocalDb(home, 'upload-lock.db');
  const giveUpAt = Date.now() + maxWaitMs;
  try {
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); break; }
      catch (err) { if (err.errcode !== 5 || Date.now() >= giveUpAt) throw err; await sleep(150); }
    }
    return await run();
  } finally { db.close(); }
}
