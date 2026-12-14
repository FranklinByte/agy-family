// Device self-check reported to the family board (family branch).
//
// The point is that the family manager can see what is wrong with a member's device without asking the
// member to run commands: which build runs, whether self-update works, whether Antigravity hooks are on,
// and whether each local sign-in record matches the bound family account. It contains no email addresses,
// no hashes, no paths and no usage content — only build labels, booleans and short source names, plus the most
// recent errors after the privacy filter in core/scrub.mjs (no e-mails, tokens, user names or project paths).

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { localVersionLabel } from '../../core/src/local-build.mjs';
import { recordAccountEvent } from './account-evidence.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { recentErrorsForDiag } from './error-log.mjs';
import { guardSummary } from './guard-log.mjs';
import { readManagedState } from './managed-install.mjs';
import { isAutoUpdateEnabled, readUpdateChannel, readUpdateState } from './self-update.mjs';

const RESEND_INTERVAL_MS = 6 * 60 * 60 * 1000;

function lastDiagPath(home) {
  return join(clientConfigDir(home), 'last-diag.json');
}

export function collectClientDiag({ home = homedir(), baseVersion, hookEnabled = null, account = null, env = process.env, now = Date.now() } = {}) {
  const update = readUpdateState(home);
  const guard = guardSummary(home, now);
  const managed = readManagedState(home);
  const surfaces = Array.isArray(account?.surfaces) ? account.surfaces : [];
  const errs = recentErrorsForDiag(home);
  return {
    v: 1,
    build: localVersionLabel(),
    channel: readUpdateChannel(home),
    managed: Boolean(managed.current),
    node: String(process.version || '').slice(0, 16),
    ...(hookEnabled === null ? {} : { hook: Boolean(hookEnabled) }),
    autoUpdate: isAutoUpdateEnabled({ home, env }),
    ...(update.lastError ? { updErr: String(update.lastError).slice(0, 120) } : {}),
    ...(update.pendingBuild ? { pending: String(update.pendingBuild).slice(0, 24) } : {}),
    acct: {
      status: String(account?.accountStatus || 'unknown').slice(0, 16),
      primary: String(account?.primarySource || 'none').slice(0, 24),
      src: surfaces.slice(0, 8).map((s) => ({ s: String(s.source || '').slice(0, 24), m: s.matches === null ? null : Boolean(s.matches) })),
      // Whether the running Desktop App answered who is signed in (ok / busy / none / off).
      ...(account?.desktopHub ? { hub: String(account.desktopHub).slice(0, 8) } : {}),
      // A family quota reading was kept home because it predates a switch to another account.
      ...(account?.quotaWithheld ? { qw: true } : {}),
    },
    // Model calls the share guard stopped in the last 7 days, and the latest one.
    ...(guard ? { guard } : {}),
    ...(errs.length ? { errs } : {}),
  };
}

/**
 * The self-check for a report sent outside a sync (when the sync itself failed): fresh state and errors, with the
 * account part taken from the last self-check that went out with a sync (detecting it again here would be slow).
 */
export function diagForReport({ home = homedir(), hookEnabled = null, env = process.env } = {}) {
  const diag = collectClientDiag({ home, hookEnabled, account: null, env });
  const last = readJsonSafe(lastDiagPath(home));
  if (last?.diag?.acct) diag.acct = last.diag.acct;
  return diag;
}

/**
 * Callback for `buildSyncPayload({ buildClientDiag })`. To keep board writes low, the self-check is attached
 * only when it changed since the last time it was sent, or every 6 hours.
 */
export function makeClientDiagBuilder({ home = homedir(), baseVersion, hookEnabled = null, now = Date.now(), env = process.env } = {}) {
  return (account) => {
    // Keep a local timeline of account-state changes for the owner's detailed report.
    recordAccountEvent({ home, now, account });
    const diag = collectClientDiag({ home, baseVersion, hookEnabled, account, env, now });
    const hash = createHash('sha256').update(JSON.stringify(diag)).digest('hex');
    const last = readJsonSafe(lastDiagPath(home));
    if (last?.hash === hash && now - Number(last.sentAt || 0) < RESEND_INTERVAL_MS) return null;
    writeJsonAtomic(lastDiagPath(home), { hash, sentAt: now, diag }, 0o600);
    return diag;
  };
}
