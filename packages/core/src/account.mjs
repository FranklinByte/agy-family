// Privacy-preserving Google Family account verification & non-family usage exclusion engine.
//
// Design guarantees:
// 1. Plaintext email addresses NEVER leave the client or appear on public board endpoints;
//    only normalized lowercase SHA-256 hex digests (`expectedEmailHash` / `activeEmailHash`) are compared.
// 2. Reads local active account email strictly read-only (zero OS Keychain prompts, nothing sent off this machine;
//    the only request is to the Antigravity app's own language server on 127.0.0.1).
// 3. When a member switches to a non-family Google account (`activeEmailHash !== expectedEmailHash`),
//    deltas accrued during that session are recorded in local `excluded` offsets and omitted from sync,
//    so even switching accounts mid-hour never pollutes family group usage or share percentages.

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { writeTextAtomic } from './atomic-file.mjs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { estimateUsageUsd } from './pricing.mjs';
import { loadSqliteAsync } from './quiet-sqlite-warning.mjs';
import { decodeCredentialJson, readAntigravitySystemCredentialSecret } from './system-credential.mjs';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const EMAIL_BASIC_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEDGER_RETENTION_MS = 35 * 24 * 60 * 60 * 1000;
const ACTIVE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SYSTEM_CRED_CACHE_TTL_MS = 5 * 60 * 1000;

export function normalizeEmail(rawEmail) {
  const s = String(rawEmail || '').trim().toLowerCase();
  if (!s || !EMAIL_BASIC_RE.test(s)) return '';
  return s;
}

export function isSha256Hex(val) {
  return SHA256_HEX_RE.test(String(val || '').trim());
}

export function normalizeSha256Hex(val) {
  const s = String(val || '').trim().toLowerCase();
  return SHA256_HEX_RE.test(s) ? s : '';
}

export function hashEmailSha256(rawEmail) {
  const clean = normalizeEmail(rawEmail);
  if (!clean) return null;
  return createHash('sha256').update(clean).digest('hex');
}

export function maskEmailHint(rawEmail) {
  const clean = normalizeEmail(rawEmail);
  if (!clean) return '';
  const at = clean.indexOf('@');
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  if (local.length <= 1) return `***@${domain}`;
  if (local.length === 2) return `${local[0]}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

function decodeJwtEmailUnsafe(jwt) {
  if (typeof jwt !== 'string' || !jwt.includes('.')) return '';
  const parts = jwt.trim().split('.');
  if (parts.length < 2 || !parts[1]) return '';
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return normalizeEmail(claims?.email || '');
  } catch {
    return '';
  }
}

export function extractEmailFromHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const candidate =
    payload.email ||
    payload.user_email ||
    payload.userEmail ||
    payload.account?.email ||
    payload.user?.email ||
    '';
  return normalizeEmail(candidate);
}

// A dry run shows what a sync would send and leaves no trace: not even who was found signed in.
let accountCachesReadOnly = false;
export function keepAccountCachesAsTheyAre() {
  accountCachesReadOnly = true;
}

export function writeActiveAccountCache(
  emailHash,
  { home = homedir(), slot = 'any', source = 'detected', now = Date.now() } = {},
) {
  const cleanHash = normalizeSha256Hex(emailHash);
  if (!cleanHash || accountCachesReadOnly) return false;
  const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
  try {
    let existing = {};
    if (existsSync(cacheFile)) {
      try {
        existing = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
      } catch {
        existing = {};
      }
    }
    const entry = { emailHash: cleanHash, source: String(source || 'detected').slice(0, 24), observedAt: now };
    const next = {
      ...existing,
      emailHash: cleanHash,
      source: entry.source,
      observedAt: now,
      ...(slot === 'desktop' || slot === 'ide' || slot === 'cli' ? { [slot]: entry } : {}),
    };
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeTextAtomic(cacheFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(cacheFile, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
    return true;
  } catch {
    return false;
  }
}

function readActiveAccountCache(home, now) {
  try {
    const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
    if (!existsSync(cacheFile)) return { any: '', desktop: '', ide: '', cli: '', systemCred: null };
    const cached = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
    const fresh = (entry) =>
      entry &&
      normalizeSha256Hex(entry.emailHash) &&
      now - Number(entry.observedAt || 0) <= ACTIVE_CACHE_TTL_MS
        ? normalizeSha256Hex(entry.emailHash)
        : '';
    const sysRaw = cached.systemCred && typeof cached.systemCred === 'object' ? cached.systemCred : null;
    const systemCred =
      sysRaw && Number.isFinite(Number(sysRaw.observedAt))
        ? {
            emailHash: normalizeSha256Hex(sysRaw.emailHash || ''),
            scopeFp: String(sysRaw.scopeFp || ''),
            observedAt: Number(sysRaw.observedAt),
          }
        : null;
    return {
      any: fresh(cached),
      desktop: fresh(cached.desktop),
      ide: fresh(cached.ide),
      cli: fresh(cached.cli),
      systemCred,
    };
  } catch {
    return { any: '', desktop: '', ide: '', cli: '', systemCred: null };
  }
}

function writeSystemCredentialAccountCache(emailHash, { home = homedir(), scopeFp = '', now = Date.now() } = {}) {
  if (accountCachesReadOnly) return;
  const cacheFile = join(home, '.config', 'agy-family', 'active-account.json');
  try {
    let existing = {};
    if (existsSync(cacheFile)) {
      try {
        existing = JSON.parse(readFileSync(cacheFile, 'utf8')) || {};
      } catch {
        existing = {};
      }
    }
    const cleanHash = normalizeSha256Hex(emailHash);
    const next = {
      ...existing,
      systemCred: {
        emailHash: cleanHash,
        scopeFp: String(scopeFp || ''),
        observedAt: now,
      },
    };
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeTextAtomic(cacheFile, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    try {
      chmodSync(cacheFile, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
    return true;
  } catch {
    return false;
  }
}

function fingerprintCredentialUserScope({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return '';
  const useEnvDirs = home === homedir() || env !== process.env;
  const appData = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
  const candidates = [
    join(appData, 'Antigravity', 'credential-user-scope'),
    join(appData, 'antigravity', 'credential-user-scope'),
  ];
  for (const fp of candidates) {
    try {
      if (!existsSync(fp)) continue;
      const st = statSync(fp);
      return `${Math.round(st.mtimeMs || 0)}:${Number(st.size) || 0}`;
    } catch {
      // Ignore inaccessible scope marker.
    }
  }
  return '';
}

export function extractEmailFromSystemCredentialSecret(secret) {
  const parsed = decodeCredentialJson(secret);
  if (!parsed || typeof parsed !== 'object') return '';
  const token = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
  return (
    normalizeEmail(parsed.id_token_email || parsed.email || parsed.account?.email || token.email || token.id_token_email || '') ||
    decodeJwtEmailUnsafe(parsed.id_token || parsed.idToken || token.id_token || token.idToken || '')
  );
}

function readEmailHashFromSystemCredential({
  home = homedir(),
  platform = process.platform,
  env = process.env,
  now = Date.now(),
  cachedSystemCred = null,
  freshSystemCredential = false,
  execFileSyncFn = undefined,
} = {}) {
  const scopeFp = fingerprintCredentialUserScope({ home, platform, env });
  if (
    !freshSystemCredential &&
    cachedSystemCred &&
    cachedSystemCred.scopeFp === scopeFp &&
    now - cachedSystemCred.observedAt >= 0 &&
    now - cachedSystemCred.observedAt <= SYSTEM_CRED_CACHE_TTL_MS
  ) {
    return cachedSystemCred.emailHash || '';
  }
  const secret = readAntigravitySystemCredentialSecret({
    platform,
    env,
    ...(typeof execFileSyncFn === 'function' ? { execFileSyncFn } : {}),
  });
  const email = secret ? extractEmailFromSystemCredentialSecret(secret) : '';
  const emailHash = email ? hashEmailSha256(email) || '' : '';
  writeSystemCredentialAccountCache(emailHash, { home, scopeFp, now });
  return emailHash;
}

export function defaultDesktopAppStoragePaths({
  home = homedir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const useEnvDirs = home === homedir() || env !== process.env;
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Application Support', 'Antigravity', 'app_storage.json')];
  }
  if (platform === 'win32') {
    const appData = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
    const localAppData = (useEnvDirs && env.LOCALAPPDATA) || join(home, 'AppData', 'Local');
    return [
      join(appData, 'Antigravity', 'app_storage.json'),
      join(localAppData, 'Antigravity', 'app_storage.json'),
    ];
  }
  const xdg = (useEnvDirs && env.XDG_CONFIG_HOME) || join(home, '.config');
  return [join(xdg, 'Antigravity', 'app_storage.json')];
}

// Antigravity 2.x ships the IDE as a separate app with its own user-data directory (`Antigravity IDE`);
// the 1.x VS Code fork kept its state under `Antigravity`. Check the standalone IDE first.
const IDE_USER_DATA_DIR_NAMES = ['Antigravity IDE', 'Antigravity'];

export function defaultIdeStateDbPaths({ home = homedir(), platform = process.platform, env = process.env } = {}) {
  const useEnvDirs = home === homedir() || env !== process.env;
  let base;
  if (platform === 'darwin') {
    base = join(home, 'Library', 'Application Support');
  } else if (platform === 'win32') {
    base = (useEnvDirs && env.APPDATA) || join(home, 'AppData', 'Roaming');
  } else {
    base = (useEnvDirs && env.XDG_CONFIG_HOME) || join(home, '.config');
  }
  return IDE_USER_DATA_DIR_NAMES.map((dir) => join(base, dir, 'User', 'globalStorage', 'state.vscdb'));
}

function safeMtimeMs(filePath) {
  try {
    return statSync(filePath).mtimeMs || 0;
  } catch {
    return 0;
  }
}

// --- Antigravity 2.0 Desktop App: the account it is signed into right now ---
// The app's language server ("hub") writes ~/.gemini/antigravity/daemon/hub_<port>.json with its local port and CSRF
// token, and answers GetUserStatus on 127.0.0.1 with the signed-in user. That is the account in use. The
// `agy.onboarding.lastLoginUsername` key in app_storage.json is only where onboarding left off: switching accounts in
// the app's settings does not change it (a member switched and kept being reported on the family account).
const DESKTOP_HUB_RPC = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

export function desktopHubDir(home = homedir(), app = 'antigravity') {
  return join(home, '.gemini', app, 'daemon');
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function readEmailFromDesktopHub({ home = homedir(), app = 'antigravity', fetchFn = globalThis.fetch, timeoutMs = 2500, isAlive = isPidAlive, maxHubs = 3 } = {}) {
  if (typeof fetchFn !== 'function') return { email: '', port: 0, running: false, dir: false, files: 0, live: 0 };
  const dir = desktopHubDir(home, app);
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => /^hub_\d+\.json$/.test(n));
  } catch {
    return { email: '', port: 0, running: false, dir: false, files: 0, live: 0 };
  }
  const hubs = [];
  for (const name of names) {
    try {
      const file = join(dir, name);
      const hub = JSON.parse(readFileSync(file, 'utf8'));
      const port = Number(hub?.httpPort);
      const token = typeof hub?.csrfToken === 'string' ? hub.csrfToken : '';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token || !isAlive(hub.pid)) continue;
      hubs.push({ port, token, mtimeMs: safeMtimeMs(file), ls: typeof hub.lsVersion === 'string' ? hub.lsVersion.slice(0, 16) : '' });
    } catch {
      // A half-written or foreign file is skipped.
    }
  }
  hubs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const counts = { dir: true, files: names.length, live: hubs.length };
  for (const hub of hubs.slice(0, maxHubs)) {
    const started = Date.now();
    try {
      const res = await fetchFn(`http://127.0.0.1:${hub.port}${DESKTOP_HUB_RPC}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': hub.token },
        body: '{}',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const data = await res.json();
      const email = normalizeEmail(data?.userStatus?.email || '');
      if (email) return { email, port: hub.port, running: true, ms: Date.now() - started, ls: hub.ls, ...counts };
    } catch {
      // Not answering (the app is closed, busy, or the port was reused): try the next one.
    }
  }
  return { email: '', port: 0, running: hubs.length > 0, ...counts };
}

/**
 * For the owner's detailed report: whether the Desktop App's live account could be read here and, if not, why —
 * the hub folder, how many hub files and live ones, and the names (only) of the folders next to it, so a different
 * layout on another system shows up without asking the member. No emails, ports or tokens leave this function.
 */
export async function inspectDesktopHub({ home = homedir(), expectedEmailHash = '', platform = process.platform, env = process.env, fetchFn = globalThis.fetch } = {}) {
  const hub = await readEmailFromDesktopHub({ home, fetchFn });
  const expected = normalizeSha256Hex(expectedEmailHash);
  const names = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && /^[A-Za-z0-9 _.-]{1,40}$/.test(d.name))
        .map((d) => d.name)
        .slice(0, 40);
    } catch {
      return null;
    }
  };
  const appDirs = defaultDesktopAppStoragePaths({ home, platform, env }).map((p) => dirname(p));
  return {
    dir: Boolean(hub.dir),
    files: hub.files || 0,
    live: hub.live || 0,
    answered: Boolean(hub.email),
    ...(hub.email ? { ms: hub.ms, ls: hub.ls || '', matches: expected ? hashEmailSha256(hub.email) === expected : null } : {}),
    beside: names(join(home, '.gemini', 'antigravity')),
    appFolder: appDirs.map((d) => names(d)).find((x) => x) || null,
  };
}

// The last account the running app reported (hash only), so one slow answer does not fall back to the stale record
// while the app is still open.
const DESKTOP_HUB_CACHE_TTL_MS = 10 * 60 * 1000;
// For usage that is only found once the app is closed, its last live answer still says more than the stored record.
const DESKTOP_HUB_USAGE_TTL_MS = 24 * 60 * 60 * 1000;
function desktopHubCachePath(home) {
  return join(home, '.config', 'agy-family', 'desktop-hub.json');
}
function rememberDesktopHubHash(home, hash, now) {
  try {
    const file = desktopHubCachePath(home);
    mkdirSync(dirname(file), { recursive: true });
    if (!accountCachesReadOnly) writeFileSync(file, JSON.stringify({ hash, at: now }), { mode: 0o600 });
  } catch {
    // Best effort.
  }
}
function recallDesktopHubHash(home, now, ttlMs = DESKTOP_HUB_CACHE_TTL_MS) {
  try {
    const j = JSON.parse(readFileSync(desktopHubCachePath(home), 'utf8'));
    const at = Number(j?.at) || 0;
    const hash = normalizeSha256Hex(j?.hash || '');
    return hash && at <= now && now - at <= ttlMs ? hash : '';
  } catch {
    return '';
  }
}

function readEmailFromDesktopAppStorage(filePath) {
  if (!filePath || !existsSync(filePath)) return { email: '', mtimeMs: 0 };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return { email: '', mtimeMs: 0 };
    const email = normalizeEmail(
      parsed['agy.onboarding.lastLoginUsername'] ||
        parsed['agy.auth.email'] ||
        parsed.email ||
        parsed.userEmail ||
        parsed.account?.email ||
        '',
    );
    return { email, mtimeMs: email ? safeMtimeMs(filePath) : 0 };
  } catch {
    return { email: '', mtimeMs: 0 };
  }
}

const NON_OAUTH_HOSTED_AUTH_TYPES = new Set([
  'gemini-api-key',
  'agent-platform',
  'vertex-ai',
  'api-key',
]);

export function readEmailFromOAuthTokenFile(tokPath) {
  if (!tokPath || !existsSync(tokPath)) return { email: '', mtimeMs: 0 };
  try {
    let raw = readFileSync(tokPath, 'utf8').trim();
    if (raw.startsWith('go-keyring-base64:')) {
      raw = Buffer.from(raw.slice('go-keyring-base64:'.length), 'base64').toString('utf8').trim();
    } else if (raw.startsWith('go-keyring-encoded:')) {
      const hex = raw.slice('go-keyring-encoded:'.length);
      if (/^(?:[\da-f]{2})+$/i.test(hex)) {
        raw = Buffer.from(hex, 'hex').toString('utf8').trim();
      }
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { email: '', mtimeMs: 0 };
    const token = parsed.token && typeof parsed.token === 'object' ? parsed.token : parsed;
    const email =
      normalizeEmail(parsed.id_token_email || parsed.email || parsed.account?.email || token.email || token.id_token_email || '') ||
      decodeJwtEmailUnsafe(parsed.id_token || parsed.idToken || token.id_token || token.idToken || '');
    return { email, mtimeMs: email ? safeMtimeMs(tokPath) : 0 };
  } catch {
    return { email: '', mtimeMs: 0 };
  }
}

// Newer Antigravity versions write the same record under a name ending in `-unified` (upstream #44); whichever was
// written last is the current one.
export const OAUTH_TOKEN_FILE_NAMES = ['antigravity-oauth-token', 'antigravity-oauth-token-unified'];

export function readEmailFromCliTokenFile(home) {
  const candidates = [
    ...OAUTH_TOKEN_FILE_NAMES.map((name) => join(home, '.gemini', 'antigravity-cli', name)),
    join(home, '.gemini', 'jetski-standalone-oauth-token'),
    join(home, '.gemini', 'jetski-standalone-oauth-token-unified'),
  ];
  let best = { email: '', mtimeMs: 0 };
  for (const tokPath of candidates) {
    const res = readEmailFromOAuthTokenFile(tokPath);
    if (res.email && res.mtimeMs >= best.mtimeMs) {
      best = res;
    }
  }
  return best;
}

/**
 * Inspects a hosted frontend's app-data directory (`dirname(conversationsDir)`) strictly read-only
 * to determine whether its conversations use non-subscription API keys or a locally verifiable
 * Google OAuth token (e.g. T3 Code per-instance `antigravity-oauth-token`/`acp_token.json`,
 * Orca file-storage slot copies, or standalone ACP profiles). Never invokes OS Keychain prompts.
 */
export function inspectHostedRootAuth(conversationsDir) {
  if (!conversationsDir) return { kind: 'unverified', authType: '', emailHash: null };
  const appDataDir = dirname(conversationsDir);
  let authType = '';
  const settingsPath = join(appDataDir, 'settings.json');
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      const rawType = String(parsed?.auth?.type || '').trim().toLowerCase();
      if (rawType) {
        authType = rawType;
        if (NON_OAUTH_HOSTED_AUTH_TYPES.has(rawType)) {
          return { kind: 'non-oauth', authType: rawType, emailHash: null };
        }
      }
    } catch {
      // Ignore malformed settings.json and continue checking token files.
    }
  }

  let best = { email: '', mtimeMs: 0 };
  for (const filename of [...OAUTH_TOKEN_FILE_NAMES, 'acp_token.json']) {
    const res = readEmailFromOAuthTokenFile(join(appDataDir, filename));
    if (res.email && res.mtimeMs >= best.mtimeMs) {
      best = res;
    }
  }
  if (best.email) {
    const emailHash = hashEmailSha256(best.email) || null;
    if (emailHash) {
      return { kind: 'oauth', authType: authType || 'oauth', emailHash };
    }
  }
  return { kind: 'unverified', authType, emailHash: null };
}

const IDE_STATE_AUTH_STATUS_KEY = 'antigravityAuthStatus';
const IDE_STATE_EXTENSION_STORAGE_KEY = 'google.google-antigravity';

function parseIdeStateJson(value) {
  if (value === null || value === undefined) return null;
  try {
    const text = typeof value === 'string' ? value : Buffer.from(value).toString('utf8');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the signed-in email from an Antigravity IDE `state.vscdb` (`ItemTable`), given a `readValue(key)` accessor.
 * - 1.x VS Code fork: `antigravityAuthStatus` -> `{ email }`.
 * - 2.x standalone IDE: the extension's global state (`google.google-antigravity`) holds the same
 *   `agy.onboarding.lastLoginUsername` record the Desktop App keeps in `app_storage.json`, nested under `antigravity-storage`.
 */
export function extractEmailFromIdeStateValues(readValue) {
  const authStatus = parseIdeStateJson(readValue(IDE_STATE_AUTH_STATUS_KEY));
  const legacyEmail = normalizeEmail(authStatus?.email || authStatus?.account?.email || '');
  if (legacyEmail) return legacyEmail;

  const storage = parseIdeStateJson(readValue(IDE_STATE_EXTENSION_STORAGE_KEY))?.['antigravity-storage'];
  if (!storage || typeof storage !== 'object') return '';
  return normalizeEmail(storage['agy.onboarding.lastLoginUsername'] || storage['agy.auth.email'] || '');
}

export async function readEmailFromIdeStateDb(dbPath, sqlJsModule = null) {
  if (!dbPath || !existsSync(dbPath)) return '';
  try {
    const { DatabaseSync } = await loadSqliteAsync();
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    try {
      const stmt = db.prepare('SELECT value FROM ItemTable WHERE key = ?');
      const email = extractEmailFromIdeStateValues((key) => stmt.get(key)?.value);
      if (email) return email;
    } finally {
      try {
        db.close();
      } catch {}
    }
  } catch {
    // Fall through to optional sql.js reader if running inside an Electron extension host or TCC-restricted shell.
  }

  if (sqlJsModule && typeof sqlJsModule.Database === 'function') {
    let db;
    try {
      const bytes = readFileSync(dbPath);
      db = new sqlJsModule.Database(bytes);
      return extractEmailFromIdeStateValues((key) => {
        // Keys are module constants (never user input), so inlining them is safe for sql.js `exec`.
        const res = db.exec(`SELECT value FROM ItemTable WHERE key = '${key}'`);
        return res?.[0]?.values?.[0]?.[0];
      });
    } catch {
      return '';
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }
  return '';
}

export async function detectLocalActiveAccountHash({
  home = homedir(),
  clientKind = 'cli',
  expectedEmailHash = '',
  hintEmail = '',
  hintEmailHash = '',
  ideStateDbPath = '',
  sqlJsModule = null,
  platform = process.platform,
  env = process.env,
  now = Date.now(),
  readSystemCredential = undefined,
  freshSystemCredential = false,
  execFileSyncFn = undefined,
  desktopHub = undefined,
  ideHub = false,
} = {}) {
  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  const explicitHint = normalizeSha256Hex(hintEmailHash) || hashEmailSha256(hintEmail) || '';

  // GUI surfaces. Antigravity 2.x ships the Desktop App and the IDE as separate apps, each keeping its own
  // sign-in record, so one may still hold another Google account while the member works in the other.
  const guiSurfaces = [];

  // 1. Antigravity 2.0 Desktop App: the account its running language server is signed into, when the app is open.
  //    It decides the desktop surface on its own: the app's and the IDE's stored records may both be stale.
  let hubHash = '';
  let hubSource = 'desktop-hub';
  // For the self-check: ok (answered), busy (running, no answer), none (no running app found), off (not asked).
  let hubState = 'off';
  if (desktopHub !== false) {
    let hub = null;
    try {
      hub = typeof desktopHub === 'function' ? await desktopHub({ home }) : await readEmailFromDesktopHub({ home });
    } catch {
      hub = null;
    }
    hubHash = hashEmailSha256(hub?.email || '') || '';
    hubState = hubHash ? 'ok' : hub?.running ? 'busy' : 'none';
    if (hubHash) {
      rememberDesktopHubHash(home, hubHash, now);
    } else if (hub?.running) {
      hubHash = recallDesktopHubHash(home, now);
      hubSource = 'desktop-hub-cache';
    }
  }
  if (hubHash) guiSurfaces.push({ hash: hubHash, source: hubSource, mtimeMs: now, live: true });
  let desktopAppHash = hubHash;
  // Otherwise the app's stored record (`app_storage.json` -> `agy.onboarding.lastLoginUsername`).
  for (const appStoragePath of hubHash ? [] : defaultDesktopAppStoragePaths({ home, platform, env })) {
    const res = readEmailFromDesktopAppStorage(appStoragePath);
    const h = hashEmailSha256(res.email) || '';
    if (h) {
      guiSurfaces.push({ hash: h, source: 'desktop-app-storage', mtimeMs: res.mtimeMs });
      desktopAppHash = h;
      break;
    }
  }

  // 2. Antigravity IDE (`state.vscdb`): standalone 2.x IDE first, then the 1.x VS Code fork.
  const ideStateDbCandidates = [
    ...(ideStateDbPath ? [ideStateDbPath] : []),
    ...defaultIdeStateDbPaths({ home, platform, env }),
  ];
  let ideStateHash = '';
  let ideStatePath = '';
  for (const candidate of ideStateDbCandidates) {
    const h = hashEmailSha256(await readEmailFromIdeStateDb(candidate, sqlJsModule)) || '';
    if (h) {
      guiSurfaces.push({ hash: h, source: 'ide-state', mtimeMs: safeMtimeMs(candidate) });
      ideStateHash = h;
      ideStatePath = candidate;
      break;
    }
  }
  // The 1.x fork keeps its conversations where the Desktop App does, so where the app itself left no record, the fork's
  // is the one that speaks for that folder.
  const legacyIdePath = ideStateDbCandidates[ideStateDbCandidates.length - 1];
  if (!desktopAppHash) {
    desktopAppHash = ideStatePath === legacyIdePath
      ? ideStateHash
      : hashEmailSha256(await readEmailFromIdeStateDb(legacyIdePath, sqlJsModule)) || '';
  }
  // The standalone IDE's own language server, asked like the Desktop App's when it leaves the same file in its folder.
  let ideLiveHash = '';
  if (ideHub) {
    try {
      const hub = typeof ideHub === 'function' ? await ideHub({ home }) : await readEmailFromDesktopHub({ home, app: 'antigravity-ide' });
      ideLiveHash = hashEmailSha256(hub?.email || '') || '';
    } catch {
      ideLiveHash = '';
    }
  }

  // Both GUI apps report under the same `desktop` usage source, so when they disagree prefer the one signed
  // into the bound family email (same rule as the CLI-vs-IDE case below); otherwise keep Desktop App first.
  // A live answer from the running Desktop App wins over stored records.
  const guiSurface =
    guiSurfaces.find((surface) => surface.live) ||
    (cleanExpected && guiSurfaces.find((surface) => surface.hash === cleanExpected)) ||
    guiSurfaces[0] ||
    null;
  const ideHash = guiSurface?.hash || '';
  const ideSource = guiSurface?.source || '';
  const ideMtimeMs = guiSurface?.mtimeMs || 0;

  const cliInfo = readEmailFromCliTokenFile(home);
  let cliHash = hashEmailSha256(cliInfo.email) || '';
  let cliSource = cliHash ? 'cli-token' : '';
  const cliMtimeMs = cliInfo.mtimeMs;
  const cached = readActiveAccountCache(home, now);

  // Windows agy CLI (1.5+) stores its OAuth credential in Windows Credential Manager (`gemini:antigravity`)
  // instead of `~/.gemini/*oauth-token`. Fall back strictly to the live OS credential (never the saved
  // family vault) when no CLI token file exists, cached by hash + `credential-user-scope` fingerprint.
  const shouldReadSystemCred =
    !explicitHint &&
    !cliHash &&
    (readSystemCredential === true ||
      (readSystemCredential !== false &&
        platform === 'win32' &&
        (typeof execFileSyncFn === 'function' || home === homedir())));
  if (shouldReadSystemCred) {
    const sysHash = readEmailHashFromSystemCredential({
      home,
      platform,
      env,
      now,
      cachedSystemCred: cached.systemCred,
      freshSystemCredential,
      execFileSyncFn,
    });
    if (sysHash) {
      cliHash = sysHash;
      cliSource = platform === 'win32' ? 'windows-credential' : 'system-credential';
    }
  }

  const resolvedDesktop = ideHash || cached.desktop || cached.ide || explicitHint || cliHash || cached.any || null;
  const resolvedCli = explicitHint || cliHash || cached.cli || ideHash || cached.any || null;

  // Each app by its own evidence, never by another app's: what the share guard goes by. (With the fallbacks above, a
  // locked member's CLI was let through because the Desktop App was on a personal account.) Null: this app left no
  // evidence of its own.
  const strictBySource = {
    desktop: desktopAppHash || cached.desktop || null,
    ide: ideLiveHash || ideStateHash || cached.ide || null,
    cli: explicitHint || cliHash || cached.cli || null,
  };

  // Whose usage it is, for the two apps that share the usage source `desktop`. Each by its own evidence; where one has
  // none, by what the two together show (as it was before they were told apart).
  const usageByApp = {
    desktop: hubHash || recallDesktopHubHash(home, now, DESKTOP_HUB_USAGE_TTL_MS) || strictBySource.desktop || resolvedDesktop,
    // What its own server or its last turn said, before the stored record: that one follows a new sign-in, but whether it
    // follows every way of switching is not known.
    ide: ideLiveHash || cached.ide || strictBySource.ide || resolvedDesktop,
    ideBy: ideLiveHash || cached.ide ? 'live' : strictBySource.ide ? 'record' : '',
  };

  let primaryHash = null;
  let primarySource = 'none';
  if (explicitHint) {
    primaryHash = explicitHint;
    primarySource = 'hint';
  } else if (clientKind === 'extension') {
    if (ideHash) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else if (cached.desktop || cached.ide) {
      primaryHash = cached.desktop || cached.ide;
      primarySource = 'ide-cache';
    } else if (cliHash) {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    } else if (cached.any) {
      primaryHash = cached.any;
      primarySource = 'hook-cache';
    }
  } else if (cliHash && ideHash) {
    // Unified CLI covers BOTH Desktop IDE and agy CLI:
    // If either surface is logged into the bound family email, report verified as primary
    // (while bySource still excludes the non-family surface's buckets independently!).
    if (cleanExpected && ideHash === cleanExpected && cliHash !== cleanExpected) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else if (cleanExpected && cliHash === cleanExpected && ideHash !== cleanExpected) {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    } else if (ideMtimeMs > cliMtimeMs) {
      primaryHash = ideHash;
      primarySource = ideSource;
    } else {
      primaryHash = cliHash;
      primarySource = cliSource || 'cli-token';
    }
  } else if (cliHash) {
    primaryHash = cliHash;
    primarySource = cliSource || 'cli-token';
  } else if (ideHash) {
    primaryHash = ideHash;
    primarySource = ideSource;
  } else if (cached.desktop || cached.cli || cached.any) {
    primaryHash = cached.cli || cached.desktop || cached.any;
    primarySource = 'hook-cache';
  }

  // Diagnostic view for the board: which sign-in records exist and whether each matches the binding.
  // Deliberately free of emails and hashes.
  const matches = (hash) => (cleanExpected ? hash === cleanExpected : null);
  const surfaces = [
    ...guiSurfaces.map((surface) => ({ source: surface.source, matches: matches(surface.hash) })),
    ...(cliHash ? [{ source: cliSource || 'cli-token', matches: matches(cliHash) }] : []),
    ...(explicitHint ? [{ source: 'hint', matches: matches(explicitHint) }] : []),
  ];

  return {
    emailHash: primaryHash,
    source: primarySource,
    bySource: {
      desktop: resolvedDesktop,
      cli: resolvedCli,
    },
    strictBySource,
    usageByApp,
    surfaces,
    desktopHub: hubState,
  };
}

function makeRawSnap(b) {
  return {
    in: Math.max(0, Math.round(Number(b.inputTokens) || 0)),
    out: Math.max(0, Math.round(Number(b.outputTokens) || 0)),
    cache: Math.max(0, Math.round(Number(b.cacheReadTokens) || 0)),
    think: Math.max(0, Math.round(Number(b.thinkingTokens) || 0)),
    steps: Math.max(0, Math.round(Number(b.steps) || 0)),
  };
}

function parseFingerprintSnap(fp) {
  if (typeof fp !== 'string' || !fp) return { in: 0, out: 0, cache: 0, think: 0, steps: 0 };
  const parts = fp.split(':');
  return {
    in: Math.max(0, Math.round(Number(parts[0]) || 0)),
    out: Math.max(0, Math.round(Number(parts[1]) || 0)),
    cache: Math.max(0, Math.round(Number(parts[2]) || 0)),
    think: Math.max(0, Math.round(Number(parts[3]) || 0)),
    steps: Math.max(0, Math.round(Number(parts[4]) || 0)),
  };
}

function pruneMapByHour(obj, minHourMs) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj)) {
    const hourMs = Number(String(k).split('|')[0]);
    if (Number.isFinite(hourMs) && hourMs >= minHourMs && v && typeof v === 'object') {
      out[k] = {
        in: Math.max(0, Number(v.in) || 0),
        out: Math.max(0, Number(v.out) || 0),
        cache: Math.max(0, Number(v.cache) || 0),
        think: Math.max(0, Number(v.think) || 0),
        steps: Math.max(0, Number(v.steps) || 0),
      };
    }
  }
  return out;
}

// One bucket for the two apps in every hour before `untilMs`; from then on they stay apart.
function joinApps(buckets, untilMs) {
  const out = new Map();
  for (const b of buckets || []) {
    const joined = b.app === 'ide' && b.hourMs < untilMs;
    const { app, ...rest } = b;
    const key = `${b.hourMs}|${b.source}|${b.model}|${app === 'ide' && !joined ? 'ide' : ''}`;
    const have = out.get(key);
    if (!have) {
      out.set(key, app === 'ide' && !joined ? { ...b } : rest);
      continue;
    }
    for (const f of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'thinkingTokens', 'steps']) have[f] = (Number(have[f]) || 0) + (Number(b[f]) || 0);
    have.estUsd = estimateUsageUsd({ model: have.model, input: have.inputTokens, output: have.outputTokens, cacheRead: have.cacheReadTokens });
  }
  return [...out.values()].sort((a, b) => a.hourMs - b.hourMs || a.source.localeCompare(b.source) || a.model.localeCompare(b.model));
}

/**
 * Filters aggregated hourly buckets against the member's bound Google Family email SHA-256 hash.
 * - `unbound` (no `expectedEmailHash`): passes all buckets through untouched.
 * - `mismatch` (`activeEmailHash` present and != `expectedEmailHash`): accumulates any token/step growth
 *   since the last verified snapshot into persistent `excluded` offsets, and omits non-family buckets
 *   so non-family account usage is never uploaded.
 *   What was used on the family account before the switch and has not been sent yet is still family usage: the ledger
 *   knows it apart from the personal growth (lastRaw is saved right after every turn), so those buckets are returned
 *   with exactly that part. Only when it is known what the board already has, and never during a recount.
 * - `verified` (`activeEmailHash === expectedEmailHash`): subtracts accumulated `excluded` offsets per bucket
 *   and updates `lastRaw` watermarks, so switching away and switching back within the same hour preserves
 *   exact family-only attribution.
 *
 * The Desktop App and the standalone IDE both report as `desktop` but sign in separately. Their buckets come in apart
 * (`app: 'ide'`), each is judged by its own account (`activeByApp`), and what is left goes out as one bucket again. The
 * ledger has one entry per hour, source and model; from `appsFromMs` on the IDE has its own (`hour|ide|model`). Hours the
 * ledger already knew as one stay one: nobody can say which app the figures in it came from, and what has been sent for
 * them must not change.
 */
export function applyAccountAttributionFilter(
  rawBuckets = [],
  {
    expectedEmailHash = '',
    activeEmailHash = '',
    activeBySource = null,
    activeByApp = null,
    syncedHashes = null,
    ledger = null,
    sendEarlierFamilyUsage = true,
    now = Date.now(),
  } = {},
) {
  const expected = normalizeSha256Hex(expectedEmailHash);
  const primaryActive = normalizeSha256Hex(activeEmailHash);
  const twoApps = (rawBuckets || []).some((b) => b.app === 'ide');

  if (!expected) {
    return {
      buckets: twoApps ? joinApps(rawBuckets, Infinity) : rawBuckets || [],
      accountStatus: 'unbound',
      pausedByMismatch: false,
      hasMismatchSource: false,
      earlierFamilyBuckets: 0,
      nextLedger: ledger || null,
    };
  }

  const minHourMs = now - LEDGER_RETENTION_MS;
  const validPrev =
    ledger &&
    typeof ledger === 'object' &&
    normalizeSha256Hex(ledger.expectedEmailHash) === expected &&
    Boolean(ledger.initialized);

  const nextLastRaw = validPrev ? pruneMapByHour(ledger.lastRaw, minHourMs) : {};
  const nextExcluded = validPrev ? pruneMapByHour(ledger.excluded, minHourMs) : {};
  const prevSynced = syncedHashes && typeof syncedHashes === 'object' ? syncedHashes : {};

  // From which hour on the two apps are told apart: the next one, unless nothing has been counted or sent yet.
  const nextHourMs = Math.floor(now / 3_600_000) * 3_600_000 + 3_600_000;
  const appsFromMs = validPrev && Number.isFinite(ledger.appsFromMs)
    ? ledger.appsFromMs
    : validPrev || Object.keys(prevSynced).length ? nextHourMs : 0;

  let hasMismatchSource = Boolean(primaryActive && primaryActive !== expected);
  let earlierFamilyBuckets = 0;
  const canSendEarlier = Boolean(sendEarlierFamilyUsage && validPrev && syncedHashes && typeof syncedHashes === 'object');
  // What the family's account used, per bucket as it is sent. `sure`: at least one app in it is not on another account.
  const family = new Map();

  for (const b of twoApps ? joinApps(rawBuckets, appsFromMs) : rawBuckets || []) {
    // Hours the ledger has forgotten (`sync --days 60`): nobody can say any more what in them was the family's.
    if (validPrev && b.hourMs < minHourMs) continue;
    const sentKey = `${b.hourMs}|${b.source}|${b.model}`;
    const key = b.app === 'ide' ? `${b.hourMs}|ide|${b.model}` : sentKey;
    const cur = makeRawSnap(b);
    const own = twoApps && b.source === 'desktop' && b.hourMs >= appsFromMs ? activeByApp?.[b.app === 'ide' ? 'ide' : 'desktop'] : null;
    const sourceActive = normalizeSha256Hex(
      own || (activeBySource && typeof activeBySource === 'object' && b.source in activeBySource
        ? activeBySource[b.source]
        : primaryActive),
    );
    const onOther = Boolean(sourceActive && sourceActive !== expected);

    if (onOther) {
      hasMismatchSource = true;
      if (!validPrev) {
        const syncedSnap = parseFingerprintSnap(prevSynced[key]);
        nextExcluded[key] = {
          in: Math.max(0, cur.in - syncedSnap.in),
          out: Math.max(0, cur.out - syncedSnap.out),
          cache: Math.max(0, cur.cache - syncedSnap.cache),
          think: Math.max(0, cur.think - syncedSnap.think),
          steps: Math.max(0, cur.steps - syncedSnap.steps),
        };
      } else {
        // An hour of one app only, first seen now: the other app's part may be what was sent for it, so that is no start.
        const prev = nextLastRaw[key] || parseFingerprintSnap(own ? '' : prevSynced[key]);
        const ex = nextExcluded[key] || { in: 0, out: 0, cache: 0, think: 0, steps: 0 };
        nextExcluded[key] = {
          in: ex.in + Math.max(0, cur.in - prev.in),
          out: ex.out + Math.max(0, cur.out - prev.out),
          cache: ex.cache + Math.max(0, cur.cache - prev.cache),
          think: ex.think + Math.max(0, cur.think - prev.think),
          steps: ex.steps + Math.max(0, cur.steps - prev.steps),
        };
      }
    }
    nextLastRaw[key] = cur;

    const ex = nextExcluded[key] || { in: 0, out: 0, cache: 0, think: 0, steps: 0 };
    const sum = family.get(sentKey) || { b, in: 0, out: 0, cache: 0, think: 0, steps: 0, sure: false };
    for (const field of ['in', 'out', 'cache', 'think', 'steps']) sum[field] += Math.max(0, cur[field] - ex[field]);
    if (!onOther) sum.sure = true;
    family.set(sentKey, sum);
  }

  const adjusted = [];
  for (const [sentKey, sum] of family) {
    if (!sum.sure) {
      // All of it is from before a switch: only what the board does not have yet.
      if (!canSendEarlier) continue;
      const sent = parseFingerprintSnap(prevSynced[sentKey]);
      if (!['in', 'out', 'cache', 'think', 'steps'].some((field) => sum[field] > sent[field])) continue;
      earlierFamilyBuckets += 1;
    }
    if (sum.in + sum.out + sum.cache === 0 && sum.steps === 0) continue;
    adjusted.push({
      hourMs: sum.b.hourMs,
      source: sum.b.source,
      model: sum.b.model,
      inputTokens: sum.in,
      outputTokens: sum.out,
      cacheReadTokens: sum.cache,
      thinkingTokens: sum.think,
      steps: Math.max(1, sum.steps),
      estUsd: estimateUsageUsd({
        model: sum.b.model,
        input: sum.in,
        output: sum.out,
        cacheRead: sum.cache,
      }),
    });
  }

  let accountStatus = 'unknown';
  let pausedByMismatch = false;
  if (primaryActive) {
    if (primaryActive === expected) {
      accountStatus = 'verified';
    } else {
      accountStatus = 'mismatch';
      pausedByMismatch = true;
    }
  }

  return {
    buckets: adjusted,
    accountStatus,
    pausedByMismatch,
    hasMismatchSource,
    earlierFamilyBuckets,
    nextLedger: {
      expectedEmailHash: expected,
      initialized: true,
      lastRaw: nextLastRaw,
      excluded: nextExcluded,
      appsFromMs,
      updatedAt: now,
    },
  };
}
