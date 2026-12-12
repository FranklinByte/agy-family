// Self-update for this family's own branch: the client installs and upgrades itself from the board it
// already syncs with (`<board>/dl/manifest.json` + `<board>/dl/<tarball>`), never from the npm registry.
//
// Guarantees:
// - Only the member's own board origin is contacted (HTTPS, or localhost for development).
// - The manifest is strictly validated and the tarball must match its size and SHA-256 before npm sees it.
// - Never downgrades; failures back off and leave the installed client untouched.
// - Automatic mode can be switched off with `agy-family autoupdate off` or AGY_FAMILY_NO_AUTO_UPDATE=1.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL_BUILD } from '../../core/src/local-build.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { compareSemver, normalizeSemver } from './version-notice.mjs';

export const AUTO_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AUTO_UPDATE_FAILURE_BACKOFF_MS = 24 * 60 * 60 * 1000;
const UPDATE_IN_PROGRESS_LEASE_MS = 10 * 60 * 1000;
const MAX_TARBALL_BYTES = 8 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 8_000;
const TARBALL_TIMEOUT_MS = 60_000;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function updateStatePath(home = homedir()) {
  return join(clientConfigDir(home), 'update-state.json');
}

export function readUpdateState(home = homedir()) {
  const state = readJsonSafe(updateStatePath(home));
  return state && typeof state === 'object' ? state : {};
}

function writeUpdateState(home, patch) {
  const next = { ...readUpdateState(home), ...patch };
  writeJsonAtomic(updateStatePath(home), next, 0o600);
  return next;
}

export function isAutoUpdateEnabled({ home = homedir(), env = process.env } = {}) {
  if (['1', 'true', 'yes'].includes(String(env.AGY_FAMILY_NO_AUTO_UPDATE || '').trim().toLowerCase())) return false;
  return readUpdateState(home).autoUpdate !== false;
}

export function setAutoUpdateEnabled(enabled, { home = homedir() } = {}) {
  return writeUpdateState(home, { autoUpdate: Boolean(enabled) });
}

/** Accept only an https board origin (or a loopback http one for local development). */
export function normalizeUpdateBaseUrl(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return '';
    if (u.username || u.password) return '';
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/** Strictly validate a `/dl/manifest.json` payload; returns the clean manifest or null. */
export function parseClientManifest(raw) {
  if (!raw || typeof raw !== 'object' || raw.name !== 'agy-family') return null;
  const version = normalizeSemver(raw.version);
  const build = Number(raw.build);
  const size = Number(raw.size);
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!version || !Number.isInteger(build) || build < 1 || build > 999_999) return null;
  if (!Number.isInteger(size) || size < 1 || size > MAX_TARBALL_BYTES || !SHA256_RE.test(sha256)) return null;
  const file = `agy-family-${version}-local.${build}.tgz`;
  if (raw.file !== file) return null;
  return { name: 'agy-family', version, build, file, size, sha256 };
}

export function isNewerClientBuild(manifest, { version, build = LOCAL_BUILD } = {}) {
  if (!manifest) return false;
  const cmp = compareSemver(manifest.version, version);
  return cmp > 0 || (cmp === 0 && manifest.build > build);
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

export async function fetchClientManifest({ baseUrl, fetchFn = globalThis.fetch } = {}) {
  const base = normalizeUpdateBaseUrl(baseUrl);
  if (!base) return null;
  const res = await fetchFn(`${base}/dl/manifest.json`, {
    method: 'GET',
    redirect: 'error',
    headers: { Accept: 'application/json' },
    signal: timeoutSignal(MANIFEST_TIMEOUT_MS),
  });
  if (!res || !res.ok) return null;
  return parseClientManifest(await res.json());
}

/** Download the manifest's tarball from the board and return its bytes only if size and SHA-256 match. */
export async function downloadVerifiedTarball({ baseUrl, manifest, fetchFn = globalThis.fetch } = {}) {
  const base = normalizeUpdateBaseUrl(baseUrl);
  if (!base || !manifest) throw new Error('Invalid update source.');
  const res = await fetchFn(`${base}/dl/${manifest.file}`, {
    method: 'GET',
    redirect: 'error',
    signal: timeoutSignal(TARBALL_TIMEOUT_MS),
  });
  if (!res || !res.ok) throw new Error(`Download failed (HTTP ${res?.status || 0}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length !== manifest.size) throw new Error('Downloaded package size does not match the manifest.');
  if (createHash('sha256').update(bytes).digest('hex') !== manifest.sha256) {
    throw new Error('Downloaded package fingerprint does not match the manifest.');
  }
  return bytes;
}

export function resolveNpmCliScript(execPath = process.execPath) {
  const execDir = dirname(execPath);
  const candidates = [
    join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  return candidates.find((c) => existsSync(c)) || null;
}

function installTarballGlobally(tarballPath, { quiet = false, spawnSyncFn = spawnSync } = {}) {
  const stdio = quiet ? 'ignore' : 'inherit';
  const npmCli = resolveNpmCliScript();
  const isWin = process.platform === 'win32';
  const res = npmCli
    ? spawnSyncFn(process.execPath, [npmCli, 'install', '-g', tarballPath], { stdio, windowsHide: true })
    : spawnSyncFn(isWin ? 'npm.cmd' : 'npm', ['install', '-g', tarballPath], { stdio, shell: isWin, windowsHide: true });
  return res.status === 0;
}

function updatesDir(home) {
  return join(clientConfigDir(home), 'updates');
}

/**
 * Check the board for a newer build and install it. Returns
 * `{ status: 'up-to-date' | 'updated' | 'unavailable' | 'failed', manifest?, error? }`.
 */
export async function runSelfUpdate({
  home = homedir(),
  baseUrl,
  currentVersion,
  currentBuild = LOCAL_BUILD,
  force = false,
  quiet = false,
  fetchFn = globalThis.fetch,
  installFn = installTarballGlobally,
  now = Date.now(),
} = {}) {
  let manifest;
  try {
    manifest = await fetchClientManifest({ baseUrl, fetchFn });
  } catch {
    manifest = null;
  }
  if (!manifest) return { status: 'unavailable' };
  if (!force && !isNewerClientBuild(manifest, { version: currentVersion, build: currentBuild })) {
    return { status: 'up-to-date', manifest };
  }

  const dir = updatesDir(home);
  const tarballPath = join(dir, manifest.file);
  try {
    const bytes = await downloadVerifiedTarball({ baseUrl, manifest, fetchFn });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const old of readdirSync(dir)) {
      if (old !== manifest.file) rmSync(join(dir, old), { force: true });
    }
    writeFileSync(tarballPath, bytes, { mode: 0o600 });
    if (!installFn(tarballPath, { quiet })) {
      return { status: 'failed', manifest, error: 'npm could not install the package globally (it may need administrator rights).' };
    }
    writeUpdateState(home, { installedBuild: manifest.build, installedVersion: manifest.version, installedAt: now, lastError: '' });
    return { status: 'updated', manifest };
  } catch (err) {
    return { status: 'failed', manifest, error: err?.message || 'Update failed.' };
  } finally {
    rmSync(tarballPath, { force: true });
  }
}

/**
 * Background entry point (called by the detached sync worker after a turn). Throttled, opt-out aware,
 * and silent: any failure only records `lastError` and backs off.
 */
export async function maybeAutoUpdate({
  home = homedir(),
  baseUrl,
  currentVersion,
  currentBuild = LOCAL_BUILD,
  env = process.env,
  now = Date.now(),
  fetchFn = globalThis.fetch,
  installFn = installTarballGlobally,
  onUpdated = () => {},
} = {}) {
  if (!isAutoUpdateEnabled({ home, env })) return { status: 'disabled' };
  const state = readUpdateState(home);
  if (Number(state.nextCheckAt) > now || Number(state.inProgressUntil) > now) return { status: 'throttled' };

  writeUpdateState(home, { lastCheckAt: now, nextCheckAt: now + AUTO_UPDATE_CHECK_INTERVAL_MS, inProgressUntil: now + UPDATE_IN_PROGRESS_LEASE_MS });
  let result;
  try {
    result = await runSelfUpdate({ home, baseUrl, currentVersion, currentBuild, quiet: true, fetchFn, installFn, now });
  } catch (err) {
    result = { status: 'failed', error: err?.message || 'Update failed.' };
  }
  if (result.status === 'failed') {
    writeUpdateState(home, {
      inProgressUntil: 0,
      nextCheckAt: now + AUTO_UPDATE_FAILURE_BACKOFF_MS,
      lastError: String(result.error || '').slice(0, 200),
      pendingBuild: result.manifest ? `${result.manifest.version}-local.${result.manifest.build}` : '',
    });
    return result;
  }
  writeUpdateState(home, { inProgressUntil: 0, ...(result.status === 'updated' ? { pendingBuild: '' } : {}) });
  if (result.status === 'updated') {
    try {
      onUpdated(result.manifest);
    } catch {
      // Hook refresh is best-effort; the next manual command refreshes it too.
    }
  }
  return result;
}
