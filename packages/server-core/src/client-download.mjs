// Relays this family's own client build (npm tarball + manifest) from the board origin.
//
// Members already reach the board for syncing, so installing and upgrading from the same host
// (`npm i -g <board>/dl/agy-family.tgz`) works wherever the board works — no npm registry or direct
// GitHub access needed. The files themselves are plain GitHub Release assets of `clientReleaseRepo`;
// only a fixed set of names is relayed, so this is never an open proxy.

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const VERSIONED_TARBALL_RE = /^agy-family-(\d+\.\d+\.\d+)-local\.(\d{1,6})\.tgz$/;
const LATEST_TTL_MS = 5 * 60_000;
const VERSIONED_TTL_MS = 60 * 60_000;
const ERROR_TTL_MS = 60_000;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

const cacheByFetchFn = new WeakMap();

export function normalizeClientReleaseRepo(raw) {
  const repo = String(raw || '').trim();
  return REPO_RE.test(repo) ? repo : '';
}

/** Map a `/dl/<file>` name to its GitHub Release asset, or null when the name is not relayable. */
export function resolveClientAsset(repo, file) {
  const cleanRepo = normalizeClientReleaseRepo(repo);
  if (!cleanRepo) return null;
  const base = `https://github.com/${cleanRepo}/releases`;
  if (file === 'manifest.json') {
    return { url: `${base}/latest/download/manifest.json`, contentType: 'application/json; charset=utf-8', ttlMs: LATEST_TTL_MS };
  }
  if (file === 'manifest-canary.json') {
    // Builds are published here first (a fixed `canary` release) and only later promoted to `latest`.
    return { url: `${base}/download/canary/manifest.json`, contentType: 'application/json; charset=utf-8', ttlMs: LATEST_TTL_MS };
  }
  if (file === 'agy-family.tgz') {
    return { url: `${base}/latest/download/agy-family.tgz`, contentType: 'application/gzip', ttlMs: LATEST_TTL_MS };
  }
  const m = VERSIONED_TARBALL_RE.exec(String(file || ''));
  if (m) {
    return {
      url: `${base}/download/v${m[1]}-local.${Number(m[2])}/${file}`,
      contentType: 'application/gzip',
      ttlMs: VERSIONED_TTL_MS,
    };
  }
  return null;
}

async function fetchAsset(fetchFn, url) {
  const init = { method: 'GET', redirect: 'follow', headers: { 'User-Agent': 'agy-family-board' } };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  }
  const res = await fetchFn(url, init);
  if (!res || !res.ok) return { status: res?.status === 404 ? 404 : 502, body: null };
  const body = await res.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_ASSET_BYTES) return { status: 502, body: null };
  return { status: 200, body };
}

function plainRes(status, message) {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

/**
 * Handle `GET /dl/<file>`. Returns null for paths outside `/dl/` so the caller keeps routing.
 * Successful assets are cached per isolate (latest: 5 min, versioned: 1 h) to stay well inside free-tier limits.
 */
export async function handleClientDownloadRoute({ request, path, now = Date.now(), repo = '', fetchFn = globalThis.fetch } = {}) {
  if (!path.startsWith('/dl/')) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') return plainRes(405, 'Method not allowed.');

  const file = path.slice('/dl/'.length);
  const asset = resolveClientAsset(repo, file);
  if (!asset) {
    return plainRes(404, normalizeClientReleaseRepo(repo) ? 'Not found.' : 'Client downloads are not configured on this board.');
  }

  let cache = cacheByFetchFn.get(fetchFn);
  if (!cache) {
    cache = new Map();
    cacheByFetchFn.set(fetchFn, cache);
  }
  let entry = cache.get(asset.url);
  if (!entry || now >= entry.expiresAt) {
    let fetched;
    try {
      fetched = await fetchAsset(fetchFn, asset.url);
    } catch {
      fetched = { status: 502, body: null };
    }
    entry = { ...fetched, expiresAt: now + (fetched.status === 200 ? asset.ttlMs : ERROR_TTL_MS) };
    cache.set(asset.url, entry);
  }

  if (entry.status !== 200) {
    return plainRes(entry.status, entry.status === 404 ? 'No client build has been published yet.' : 'Client download is temporarily unavailable.');
  }
  return new Response(request.method === 'HEAD' ? null : entry.body, {
    status: 200,
    headers: {
      'Content-Type': asset.contentType,
      'Content-Length': String(entry.body.byteLength),
      'Cache-Control': `public, max-age=${Math.floor(asset.ttlMs / 1000)}`,
      'X-Content-Type-Options': 'nosniff',
      ...(asset.contentType === 'application/gzip' ? { 'Content-Disposition': `attachment; filename="${file}"` } : {}),
    },
  });
}
