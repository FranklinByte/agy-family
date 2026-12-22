// Relays this family's own client build (npm tarball + manifest) from the board origin.
//
// Members already reach the board for syncing, so installing and upgrading from the same host
// (`npm i -g --allow-remote=all <board>/dl/agy-family.tgz`) works wherever the board works — no npm registry or direct
// GitHub access needed. The files themselves are plain GitHub Release assets of `clientReleaseRepo`;
// only a fixed set of names is relayed, so this is never an open proxy.

const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
// `agy-family-1.2.3.tgz` (family versions start at 1.0.0), or the first builds' `agy-family-0.7.4-local.N.tgz`.
const VERSIONED_TARBALL_RE = /^agy-family-(?:([1-9]\d{0,3}\.\d{1,4}\.\d{1,4})|(\d{1,4}\.\d{1,4}\.\d{1,4})-local\.(\d{1,6}))\.tgz$/;
const LATEST_TTL_MS = 5 * 60_000;
const VERSIONED_TTL_MS = 60 * 60_000;
const ERROR_TTL_MS = 60_000;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
// The build hint is refreshed behind member requests, never in front of them.
const HINT_FETCH_TIMEOUT_MS = 4_000;
const REFRESH_ABANDON_MS = 10_000;
const LABEL_PARTS_RE = /^\d+\.\d+\.\d+$/;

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
      url: `${base}/download/v${m[1] ? m[1] : `${m[2]}-local.${Number(m[3])}`}/${file}`,
      contentType: 'application/gzip',
      ttlMs: VERSIONED_TTL_MS,
    };
  }
  return null;
}

async function fetchAsset(fetchFn, url, timeoutMs = FETCH_TIMEOUT_MS) {
  const init = { method: 'GET', redirect: 'follow', headers: { 'User-Agent': 'agy-family-board' } };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs);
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

/** Fetch one relayed asset through the per-isolate cache (latest: 5 min, versioned: 1 h, errors: 1 min). */
async function loadAsset({ fetchFn, asset, now, timeoutMs = FETCH_TIMEOUT_MS, keepStaleOnError = false }) {
  let cache = cacheByFetchFn.get(fetchFn);
  if (!cache) {
    cache = new Map();
    cacheByFetchFn.set(fetchFn, cache);
  }
  let entry = cache.get(asset.url);
  if (!entry || now >= entry.expiresAt) {
    let fetched;
    try {
      fetched = await fetchAsset(fetchFn, asset.url, timeoutMs);
    } catch {
      fetched = { status: 502, body: null };
    }
    if (fetched.status !== 200 && keepStaleOnError && entry?.status === 200) {
      // A failed background refresh must not erase a label that was good a few minutes ago; try again soon.
      entry = { ...entry, expiresAt: now + ERROR_TTL_MS };
    } else {
      entry = { ...fetched, expiresAt: now + (fetched.status === 200 ? asset.ttlMs : ERROR_TTL_MS) };
    }
    cache.set(asset.url, entry);
  }
  return entry;
}

// The code fingerprint a release's manifest carries (family branch, from 1.0.13), or ''.
function manifestCodeFp(entry) {
  if (!entry || entry.status !== 200 || !entry.body) return '';
  try {
    const fp = String(JSON.parse(new TextDecoder().decode(entry.body))?.codeFp || '');
    return /^[a-f0-9]{16}$/.test(fp) ? fp : '';
  } catch {
    return '';
  }
}

function manifestLabel(entry) {
  if (!entry || entry.status !== 200 || !entry.body) return '';
  try {
    const manifest = JSON.parse(new TextDecoder().decode(entry.body));
    const version = String(manifest?.version || '');
    const build = manifest?.build === undefined || manifest?.build === null ? 0 : Number(manifest.build);
    if (!LABEL_PARTS_RE.test(version) || !Number.isInteger(build) || build < 0 || build > 999_999) return '';
    if (build > 0) return `${version}-local.${build}`;
    return Number(version.split('.')[0]) >= 1 ? version : '';
  } catch {
    return '';
  }
}

const refreshInFlight = new WeakMap();

/**
 * Labels of the newest published client builds, e.g. `{ stable: '0.7.4-local.5', canary: '0.7.4-local.6' }`.
 * Sent to clients with their regular requests so an upgrade starts minutes after a release instead of waiting
 * for the client's own periodic check.
 *
 * Member requests must never wait for GitHub (the status probe has a budget of under two seconds), so this
 * answers at once from whatever the isolate has cached — possibly a few minutes old, or empty right after a
 * cold start — and refreshes expired entries in the background. `defer` keeps that refresh alive after the
 * response (Workers: `ctx.waitUntil`). The returned `refreshing` promise is for callers that do want to wait.
 */
export function latestClientBuilds({ repo = '', fetchFn = globalThis.fetch, now = Date.now(), defer = null } = {}) {
  const stableAsset = resolveClientAsset(repo, 'manifest.json');
  const canaryAsset = resolveClientAsset(repo, 'manifest-canary.json');
  if (!stableAsset || !canaryAsset) return null;
  const cache = cacheByFetchFn.get(fetchFn);
  const cached = (asset) => cache?.get(asset.url) || null;
  const stale = [stableAsset, canaryAsset].filter((asset) => {
    const entry = cached(asset);
    return !entry || now >= entry.expiresAt;
  });
  let refreshing = null;
  if (stale.length) {
    // One refresh at a time. A refresh that has not finished after a while was probably cut off together with
    // the request that started it, so it is not allowed to block later ones.
    const running = refreshInFlight.get(fetchFn);
    refreshing = running && now - running.startedAt < REFRESH_ABANDON_MS && now >= running.startedAt ? running.promise : null;
    if (!refreshing) {
      const marker = { startedAt: now, promise: null };
      refreshing = Promise.all(
        stale.map((asset) => loadAsset({ fetchFn, asset, now, timeoutMs: HINT_FETCH_TIMEOUT_MS, keepStaleOnError: true }).catch(() => null)),
      ).finally(() => {
        if (refreshInFlight.get(fetchFn) === marker) refreshInFlight.delete(fetchFn);
      });
      marker.promise = refreshing;
      refreshInFlight.set(fetchFn, marker);
      if (typeof defer === 'function') {
        try {
          defer(refreshing);
        } catch {
          // Without a way to defer, the refresh simply runs as far as the runtime lets it.
        }
      }
    }
  }
  return {
    stable: manifestLabel(cached(stableAsset)),
    canary: manifestLabel(cached(canaryAsset)),
    fps: { stable: manifestCodeFp(cached(stableAsset)), canary: manifestCodeFp(cached(canaryAsset)) },
    refreshing,
  };
}

// Every release's code fingerprint the board has seen, kept after the release stops being the newest, so a device
// still on an older build is checked against its own release.
export const CREATE_CLIENT_BUILD_FPS_SQL = `CREATE TABLE IF NOT EXISTS client_build_fps (
    label TEXT PRIMARY KEY,
    code_fp TEXT NOT NULL,
    seen_at INTEGER NOT NULL
  )`;
const UPSERT_CLIENT_BUILD_FP_SQL = `INSERT INTO client_build_fps (label, code_fp, seen_at) VALUES (?, ?, ?)
  ON CONFLICT (label) DO UPDATE SET code_fp = excluded.code_fp, seen_at = excluded.seen_at`;

export async function rememberClientBuildFps(db, builds, now = Date.now()) {
  for (const channel of ['stable', 'canary']) {
    const label = builds?.[channel] || '';
    const fp = builds?.fps?.[channel] || '';
    if (!label || !fp) continue;
    try {
      await db.run(UPSERT_CLIENT_BUILD_FP_SQL, [label, fp, now]);
    } catch {
      // Table missing on a board that has not migrated yet.
    }
  }
}

export async function knownClientCodeFp(db, label) {
  if (!label) return '';
  try {
    const row = await db.get('SELECT code_fp FROM client_build_fps WHERE label = ?', [String(label)]);
    return row?.code_fp || '';
  } catch {
    return '';
  }
}

// Three releases were packed with Windows line endings, and npm turns the one after a bin file's `#!` line into LF when
// it installs a package (`npm i -g …/agy-family.tgz`; the client's own updates write the files as packed). Release
// fingerprint → the fingerprint npm's untouched copy has. Releases after 1.0.19 are packed with LF and need no entry.
const NPM_INSTALLED_FPS = new Map([
  ['07bbf983fd682bee', 'f6b7e42368ae63c3'], // 1.0.17
  ['e6bdfc4cb6672ea4', '7829a36d79ac310d'], // 1.0.18
  ['2c96ee1e53257808', '7a718f20e102661c'], // 1.0.19
]);

/** Is `code` the fingerprint of the release's untouched code, however it was installed? */
export function isReleaseCode(releaseFp, code) {
  return Boolean(releaseFp && code) && (code === releaseFp || code === NPM_INSTALLED_FPS.get(releaseFp));
}

// The labels are also kept in the board's database. Each Worker instance has its own memory, and a fresh one
// starts empty; with the database every instance answers with the newest label any instance has seen.
export const CREATE_CLIENT_BUILDS_SQL = `CREATE TABLE IF NOT EXISTS client_builds (
    channel TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  )`;
const UPSERT_CLIENT_BUILD_SQL = `INSERT INTO client_builds (channel, label, fetched_at) VALUES (?, ?, ?)
  ON CONFLICT (channel) DO UPDATE SET label = excluded.label, fetched_at = excluded.fetched_at`;

function labelRank(label) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-local\.(\d+))?$/.exec(String(label || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)] : null;
}

/** The newer of two build labels ('' when neither is one). */
export function newerBuildLabel(a, b) {
  const ra = labelRank(a);
  const rb = labelRank(b);
  if (!ra) return rb ? b : '';
  if (!rb) return a;
  for (let i = 0; i < 4; i++) if (ra[i] !== rb[i]) return ra[i] > rb[i] ? a : b;
  return a;
}

/**
 * Newest client builds as every Worker instance should see them: this instance's memory and the board's
 * database, whichever is newer. A refresh started here is written to the database once it completes (kept alive
 * past the response with `defer`). Never throws; returns null when no release repo is configured.
 */
export async function sharedClientBuilds({ db, repo = '', fetchFn = globalThis.fetch, now = Date.now(), defer = null, wait = false } = {}) {
  let local = latestClientBuilds({ repo, fetchFn, now });
  if (!local) return null;
  let saved = {};
  try {
    const rows = await db.all('SELECT channel, label, fetched_at FROM client_builds');
    saved = Object.fromEntries((rows || []).map((r) => [r.channel, r]));
  } catch {
    saved = {};
  }
  if (local.refreshing) {
    const persist = local.refreshing
      .then(async () => {
        const fresh = latestClientBuilds({ repo, fetchFn, now });
        for (const channel of ['stable', 'canary']) {
          const label = fresh?.[channel] || '';
          if (label && label !== saved[channel]?.label) await db.run(UPSERT_CLIENT_BUILD_SQL, [channel, label, Date.now()]);
        }
        await rememberClientBuildFps(db, fresh, Date.now());
        return fresh;
      })
      .catch(() => null);
    if (wait) {
      local = (await persist) || local;
    } else if (typeof defer === 'function') {
      try {
        defer(persist);
      } catch {
        // Without a way to defer, the write simply runs as far as the runtime lets it.
      }
    }
  }
  const stable = newerBuildLabel(local.stable, saved.stable?.label);
  // When this board first saw the current stable build; left out until that has been written down.
  const stableSince = stable && saved.stable?.label === stable ? Number(saved.stable.fetched_at) || 0 : 0;
  return {
    stable,
    canary: newerBuildLabel(local.canary, saved.canary?.label),
    ...(stableSince ? { stableSince } : {}),
  };
}

/** Same labels, for callers that can afford to wait for the refresh (admin views). */
export async function latestClientBuildsFresh(opts = {}) {
  const first = latestClientBuilds(opts);
  if (!first || !first.refreshing) return first;
  await first.refreshing.catch(() => null);
  return latestClientBuilds(opts);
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

  const entry = await loadAsset({ fetchFn, asset, now });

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
