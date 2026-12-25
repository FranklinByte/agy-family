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
import { existsSync, readFileSync } from 'node:fs';
import { fingerprintBuildDir } from '../../core/src/code-fingerprint.mjs';
import { localVersionLabel } from '../../core/src/local-build.mjs';
import { recordAccountEvent } from './account-evidence.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { recentErrorsForDiag } from './error-log.mjs';
import { guardSummary } from './guard-log.mjs';
import { managedAppDir, managedLauncherPath, readManagedState } from './managed-install.mjs';
import { isAutoUpdateEnabled, readUpdateChannel, readUpdateState } from './self-update.mjs';
import { t3AgentConfigDirs } from './t3-agent-dirs.mjs';

const RESEND_INTERVAL_MS = 6 * 60 * 60 * 1000;

function lastDiagPath(home) {
  return join(clientConfigDir(home), 'last-diag.json');
}

// Where a hook command points: the managed launcher, an npm-installed copy, something else, or nothing.
export function hookCommandTarget(command) {
  const text = String(command || '');
  let target = text;
  const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(text);
  if (b64) {
    try {
      target = Buffer.from(b64[1], 'base64').toString();
    } catch {
      // Keep the raw command.
    }
  }
  if (/[\\/]app[\\/]launcher\.mjs/.test(target)) return 'launcher';
  if (/node_modules[\\/]agy-family/.test(target)) return 'npm-copy';
  return target ? 'other' : 'missing';
}

/**
 * Is the code that Antigravity runs the released code? The fingerprint of the installed build (compared on the board
 * with the one in the release's manifest), whether the launcher the hooks call is that build's own launcher, and
 * where the hooks point. Not a lock: someone who edits the client can also edit this; it makes casual edits visible.
 */
export function collectCodeIntegrity(home = homedir()) {
  const out = {};
  const managed = readManagedState(home);
  if (managed.current?.dir) {
    const buildDir = join(managedAppDir(home), 'builds', managed.current.dir);
    const fp = fingerprintBuildDir(buildDir);
    if (fp) out.code = fp;
    try {
      const own = join(buildDir, 'packages', 'cli', 'bin', 'launch.mjs');
      if (existsSync(own) && existsSync(managedLauncherPath(home))) {
        out.launcher = readFileSync(own).equals(readFileSync(managedLauncherPath(home)));
      }
    } catch {
      // Left out.
    }
  }
  try {
    // Same file and entry name as hook.mjs (not imported from there: hook.mjs imports this module).
    const hooks = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'hooks.json'), 'utf8').replace(/^\uFEFF/, ''));
    const entry = hooks?.['agy-family'];
    if (entry && typeof entry === 'object') {
      out.hooks = { pre: hookCommandTarget(entry.PreInvocation?.[0]?.command), stop: hookCommandTarget(entry.Stop?.[0]?.command) };
    } else {
      out.hooks = { pre: 'missing', stop: 'missing' };
    }
  } catch {
    // No hooks file: reported by the hook flag already.
  }
  // T3 Code's agent folders (t3-agent-dirs.mjs): how many there are and how many carry our hook.
  try {
    const dirs = t3AgentConfigDirs({ home });
    if (dirs.length) {
      let hooked = 0;
      for (const dir of dirs) {
        try {
          const h = JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8').replace(/^\uFEFF/, ''));
          if (h?.['agy-family'] && typeof h['agy-family'] === 'object') hooked += 1;
        } catch {
          // No hooks.json there yet.
        }
      }
      out.t3 = { dirs: dirs.length, hooked };
    }
  } catch {
    // Left out.
  }
  return out;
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
      ...(account?.ideBy ? { ideBy: String(account.ideBy).slice(0, 8) } : {}),
      // A family quota reading was kept home because it predates a switch to another account.
      ...(account?.quotaWithheld ? { qw: true } : {}),
    },
    // Model calls the share guard stopped in the last 7 days, and the latest one.
    ...(guard ? { guard } : {}),
    // Steps found again in copied conversations (Side Questions) and billed once.
    ...(Number(account?.duplicateSteps) > 0 ? { dup: Math.floor(Number(account.duplicateSteps)) } : {}),
    // Conversation databases left out of the count because they cannot be read (a number only).
    ...(Number(account?.skippedDbs) > 0 ? { badDbs: Math.floor(Number(account.skippedDbs)) } : {}),
    ...collectCodeIntegrity(home),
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
 * only when it changed since the last time it was sent, or every 6 hours. The caller says `builder.sent()` once the board
 * has it: noted before the upload, a sync that failed or a dry run kept the news from the board for those six hours.
 */
export function makeClientDiagBuilder({ home = homedir(), baseVersion, hookEnabled = null, now = Date.now(), env = process.env, dryRun = false } = {}) {
  let pending = null;
  const builder = (account) => {
    // Keep a local timeline of account-state changes for the owner's detailed report.
    if (!dryRun) recordAccountEvent({ home, now, account });
    const diag = collectClientDiag({ home, baseVersion, hookEnabled, account, env, now });
    const hash = createHash('sha256').update(JSON.stringify(diag)).digest('hex');
    const last = readJsonSafe(lastDiagPath(home));
    if (last?.hash === hash && now - Number(last.sentAt || 0) < RESEND_INTERVAL_MS) return null;
    pending = { hash, sentAt: now, diag };
    return diag;
  };
  builder.sent = () => {
    try {
      if (pending && !dryRun) writeJsonAtomic(lastDiagPath(home), pending, 0o600);
    } catch {
      // It goes along once more.
    }
    pending = null;
  };
  return builder;
}
