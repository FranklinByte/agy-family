// Our own hook entry is kept working after an update, and names a Node.js path that lasts (1.0.17).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { hashEmailSha256 } from '../packages/core/src/index.mjs';
import { hookCommandTarget } from '../packages/cli/src/diagnostics.mjs';
import { buildHookCommand, installAntigravityIntegration } from '../packages/cli/src/hook.mjs';
import { hookCommandExecutable, refreshOwnHooks, stableNodePath } from '../packages/cli/src/hook-upkeep.mjs';
import { wakePendingSync } from '../packages/cli/src/pending-sync.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const CELLAR = '/opt/homebrew/Cellar/node/24.11.1/bin/node';
const OPT = '/opt/homebrew/opt/node/bin/node';
// A made-up disk: the paths that exist and what they really are.
const disk = (links) => ({ exists: (p) => p in links || existsSync(p), realpath: (p) => { if (!(p in links)) throw new Error('ENOENT'); return links[p]; } });

test('Homebrew\'s versioned Node.js path becomes the lasting one, only when that is the same program', () => {
  assert.equal(stableNodePath(CELLAR, disk({ [CELLAR]: CELLAR, [OPT]: CELLAR })), OPT);
  assert.equal(stableNodePath('/usr/local/Cellar/node@22/22.13.0/bin/node', disk({ '/usr/local/Cellar/node@22/22.13.0/bin/node': 'a', '/usr/local/opt/node@22/bin/node': 'a' })), '/usr/local/opt/node@22/bin/node');
  assert.equal(stableNodePath(CELLAR, disk({ [CELLAR]: CELLAR, [OPT]: '/opt/homebrew/Cellar/node/25.0.0/bin/node' })), CELLAR);
  assert.equal(stableNodePath(CELLAR, disk({ [CELLAR]: CELLAR })), CELLAR);
  for (const other of ['C:\\Program Files\\nodejs\\node.exe', '/usr/bin/node', '/Users/x/.nvm/versions/node/v24.1.0/bin/node', '']) assert.equal(stableNodePath(other), other);
});

test('the program in a hook command is read back exactly, in both forms', () => {
  for (const [exe, platform] of [['C:\\Program Files\\nodejs\\node.exe', 'win32'], ['C:\\nodejs\\node.exe', 'win32'], [CELLAR, 'darwin'], ["/home/o'neil/node", 'linux']]) {
    assert.equal(hookCommandExecutable(buildHookCommand(exe, platform === 'win32' ? 'C:\\a\\app\\launcher.mjs' : '/a/app/launcher.mjs', 'stop', platform), platform), exe);
  }
  assert.equal(hookCommandExecutable('powershell -File x.ps1', 'win32'), '');
  assert.equal(hookCommandExecutable('node x.mjs', 'linux'), '');
});

function setup(t, entry, others = { theirs: { Stop: [{ type: 'command', command: 'x' }] } }) {
  const dir = mkdtempSync(join(tmpdir(), 'agf-upkeep-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, '.config', 'agy-family', 'app');
  mkdirSync(app, { recursive: true });
  const launcher = join(app, 'launcher.mjs');
  writeFileSync(launcher, '');
  const hooksFile = join(dir, 'hooks.json');
  writeFileSync(hooksFile, JSON.stringify({ ...others, 'agy-family': entry }));
  return { launcher, hooksFile, read: () => JSON.parse(readFileSync(hooksFile, 'utf8')) };
}
const entryOf = (node, cli, extra = {}) => ({
  PreInvocation: [{ type: 'command', command: buildHookCommand(node, cli, 'pre-invocation', 'darwin'), timeout: 15 }],
  Stop: [{ type: 'command', command: buildHookCommand(node, cli, 'stop', 'darwin'), timeout: 5 }],
  ...extra,
});
const refresh = (s, links) => refreshOwnHooks({ hooksFile: s.hooksFile, launcher: s.launcher, buildCommand: buildHookCommand, executable: OPT, platform: 'darwin', ...disk(links) });

test('our entry gets the lasting Node.js path and the launcher; everything else in the file stays', (t) => {
  const s = setup(t, entryOf(CELLAR, '/opt/homebrew/lib/node_modules/agy-family/packages/cli/bin/agy-family.mjs', { enabled: true }));
  assert.equal(refresh(s, { [CELLAR]: CELLAR, [OPT]: CELLAR }), true);
  const now = s.read();
  assert.deepEqual(now, { theirs: { Stop: [{ type: 'command', command: 'x' }] }, 'agy-family': entryOf(OPT, s.launcher, { enabled: true }) });
  assert.deepEqual([hookCommandTarget(now['agy-family'].PreInvocation[0].command), hookCommandTarget(now['agy-family'].Stop[0].command)], ['launcher', 'launcher'], 'what the self-check reports');
  assert.equal(refresh(s, { [CELLAR]: CELLAR, [OPT]: CELLAR }), false, 'nothing left to do');
});

test('a Node.js that is gone is replaced by the one running now; one that is there is kept', (t) => {
  const s = setup(t, entryOf(CELLAR, '/x/app/launcher.mjs'));
  const newer = '/opt/homebrew/Cellar/node/25.0.0/bin/node';
  assert.equal(refresh(s, { [OPT]: newer, [newer]: newer }), true);
  assert.equal(hookCommandExecutable(s.read()['agy-family'].Stop[0].command, 'darwin'), OPT);
  const nvm = '/Users/x/.nvm/versions/node/v24.1.0/bin/node';
  const kept = setup(t, entryOf(nvm, '/x/app/launcher.mjs'));
  assert.equal(refresh(kept, { [nvm]: nvm, [OPT]: newer }), true, 'only the launcher path changed');
  assert.equal(hookCommandExecutable(kept.read()['agy-family'].Stop[0].command, 'darwin'), nvm);
});

test('an entry that is switched off, taken apart, or not ours is never touched', (t) => {
  const links = { [CELLAR]: CELLAR, [OPT]: CELLAR };
  const full = entryOf(CELLAR, '/x/app/launcher.mjs');
  const cases = {
    off: { ...full, enabled: false },
    'no guard': { Stop: full.Stop },
    'guard replaced': { ...full, PreInvocation: [{ type: 'command', command: 'true' }] },
    'pointing elsewhere': entryOf(CELLAR, '/tmp/mine.mjs'),
    'events swapped': { PreInvocation: full.Stop, Stop: full.PreInvocation },
    'something added': { ...full, Stop: [...full.Stop, { type: 'command', command: 'y' }] },
  };
  for (const [name, entry] of Object.entries(cases)) {
    const s = setup(t, entry);
    const before = readFileSync(s.hooksFile, 'utf8');
    assert.equal(refresh(s, links), false, name);
    assert.equal(readFileSync(s.hooksFile, 'utf8'), before, name);
  }
  const none = setup(t, undefined);
  assert.equal(refresh(none, links), false);
  writeFileSync(none.hooksFile, '{ not json');
  assert.equal(refresh(none, links), false);
  assert.equal(readFileSync(none.hooksFile, 'utf8'), '{ not json');
  const noLauncher = setup(t, full);
  rmSync(noLauncher.launcher);
  assert.equal(refresh(noLauncher, links), false, 'the self-managed install is not there');
});

test('the background worker of an installed build does it, then reports the turn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-upkeep-run-'));
  t.after(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} });
  const app = join(home, '.config', 'agy-family', 'app');
  const build = join(app, 'builds', 'test');
  // Only the client's own two packages: an installed build must start without the board's.
  for (const p of ['cli', 'core']) {
    cpSync(fileURLToPath(new URL(`../packages/${p}`, import.meta.url)), join(build, 'packages', p), { recursive: true, filter: (f) => !f.endsWith('oauth-client.json') });
  }
  const launcher = join(app, 'launcher.mjs');
  cpSync(join(build, 'packages', 'cli', 'bin', 'launch.mjs'), launcher);
  const chats = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(chats, { recursive: true });
  const db = new DatabaseSync(join(chats, 'a.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now() - 60_000 }));
  db.close();
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ email: 'fam@example.com' }));

  const bodies = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    res.setHeader('content-type', 'application/json');
    if (!parts.length) { res.statusCode = 404; res.end('{}'); return; } // no newer build here
    const body = JSON.parse(Buffer.concat(parts));
    bodies.push(body);
    res.end(JSON.stringify({ ok: true, acceptedBuckets: body.buckets.length, syncedAt: Date.now(), usageThroughAt: body.usageThroughAt, member: { id: 'm1', lock: { locked: false } } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const cfg = { url: origin, token: 'agf_t', memberId: 'm1', expectedEmailHash: hashEmailSha256('fam@example.com'), joinedAt: 1 };
  writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify(cfg));
  const hooksFile = join(home, '.gemini', 'config', 'hooks.json');
  mkdirSync(join(hooksFile, '..'), { recursive: true });
  const npmCopy = join(home, 'node_modules', 'agy-family', 'packages', 'cli', 'bin', 'agy-family.mjs');
  const command = (arg, cli) => [{ type: 'command', command: buildHookCommand(process.execPath, cli, arg), timeout: 9 }];
  writeFileSync(hooksFile, JSON.stringify({ 'agy-family': { PreInvocation: command('pre-invocation', npmCopy), Stop: command('stop', npmCopy) } }));

  let worker;
  wakePendingSync({ home, cfg, cliPath: 'x', enqueue: true, spawnFn: (_e, a) => { worker = a[2]; return { pid: process.pid, unref() {} }; } });
  const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
  await promisify(execFile)(process.execPath, ['--import', preload, join(build, 'packages', 'cli', 'bin', 'agy-family.mjs'), 'drain-pending', worker], {
    env: { ...process.env, ORCA_USER_DATA_PATH: join(home, 'orca'), T3CODE_HOME: join(home, '.t3'), GEMINI_HOME: join(home, '.gemini'), USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: origin },
    timeout: 40_000,
  });
  assert.deepEqual(JSON.parse(readFileSync(hooksFile, 'utf8')), { 'agy-family': { PreInvocation: command('pre-invocation', launcher), Stop: command('stop', launcher) } });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].buckets.length, 1);
  assert.deepEqual(bodies[0].client.diag.hooks, { pre: 'launcher', stop: 'launcher' });
  assert.ok(existsSync(join(home, '.config', 'agy-family', 'app-accounts.json')), 'the account was settled');
});

test('a new installation names the lasting path from the start (real folders and links)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-upkeep-brew-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const prefix = join(home, 'brew').replace(/\\/g, '/');
  mkdirSync(`${prefix}/Cellar/node/24.11.1/bin`, { recursive: true });
  writeFileSync(`${prefix}/Cellar/node/24.11.1/bin/node`, '');
  mkdirSync(`${prefix}/opt`);
  symlinkSync(`${prefix}/Cellar/node/24.11.1`, `${prefix}/opt/node`, 'junction');
  installAntigravityIntegration({ home, executable: `${prefix}/Cellar/node/24.11.1/bin/node`, cliPath: '/x/app/launcher.mjs', platform: 'darwin' });
  const entry = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'hooks.json'), 'utf8'))['agy-family'];
  for (const event of ['PreInvocation', 'Stop']) assert.equal(hookCommandExecutable(entry[event][0].command, 'darwin'), `${prefix}/opt/node/bin/node`);
});
