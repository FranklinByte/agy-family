// Family-branch additions: board-relayed client downloads (/dl/*), self-managed installs with verified
// self-update and rollback, device self-check reporting, and the unverified-peer auto-lock safeguard.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { FAMILY_VERSION, localVersionLabel, parseLocalVersionLabel } from '../packages/core/src/local-build.mjs';
import { safeVersion } from '../packages/core/src/version-recovery.mjs';
import { collectClientDiag, makeClientDiagBuilder } from '../packages/cli/src/diagnostics.mjs';
import {
  ackNoticesLocally,
  dueNoticeReminder,
  flushNoticeAcks,
  formatNoticeReminder,
  hintedNewerBuild,
  markNoticesShown,
  NOTICE_REMIND_INTERVAL_MS,
  pendingNotices,
  readFamilyFeed,
  saveFamilyFeed,
} from '../packages/cli/src/family-feed.mjs';
import { clientConfigDir, handlePreInvocation, handleStop, installAntigravityIntegration, parseFamilySlashCommand } from '../packages/cli/src/hook.mjs';
import { drainPendingSync, wakePendingSync } from '../packages/cli/src/pending-sync.mjs';
import { rememberServerSyncInterval } from '../packages/core/src/index.mjs';
import {
  compareLocalLabels,
  ensureManagedInstall,
  installBuildFromTarball,
  isManagedPath,
  managedAppDir,
  managedBuildCliPath,
  managedLauncherPath,
  readManagedState,
  readNpmTarball,
} from '../packages/cli/src/managed-install.mjs';
import {
  AUTO_UPDATE_CHECK_INTERVAL_MS,
  AUTO_UPDATE_FAILURE_BACKOFF_MS,
  AUTO_UPDATE_HINT_RECHECK_MS,
  fetchClientManifest,
  isAutoUpdateEnabled,
  isNewerClientBuild,
  maybeAutoUpdate,
  normalizeUpdateBaseUrl,
  parseClientManifest,
  readUpdateChannel,
  readUpdateState,
  runSelfUpdate,
  setAutoUpdateEnabled,
  setUpdateChannel,
} from '../packages/cli/src/self-update.mjs';
import {
  handleClientDownloadRoute,
  normalizeClientReleaseRepo,
  resolveClientAsset,
} from '../packages/server-core/src/client-download.mjs';
import { sanitizeDeviceDiag } from '../packages/server-core/src/device-diag.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { evaluateMemberLockState, isHeldForUnverifiedPeer, UNVERIFIED_PEER_LOCK_FACTOR } from '../packages/server-core/src/stats/caps-lock.mjs';
import { assessQuotaWindows } from '../packages/server-core/src/usage-coverage.mjs';

const REPO = 'family-owner/agy-family';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const tmpHome = (t, prefix) => {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

// --- helpers: a tiny ustar writer so tests never depend on a real `npm pack` ---

function tarEntry(name, data, type = '0') {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 'latin1');
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  header.write(type, 156, 'latin1');
  header.write('ustar\0', 257, 'latin1');
  return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}

function makeTgz(files, { raw = false } = {}) {
  const parts = Object.entries(files).map(([name, data]) => tarEntry(raw ? name : `package/${name}`, data));
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}

/** A minimal but valid client build whose CLI prints `marker` (or the label for the self-test probe). */
function makeBuildTgz(label, marker = label) {
  return makeTgz({
    'package.json': JSON.stringify({ name: 'agy-family', version: label, files: ['packages/'] }),
    'packages/cli/bin/agy-family.mjs': `console.log(${JSON.stringify(marker)});\n`,
    'packages/cli/bin/launch.mjs': readFileSync(join(REPO_ROOT, 'packages', 'cli', 'bin', 'launch.mjs')),
  });
}

function makeRelease(version = '0.7.4', build = 2, bytes = makeBuildTgz(`${version}-local.${build}`)) {
  const file = `agy-family-${version}-local.${build}.tgz`;
  return { bytes, manifest: { name: 'agy-family', version, build, file, size: bytes.length, sha256: sha256(bytes) } };
}

/** A release in the plain numbering (1.0.0 and up): no build counter anywhere. */
function makePlainRelease(version, bytes = makeBuildTgz(version)) {
  const file = `agy-family-${version}.tgz`;
  return { bytes, manifest: { name: 'agy-family', version, file, size: bytes.length, sha256: sha256(bytes) } };
}

/** Fake board: serves /dl manifests and the stable manifest's tarball, counting requests. */
function makeBoardFetch(release, { tarballBytes = release.bytes, canary = null } = {}) {
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect });
    const { pathname } = new URL(url);
    if (pathname === '/dl/manifest.json') return new Response(JSON.stringify(release.manifest), { status: 200 });
    if (pathname === '/dl/manifest-canary.json' && canary) return new Response(JSON.stringify(canary.manifest), { status: 200 });
    if (pathname === `/dl/${release.manifest.file}`) return new Response(tarballBytes, { status: 200 });
    if (canary && pathname === `/dl/${canary.manifest.file}`) return new Response(canary.bytes, { status: 200 });
    return new Response('nope', { status: 404 });
  };
  return { fetchFn, calls };
}

const passSelfTest = () => ({ ok: true });

// ---------------------------------------------------------------------------------------------------------

test('version labels: plain numbers from 1.0.0 up; the first -local.N builds are still understood', () => {
  // This build's own name is a plain version number.
  assert.match(FAMILY_VERSION, /^[1-9]\d*\.\d+\.\d+$/);
  assert.equal(localVersionLabel(), FAMILY_VERSION);
  assert.equal(localVersionLabel('v1.2.3'), '1.2.3');
  assert.deepEqual(parseLocalVersionLabel('1.0.0'), { version: '1.0.0', build: 0 });
  assert.deepEqual(parseLocalVersionLabel('v12.3.45'), { version: '12.3.45', build: 0 });
  // Upstream is at 0.x: a bare 0.x number is not a family build.
  assert.equal(parseLocalVersionLabel('0.7.4'), null);
  assert.equal(parseLocalVersionLabel('0.9.9'), null);
  assert.equal(parseLocalVersionLabel('1.0'), null);
  assert.equal(parseLocalVersionLabel('1.0.0-beta.1'), null);
  // The first family builds.
  assert.equal(localVersionLabel('0.7.4', 3), '0.7.4-local.3');
  assert.deepEqual(parseLocalVersionLabel('0.7.4-local.12'), { version: '0.7.4', build: 12 });
  // Every 1.x version is newer than any of them, and versions order numerically, not as text.
  assert.ok(compareLocalLabels('1.0.0', '0.7.4-local.6') > 0);
  assert.ok(compareLocalLabels('1.0.10', '1.0.9') > 0);
  assert.ok(compareLocalLabels('1.1.0', '1.0.99') > 0);
  assert.equal(compareLocalLabels('1.0.0', '1.0.0'), 0);
  assert.ok(compareLocalLabels('1.0.0', '0.7.4') > 0, 'an upstream number sorts lowest');
  assert.equal(safeVersion('1.0.0'), '1.0.0');

  assert.equal(safeVersion('0.7.4'), '0.7.4');
  assert.equal(safeVersion('v0.7.4-local.2'), '0.7.4-local.2');
  assert.equal(safeVersion('0.7.4-local.2; rm -rf /'), '');
  assert.equal(safeVersion('0.7.4-beta.1'), '');

  assert.ok(compareLocalLabels('0.7.4-local.3', '0.7.4-local.2') > 0);
  assert.ok(compareLocalLabels('0.8.0-local.1', '0.7.4-local.9') > 0);
  assert.equal(compareLocalLabels('0.7.4-local.2', '0.7.4-local.2'), 0);
  assert.ok(compareLocalLabels('0.7.4-local.1', 'garbage') > 0);
});

test('/dl relays only the fixed client assets of the configured release repo', async () => {
  assert.equal(normalizeClientReleaseRepo(` ${REPO} `), REPO);
  assert.equal(normalizeClientReleaseRepo('https://evil.example/x'), '');
  assert.equal(normalizeClientReleaseRepo('owner/repo/extra'), '');

  const base = `https://github.com/${REPO}/releases`;
  assert.equal(resolveClientAsset(REPO, 'manifest.json').url, `${base}/latest/download/manifest.json`);
  assert.equal(resolveClientAsset(REPO, 'manifest-canary.json').url, `${base}/download/canary/manifest.json`);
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

test('client manifest validation, build comparison and channels', async (t) => {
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

  // Canary machines see a build before everyone else; stable machines never look at the canary manifest.
  const stable = makeRelease('0.7.4', 2);
  const canary = makeRelease('0.7.4', 3);
  const board = makeBoardFetch(stable, { canary });
  const baseUrl = 'https://board.example';
  assert.equal((await fetchClientManifest({ baseUrl, channel: 'stable', fetchFn: board.fetchFn })).build, 2);
  assert.equal(board.calls.some((c) => c.url.includes('canary')), false);
  assert.equal((await fetchClientManifest({ baseUrl, channel: 'canary', fetchFn: board.fetchFn })).build, 3);
  // Once promoted, stable is at least as new and wins ties.
  const promoted = makeBoardFetch(canary, { canary });
  assert.equal((await fetchClientManifest({ baseUrl, channel: 'canary', fetchFn: promoted.fetchFn })).build, 3);
  // A canary machine still works when no canary manifest exists.
  assert.equal((await fetchClientManifest({ baseUrl, channel: 'canary', fetchFn: makeBoardFetch(stable).fetchFn })).build, 2);

  const home = tmpHome(t, 'agy-channel-');
  assert.equal(readUpdateChannel(home), 'stable');
  setUpdateChannel('canary', { home });
  assert.equal(readUpdateChannel(home), 'canary');
  assert.throws(() => setUpdateChannel('nightly', { home }));
});

test('npm tarballs are unpacked defensively', () => {
  const good = readNpmTarball(makeBuildTgz('0.7.4-local.2'));
  assert.deepEqual(good.map((f) => f.path).sort(), ['package.json', 'packages/cli/bin/agy-family.mjs', 'packages/cli/bin/launch.mjs']);

  // Long paths arrive as a pax record in front of the entry.
  const longPath = `package/packages/${'deep/'.repeat(30)}file.mjs`;
  const paxRecord = (() => {
    const payload = ` path=${longPath}\n`;
    let len = payload.length + 1;
    while (String(len).length + payload.length !== len) len = String(len).length + payload.length;
    return `${len}${payload}`;
  })();
  const withPax = gzipSync(
    Buffer.concat([
      tarEntry('package/package.json', '{}'),
      tarEntry('package/packages/cli/bin/agy-family.mjs', 'x'),
      tarEntry('PaxHeader/file.mjs', paxRecord, 'x'),
      tarEntry('package/packages/truncated-name', 'long'),
      Buffer.alloc(1024),
    ]),
  );
  assert.ok(readNpmTarball(withPax).some((f) => f.path === longPath.slice('package/'.length)));

  assert.throws(() => readNpmTarball(makeTgz({ '../escape.mjs': 'x', 'package/package.json': '{}' }, { raw: true })), /Unexpected entry/);
  assert.throws(() => readNpmTarball(makeTgz({ 'package/../../escape.mjs': 'x' }, { raw: true })), /Unexpected entry/);
  assert.throws(() => readNpmTarball(makeTgz({ 'other/package.json': '{}' }, { raw: true })), /Unexpected entry/);
  assert.throws(() => readNpmTarball(makeTgz({ 'package.json': '{}' })), /not an agy-family client build/);
  assert.throws(() => readNpmTarball(Buffer.from('not gzip')));
});

test('self-managed install: builds are self-tested, switched atomically, and one previous build is kept', (t) => {
  const home = tmpHome(t, 'agy-managed-');
  const install = (label, selfTestFn = passSelfTest) =>
    installBuildFromTarball({ home, bytes: makeBuildTgz(label), label, selfTestFn });

  assert.deepEqual(readManagedState(home), { current: null, previous: null, switchedAt: 0 });
  assert.equal(install('0.7.4-local.1').ok, true);
  let state = readManagedState(home);
  assert.equal(state.current.label, '0.7.4-local.1');
  assert.equal(state.previous, null);
  assert.ok(existsSync(managedBuildCliPath(state.current, home)));
  assert.ok(existsSync(managedLauncherPath(home)), 'the stable launcher is installed alongside');
  assert.ok(isManagedPath(managedBuildCliPath(state.current, home), home));
  assert.equal(isManagedPath(join(home, 'elsewhere', 'agy-family.mjs'), home), false);

  assert.equal(install('0.7.4-local.2').ok, true);
  state = readManagedState(home);
  assert.equal(state.current.label, '0.7.4-local.2');
  assert.equal(state.previous.label, '0.7.4-local.1');

  // A build that fails its self-test never becomes current and leaves nothing behind.
  const bad = install('0.7.4-local.3', () => ({ ok: false, error: 'self-test failed' }));
  assert.equal(bad.ok, false);
  state = readManagedState(home);
  assert.equal(state.current.label, '0.7.4-local.2');
  assert.deepEqual(readdirSync(join(managedAppDir(home), 'builds')).sort(), [state.previous.dir, state.current.dir].sort());

  // The next good build keeps exactly one predecessor.
  assert.equal(install('0.7.4-local.4').ok, true);
  state = readManagedState(home);
  assert.equal(state.current.label, '0.7.4-local.4');
  assert.equal(state.previous.label, '0.7.4-local.2');
  assert.equal(readdirSync(join(managedAppDir(home), 'builds')).length, 2);

  assert.equal(installBuildFromTarball({ home, bytes: Buffer.from('junk'), label: '0.7.4-local.5', selfTestFn: passSelfTest }).ok, false);
  assert.equal(installBuildFromTarball({ home, bytes: makeBuildTgz('x'), label: 'not-a-label', selfTestFn: passSelfTest }).ok, false);

  // The real self-test runs the unpacked CLI and requires it to report exactly the expected label.
  const realHome = tmpHome(t, 'agy-managed-real-');
  assert.equal(installBuildFromTarball({ home: realHome, bytes: makeBuildTgz('0.7.4-local.7'), label: '0.7.4-local.7' }).ok, true);
  const wrong = installBuildFromTarball({ home: realHome, bytes: makeBuildTgz('0.7.4-local.8', 'something else'), label: '0.7.4-local.8' });
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /self-test failed/);
  assert.equal(readManagedState(realHome).current.label, '0.7.4-local.7');
});

test('the npm copy adopts itself into the managed install once, and only when it is newer', (t) => {
  const home = tmpHome(t, 'agy-adopt-');
  const pkgRoot = join(tmpHome(t, 'agy-pkg-'), 'node_modules', 'agy-family');
  mkdirSync(join(pkgRoot, 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'agy-family', version: '0.7.4-local.2', files: ['packages/', 'LICENSE'] }));
  writeFileSync(join(pkgRoot, 'packages', 'cli', 'bin', 'agy-family.mjs'), 'console.log("0.7.4-local.2");\n');
  copyFileSync(join(REPO_ROOT, 'packages', 'cli', 'bin', 'launch.mjs'), join(pkgRoot, 'packages', 'cli', 'bin', 'launch.mjs'));

  const first = ensureManagedInstall({ home, packageRoot: pkgRoot, label: '0.7.4-local.2' });
  assert.deepEqual({ changed: first.changed, ok: first.ok }, { changed: true, ok: true });
  assert.equal(readManagedState(home).current.label, '0.7.4-local.2');

  assert.equal(ensureManagedInstall({ home, packageRoot: pkgRoot, label: '0.7.4-local.2' }).changed, false);
  assert.equal(ensureManagedInstall({ home, packageRoot: pkgRoot, label: '0.7.4-local.1' }).changed, false, 'an older npm copy never replaces a newer managed build');
});

test('launcher: runs the current build, rolls back to the previous one, and hooks fail open', (t) => {
  const home = tmpHome(t, 'agy-launcher-');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  assert.equal(installBuildFromTarball({ home, bytes: makeBuildTgz('0.7.4-local.1', 'ran-build-1'), label: '0.7.4-local.1', selfTestFn: passSelfTest }).ok, true);
  assert.equal(installBuildFromTarball({ home, bytes: makeBuildTgz('0.7.4-local.2', 'ran-build-2'), label: '0.7.4-local.2', selfTestFn: passSelfTest }).ok, true);
  const launcher = managedLauncherPath(home);
  const run = (...args) => spawnSync(process.execPath, [launcher, ...args], { env, encoding: 'utf8' });

  assert.equal(run('--version').stdout.trim(), 'ran-build-2');

  // Corrupt the current build: the launcher falls back to the previous one by itself.
  const state = readManagedState(home);
  writeFileSync(managedBuildCliPath(state.current, home), 'this is not ( valid javascript');
  assert.equal(run('--version').stdout.trim(), 'ran-build-1');

  // Everything broken: a hook invocation still answers with an empty object and exit code 0.
  writeFileSync(managedBuildCliPath(state.previous, home), 'also broken (');
  const hook = run('hook-run', 'pre-invocation');
  assert.equal(hook.status, 0);
  assert.equal(hook.stdout, '{}');
  const statusline = run('hook-run', 'statusline');
  assert.equal(statusline.status, 0);
  assert.equal(statusline.stdout, '');
  // A normal command reports the problem instead.
  assert.notEqual(run('--version').status, 0);
});

test('runSelfUpdate installs only a tarball that matches the manifest fingerprint', async (t) => {
  const home = tmpHome(t, 'agy-selfupd-');
  const baseUrl = 'https://board.example';
  const release = makeRelease('0.7.4', 2);
  const args = { home, baseUrl, currentVersion: '0.7.4', channel: 'stable' };

  // Already current: nothing is downloaded or installed.
  const current = makeBoardFetch(release);
  let installs = 0;
  const countInstall = () => { installs += 1; return { ok: true }; };
  const upToDate = await runSelfUpdate({ ...args, currentBuild: 2, fetchFn: current.fetchFn, installFn: countInstall });
  assert.equal(upToDate.status, 'up-to-date');
  assert.equal(current.calls.length, 1);
  assert.equal(installs, 0);

  // Newer build: the verified bytes reach the installer, which really unpacks them here.
  const newer = makeBoardFetch(release);
  const updated = await runSelfUpdate({
    ...args,
    currentBuild: 1,
    fetchFn: newer.fetchFn,
    installFn: ({ bytes, manifest }) => installBuildFromTarball({ home, bytes, label: localVersionLabel(manifest.version, manifest.build), selfTestFn: passSelfTest }),
  });
  assert.equal(updated.status, 'updated');
  assert.equal(readManagedState(home).current.label, '0.7.4-local.2');
  assert.ok(newer.calls.every((c) => c.url.startsWith(`${baseUrl}/dl/`) && c.redirect === 'error'), 'only the board origin, no redirects');
  assert.equal(readUpdateState(home).installedBuild, '0.7.4-local.2');

  // Tampered tarball (same size, different bytes): refused before anything is unpacked.
  const flipped = Buffer.from(release.bytes);
  flipped[flipped.length - 1] ^= 0xff;
  installs = 0;
  const refused = await runSelfUpdate({ ...args, currentBuild: 1, fetchFn: makeBoardFetch(release, { tarballBytes: flipped }).fetchFn, installFn: countInstall });
  assert.equal(refused.status, 'failed');
  assert.match(refused.error, /fingerprint/);
  assert.equal(installs, 0);

  // Truncated download.
  const truncated = makeBoardFetch(release, { tarballBytes: release.bytes.subarray(0, 5) });
  assert.match((await runSelfUpdate({ ...args, currentBuild: 1, fetchFn: truncated.fetchFn, installFn: countInstall })).error, /size/);

  // The installer refuses (e.g. self-test failed): reported, nothing switched.
  const rejected = await runSelfUpdate({ ...args, currentBuild: 1, fetchFn: makeBoardFetch(release).fetchFn, installFn: () => ({ ok: false, error: 'self-test failed' }) });
  assert.deepEqual({ status: rejected.status, error: rejected.error }, { status: 'failed', error: 'self-test failed' });

  // Board without a published build, or an http board: nothing to do.
  assert.equal((await runSelfUpdate({ ...args, fetchFn: async () => new Response('', { status: 404 }) })).status, 'unavailable');
  assert.equal((await runSelfUpdate({ ...args, baseUrl: 'http://board.example', fetchFn: newer.fetchFn })).status, 'unavailable');
});

test('maybeAutoUpdate is throttled, backs off after failures, and honours the opt-out', async (t) => {
  const home = tmpHome(t, 'agy-autoupd-');
  const baseUrl = 'https://board.example';
  const release = makeRelease('0.7.4', 2);
  const t0 = Date.UTC(2026, 11, 13, 8, 0, 0);
  const common = { home, baseUrl, currentVersion: '0.7.4', currentBuild: 1, env: {} };
  const okInstall = () => ({ ok: true });

  // Failure: records the error and backs off.
  const failed = await maybeAutoUpdate({ ...common, now: t0, fetchFn: makeBoardFetch(release).fetchFn, installFn: () => ({ ok: false, error: 'disk full' }) });
  assert.equal(failed.status, 'failed');
  let state = readUpdateState(home);
  assert.equal(state.nextCheckAt, t0 + AUTO_UPDATE_FAILURE_BACKOFF_MS);
  assert.equal(state.pendingBuild, '0.7.4-local.2');
  assert.equal(state.lastError, 'disk full');

  const board = makeBoardFetch(release);
  assert.equal((await maybeAutoUpdate({ ...common, now: t0 + 60_000, fetchFn: board.fetchFn, installFn: okInstall })).status, 'throttled');
  assert.equal(board.calls.length, 0);

  // After the back-off: installs, notifies once, then throttles regular checks.
  let notified = 0;
  const t1 = t0 + AUTO_UPDATE_FAILURE_BACKOFF_MS + 1;
  const ok = await maybeAutoUpdate({ ...common, now: t1, fetchFn: board.fetchFn, installFn: okInstall, onUpdated: () => { notified += 1; } });
  assert.equal(ok.status, 'updated');
  assert.equal(notified, 1);
  state = readUpdateState(home);
  assert.equal(state.nextCheckAt, t1 + AUTO_UPDATE_CHECK_INTERVAL_MS);
  assert.equal(state.inProgressUntil, 0);
  assert.equal(state.pendingBuild, '');
  assert.equal(state.lastError, '');
  assert.equal((await maybeAutoUpdate({ ...common, now: t1 + 1000, fetchFn: board.fetchFn, installFn: okInstall })).status, 'throttled');

  // Opt-out by command or environment.
  const t2 = t1 + AUTO_UPDATE_CHECK_INTERVAL_MS + 1;
  setAutoUpdateEnabled(false, { home });
  assert.equal(isAutoUpdateEnabled({ home, env: {} }), false);
  assert.equal((await maybeAutoUpdate({ ...common, now: t2, fetchFn: board.fetchFn, installFn: okInstall })).status, 'disabled');
  setAutoUpdateEnabled(true, { home });
  assert.equal(isAutoUpdateEnabled({ home, env: { AGY_FAMILY_NO_AUTO_UPDATE: '1' } }), false);
  assert.equal(isAutoUpdateEnabled({ home, env: {} }), true);
});

test('device self-check: no emails or hashes leave the device, and the board re-validates everything', (t) => {
  const home = tmpHome(t, 'agy-diag-');
  const account = {
    accountStatus: 'mismatch',
    primarySource: 'desktop-app-storage',
    surfaces: [
      { source: 'desktop-app-storage', matches: false },
      { source: 'ide-state', matches: true },
    ],
  };
  const diag = collectClientDiag({ home, baseVersion: '0.7.4', hookEnabled: true, account, env: {} });
  assert.equal(diag.build, FAMILY_VERSION);
  assert.deepEqual(diag.acct, { status: 'mismatch', primary: 'desktop-app-storage', src: [{ s: 'desktop-app-storage', m: false }, { s: 'ide-state', m: true }] });
  assert.equal(diag.hook, true);
  assert.equal(/@|[a-f0-9]{32,}/.test(JSON.stringify(diag)), false);

  assert.deepEqual(sanitizeDeviceDiag(diag), diag);
  assert.equal(sanitizeDeviceDiag(null), null);
  assert.equal(sanitizeDeviceDiag({ v: 2, build: '0.7.4-local.1' }), null);
  assert.equal(sanitizeDeviceDiag({ v: 1, build: '<script>' }), null);
  const hostile = sanitizeDeviceDiag({
    v: 1,
    build: '0.7.4-local.1',
    channel: 'weird',
    managed: 'yes',
    autoUpdate: 1,
    node: 'v24.11.1; rm -rf',
    updErr: 'disk full\u0000\u001b[31m<b>',
    pending: 'nope',
    extra: 'dropped',
    acct: { status: 'hacked', primary: 'UPPER CASE', src: [{ s: 'ok-source', m: 'truthy' }, { s: 'Bad Name', m: true }, 'junk'] },
  });
  assert.deepEqual(hostile, {
    v: 1,
    build: '0.7.4-local.1',
    channel: 'stable',
    managed: true,
    autoUpdate: true,
    acct: { status: 'unknown', primary: 'none', src: [{ s: 'ok-source', m: true }] },
    updErr: 'disk full[31m<b>',
  });

  // Attached only when it changed, or after six hours.
  const t0 = Date.UTC(2026, 11, 13, 8, 0, 0);
  const build = (now, acct = account) => makeClientDiagBuilder({ home, baseVersion: '0.7.4', hookEnabled: true, now, env: {} })(acct);
  assert.ok(build(t0));
  assert.equal(build(t0 + 60_000), null);
  assert.ok(build(t0 + 120_000, { ...account, accountStatus: 'verified' }), 'a change is reported immediately');
  assert.equal(build(t0 + 180_000, { ...account, accountStatus: 'verified' }), null);
  assert.ok(build(t0 + 7 * 3_600_000, { ...account, accountStatus: 'verified' }));
});

test('quota windows flag members seen on a non-family account in the current cycle', () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const resetAt = now + 3 * 24 * 3_600_000;
  const cycleStart = resetAt - 168 * 3_600_000;
  const quota = { configured: true, observedAt: now, gemini: { weeklyPct: 60, weeklyResetAt: resetAt } };
  const members = [{ id: 'a', name: 'Alice' }, { id: 'b', name: 'Bob' }, { id: 'c', name: 'Carol' }];
  const devices = [
    { member_id: 'a', device_id: 'da', through_at: now, last_seen_at: now },
    { member_id: 'b', device_id: 'db', through_at: now, last_seen_at: now, last_mismatch_at: cycleStart + 3_600_000 },
    { member_id: 'c', device_id: 'dc', through_at: now, last_seen_at: now, last_mismatch_at: cycleStart - 3_600_000 },
  ];
  const out = assessQuotaWindows({ quota, changes: [], devices, members, buckets: [], classify: () => 'gemini', costOf: () => 0, now });
  assert.deepEqual(out['gemini-weekly'].info.suspectMemberIds, ['b'], 'only a mismatch inside the cycle counts');
  assert.deepEqual(out['gemini-weekly'].info.suspectMembers, ['Bob']);
});

test('auto-lock holds back for other members while a peer has unknown usage', () => {
  const pool = (memberPoolPct, extra = {}) => ({
    available: true,
    poolKey: 'gemini',
    status: memberPoolPct > 25 ? 'over' : 'ok',
    provisional: false,
    memberPoolPct,
    memberQuotaPct: 25,
    memberUsd: 400,
    memberSteps: 900,
    resetAt: Date.UTC(2026, 11, 19),
    suspectPeers: [],
    pendingMembers: [],
    ...extra,
  });
  const evaluate = (gemini) =>
    evaluateMemberLockState({
      member: { role: 'member' },
      settings: { overQuotaAction: 'auto-lock' },
      quotaMode: 'subscription',
      quotaPct: 25,
      subscriptionUsage: { gemini, thirdParty: { available: false } },
      now: Date.UTC(2026, 11, 13),
    });

  assert.equal(UNVERIFIED_PEER_LOCK_FACTOR, 2);
  assert.equal(isHeldForUnverifiedPeer(pool(30, { suspectPeers: ['Bob'] })), true);
  assert.equal(isHeldForUnverifiedPeer(pool(50, { suspectPeers: ['Bob'] })), false);
  assert.equal(isHeldForUnverifiedPeer(pool(30)), false);

  // Everyone accounted for: over quota locks as before.
  assert.equal(evaluate(pool(30)).locked, true);

  // A peer was on a non-family account this cycle: 30% of a 25% quota may be an artefact of their missing usage.
  const held = evaluate(pool(30, { suspectPeers: ['Bob'] }));
  assert.equal(held.locked, false);
  assert.equal(held.deferred, true);
  assert.equal(held.deferReason, 'unverified-peer');
  assert.deepEqual(held.pendingMembers, ['Bob']);

  // Twice the quota cannot be explained that way: locked regardless.
  assert.equal(evaluate(pool(55, { suspectPeers: ['Bob'] })).locked, true);
  // Under quota: nothing to do either way.
  assert.equal(evaluate(pool(20, { suspectPeers: ['Bob'] })).locked, false);
});

test('family feed: what the board sends is re-validated, reminders repeat until confirmed', async (t) => {
  const home = tmpHome(t, 'agy-feed-');
  const dir = clientConfigDir(home);
  const t0 = Date.UTC(2026, 11, 13, 9, 0, 0);

  assert.equal(saveFamilyFeed(dir, undefined, t0), false, 'boards without a feed are left alone');
  assert.deepEqual(readFamilyFeed(dir), { notices: [], build: { stable: '', canary: '' }, diagRequestedAt: 0 });

  saveFamilyFeed(dir, {
    notices: [
      { id: 'ntc_aaaaaaaaaaaa', title: '  明天\n换装  ', body: 'line1\r\nline2\u001b[31m red \u0007', createdAt: t0 },
      { id: '../../etc/passwd', title: 'bad id' },
      { id: 'ntc_bbbbbbbbbbbb', title: '' },
      { id: 'ntc_cccccccccccc', title: '第二条', body: 'x'.repeat(5000), truncated: true },
    ],
    build: { stable: '0.7.4-local.6', canary: 'rm -rf /' },
    extra: 'ignored',
  }, t0);
  const feed = readFamilyFeed(dir);
  assert.deepEqual(feed.notices.map((n) => n.id), ['ntc_aaaaaaaaaaaa', 'ntc_cccccccccccc']);
  assert.equal(feed.notices[0].title, '明天 换装');
  assert.equal(feed.notices[0].body, 'line1\nline2 red');
  assert.equal(feed.notices[1].body.length, 1200);
  assert.deepEqual(feed.build, { stable: '0.7.4-local.6', canary: '' });

  // Build hint: only when newer than what runs here; canary devices take the newer of the two.
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '0.7.4-local.5' }), '0.7.4-local.6');
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '0.7.4-local.6' }), '');
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: 'garbage' }), '');
  saveFamilyFeed(dir, { notices: feed.notices, build: { stable: '0.7.4-local.5', canary: '0.7.4-local.7' } }, t0);
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '0.7.4-local.5' }), '');
  assert.equal(hintedNewerBuild(dir, { channel: 'canary', currentLabel: '0.7.4-local.5' }), '0.7.4-local.7');

  // Due at once, then quiet until the interval has passed.
  assert.equal(dueNoticeReminder(dir, t0).length, 2);
  markNoticesShown(dir, ['ntc_aaaaaaaaaaaa', 'ntc_cccccccccccc'], t0);
  assert.deepEqual(dueNoticeReminder(dir, t0 + NOTICE_REMIND_INTERVAL_MS - 1), []);
  assert.equal(dueNoticeReminder(dir, t0 + NOTICE_REMIND_INTERVAL_MS).length, 2);
  // A notice that arrives later is due immediately and brings the others along.
  saveFamilyFeed(dir, { notices: [...feed.notices, { id: 'ntc_dddddddddddd', title: '新来的' }] }, t0 + 1000);
  assert.equal(dueNoticeReminder(dir, t0 + 2000).length, 3);

  const text = formatNoticeReminder(pendingNotices(dir), { boardUrl: 'https://fam.example.com/' });
  assert.ok(text.includes('【明天 换装】') && text.includes('line1\nline2 red'));
  assert.ok(text.includes('……全文见 https://fam.example.com/notices'));
  assert.ok(text.includes('/family ok') && text.includes('请重新发送'));
  assert.ok(!text.includes('\u001b'));

  // Confirming stops the reminder locally at once, and is reported to the board when it can be reached.
  assert.equal(ackNoticesLocally(dir, ['ntc_aaaaaaaaaaaa', 'not-an-id'], t0 + 3000), 1);
  assert.deepEqual(pendingNotices(dir).map((n) => n.id), ['ntc_cccccccccccc', 'ntc_dddddddddddd']);
  const cfg = { url: 'https://fam.example.com', token: 'agf_tok' };
  const down = await flushNoticeAcks({ dir, cfg, fetchFn: async () => { throw new Error('offline'); } });
  assert.equal(down.sent, 0);
  const sentBodies = [];
  const up = await flushNoticeAcks({
    dir,
    cfg,
    fetchFn: async (url, init) => {
      sentBodies.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  assert.equal(up.sent, 1);
  assert.deepEqual(sentBodies, [{ url: 'https://fam.example.com/api/member/notices/ack', auth: 'Bearer agf_tok', body: { ids: ['ntc_aaaaaaaaaaaa'] } }]);
  // Nothing left to report: no request at all.
  assert.equal((await flushNoticeAcks({ dir, cfg, fetchFn: async () => { throw new Error('must not be called'); } })).sent, 0);
});

test('inside Antigravity a must-read notice takes over one turn, repeats every 2 hours, and stops on /family ok', async (t) => {
  const home = tmpHome(t, 'agy-notice-hook-');
  const dir = clientConfigDir(home);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ url: 'https://fam.example.com', token: 'agf_test', memberId: 'mem_1' }));

  assert.deepEqual(parseFamilySlashCommand('/family ok'), { kind: 'ack' });
  assert.deepEqual(parseFamilySlashCommand('/family 已读'), { kind: 'ack' });
  assert.deepEqual(parseFamilySlashCommand('/family notices'), { kind: 'notices' });
  assert.equal(parseFamilySlashCommand('/family ok then tell me why'), null, 'longer sentences still go to the model');

  const board = { notices: [{ id: 'ntc_111111111111', title: '明天统一换版本', body: '装一次即可，之后自动更新。', createdAt: 1 }], acks: [] };
  const fetchFn = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (pathname === '/api/member/status') {
      return new Response(JSON.stringify({ ok: true, checkedAt: 1, memberId: 'mem_1', role: 'member', lock: { locked: false }, family: { notices: board.notices } }), { status: 200 });
    }
    if (pathname === '/api/member/notices/ack') {
      board.acks.push(...JSON.parse(init.body).ids);
      board.notices = board.notices.filter((n) => !board.acks.includes(n.id));
      return new Response('{"ok":true}', { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };
  const t0 = Date.UTC(2026, 11, 13, 10, 0, 0);
  const turn = (text, now, extra = {}) => handlePreInvocation({ invocationNum: 0, lastUserInput: text, ...extra }, { home, fetchFn, now });

  // First turn after the notice arrives: shown directly to the member, 0 tokens, turn ended.
  const first = await turn('帮我改一下这个函数', t0);
  assert.equal(first.terminationBehavior, 'terminate');
  assert.equal(first.injectSteps[0].systemMessage, undefined, 'never enters the model context');
  const shown = first.injectSteps[0].errorMessage.userMessage;
  assert.ok(shown.includes('【明天统一换版本】') && shown.includes('装一次即可') && shown.includes('/family ok'));

  // The resent message goes through; so does everything for the next two hours.
  assert.deepEqual(await turn('帮我改一下这个函数', t0 + 5_000), {});
  assert.deepEqual(await turn('继续', t0 + NOTICE_REMIND_INTERVAL_MS - 60_000), {});
  // Never in the middle of a turn.
  assert.deepEqual(await turn('继续', t0 + NOTICE_REMIND_INTERVAL_MS + 1, { invocationNum: 3 }), {});
  // Still unconfirmed after two hours: reminded again.
  const again = await turn('继续', t0 + NOTICE_REMIND_INTERVAL_MS + 1);
  assert.equal(again.terminationBehavior, 'terminate');

  // /family notices shows it once more; /family ok confirms, tells the board, and ends the reminders.
  const list = await turn('/family notices', t0 + NOTICE_REMIND_INTERVAL_MS + 10_000);
  assert.ok(list.injectSteps[0].errorMessage.userMessage.includes('待确认的家庭组公告（1 条）'));
  const ok = await turn('/family ok', t0 + NOTICE_REMIND_INTERVAL_MS + 20_000);
  assert.ok(ok.injectSteps[0].errorMessage.userMessage.includes('已确认 1 条公告'));
  assert.deepEqual(board.acks, ['ntc_111111111111']);
  assert.deepEqual(await turn('继续', t0 + 3 * NOTICE_REMIND_INTERVAL_MS), {});
  const none = await turn('/family ok', t0 + 3 * NOTICE_REMIND_INTERVAL_MS + 1000);
  assert.ok(none.injectSteps[0].errorMessage.userMessage.includes('当前没有需要确认的公告'));

  // Confirmed while the board was unreachable: the reminder still stops on this device.
  board.notices = [{ id: 'ntc_222222222222', title: '第二条', body: '', createdAt: 2 }];
  const t1 = t0 + 4 * NOTICE_REMIND_INTERVAL_MS;
  assert.equal((await turn('hi', t1)).terminationBehavior, 'terminate');
  const offline = async (url) => {
    if (new URL(url).pathname === '/api/member/notices/ack') throw new Error('offline');
    return fetchFn(url);
  };
  await handlePreInvocation({ invocationNum: 0, lastUserInput: '/family ok' }, { home, fetchFn: offline, now: t1 + 1000 });
  assert.deepEqual(await turn('hi', t1 + NOTICE_REMIND_INTERVAL_MS + 5000), {}, 'the board still lists it, but this device has confirmed');
});

test('a build named by the board is fetched at once instead of waiting for the periodic check', async (t) => {
  const home = tmpHome(t, 'agy-hint-');
  const baseUrl = 'https://board.example';
  const t0 = Date.UTC(2026, 11, 13, 8, 0, 0);
  const common = { home, baseUrl, currentVersion: '0.7.4', currentBuild: 5, env: {} };
  const installs = [];
  const okInstall = ({ manifest }) => { installs.push(manifest.build); return { ok: true }; };

  // A regular check finds nothing new and schedules the next one hours away.
  let board = makeBoardFetch(makeRelease('0.7.4', 5));
  assert.equal((await maybeAutoUpdate({ ...common, now: t0, fetchFn: board.fetchFn, installFn: okInstall })).status, 'up-to-date');
  assert.equal((await maybeAutoUpdate({ ...common, now: t0 + 60_000, fetchFn: board.fetchFn, installFn: okInstall })).status, 'throttled');

  // One minute later the board says build 6 is out: installed right away.
  board = makeBoardFetch(makeRelease('0.7.4', 6));
  const hinted = await maybeAutoUpdate({ ...common, now: t0 + 60_000, fetchFn: board.fetchFn, installFn: okInstall, hintLabel: '0.7.4-local.6' });
  assert.equal(hinted.status, 'updated');
  assert.deepEqual(installs, [6]);

  // The same hint is not chased again within the recheck window (e.g. while the old process is still running).
  const t1 = t0 + 120_000;
  assert.equal((await maybeAutoUpdate({ ...common, now: t1, fetchFn: board.fetchFn, installFn: okInstall, hintLabel: '0.7.4-local.6' })).status, 'throttled');
  assert.deepEqual(installs, [6]);
  // A different build is.
  board = makeBoardFetch(makeRelease('0.7.4', 7));
  assert.equal((await maybeAutoUpdate({ ...common, now: t1 + 1000, fetchFn: board.fetchFn, installFn: okInstall, hintLabel: '0.7.4-local.7' })).status, 'updated');

  // A failed install backs off, and a hint does not override that back-off.
  board = makeBoardFetch(makeRelease('0.7.4', 8));
  const t2 = t1 + AUTO_UPDATE_HINT_RECHECK_MS + 5000;
  const failed = await maybeAutoUpdate({ ...common, now: t2, fetchFn: board.fetchFn, installFn: () => ({ ok: false, error: 'self-test failed' }), hintLabel: '0.7.4-local.8' });
  assert.equal(failed.status, 'failed');
  assert.equal(readUpdateState(home).backoffUntil, t2 + AUTO_UPDATE_FAILURE_BACKOFF_MS);
  assert.equal((await maybeAutoUpdate({ ...common, now: t2 + AUTO_UPDATE_HINT_RECHECK_MS + 1, fetchFn: board.fetchFn, installFn: okInstall, hintLabel: '0.7.4-local.8' })).status, 'throttled');
  const retried = await maybeAutoUpdate({ ...common, now: t2 + AUTO_UPDATE_FAILURE_BACKOFF_MS + 1, fetchFn: board.fetchFn, installFn: okInstall, hintLabel: '0.7.4-local.8' });
  assert.equal(retried.status, 'updated');
  assert.equal(readUpdateState(home).backoffUntil, 0);
});

test('plain version numbers end to end: manifest, download name, upgrade from a first-generation build', async (t) => {
  // Manifest: no build counter; the file name follows the version.
  const release = makePlainRelease('1.0.1');
  assert.deepEqual(parseClientManifest(release.manifest), { name: 'agy-family', version: '1.0.1', build: 0, file: 'agy-family-1.0.1.tgz', size: release.bytes.length, sha256: release.manifest.sha256 });
  assert.equal(parseClientManifest({ ...release.manifest, file: 'agy-family-1.0.1-local.1.tgz' }), null, 'file name must match the version');
  assert.equal(parseClientManifest({ ...release.manifest, version: '0.9.0', file: 'agy-family-0.9.0.tgz' }), null, 'a bare 0.x release is not ours');

  // Newer-than checks across the two numberings.
  assert.equal(isNewerClientBuild(release.manifest, { version: '1.0.0' }), true);
  assert.equal(isNewerClientBuild(release.manifest, { version: '1.0.1' }), false);
  assert.equal(isNewerClientBuild(release.manifest, { version: '1.1.0' }), false);
  assert.equal(isNewerClientBuild(release.manifest, { version: '0.7.4', build: 6 }), true, 'first-generation builds upgrade to 1.x');
  assert.equal(isNewerClientBuild(makeRelease('0.7.4', 6).manifest, { version: '1.0.0' }), false, 'and never the other way round');
  assert.equal(isNewerClientBuild(makePlainRelease(FAMILY_VERSION).manifest), false, 'by default a manifest is compared with this very build');

  // The board relays the plainly named tarball from its own release tag, and nothing that merely looks similar.
  const base = `https://github.com/${REPO}/releases`;
  assert.equal(resolveClientAsset(REPO, 'agy-family-1.0.1.tgz').url, `${base}/download/v1.0.1/agy-family-1.0.1.tgz`);
  assert.equal(resolveClientAsset(REPO, 'agy-family-12.3.45.tgz').url, `${base}/download/v12.3.45/agy-family-12.3.45.tgz`);
  for (const bad of ['agy-family-0.9.0.tgz', 'agy-family-1.0.tgz', 'agy-family-1.0.1-beta.tgz', 'agy-family-1.0.1.tgz.sig', 'agy-family-01.0.1.tgz']) {
    assert.equal(resolveClientAsset(REPO, bad), null, bad);
  }

  // A device still on a first-generation build installs 1.0.1 through the normal update path.
  const home = tmpHome(t, 'agy-plain-');
  const board = makeBoardFetch(release);
  const res = await runSelfUpdate({
    home,
    baseUrl: 'https://board.example',
    currentVersion: '0.7.4',
    currentBuild: 6,
    fetchFn: board.fetchFn,
    installFn: ({ bytes, manifest }) => installBuildFromTarball({ home, bytes, label: localVersionLabel(manifest.version, manifest.build), selfTestFn: passSelfTest }),
  });
  assert.equal(res.status, 'updated');
  assert.equal(readManagedState(home).current.label, '1.0.1');
  assert.ok(board.calls.some((c) => c.url.endsWith('/dl/agy-family-1.0.1.tgz')));
  // Already there: nothing to do.
  assert.equal((await runSelfUpdate({ home, baseUrl: 'https://board.example', currentVersion: '1.0.1', fetchFn: board.fetchFn, installFn: () => ({ ok: false }) })).status, 'up-to-date');

  // The board's hint uses the same plain labels.
  const dir = clientConfigDir(home);
  saveFamilyFeed(dir, { notices: [], build: { stable: '1.0.1', canary: '1.0.2' } });
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '1.0.0' }), '1.0.1');
  assert.equal(hintedNewerBuild(dir, { channel: 'canary', currentLabel: '1.0.1' }), '1.0.2');
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '0.7.4-local.6' }), '1.0.1');
  assert.equal(hintedNewerBuild(dir, { channel: 'stable', currentLabel: '1.0.1' }), '');
});

test('launcher prefers a freshly installed 1.x package over a managed first-generation build', (t) => {
  const home = tmpHome(t, 'agy-launch-plain-');
  // Managed install currently holds a first-generation build.
  const old = installBuildFromTarball({ home, bytes: makeBuildTgz('0.7.4-local.6', 'OLD-MANAGED'), label: '0.7.4-local.6', selfTestFn: passSelfTest });
  assert.equal(old.ok, true);
  // A 1.0.0 npm package next to its own launcher.
  const pkgRoot = join(home, 'npm', 'node_modules', 'agy-family');
  mkdirSync(join(pkgRoot, 'packages', 'cli', 'bin'), { recursive: true });
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: 'agy-family', version: '1.0.0' }));
  writeFileSync(join(pkgRoot, 'packages', 'cli', 'bin', 'agy-family.mjs'), 'console.log("NEW-BUNDLED");\n');
  copyFileSync(join(REPO_ROOT, 'packages', 'cli', 'bin', 'launch.mjs'), join(pkgRoot, 'packages', 'cli', 'bin', 'launch.mjs'));
  const run = () => spawnSync(process.execPath, [join(pkgRoot, 'packages', 'cli', 'bin', 'launch.mjs')], { encoding: 'utf8', env: { ...process.env, USERPROFILE: home, HOME: home } });
  assert.equal(run().stdout.trim(), 'NEW-BUNDLED');
  // Once the managed install has caught up (or moved ahead), it wins again.
  const next = installBuildFromTarball({ home, bytes: makeBuildTgz('1.0.1', 'NEW-MANAGED'), label: '1.0.1', selfTestFn: passSelfTest });
  assert.equal(next.ok, true);
  assert.equal(run().stdout.trim(), 'NEW-MANAGED');
});

test('a busy member gets an upgrade between turns: the old worker hands its queue to the new build', async (t) => {
  const home = tmpHome(t, 'agy-handoff-');
  const cfg = { url: 'https://board.example', token: 'agf_test', memberId: 'mem_1' };
  mkdirSync(clientConfigDir(home), { recursive: true });
  writeFileSync(join(clientConfigDir(home), 'client.json'), JSON.stringify(cfg));
  const workers = [];
  const options = { home, cliPath: '/bin/launcher.mjs', spawnFn(_exe, args) {
    workers.push(args[2]);
    return { pid: process.pid, unref() {} }; // looks alive, like a real running worker
  } };
  installAntigravityIntegration(options);
  let clock = 100_000;
  rememberServerSyncInterval({ home, intervalSeconds: 60, now: clock });
  handleStop(options);
  assert.equal(workers.length, 1);

  // Turns keep coming while the old worker syncs; after its second sync it learns that it was upgraded.
  let upgraded = false;
  const uploads = [];
  const result = await drainPendingSync({
    home,
    worker: workers[0],
    getConfig: () => cfg,
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    shouldExit: () => upgraded,
    sync: async () => {
      uploads.push(clock);
      handleStop(options); // the member's next turn ends during this sync
      if (uploads.length === 2) upgraded = true;
      return { usageSyncComplete: true };
    },
  });
  assert.equal(result, 'handoff');
  assert.equal(uploads.length, 2, 'stopped right after the upgrade instead of looping on');

  // The queued work is still there, and the next wake starts a worker (now running the new build).
  wakePendingSync({ ...options, cfg });
  assert.equal(workers.length, 2);
  const later = [];
  await drainPendingSync({ home, worker: workers[1], getConfig: () => cfg, now: () => clock, wait: async (ms) => { clock += ms; }, sync: async () => {
    later.push(clock);
    return { usageSyncComplete: true };
  } });
  assert.equal(later.length, 1, 'the pending sync from the last turn was not lost');
});
