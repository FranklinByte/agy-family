// Self-update for this family's own branch: the client upgrades itself from the board it already syncs with
// (`<board>/dl/manifest.json` + `<board>/dl/<tarball>`), never from the npm registry.
//
// Guarantees:
// - Only the member's own board origin is contacted (HTTPS, or loopback for development), without redirects.
// - The manifest is strictly validated and signed by the owner (release-keys.mjs, from 1.0.20): a board, a GitHub release
//   or a domain in the wrong hands cannot hand out a build of its own.
// - The tarball must match the manifest's size and SHA-256 before it is unpacked.
// - The new build is installed next to the running one, self-tested, and only then made current
//   (see managed-install.mjs); the previous build stays available for automatic rollback.
// - Never downgrades; failures back off and leave the running client untouched.
// - Automatic mode can be switched off with `agy-family autoupdate off` or AGY_FAMILY_NO_AUTO_UPDATE=1.
//
// Channels: `stable` (default) follows /dl/manifest.json. `canary` also looks at /dl/manifest-canary.json and
// takes whichever is newer, so a build can be proven on the manager's machine before everyone gets it.

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { FAMILY_VERSION, localVersionLabel, parseLocalVersionLabel } from '../../core/src/local-build.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { installBuildFromTarball } from './managed-install.mjs';
import { RELEASE_KEYS, isSignedRelease } from './release-keys.mjs';
import { compareSemver, normalizeSemver } from './version-notice.mjs';

export const AUTO_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const AUTO_UPDATE_FAILURE_BACKOFF_MS = 2 * 60 * 60 * 1000;
// When the board says a newer build exists, look at once instead of waiting for the periodic check — but ask
// about the same build at most this often, in case this device cannot use it (other channel, pinned, etc.).
export const AUTO_UPDATE_HINT_RECHECK_MS = 30 * 60 * 1000;
const UPDATE_IN_PROGRESS_LEASE_MS = 10 * 60 * 1000;
const MAX_TARBALL_BYTES = 8 * 1024 * 1024;
const MANIFEST_TIMEOUT_MS = 8_000;
const TARBALL_TIMEOUT_MS = 60_000;
const SHA256_RE = /^[a-f0-9]{64}$/;
const CHANNELS = ['stable', 'canary'];
export const UNSIGNED_ERROR = 'The update is not signed by the family owner and was not installed.';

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

export function readUpdateChannel(home = homedir()) {
  const ch = String(readUpdateState(home).channel || '').toLowerCase();
  return CHANNELS.includes(ch) ? ch : 'stable';
}

export function setUpdateChannel(channel, { home = homedir() } = {}) {
  const ch = String(channel || '').toLowerCase();
  if (!CHANNELS.includes(ch)) throw new Error(`Unknown channel "${channel}" (expected stable or canary).`);
  // A channel switch should take effect on the next background check.
  return writeUpdateState(home, { channel: ch, nextCheckAt: 0 });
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

/** Strictly validate a manifest payload; returns the clean manifest or null. */
export function parseClientManifest(raw) {
  if (!raw || typeof raw !== 'object' || raw.name !== 'agy-family') return null;
  const version = normalizeSemver(raw.version);
  // Plain versions (1.0.0 and up) carry no build counter; the first family builds were `X.Y.Z` + `build`.
  const build = raw.build === undefined || raw.build === null ? 0 : Number(raw.build);
  const size = Number(raw.size);
  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!version || !Number.isInteger(build) || build < 0 || build > 999_999) return null;
  if (!parseLocalVersionLabel(localVersionLabel(version, build))) return null;
  if (!Number.isInteger(size) || size < 1 || size > MAX_TARBALL_BYTES || !SHA256_RE.test(sha256)) return null;
  const file = `agy-family-${localVersionLabel(version, build)}.tgz`;
  if (raw.file !== file) return null;
  return { name: 'agy-family', version, build, file, size, sha256 };
}

export function isNewerClientBuild(manifest, { version = FAMILY_VERSION, build = 0 } = {}) {
  if (!manifest) return false;
  const cmp = compareSemver(manifest.version, version);
  return cmp > 0 || (cmp === 0 && manifest.build > build);
}

function timeoutSignal(ms) {
  return typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

async function fetchManifestFile(base, name, fetchFn, trustedKeys, refused) {
  try {
    const res = await fetchFn(`${base}/dl/${name}`, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: timeoutSignal(MANIFEST_TIMEOUT_MS),
    });
    if (!res || !res.ok) return null;
    const raw = await res.json();
    const manifest = parseClientManifest(raw);
    if (!manifest || isSignedRelease(manifest, raw.signature, trustedKeys)) return manifest;
    refused.push(manifest);
    return null;
  } catch {
    return null;
  }
}

/** Newest valid, signed manifest the given channel may use, or null. `refused` collects the ones without a good signature. */
export async function fetchClientManifest({ baseUrl, channel = 'stable', fetchFn = globalThis.fetch, trustedKeys = RELEASE_KEYS, refused = [] } = {}) {
  const base = normalizeUpdateBaseUrl(baseUrl);
  if (!base) return null;
  const stable = await fetchManifestFile(base, 'manifest.json', fetchFn, trustedKeys, refused);
  if (channel !== 'canary') return stable;
  const canary = await fetchManifestFile(base, 'manifest-canary.json', fetchFn, trustedKeys, refused);
  if (!canary) return stable;
  if (!stable) return canary;
  return isNewerClientBuild(canary, stable) ? canary : stable;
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

function defaultInstall({ home, bytes, manifest }) {
  return installBuildFromTarball({ home, bytes, label: localVersionLabel(manifest.version, manifest.build) });
}

/**
 * Check the board for a newer build and install it. Returns
 * `{ status: 'up-to-date' | 'updated' | 'unavailable' | 'failed', manifest?, error? }`.
 */
export async function runSelfUpdate({
  home = homedir(),
  baseUrl,
  currentVersion = FAMILY_VERSION,
  currentBuild = 0,
  channel = readUpdateChannel(home),
  force = false,
  fetchFn = globalThis.fetch,
  installFn = defaultInstall,
  trustedKeys = RELEASE_KEYS,
  now = Date.now(),
} = {}) {
  const refused = [];
  const manifest = await fetchClientManifest({ baseUrl, channel, fetchFn, trustedKeys, refused });
  // A newer build that nobody vouches for. (An older one without a signature is just a release from before 1.0.20.)
  const unsigned = refused.find((m) => isNewerClientBuild(m, { version: currentVersion, build: currentBuild }));
  if (unsigned && !isNewerClientBuild(manifest, { version: currentVersion, build: currentBuild })) {
    return { status: 'failed', untrusted: true, manifest: unsigned, error: UNSIGNED_ERROR };
  }
  if (!manifest) return refused.length ? { status: 'up-to-date', manifest: refused[0] } : { status: 'unavailable' };
  if (!force && !isNewerClientBuild(manifest, { version: currentVersion, build: currentBuild })) {
    return { status: 'up-to-date', manifest };
  }
  try {
    const bytes = await downloadVerifiedTarball({ baseUrl, manifest, fetchFn });
    const res = await installFn({ home, bytes, manifest });
    if (!res?.ok) return { status: 'failed', manifest, error: res?.error || 'The new build could not be installed.' };
    writeUpdateState(home, {
      installedBuild: localVersionLabel(manifest.version, manifest.build),
      installedVersion: manifest.version,
      installedAt: now,
      lastError: '',
      pendingBuild: '',
    });
    return { status: 'updated', manifest };
  } catch (err) {
    return { status: 'failed', manifest, error: err?.message || 'Update failed.' };
  }
}

/**
 * Background entry point (called by the detached sync worker after a turn). Throttled, opt-out aware,
 * and silent: any failure only records `lastError` and backs off.
 */
export async function maybeAutoUpdate({
  home = homedir(),
  baseUrl,
  currentVersion = FAMILY_VERSION,
  currentBuild = 0,
  env = process.env,
  now = Date.now(),
  fetchFn = globalThis.fetch,
  installFn = defaultInstall,
  trustedKeys = RELEASE_KEYS,
  onUpdated = () => {},
  hintLabel = '',
} = {}) {
  if (!isAutoUpdateEnabled({ home, env })) return { status: 'disabled' };
  const state = readUpdateState(home);
  if (Number(state.inProgressUntil) > now) return { status: 'throttled' };
  // `hintLabel`: the board just told this device that a newer build is out (see family-feed.mjs). That skips the
  // periodic wait, but never a failure back-off, and the same build is not chased more than once per recheck window.
  const hinted =
    Boolean(hintLabel) &&
    Number(state.backoffUntil || 0) <= now &&
    !(state.hintLabel === hintLabel && now - Number(state.hintCheckedAt || 0) < AUTO_UPDATE_HINT_RECHECK_MS && now >= Number(state.hintCheckedAt || 0));
  if (!hinted && Number(state.nextCheckAt) > now) return { status: 'throttled' };

  writeUpdateState(home, {
    lastCheckAt: now,
    nextCheckAt: now + AUTO_UPDATE_CHECK_INTERVAL_MS,
    inProgressUntil: now + UPDATE_IN_PROGRESS_LEASE_MS,
    ...(hinted ? { hintLabel, hintCheckedAt: now } : {}),
  });
  let result;
  try {
    result = await runSelfUpdate({ home, baseUrl, currentVersion, currentBuild, fetchFn, installFn, trustedKeys, now });
  } catch (err) {
    result = { status: 'failed', error: err?.message || 'Update failed.' };
  }
  if (result.status === 'failed') {
    writeUpdateState(home, {
      inProgressUntil: 0,
      nextCheckAt: now + AUTO_UPDATE_FAILURE_BACKOFF_MS,
      backoffUntil: now + AUTO_UPDATE_FAILURE_BACKOFF_MS,
      lastError: String(result.error || '').slice(0, 200),
      pendingBuild: result.manifest ? localVersionLabel(result.manifest.version, result.manifest.build) : '',
    });
    return result;
  }
  writeUpdateState(home, { inProgressUntil: 0, backoffUntil: 0, ...(result.status === 'up-to-date' ? { lastError: '', pendingBuild: '' } : {}) });
  if (result.status === 'updated') {
    try {
      onUpdated(result.manifest);
    } catch {
      // Best-effort notification only.
    }
  }
  return result;
}
