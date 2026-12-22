// Replacing a file by renaming over it. On Windows that fails (EPERM / EACCES / EBUSY) whenever another process has the
// old file open for a moment, and our hooks run in parallel: every model call, every subagent and the background sync
// read and write the same small files. Try again for up to about 0.6 s before giving up (upstream cca4815).
import { randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
export function sleepSyncMs(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

const WIN32_RENAME_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export function renameFileAtomic(
  src,
  dest,
  { platform = process.platform, renameFn = renameSync, sleepFn = sleepSyncMs, maxRetries = 5, baseDelayMs = 20 } = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(src, dest);
      return;
    } catch (err) {
      if (platform !== 'win32' || !WIN32_RENAME_RETRY_CODES.has(err?.code) || attempt >= maxRetries) throw err;
      sleepFn(baseDelayMs * (1 << attempt));
    }
  }
}

/** Write a small text file so that a reader sees the old or the new content, never half of it. */
export function writeTextAtomic(file, text, { mode } = {}) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, text, mode ? { encoding: 'utf8', mode } : 'utf8');
    renameFileAtomic(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore temp cleanup failure.
    }
    throw err;
  }
}
