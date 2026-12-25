// Self-managed installation for this family's own branch.
//
// Layout under ~/.config/agy-family/app:
//   launcher.mjs            stable entry point Antigravity hooks point at (copy of packages/cli/bin/launch.mjs)
//   current.json            { current: { label, dir }, previous: { label, dir } | null, switchedAt }
//   builds/<dir>/           one extracted client build each (the npm tarball's `package/` contents)
//
// Upgrades extract the verified tarball into a new build directory, run it once as a self-test, and only then
// flip `current.json`. The former build stays on disk as `previous`, so the launcher can roll back by itself.
// Nothing here needs npm or administrator rights.

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { renameFileAtomic } from '../../core/src/atomic-file.mjs';
import { parseLocalVersionLabel } from '../../core/src/local-build.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';

const CLI_REL = ['packages', 'cli', 'bin', 'agy-family.mjs'];
const LAUNCHER_REL = ['packages', 'cli', 'bin', 'launch.mjs'];
const MAX_EXTRACTED_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const SELF_TEST_TIMEOUT_MS = 20_000;

export function managedAppDir(home = homedir()) {
  return join(clientConfigDir(home), 'app');
}

export function managedLauncherPath(home = homedir()) {
  return join(managedAppDir(home), 'launcher.mjs');
}

function buildsDir(home) {
  return join(managedAppDir(home), 'builds');
}

function statePath(home) {
  return join(managedAppDir(home), 'current.json');
}

function cleanSlot(slot) {
  if (!slot || typeof slot !== 'object') return null;
  const dir = typeof slot.dir === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(slot.dir) ? slot.dir : '';
  const label = parseLocalVersionLabel(slot.label) ? String(slot.label) : '';
  return dir && label ? { label, dir } : null;
}

/** The builds on disk, newest first, whatever current.json says. */
function buildsOnDisk(home) {
  let names = [];
  try {
    names = readdirSync(buildsDir(home));
  } catch {
    return [];
  }
  return names
    .filter((dir) => !/\.tmp\d*$/.test(dir) && existsSync(managedBuildCliPath({ dir }, home)))
    .map((dir) => cleanSlot({ dir, label: readJsonSafe(join(buildsDir(home), dir, 'package.json'))?.version }))
    .filter(Boolean)
    .sort((a, b) => compareLocalLabels(b.label, a.label));
}

/**
 * current.json is the only thing that says which build is installed. Should it ever be lost or damaged (a power cut while
 * it was written), the launcher still finds the newest build on disk, and this writes the file anew. True if it did.
 */
export function repairManagedState({ home = homedir(), now = Date.now() } = {}) {
  const { current } = readManagedState(home);
  if (current && existsSync(managedBuildCliPath(current, home))) return false;
  const [newest, before] = buildsOnDisk(home);
  if (!newest) return false;
  writeJsonAtomic(statePath(home), { current: newest, previous: before || null, switchedAt: now }, undefined, { durable: true });
  return true;
}

export function readManagedState(home = homedir()) {
  const raw = readJsonSafe(statePath(home)) || {};
  return { current: cleanSlot(raw.current), previous: cleanSlot(raw.previous), switchedAt: Number(raw.switchedAt) || 0 };
}

export function managedBuildCliPath(slot, home = homedir()) {
  return slot ? join(buildsDir(home), slot.dir, ...CLI_REL) : '';
}

/** True when `filePath` is inside the managed app directory (i.e. this process runs a managed build). */
export function isManagedPath(filePath, home = homedir()) {
  const root = resolve(managedAppDir(home)) + sep;
  return resolve(String(filePath || '')).toLowerCase().startsWith(root.toLowerCase());
}

/** Compare two family build labels (`1.2.3`, or the legacy `X.Y.Z-local.N`): >0 when `a` is newer. Unparseable labels sort lowest. */
export function compareLocalLabels(a, b) {
  const pa = parseLocalVersionLabel(a);
  const pb = parseLocalVersionLabel(b);
  if (!pa || !pb) return (pa ? 1 : 0) - (pb ? 1 : 0);
  const va = pa.version.split('.').map(Number);
  const vb = pb.version.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (va[i] !== vb[i]) return va[i] > vb[i] ? 1 : -1;
  }
  return pa.build === pb.build ? 0 : pa.build > pb.build ? 1 : -1;
}

// --- Minimal, defensive reader for npm tarballs (gzip + ustar, optional pax path records) ---

function parseOctal(buf) {
  const s = buf.toString('latin1').replace(/\0.*$/, '').trim();
  return s ? parseInt(s, 8) : 0;
}

function parsePaxPath(data) {
  // Records look like "<len> key=value\n".
  const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
  return m ? m[1] : '';
}

/**
 * Return `[{ path, data }]` for the regular files of an npm tarball, with the leading `package/` stripped.
 * Anything outside `package/`, absolute, or containing `..` is rejected outright.
 */
export function readNpmTarball(tgzBytes) {
  const tar = gunzipSync(tgzBytes, { maxOutputLength: MAX_EXTRACTED_BYTES });
  const files = [];
  let offset = 0;
  let paxPath = '';
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseOctal(header.subarray(124, 136));
    const type = String.fromCharCode(header[156] || 48);
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const bodyStart = offset + 512;
    if (!Number.isFinite(size) || size < 0 || bodyStart + size > tar.length) throw new Error('Corrupt package archive.');
    const body = tar.subarray(bodyStart, bodyStart + size);
    offset = bodyStart + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      paxPath = parsePaxPath(body);
      continue;
    }
    if (type === 'g') continue;
    const fullPath = (paxPath || (prefix ? `${prefix}/${name}` : name)).replace(/\\/g, '/');
    paxPath = '';
    if (type !== '0' && type !== '\0') continue; // directories, links and other special entries are not needed
    const parts = fullPath.split('/');
    if (parts[0] !== 'package' || parts.length < 2 || parts.some((p) => p === '' || p === '.' || p === '..' || p.includes(':'))) {
      throw new Error(`Unexpected entry in package archive: ${fullPath.slice(0, 80)}`);
    }
    files.push({ path: parts.slice(1).join('/'), data: Buffer.from(body) });
    if (files.length > MAX_ENTRIES) throw new Error('Package archive has too many entries.');
  }
  if (!files.some((f) => f.path === CLI_REL.join('/')) || !files.some((f) => f.path === 'package.json')) {
    throw new Error('Package archive is not an agy-family client build.');
  }
  return files;
}

function writeBuildFiles(destDir, files) {
  for (const f of files) {
    const target = join(destDir, ...f.path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, f.data, { flush: true });
  }
}

/**
 * Run a build in isolation: it has to report exactly the expected label, started directly and through its own launcher
 * (the copy Antigravity's hooks will go through from then on), and the launcher has to answer a hook call. The last two
 * run in an empty profile, where the launcher can only find this build.
 */
export function selfTestBuild(buildDir, expectedLabel, { spawnSyncFn = spawnSync, executable = process.execPath } = {}) {
  const cli = join(buildDir, ...CLI_REL);
  if (!existsSync(cli)) return { ok: false, error: 'build is missing its CLI entry' };
  const launcher = join(buildDir, ...LAUNCHER_REL);
  const run = (args, env = {}) => spawnSyncFn(executable, args, {
    encoding: 'utf8',
    timeout: SELF_TEST_TIMEOUT_MS,
    windowsHide: true,
    input: '{}',
    env: { ...process.env, AGY_FAMILY_SELF_TEST: '1', ...env },
  });
  let profile = '';
  try {
    const checks = [['build', [cli, '--version'], (out) => out === expectedLabel, {}]];
    if (existsSync(launcher)) {
      profile = mkdtempSync(join(tmpdir(), 'agy-family-selftest-'));
      const empty = { HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile, XDG_CONFIG_HOME: profile };
      checks.push(['launcher', [launcher, '--version'], (out) => out === expectedLabel, empty]);
      checks.push(['hook', [launcher, 'hook-run', 'pre-invocation'], (out) => out.startsWith('{'), { ...empty, AGY_FAMILY_SELF_TEST: '' }]);
    }
    for (const [what, args, good, env] of checks) {
      const res = run(args, env);
      const out = String(res.stdout || '').trim();
      if (res.status !== 0 || !good(out)) {
        return { ok: false, error: `self-test failed (${what}, exit ${res.status ?? 'n/a'}, reported "${out.slice(0, 40)}")` };
      }
    }
    return { ok: true };
  } finally {
    if (profile) {
      try {
        rmSync(profile, { recursive: true, force: true });
      } catch {
        // An empty folder in the temp directory.
      }
    }
  }
}

function uniqueBuildDirName(home, label) {
  const base = label.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!existsSync(join(buildsDir(home), base))) return base;
  return `${base}.r${Date.now().toString(36)}`;
}

function refreshLauncher(home, buildDir) {
  const src = join(buildDir, ...LAUNCHER_REL);
  if (!existsSync(src)) return;
  const dest = managedLauncherPath(home);
  const next = readFileSync(src);
  if (existsSync(dest) && readFileSync(dest).equals(next)) return;
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, next, { flush: true });
  renameFileAtomic(tmp, dest);
}

function pruneBuilds(home, keepDirs) {
  let names = [];
  try {
    names = readdirSync(buildsDir(home));
  } catch {
    return;
  }
  for (const name of names) {
    if (keepDirs.has(name)) continue;
    try {
      rmSync(join(buildsDir(home), name), { recursive: true, force: true });
    } catch {
      // A build still in use (Windows) is retried on the next upgrade.
    }
  }
}

function activate(home, slot, now) {
  const state = readManagedState(home);
  const previous = state.current && state.current.dir !== slot.dir ? state.current : state.previous;
  writeJsonAtomic(statePath(home), { current: slot, previous: previous || null, switchedAt: now }, undefined, { durable: true });
  pruneBuilds(home, new Set([slot.dir, previous?.dir].filter(Boolean)));
}

function installPrepared(home, label, populate, { now, selfTestFn }) {
  const dirName = uniqueBuildDirName(home, label);
  const finalDir = join(buildsDir(home), dirName);
  const tmpDir = `${finalDir}.tmp${process.pid}`;
  rmSync(tmpDir, { recursive: true, force: true });
  mkdirSync(tmpDir, { recursive: true });
  try {
    populate(tmpDir);
    const test = selfTestFn(tmpDir, label);
    if (!test.ok) return { ok: false, error: test.error };
    renameFileAtomic(tmpDir, finalDir);
    refreshLauncher(home, finalDir);
    activate(home, { label, dir: dirName }, now);
    return { ok: true, dir: finalDir };
  } catch (err) {
    return { ok: false, error: err?.message || 'could not install the build' };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Install a verified tarball as the new current build. Returns `{ ok, error? }`. */
export function installBuildFromTarball({ home = homedir(), bytes, label, now = Date.now(), selfTestFn = selfTestBuild } = {}) {
  if (!parseLocalVersionLabel(label)) return { ok: false, error: 'invalid build label' };
  let files;
  try {
    files = readNpmTarball(bytes);
  } catch (err) {
    return { ok: false, error: err?.message || 'unreadable package archive' };
  }
  return installPrepared(home, label, (dir) => writeBuildFiles(dir, files), { now, selfTestFn });
}

/** Adopt an already-unpacked package (the npm-installed copy) as a managed build. */
export function installBuildFromPackageRoot({ home = homedir(), packageRoot, label, now = Date.now(), selfTestFn = selfTestBuild } = {}) {
  if (!parseLocalVersionLabel(label)) return { ok: false, error: 'invalid build label' };
  const pkg = readJsonSafe(join(packageRoot, 'package.json'));
  const entries = Array.isArray(pkg?.files) && pkg.files.length ? pkg.files : ['packages'];
  return installPrepared(
    home,
    label,
    (dir) => {
      cpSync(join(packageRoot, 'package.json'), join(dir, 'package.json'));
      for (const entry of entries) {
        const rel = String(entry).replace(/[\\/]+$/, '');
        const src = join(packageRoot, rel);
        if (!rel || rel.includes('..') || !existsSync(src)) continue;
        cpSync(src, join(dir, rel), { recursive: true });
      }
    },
    { now, selfTestFn },
  );
}

/**
 * Called by a CLI that is NOT running from the managed directory (the npm bootstrap copy): make sure a managed
 * build at least as new as itself exists. Returns `{ changed, ok, error? }`.
 */
export function ensureManagedInstall({ home = homedir(), packageRoot, label, now = Date.now(), selfTestFn = selfTestBuild } = {}) {
  repairManagedState({ home, now });
  const state = readManagedState(home);
  const haveCurrent = state.current && existsSync(managedBuildCliPath(state.current, home));
  if (haveCurrent && compareLocalLabels(state.current.label, label) >= 0) {
    if (!existsSync(managedLauncherPath(home))) refreshLauncher(home, join(buildsDir(home), state.current.dir));
    return { changed: false, ok: true };
  }
  const res = installBuildFromPackageRoot({ home, packageRoot, label, now, selfTestFn });
  return { changed: res.ok, ok: res.ok, error: res.error };
}

export function removeManagedInstall({ home = homedir() } = {}) {
  rmSync(managedAppDir(home), { recursive: true, force: true });
}
