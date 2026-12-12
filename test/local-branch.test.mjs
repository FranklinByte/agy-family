// Family-branch additions: board-relayed client downloads (/dl/*) and verified self-update.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { LOCAL_BUILD, localVersionLabel, parseLocalVersionLabel } from '../packages/core/src/local-build.mjs';
import { safeVersion } from '../packages/core/src/version-recovery.mjs';
import {
  handleClientDownloadRoute,
  normalizeClientReleaseRepo,
  resolveClientAsset,
} from '../packages/server-core/src/client-download.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import {
  AUTO_UPDATE_CHECK_INTERVAL_MS,
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  isAutoUpdateEnabled,
  isNewerClientBuild,
  maybeAutoUpdate,
  normalizeUpdateBaseUrl,
  parseClientManifest,
  readUpdateState,
  runSelfUpdate,
  setAutoUpdateEnabled,
} from '../packages/cli/src/self-update.mjs';

const REPO = 'family-owner/agy-family';
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function makeRelease(version = '0.7.4', build = 2, bytes = Buffer.from(`tarball-${version}-${build}`)) {
  const file = `agy-family-${version}-local.${build}.tgz`;
  return { bytes, manifest: { name: 'agy-family', version, build, file, size: bytes.length, sha256: sha256(bytes) } };
}

/** Fake board: serves /dl/manifest.json and the manifest's tarball, counting requests. */
function makeBoardFetch(release, { tarballBytes = release.bytes } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect });
    const { pathname } = new URL(url);
    if (pathname === '/dl/manifest.json') return new Response(JSON.stringify(release.manifest), { status: 200 });
    if (pathname === `/dl/${release.manifest.file}`) return new Response(tarballBytes, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  return { fetchFn, calls };
}

test('version labels: family builds carry a -local.N tag that stays safe to interpolate', () => {
  assert.equal(localVersionLabel('0.7.4', 3), '0.7.4-local.3');
  assert.equal(localVersionLabel('v0.7.4'), `0.7.4-local.${LOCAL_BUILD}`);
  assert.deepEqual(parseLocalVersionLabel('0.7.4-local.12'), { version: '0.7.4', build: 12 });
  assert.equal(parseLocalVersionLabel('0.7.4'), null);

  assert.equal(safeVersion('0.7.4'), '0.7.4');
  assert.equal(safeVersion('v0.7.4-local.2'), '0.7.4-local.2');
  assert.equal(safeVersion('0.7.4-local.2; rm -rf /'), '');
  assert.equal(safeVersion('0.7.4-beta.1'), '');
});

test('/dl relays only the fixed client assets of the configured release repo', async () => {
  assert.equal(normalizeClientReleaseRepo(` ${REPO} `), REPO);
  assert.equal(normalizeClientReleaseRepo('https://evil.example/x'), '');
  assert.equal(normalizeClientReleaseRepo('owner/repo/extra'), '');

  const base = `https://github.com/${REPO}/releases`;
  assert.equal(resolveClientAsset(REPO, 'manifest.json').url, `${base}/latest/download/manifest.json`);
  assert.equal(resolveClientAsset(REPO, 'agy-family.tgz').url, `${base}/latest/download/agy-family.tgz`);
  assert.equal(
    resolveClientAsset(REPO, 'agy-family-0.7.4-local.2.tgz').url,
    `${base}/download/v0.7.4-local.2/agy-family-0.7.4-local.2.tgz`,
  );
  for (const bad of ['', 'other.tgz', '../manifest.json', 'agy-family-0.7.4.tgz', 'agy-family-0.7.4-local.2.tgz/extra', 'agy-family-x-local.2.tgz']) {
    assert.equal(resolveClientAsset(REPO, bad), null, bad);
  }
  assert.equal(resolveClientAsset('', 'manifest.json'), null);

  const upstreamCalls = [];
  const fetchFn = async (url) => {
    upstreamCalls.push(String(url));
    if (String(url).endsWith('/latest/download/manifest.json')) return new Response('{"name":"agy-family"}', { status: 200 });
    return new Response('missing', { status: 404 });
  };
  const get = (path, method = 'GET') =>
    handleClientDownloadRoute({ request: new Request(`https://board.example${path}`, { method }), path, now: 1_000, repo: REPO, fetchFn });

  assert.equal(await get('/api/board'), null);

  const ok = await get('/dl/manifest.json');
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('Content-Type'), 'application/json; charset=utf-8');
  assert.equal(await ok.text(), '{"name":"agy-family"}');
  await get('/dl/manifest.json');
  assert.equal(upstreamCalls.length, 1, 'second request is served from the isolate cache');

  assert.equal((await get('/dl/agy-family.tgz')).status, 404, 'no release published yet');
  assert.equal((await get('/dl/evil.sh')).status, 404);
  assert.equal(upstreamCalls.filter((u) => u.includes('evil')).length, 0, 'unknown names never reach upstream');
  assert.equal((await get('/dl/manifest.json', 'POST')).status, 405);

  const unconfigured = await handleClientDownloadRoute({
    request: new Request('https://board.example/dl/manifest.json'),
    path: '/dl/manifest.json',
    repo: '',
    fetchFn,
  });
  assert.equal(unconfigured.status, 404);
});

test('createApp serves /dl/* without touching the database', async () => {
  const release = makeRelease();
  const fetchFn = async (url) =>
    String(url).endsWith('/latest/download/agy-family.tgz') ? new Response(release.bytes, { status: 200 }) : new Response('', { status: 404 });
  const db = new Proxy({}, { get: () => () => { throw new Error('database must not be used for /dl'); } });
  const app = createApp({ db, autoMigrate: false, envDefaults: { clientReleaseRepo: REPO }, fetchFn });

  const res = await app(new Request('https://board.example/dl/agy-family.tgz'));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Content-Type'), 'application/gzip');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), release.bytes);
});

test('client manifest validation and build comparison', () => {
  const { manifest } = makeRelease('0.7.4', 2);
  assert.deepEqual(parseClientManifest(manifest), manifest);
  assert.equal(parseClientManifest({ ...manifest, name: 'other' }), null);
  assert.equal(parseClientManifest({ ...manifest, version: '0.7.4-local.2' }), null);
  assert.equal(parseClientManifest({ ...manifest, build: 0 }), null);
  assert.equal(parseClientManifest({ ...manifest, file: 'agy-family.tgz' }), null);
  assert.equal(parseClientManifest({ ...manifest, file: '../../evil.tgz' }), null);
  assert.equal(parseClientManifest({ ...manifest, sha256: 'xyz' }), null);
  assert.equal(parseClientManifest({ ...manifest, size: 64 * 1024 * 1024 }), null);
  assert.equal(parseClientManifest(null), null);

  assert.equal(isNewerClientBuild(manifest, { version: '0.7.4', build: 1 }), true);
  assert.equal(isNewerClientBuild(manifest, { version: '0.7.4', build: 2 }), false);
  assert.equal(isNewerClientBuild(manifest, { version: '0.7.4', build: 3 }), false, 'never downgrade the build');
  assert.equal(isNewerClientBuild(manifest, { version: '0.8.0', build: 1 }), false, 'never downgrade the base version');
  assert.equal(isNewerClientBuild(makeRelease('0.8.0', 1).manifest, { version: '0.7.4', build: 9 }), true);

  assert.equal(normalizeUpdateBaseUrl('https://board.example/'), 'https://board.example');
  assert.equal(normalizeUpdateBaseUrl('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(normalizeUpdateBaseUrl('http://board.example'), '', 'plain http is refused off-loopback');
  assert.equal(normalizeUpdateBaseUrl('https://user:pw@board.example'), '');
  assert.equal(normalizeUpdateBaseUrl('not a url'), '');
});

test('runSelfUpdate installs only a tarball that matches the manifest fingerprint', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-selfupd-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseUrl = 'https://board.example';
  const release = makeRelease('0.7.4', 2);

  // Already current: nothing is downloaded or installed.
  const current = makeBoardFetch(release);
  let installs = 0;
  const upToDate = await runSelfUpdate({ home, baseUrl, currentVersion: '0.7.4', currentBuild: 2, fetchFn: current.fetchFn, installFn: () => { installs += 1; return true; } });
  assert.equal(upToDate.status, 'up-to-date');
  assert.equal(current.calls.length, 1);
  assert.equal(installs, 0);

  // Newer build: verified bytes reach the installer, and the temp file is cleaned up afterwards.
  const newer = makeBoardFetch(release);
  let installedBytes = null;
  let installedPath = '';
  const updated = await runSelfUpdate({
    home,
    baseUrl,
    currentVersion: '0.7.4',
    currentBuild: 1,
    fetchFn: newer.fetchFn,
    installFn: (tarballPath) => {
      installedPath = tarballPath;
      installedBytes = readFileSync(tarballPath);
      return true;
    },
  });
  assert.equal(updated.status, 'updated');
  assert.deepEqual(installedBytes, release.bytes);
  assert.equal(existsSync(installedPath), false);
  assert.ok(newer.calls.every((c) => c.url.startsWith(`${baseUrl}/dl/`) && c.redirect === 'error'), 'only the board origin, no redirects');
  assert.equal(readUpdateState(home).installedBuild, 2);

  // Tampered tarball (same size, different bytes): refused before npm ever sees it.
  const tampered = makeBoardFetch(release, { tarballBytes: Buffer.from(release.bytes.toString().replace('tarball', 'TARBALL')) });
  installs = 0;
  const refused = await runSelfUpdate({ home, baseUrl, currentVersion: '0.7.4', currentBuild: 1, fetchFn: tampered.fetchFn, installFn: () => { installs += 1; return true; } });
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /fingerprint/);
  assert.equal(installs, 0);

  // Truncated download.
  const truncated = makeBoardFetch(release, { tarballBytes: release.bytes.subarray(0, 5) });
  assert.match((await runSelfUpdate({ home, baseUrl, currentVersion: '0.7.4', currentBuild: 1, fetchFn: truncated.fetchFn, installFn: () => true })).error, /size/);

  // npm refuses (e.g. needs administrator rights): reported as failed.
  const npmFails = await runSelfUpdate({ home, baseUrl, currentVersion: '0.7.4', currentBuild: 1, fetchFn: makeBoardFetch(release).fetchFn, installFn: () => false });
  assert.equal(npmFails.status, 'failed');

  // Board without a published build, or an http board: nothing to do.
  assert.equal((await runSelfUpdate({ home, baseUrl, currentVersion: '0.7.4', fetchFn: async () => new Response('', { status: 404 }) })).status, 'unavailable');
  assert.equal((await runSelfUpdate({ home, baseUrl: 'http://board.example', currentVersion: '0.7.4', fetchFn: newer.fetchFn })).status, 'unavailable');
});

test('maybeAutoUpdate is throttled, backs off after failures, and honours the opt-out', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-autoupd-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const baseUrl = 'https://board.example';
  const release = makeRelease('0.7.4', 2);
  const t0 = Date.UTC(2026, 11, 13, 8, 0, 0);
  const common = { home, baseUrl, currentVersion: '0.7.4', currentBuild: 1, env: {} };

  // Failure: records the error and waits a day.
  const failing = makeBoardFetch(release);
  const failed = await maybeAutoUpdate({ ...common, now: t0, fetchFn: failing.fetchFn, installFn: () => false });
  assert.equal(failed.status, 'failed');
  let state = readUpdateState(home);
  assert.equal(state.nextCheckAt, t0 + AUTO_UPDATE_FAILURE_BACKOFF_MS);
  assert.equal(state.pendingBuild, '0.7.4-local.2');
  assert.ok(state.lastError);

  const board = makeBoardFetch(release);
  assert.equal((await maybeAutoUpdate({ ...common, now: t0 + 60_000, fetchFn: board.fetchFn, installFn: () => true })).status, 'throttled');
  assert.equal(board.calls.length, 0);

  // After the back-off: installs, refreshes hooks once, then throttles regular checks.
  let refreshed = 0;
  const t1 = t0 + AUTO_UPDATE_FAILURE_BACKOFF_MS + 1;
  const ok = await maybeAutoUpdate({ ...common, now: t1, fetchFn: board.fetchFn, installFn: () => true, onUpdated: () => { refreshed += 1; } });
  assert.equal(ok.status, 'updated');
  assert.equal(refreshed, 1);
  state = readUpdateState(home);
  assert.equal(state.nextCheckAt, t1 + AUTO_UPDATE_CHECK_INTERVAL_MS);
  assert.equal(state.inProgressUntil, 0);
  assert.equal(state.pendingBuild, '');
  assert.equal((await maybeAutoUpdate({ ...common, now: t1 + 1000, fetchFn: board.fetchFn, installFn: () => true })).status, 'throttled');

  // Opt-out by command or environment.
  const t2 = t1 + AUTO_UPDATE_CHECK_INTERVAL_MS + 1;
  setAutoUpdateEnabled(false, { home });
  assert.equal(isAutoUpdateEnabled({ home, env: {} }), false);
  assert.equal((await maybeAutoUpdate({ ...common, now: t2, fetchFn: board.fetchFn, installFn: () => true })).status, 'disabled');
  setAutoUpdateEnabled(true, { home });
  assert.equal(isAutoUpdateEnabled({ home, env: { AGY_FAMILY_NO_AUTO_UPDATE: '1' } }), false);
  assert.equal(isAutoUpdateEnabled({ home, env: {} }), true);
});
