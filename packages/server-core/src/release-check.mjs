// Lightweight, isolate-cached latest release checker for agy-family server boards.
// Zero D1 writes; queries npm registry first with GitHub Releases fallback.

import { compareSemverStr } from './quota-alerts.mjs';

export const NPM_LATEST_URL = 'https://registry.npmjs.org/agy-family/latest';
export const GITHUB_LATEST_URL = 'https://api.github.com/repos/xy-tuoren/agy-family/releases/latest';
export const GITHUB_RELEASES_PAGE = 'https://github.com/xy-tuoren/agy-family/releases';

const RELEASE_CACHE_TTL_MS = 60 * 60_000; // 1 hour
const RELEASE_ERROR_TTL_MS = 5 * 60_000; // 5 minutes
const SEMVER_CLEAN_RE = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

const cacheByFetchFn = new WeakMap();

function parseCleanSemver(raw) {
  const m = String(raw || '').trim().match(SEMVER_CLEAN_RE);
  return m ? m[1] : '';
}

async function fetchJsonWithTimeout(fetchFn, url, headers = {}, timeoutMs = 3500) {
  const init = {
    method: 'GET',
    headers: { Accept: 'application/json', ...headers },
    redirect: 'follow',
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs);
  }
  const res = await fetchFn(url, init);
  if (!res || !res.ok) return null;
  return await res.json();
}

export async function checkLatestRelease({
  currentVersion,
  fetchFn = globalThis.fetch,
  now = Date.now(),
  force = false,
  disabled = false,
} = {}) {
  const cleanCurrent = parseCleanSemver(currentVersion) || String(currentVersion || '').replace(/^v/i, '').trim();
  if (disabled || typeof fetchFn !== 'function') {
    return {
      ok: true,
      currentVersion: cleanCurrent,
      latestVersion: cleanCurrent,
      hasUpdate: false,
      releaseUrl: GITHUB_RELEASES_PAGE,
      checkedAt: now,
      source: 'disabled',
      disabled: true,
    };
  }

  const cached = cacheByFetchFn.get(fetchFn);
  if (!force && cached && now < cached.expiresAt) {
    const latestVersion = cached.latestVersion || cleanCurrent;
    const hasUpdate = Boolean(cached.latestVersion && compareSemverStr(cached.latestVersion, cleanCurrent) > 0);
    return {
      ok: cached.ok,
      currentVersion: cleanCurrent,
      latestVersion,
      hasUpdate,
      releaseUrl: cached.releaseUrl || GITHUB_RELEASES_PAGE,
      publishedAt: cached.publishedAt || null,
      checkedAt: cached.checkedAt,
      source: cached.source,
      cached: true,
    };
  }

  let latestVersion = '';
  let releaseUrl = GITHUB_RELEASES_PAGE;
  let publishedAt = null;
  let source = 'none';

  try {
    const npmData = await fetchJsonWithTimeout(fetchFn, NPM_LATEST_URL, {
      'User-Agent': `agy-family/${cleanCurrent}`,
    });
    const npmVer = parseCleanSemver(npmData?.version);
    if (npmVer) {
      latestVersion = npmVer;
      releaseUrl = `${GITHUB_RELEASES_PAGE}/tag/v${npmVer}`;
      source = 'npm';
    }
  } catch {
    // Fall through to GitHub Releases fallback.
  }

  if (!latestVersion) {
    try {
      const ghData = await fetchJsonWithTimeout(fetchFn, GITHUB_LATEST_URL, {
        Accept: 'application/vnd.github+json',
        'User-Agent': `agy-family/${cleanCurrent}`,
      });
      const ghVer = parseCleanSemver(ghData?.tag_name || ghData?.name);
      if (ghVer) {
        latestVersion = ghVer;
        const htmlUrl = String(ghData?.html_url || '').trim();
        releaseUrl = htmlUrl.startsWith('https://github.com/') ? htmlUrl : `${GITHUB_RELEASES_PAGE}/tag/v${ghVer}`;
        publishedAt = typeof ghData?.published_at === 'string' ? ghData.published_at : null;
        source = 'github';
      }
    } catch {
      // Ignore network errors cleanly.
    }
  }

  const ok = Boolean(latestVersion);
  const entry = {
    ok,
    latestVersion: latestVersion || '',
    releaseUrl,
    publishedAt,
    checkedAt: now,
    source,
    expiresAt: now + (ok ? RELEASE_CACHE_TTL_MS : RELEASE_ERROR_TTL_MS),
  };
  cacheByFetchFn.set(fetchFn, entry);

  const resolvedLatest = latestVersion || cleanCurrent;
  const hasUpdate = Boolean(latestVersion && compareSemverStr(latestVersion, cleanCurrent) > 0);
  return {
    ok,
    currentVersion: cleanCurrent,
    latestVersion: resolvedLatest,
    hasUpdate,
    releaseUrl,
    publishedAt,
    checkedAt: now,
    source,
    cached: false,
  };
}
