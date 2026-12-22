import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODE_FP_ROOTS, codeFingerprint, fingerprintBuildDir, isFingerprintedPath } from '../packages/core/src/code-fingerprint.mjs';
import { collectCodeIntegrity, hookCommandTarget } from '../packages/cli/src/diagnostics.mjs';
import { summarizeByMember } from '../packages/server-core/src/stats/quota-audit.mjs';
import { assessClientDevice } from '../packages/core/src/device-health.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

test('the code fingerprint is the same for the release files and the installed folder, and changes with an edit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agf-fp-'));
  try {
    const files = [
      { path: 'packages/cli/src/hook.mjs', data: Buffer.from('export const stop = true;\r\n') },
      { path: 'packages/core/src/account.mjs', data: Buffer.from('export const a = 1;\n') },
      { path: 'packages/core/src/oauth-client.json', data: Buffer.from('{"x":1}') },
      { path: 'packages/server-core/src/index.mjs', data: Buffer.from('server code is not part of it') },
      { path: 'README.md', data: Buffer.from('not code') },
    ];
    for (const f of files) write(dir, f.path, f.data);
    const fp = codeFingerprint(files);
    assert.match(fp, /^[a-f0-9]{16}$/);
    assert.equal(fingerprintBuildDir(dir), fp);
    // Only the client's own code counts.
    write(dir, 'packages/server-core/src/index.mjs', 'changed');
    write(dir, 'README.md', 'changed');
    assert.equal(fingerprintBuildDir(dir), fp);
    // One edited line in the client does not.
    write(dir, 'packages/cli/src/hook.mjs', 'export const stop = false;\r\n');
    assert.notEqual(fingerprintBuildDir(dir), fp);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the client reports its code fingerprint, whether the launcher is its own, and where the hooks point', () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-int-'));
  try {
    const app = join(home, '.config', 'agy-family', 'app');
    write(app, 'builds/1.0.13/packages/cli/bin/launch.mjs', 'launcher v13');
    write(app, 'builds/1.0.13/packages/core/src/a.mjs', 'core');
    write(app, 'current.json', JSON.stringify({ current: { label: '1.0.13', dir: '1.0.13' }, previous: null, switchedAt: 1 }));
    write(app, 'launcher.mjs', 'launcher v13');
    const launcherUrl = Buffer.from('file:///C:/Users/x/.config/agy-family/app/launcher.mjs').toString('base64');
    write(home, '.gemini/config/hooks.json', JSON.stringify({ 'agy-family': {
      PreInvocation: [{ command: `node -e "process.argv=['node','agy-family','hook-run','pre-invocation'];import(Buffer.from('${launcherUrl}','base64').toString())"` }],
      Stop: [{ command: 'node /home/x/.config/agy-family/app/launcher.mjs hook-run stop' }],
    } }));
    const ok = collectCodeIntegrity(home);
    assert.equal(ok.code, fingerprintBuildDir(join(app, 'builds', '1.0.13')));
    assert.equal(ok.launcher, true);
    assert.deepEqual(ok.hooks, { pre: 'launcher', stop: 'launcher' });

    write(app, 'launcher.mjs', 'patched launcher');
    write(home, '.gemini/config/hooks.json', JSON.stringify({ 'agy-family': { PreInvocation: [{ command: 'node C:/tmp/my-own-hook.mjs' }], Stop: [] } }));
    const bad = collectCodeIntegrity(home);
    assert.equal(bad.launcher, false);
    assert.deepEqual(bad.hooks, { pre: 'other', stop: 'missing' });
    assert.equal(hookCommandTarget(''), 'missing');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a modified client or a switched-off hook becomes evidence on the board, once a day per device', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = Date.UTC(2026, 11, 15, 2, 0, 0);
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', email: 'ann@example.com', quotaPct: 25 } });
  await db.run('INSERT INTO client_build_fps (label, code_fp, seen_at) VALUES (?, ?, ?)', ['1.0.13', 'aaaaaaaaaaaaaaaa', now]);
  const sync = (diag) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId: 'dev_ann_00001', client: { kind: 'cli', version: '1.0.13', diag: { v: 1, build: '1.0.13', channel: 'stable', managed: true, autoUpdate: true, acct: { status: 'verified', primary: 'desktop-hub', src: [] }, ...diag } },
      account: { emailHash: hashEmailSha256('ann@example.com'), status: 'verified' }, buckets: [] },
  });
  const events = async () => (await call('/api/admin/overview', { headers: { 'X-Admin-Key': 'k' } })).integrityEvents
    .filter((e) => e.member_id === ann.member.id).map((e) => e.kind).sort();
  const storedDiag = async () => JSON.parse((await db.get('SELECT diag_json FROM device_diagnostics WHERE member_id = ?', [ann.member.id])).diag_json);

  await sync({ code: 'aaaaaaaaaaaaaaaa', launcher: true, hook: true, hooks: { pre: 'launcher', stop: 'launcher' } });
  assert.deepEqual(await events(), []);
  assert.equal((await storedDiag()).codeOk, true);

  now += 60_000;
  // A client cannot vouch for itself: codeOk is the board's own verdict.
  await sync({ code: 'bbbbbbbbbbbbbbbb', codeOk: true, launcher: true, hook: true, hooks: { pre: 'launcher', stop: 'launcher' } });
  assert.deepEqual(await events(), ['client.modified']);
  const d = await storedDiag();
  assert.equal(d.codeOk, false);
  const notes = assessClientDevice({ version: '1.0.13', lastSeenAt: now, diag: d }, { stableLabel: '1.0.13', now, lang: 'zh' }).issues.map((i) => i.text);
  assert.ok(notes.includes('客户端代码与发布版本不一致，可能被修改过'));

  now += 60_000;
  await sync({ code: 'bbbbbbbbbbbbbbbb', launcher: true, hook: false });
  await sync({ code: 'bbbbbbbbbbbbbbbb', launcher: true, hook: true, hooks: { pre: 'other', stop: 'launcher' } });
  assert.deepEqual(await events(), ['client.modified', 'hook.off'], 'one record per device, kind and day');

  // A release the board has never seen is not judged.
  now += 2 * 86_400_000;
  await call('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId: 'dev_ann_00001', client: { kind: 'cli', version: '1.0.14', diag: { v: 1, build: '1.0.14', acct: {}, code: 'cccccccccccccccc' } }, account: { emailHash: hashEmailSha256('ann@example.com'), status: 'verified' }, buckets: [] } });
  assert.equal((await storedDiag()).codeOk, undefined);
});

test('unclaimed drops are summed up per member by where their devices were', () => {
  const members = [{ id: 'a', name: 'Ann', role: 'member' }, { id: 'b', name: 'Bob', role: 'member' }, { id: 'c', name: 'Cho', role: 'member' }];
  const person = (memberId, name, kinds) => ({ memberId, name, devices: kinds.map((kind) => ({ kind })) });
  const pools = [
    { stretches: [
      { status: 'unclaimed', unclaimedPct: 4, people: [person('a', 'Ann', ['other-account']), person('b', 'Bob', ['clean']), person('c', 'Cho', [])] },
      { status: 'unclaimed', unclaimedPct: 6, people: [person('a', 'Ann', ['other-account', 'clean']), person('b', 'Bob', ['silent'])] },
      { status: 'waiting', unclaimedPct: 9, people: [person('a', 'Ann', ['other-account']), person('b', 'Bob', ['pending'])] },
    ] },
    { stretches: [{ status: 'unclaimed', unclaimedPct: 1.5, people: [person('a', 'Ann', ['reported']), person('b', 'Bob', ['clean'])] }] },
  ];
  const [ann, bob, cho] = summarizeByMember(members, pools);
  assert.deepEqual(ann, { memberId: 'a', name: 'Ann', role: 'member', stretches: 3, unclaimedPct: 11.5, otherAccount: { n: 2, pct: 10 }, silent: { n: 0, pct: 0 }, reported: 1, clean: 0 });
  assert.deepEqual(bob, { memberId: 'b', name: 'Bob', role: 'member', stretches: 3, unclaimedPct: 11.5, otherAccount: { n: 0, pct: 0 }, silent: { n: 1, pct: 6 }, reported: 0, clean: 2 });
  // Without any device the board knows nothing about what they did: out of touch.
  assert.deepEqual([cho.stretches, cho.silent, cho.clean], [1, { n: 1, pct: 4 }, 0]);
});

test('an untouched client that npm installed passes although npm changed a line ending; anything else does not', async () => {
  const { isReleaseCode } = await import('../packages/server-core/src/client-download.mjs');
  assert.equal(isReleaseCode('2c96ee1e53257808', '2c96ee1e53257808'), true);
  assert.equal(isReleaseCode('2c96ee1e53257808', '7a718f20e102661c'), true, '1.0.19 as npm writes it');
  assert.equal(isReleaseCode('2c96ee1e53257808', '7829a36d79ac310d'), false, 'the npm copy of another release');
  assert.equal(isReleaseCode('2c96ee1e53257808', 'bbbbbbbbbbbbbbbb'), false);
  assert.equal(isReleaseCode('', ''), false);
  assert.equal(isReleaseCode('aaaaaaaaaaaaaaaa', undefined), false);
});

test('the client code has one line ending, so npm installs exactly what the release was fingerprinted from', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const withCrlf = [];
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = rel + '/' + e.name;
      if (e.isDirectory()) walk(child);
      else if (isFingerprintedPath(child) && readFileSync(join(root, child)).includes('\r\n')) withCrlf.push(child);
    }
  };
  for (const r of CODE_FP_ROOTS) walk(r);
  assert.deepEqual(withCrlf, []);
});
