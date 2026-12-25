#!/usr/bin/env node
// Before a release: what happens on the computer of a member who has been using an older one?
//
// 1.0.18 charged a member for 423 steps of their own account. Every test had passed: they all began with an empty home, and
// what went wrong was in the files an older client had left behind. So this takes the packages that were really released,
// lets each work in a throwaway home (family account, own account, back again, models known by number, the IDE, deleted
// conversations), hands over to the new build the way an update does, and compares the board row by row. It also goes
// back to the old build once, which is what the launcher does when a new one does not start.
//
//   node scripts/upgrade-check.mjs --new <agy-family-X.Y.Z.tgz> [--from 1.0.15,1.0.16,1.0.18,1.0.19] [--repo owner/name]
//
// Needs `gh` once per version to fetch the old package (kept in the temp folder). Nothing outside the temp folder is touched.

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { defaultDesktopAppStoragePaths, defaultIdeStateDbPaths, desktopHubDir, hashEmailSha256 } from '../packages/core/src/index.mjs';
import { compareLocalLabels, readManagedState, readNpmTarball } from '../packages/cli/src/managed-install.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { makeStepMetadata } from '../test/fixtures/usage.mjs';

const run = promisify(execFile);
const args = process.argv.slice(2);
const flag = (name, fallback = '') => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const REPO = flag('--repo', 'FranklinByte/agy-family');
const FROM = flag('--from', '1.0.15,1.0.16,1.0.18,1.0.19').split(',').map((v) => v.trim()).filter(Boolean);
const NEW = flag('--new');
if (!NEW || !existsSync(NEW)) { console.error('✗ --new <package> is missing.'); process.exit(1); }
const newBytes = readFileSync(resolve(NEW));
const newVersion = JSON.parse(readNpmTarball(newBytes).find((f) => f.path === 'package.json').data).version;

const H = 3_600_000;
const FAMILY = 'fam.account@example.com';
const OWN = 'own.account@example.com';
const NEON = 1535;
const HELIUM = 1556;
const NOBODY_KNOWS = 1999;

function oldPackage(version) {
  const dir = join(tmpdir(), 'agy-family-releases');
  const file = join(dir, `agy-family-${version}.tgz`);
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    execFileSync('gh', ['release', 'download', `v${version}`, '--repo', REPO, '--pattern', `agy-family-${version}.tgz`, '--dir', dir], { stdio: ['ignore', 'ignore', 'inherit'] });
  }
  return readFileSync(file);
}

async function check(version) {
  const root = mkdtempSync(join(tmpdir(), `agy-upgrade-${version}-`));
  const home = join(root, 'home');
  mkdirSync(home);
  const problems = [];
  const same = (what, a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${what}: ${JSON.stringify(a).slice(0, 300)} instead of ${JSON.stringify(b).slice(0, 300)}`); };
  let board;
  let hub;
  try {
    // --- the board, with one member
    board = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'k' });
    const url = `http://127.0.0.1:${board.port}`;
    const made = await (await fetch(`${url}/api/admin/members`, { method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ann', email: FAMILY, usageFrom: 0 }) })).json();
    const cfgDir = join(home, '.config', 'agy-family');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'client.json'), JSON.stringify({ url, token: made.token, memberId: made.member.id, expectedEmailHash: hashEmailSha256(FAMILY), joinedAt: 1 }));

    // --- the old client, installed by itself
    const oldDir = join(root, 'old');
    const oldBytes = oldPackage(version);
    for (const f of readNpmTarball(oldBytes)) { const to = join(oldDir, ...f.path.split('/')); mkdirSync(dirname(to), { recursive: true }); writeFileSync(to, f.data); }
    const installer = await import(pathToFileURL(join(oldDir, 'packages', 'cli', 'src', 'managed-install.mjs')).href);
    const launcher = join(cfgDir, 'app', 'launcher.mjs');
    const install = (bytes, label) => { const r = installer.installBuildFromTarball({ home, bytes, label }); if (!r.ok) throw new Error(`installing ${label}: ${r.error}`); };
    install(oldBytes, version);

    // --- who is signed in, and what they do
    let live = FAMILY;
    hub = createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ userStatus: { email: live } })); });
    await new Promise((r) => hub.listen(0, '127.0.0.1', r));
    const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
    put(join(desktopHubDir(home), `hub_${hub.address().port}.json`), JSON.stringify({ httpPort: hub.address().port, csrfToken: 'x', pid: process.pid }));
    const signIn = (email) => {
      live = email;
      put(defaultDesktopAppStoragePaths({ home })[0], JSON.stringify({ 'agy.onboarding.lastLoginUsername': email }));
      const file = defaultIdeStateDbPaths({ home })[0];
      mkdirSync(dirname(file), { recursive: true });
      const s = new DatabaseSync(file);
      s.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
      s.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run('google.google-antigravity', JSON.stringify({ 'antigravity-storage': { 'agy.onboarding.lastLoginUsername': email } }));
      s.close();
      rmSync(join(cfgDir, 'desktop-hub.json'), { force: true }); // remembered for a while; here a switch takes a moment
    };
    const hour = Math.floor(Date.now() / H) * H;
    let nr = 0;
    const chat = (folder, name) => join(home, '.gemini', folder, 'conversations', name + '.db');
    const say = (file, hoursAgo, steps, modelEnum = NEON) => {
      mkdirSync(dirname(file), { recursive: true });
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const ins = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < steps; i++) ins.run(makeStepMetadata({ tsMs: hour - hoursAgo * H + (nr % 900) * 1000, modelEnum, input: 1000 + (nr += 1), output: 100, cacheRead: 0 }));
      db.close();
    };
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'), GEMINI_HOME: join(home, '.gemini'), AGY_FAMILY_NO_AUTO_UPDATE: '1' };
    const sync = async (...more) => {
      try {
        await run(process.execPath, [launcher, 'sync', '--no-probe', ...more], { env, timeout: 60_000 });
      } catch (err) {
        throw new Error(`sync (${readManagedState(home).current.label}): ${String(err.stderr || err.stdout || err.message).trim().slice(0, 300)}`);
      }
    };
    const rows = async () => (await board.db.all('SELECT bucket_hour_ms h, source, model, steps, input_tokens i, output_tokens o FROM usage_buckets ORDER BY h, source, model'))
      .map((r) => [(hour - r.h) / H, r.source, r.model, r.steps, r.i, r.o].join(' '));
    const steps = async () => Number((await board.db.get('SELECT COALESCE(SUM(steps), 0) n FROM usage_buckets')).n);
    // (No hooks in this home: that the board notices is right.)
    const alarms = async () => (await board.db.all("SELECT kind, severity FROM integrity_events WHERE severity <> 'info' AND kind <> 'hook.off'")).map((e) => e.kind + ':' + e.severity);

    // --- a while with the old client
    signIn(FAMILY);
    say(chat('antigravity', 'a'), 5, 5);
    say(chat('antigravity', 'a'), 5, 7, HELIUM);
    say(chat('antigravity', 'a'), 4, 2, NOBODY_KNOWS);
    await sync();
    signIn(OWN);
    say(chat('antigravity', 'mine'), 5, 30);
    say(chat('antigravity', 'mine'), 4, 40, HELIUM);
    say(chat('antigravity', 'mine'), 4, 11, NOBODY_KNOWS);
    await sync();
    signIn(FAMILY);
    say(chat('antigravity', 'b'), 4, 6, HELIUM);
    say(chat('antigravity-ide', 'c'), 3, 4);
    say(chat('antigravity-cli', 'd'), 2, 6);
    say(chat('antigravity', 'gone'), 2, 8);
    await sync();
    const before = await rows();
    same('the old client itself', await steps(), 5 + 7 + 2 + 6 + 4 + 6 + 8);

    // --- the update, by the old client's own installer
    install(newBytes, newVersion);
    same('installed', readManagedState(home).current.label, newVersion);
    await sync();
    same('after the update', await rows(), before);
    await sync('--full');
    same('after a full sync', await rows(), before);
    rmSync(chat('antigravity', 'gone'));
    say(chat('antigravity', 'b'), 2, 3);
    await sync();
    same('three more turns in the hour of a deleted conversation', await steps(), 38 + 3);
    signIn(OWN);
    say(chat('antigravity', 'mine'), 2, 9);
    await sync();
    signIn(FAMILY);
    await sync();
    same('nine turns on the own account', await steps(), 41);
    say(chat('antigravity-ide', 'c'), 0, 2);
    await sync();
    same('two turns in the IDE', await steps(), 43);

    // --- the new build does not start one day: back to the old one, and forward again
    // (Not before 1.0.16: that one reads every conversation anew and does not know Helium by name, so it takes the own
    // account's part of it for new. It would need a build that passed its own test and then stops starting.)
    if (compareLocalLabels(version, '1.0.16') >= 0) {
      const now = await rows();
      install(oldBytes, version);
      await sync();
      same('back on the old client', await rows(), now);
      install(newBytes, newVersion);
      await sync();
      same('and on the new one again', await rows(), now);
    }
    say(chat('antigravity', 'b'), 0, 1);
    await sync();
    same('one more turn', await steps(), 44);
    same('alarms on the board', await alarms(), []);
  } catch (err) {
    problems.push(String(err?.message || err));
  } finally {
    hub?.closeAllConnections?.();
    hub?.close();
    await board?.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left in the temp folder */ }
  }
  return { version, problems };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await Promise.all(FROM.map(check));
  for (const r of results) console.log(r.problems.length ? `✗ ${r.version} → ${newVersion}\n    ${r.problems.join('\n    ')}` : `✓ ${r.version} → ${newVersion}: every hour unchanged`);
  process.exit(results.some((r) => r.problems.length) ? 1 : 0);
}
