// Account evidence for the owner's detailed report (family branch).
//
// When a device's signed-in account is not recognised, the owner must be able to work out why without asking the
// member to run anything. This gathers what a careful person would check by hand: which sign-in records exist on
// the device, how old each one is, whether each matches the bound family account, what the client remembered from
// the status line, and when the recognised state last changed.
//
// It carries no e-mail addresses, no hashes, no tokens and no paths — only fixed labels, booleans, ages in minutes
// and short source names. Every step is optional: a failure leaves that part out, never breaks the report.

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  defaultDesktopAppStoragePaths,
  defaultIdeStateDbPaths,
  detectLocalActiveAccountHash,
  extractEmailFromSystemCredentialSecret,
  hashEmailSha256,
  normalizeSha256Hex,
  readEmailFromOAuthTokenFile,
} from '../../core/src/account.mjs';
import { readLocalAntigravityCredential } from '../../core/src/cloud-quota.mjs';
import { inspectStatusLineTap, quotaProbeStatePath, readLocalQuotaCache, readMasterConfig, resolveAgyCliBinary, shouldAutoProbeQuota } from '../../core/src/quota.mjs';
import { readAntigravitySystemCredentialSecret } from '../../core/src/system-credential.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';

const MAX_EVENTS = 30;
const LOG_TAIL_BYTES = 256 * 1024;

function eventsPath(home) {
  return join(clientConfigDir(home), 'account-events.json');
}

const ageMin = (ms, now) => (ms > 0 ? Math.max(0, Math.round((now - ms) / 60_000)) : null);

function fileFact(key, filePath, now) {
  try {
    if (!existsSync(filePath)) return { k: key, exists: false };
    const st = statSync(filePath);
    return { k: key, exists: true, ageMin: ageMin(st.mtimeMs, now), bytes: Number(st.size) || 0 };
  } catch {
    return { k: key, exists: false };
  }
}

/** `true` / `false` when both sides are known, otherwise `null` ("cannot tell"). */
function matchOf(hash, expected) {
  const h = normalizeSha256Hex(hash);
  return h && expected ? h === expected : null;
}

// e.g. "desktop-app-storage(ok),cli-token(no)". Written with brackets on purpose: the privacy filter treats
// anything shaped like `token:value` as a secret and would blank it out.
const signature = (surfaces) =>
  (Array.isArray(surfaces) ? surfaces : [])
    .slice(0, 8)
    .map((s) => {
      const m = s.matches ?? s.m;
      return `${String(s.source || s.s || '').slice(0, 24)}(${m === null || m === undefined ? '?' : m ? 'ok' : 'no'})`;
    })
    .join(',');

/**
 * Remembers when the recognised account state changed (verified / mismatch / unknown, and through which record),
 * so the owner can read the sequence afterwards instead of asking the member what happened and when.
 * Called with every sync; writes only on a change. Never throws.
 */
export function recordAccountEvent({ home = homedir(), now = Date.now(), account = null } = {}) {
  try {
    if (!account) return false;
    const entry = {
      status: String(account.accountStatus || 'unknown').slice(0, 16),
      primary: String(account.primarySource || 'none').slice(0, 24),
      src: signature(account.surfaces),
    };
    const file = eventsPath(home);
    const prev = readJsonSafe(file);
    const list = Array.isArray(prev?.events) ? prev.events : [];
    const last = list[list.length - 1];
    if (last && last.status === entry.status && last.primary === entry.primary && last.src === entry.src) return false;
    writeJsonAtomic(file, { events: [...list, { at: now, ...entry }].slice(-MAX_EVENTS) }, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function readAccountEvents(home = homedir()) {
  const prev = readJsonSafe(eventsPath(home));
  return (Array.isArray(prev?.events) ? prev.events : []).slice(-MAX_EVENTS).map((e) => ({
    at: Number(e.at) || 0,
    status: String(e.status || '').slice(0, 16),
    primary: String(e.primary || '').slice(0, 24),
    src: String(e.src || '').slice(0, 280),
  }));
}

/** The CLI's own log names the account it signed in with. Only "does the latest one match" leaves this function. */
function cliLogFact(key, filePath, expected, now) {
  const fact = fileFact(key, filePath, now);
  if (!fact.exists) return fact;
  try {
    const size = fact.bytes;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buf = Buffer.alloc(length);
    const fd = openSync(filePath, 'r');
    try {
      readSync(fd, buf, 0, length, Math.max(0, size - length));
    } finally {
      closeSync(fd);
    }
    const found = [...buf.toString('utf8').matchAll(/e-?mail["']?\s*[:=]\s*["']?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/gi)].map((m) => m[1]);
    const hashes = found.map((email) => hashEmailSha256(email)).filter(Boolean);
    return {
      ...fact,
      signIns: hashes.length,
      accounts: new Set(hashes).size,
      lastMatches: hashes.length ? matchOf(hashes[hashes.length - 1], expected) : null,
      anyMatches: hashes.length && expected ? hashes.includes(expected) : null,
    };
  } catch {
    return fact;
  }
}

function scopeMarkerPaths(home, platform, env) {
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return [join(appData, 'Antigravity', 'credential-user-scope')];
  }
  if (platform === 'darwin') {
    const base = join(home, 'Library', 'Application Support');
    return [join(base, 'antigravity', 'credential-user-scope'), join(base, 'Antigravity', 'credential-user-scope')];
  }
  const xdg = env.XDG_CONFIG_HOME || join(home, '.config');
  return [join(xdg, 'antigravity', 'credential-user-scope'), join(xdg, 'Antigravity', 'credential-user-scope')];
}

function agyFact({ home, env, platform }) {
  try {
    const bin = resolveAgyCliBinary({ home, env, platform });
    if (!bin) return { found: false };
    let ver = '';
    // A plain executable only: `--version` prints and exits. Scripts (.cmd/.bat) are not run.
    if (!/\.(cmd|bat)$/i.test(bin)) {
      try {
        const out = String(
          execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) || '',
        );
        ver = (out.match(/\d+\.\d+(?:\.\d+)?/) || [''])[0];
      } catch {
        ver = '';
      }
    }
    return { found: true, ver };
  } catch {
    return { found: false };
  }
}

export async function collectAccountEvidence({
  home = homedir(),
  expectedEmailHash = '',
  now = Date.now(),
  platform = process.platform,
  env = process.env,
  runTools = true,
} = {}) {
  const expected = normalizeSha256Hex(expectedEmailHash);
  const out = { bound: Boolean(expected), platform };
  const step = async (key, fn) => {
    try {
      const value = await fn();
      if (value !== undefined) out[key] = value;
    } catch {
      // Leave this part out.
    }
  };

  // Which Antigravity command-line program is installed.
  if (runTools) await step('agy', () => agyFact({ home, env, platform }));

  // Sign-in records on disk: present or not, and how long ago they changed.
  await step('files', () => {
    const tokenFiles = [
      ['cli-token', join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')],
      ['cli-token-unified', join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')],
      ['standalone-token', join(home, '.gemini', 'jetski-standalone-oauth-token')],
      ['standalone-token-unified', join(home, '.gemini', 'jetski-standalone-oauth-token-unified')],
    ];
    return [
      ...defaultDesktopAppStoragePaths({ home, platform, env }).map((p, i) => fileFact(`desktop-app-storage${i ? `-${i + 1}` : ''}`, p, now)),
      ...defaultIdeStateDbPaths({ home, platform, env }).map((p, i) => fileFact(i ? 'ide-state-legacy' : 'ide-state', p, now)),
      ...tokenFiles.map(([key, p]) => {
        const fact = fileFact(key, p, now);
        if (!fact.exists) return fact;
        const email = readEmailFromOAuthTokenFile(p).email;
        return { ...fact, hasAccount: Boolean(email), matches: email ? matchOf(hashEmailSha256(email), expected) : null };
      }),
      ...scopeMarkerPaths(home, platform, env).map((p, i) => fileFact(`credential-scope-marker${i ? `-${i + 1}` : ''}`, p, now)),
      fileFact('cli-settings', join(home, '.gemini', 'antigravity-cli', 'settings.json'), now),
    ].filter((f) => f.exists || !/-\d$|-legacy$|-unified$/.test(f.k));
  });

  // The fixed entry older `agy` versions keep in the OS credential store (Credential Manager / keychain / secret
  // service). A current macOS `agy` no longer uses it, so "not found" there does not mean "signed out".
  if (runTools) {
    await step('osStore', () => {
      const secret = readAntigravitySystemCredentialSecret({ platform, env });
      if (!secret) return { found: false };
      const email = extractEmailFromSystemCredentialSecret(secret);
      return { found: true, hasAccount: Boolean(email), matches: email ? matchOf(hashEmailSha256(email), expected) : null };
    });
  }

  // What the client remembered (status line, hook, OS credential), and how old each memory is.
  await step('remembered', () => {
    const cache = readJsonSafe(join(clientConfigDir(home), 'active-account.json')) || {};
    const slot = (entry) =>
      entry && typeof entry === 'object' && entry.emailHash
        ? { source: String(entry.source || '').slice(0, 24), ageMin: ageMin(Number(entry.observedAt) || 0, now), matches: matchOf(entry.emailHash, expected) }
        : null;
    const sys = cache.systemCred && typeof cache.systemCred === 'object' ? cache.systemCred : null;
    return {
      latest: slot(cache),
      cli: slot(cache.cli),
      desktop: slot(cache.desktop),
      osCredential: sys
        ? { hasAccount: Boolean(sys.emailHash), ageMin: ageMin(Number(sys.observedAt) || 0, now), matches: sys.emailHash ? matchOf(sys.emailHash, expected) : null }
        : null,
    };
  });

  // The status-line tap is how a CLI-only device tells the client who is signed in.
  await step('statusLineTap', () => {
    const tap = inspectStatusLineTap({ home });
    return { installed: Boolean(tap.installed), enabled: Boolean(tap.enabled), chained: Boolean(tap.chained) };
  });

  await step('quotaCache', () => {
    const cache = readLocalQuotaCache({ home });
    const accounts = cache?.accounts && typeof cache.accounts === 'object' ? Object.values(cache.accounts) : [];
    return accounts.slice(0, 6).map((a) => ({
      source: String(a?.source || '').slice(0, 24),
      ageMin: ageMin(Number(a?.observedAt || a?.updatedAt) || 0, now),
      matches: matchOf(a?.emailHash, expected),
      windows: a?.buckets && typeof a.buckets === 'object' ? Object.keys(a.buckets).length : 0,
    }));
  });

  // Would the client start its own quota check, and if not, why. Members' devices never do (1.0.17, `server-reads`);
  // only a manager's own reading (master.json) still goes through agy.
  await step('quotaProbe', () => {
    const decision = readMasterConfig({ home })
      ? shouldAutoProbeQuota({ home, expectedEmailHash: expected, now, platform, env })
      : { shouldProbe: false, reason: 'server-reads' };
    const state = readJsonSafe(quotaProbeStatePath(home)) || {};
    return {
      wouldRun: Boolean(decision.shouldProbe),
      reason: String(decision.reason || '').slice(0, 40),
      lastAttemptMin: ageMin(Number(state.lastAttemptAt) || 0, now),
      lastSuccessMin: ageMin(Number(state.lastSuccessAt || state.lastCapturedAt) || 0, now),
    };
  });

  // Which credential the quota check would use (only whether one exists and whose it is).
  if (runTools) {
    await step('quotaCredential', () => {
      const cred = readLocalAntigravityCredential({ home, platform, env, expectedEmailHash: expected });
      if (!cred) return { found: false };
      return {
        found: true,
        hasAccount: Boolean(cred.emailHash),
        matches: matchOf(cred.emailHash, expected),
        canRefresh: Boolean(cred.refreshToken),
      };
    });
  }

  await step('cliLogs', () =>
    [
      cliLogFact('cli-log', join(home, '.gemini', 'antigravity-cli', 'cli.log'), expected, now),
      cliLogFact('desktop-cli-log', join(home, '.gemini', 'antigravity', 'cli.log'), expected, now),
    ].filter((f) => f.exists),
  );

  // What the client concludes right now, per app.
  await step('detected', async () => {
    const res = await detectLocalActiveAccountHash({ home, clientKind: 'cli', expectedEmailHash: expected, now, platform, env });
    return {
      primary: String(res.source || 'none').slice(0, 24),
      matches: matchOf(res.emailHash, expected),
      desktop: matchOf(res.bySource?.desktop, expected),
      ide: matchOf(res.strictBySource?.ide, expected),
      cli: matchOf(res.bySource?.cli, expected),
      records: signature(res.surfaces),
    };
  });

  await step('lastSync', () => {
    const payload = readJsonSafe(join(clientConfigDir(home), 'last-payload.json'));
    const result = readJsonSafe(join(clientConfigDir(home), 'last-result.json'));
    return {
      status: String(payload?.account?.status || '').slice(0, 16),
      source: String(payload?.account?.source || '').slice(0, 24),
      ageMin: ageMin(Number(payload?.syncedAt) || 0, now),
      paused: result?.pausedByAccountMismatch === true,
    };
  });

  await step('events', () => readAccountEvents(home));
  return out;
}
