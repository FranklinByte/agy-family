// Device status on the board: which member devices still need the family build, and what the owner is told.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { assessClientDevice } from '../packages/core/src/device-health.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { renderDashboardHtml } from '../packages/server-core/src/ui.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const HOUR = 3600 * 1000;

test('one device: upstream, behind, broken, wrong account, idle, fine', () => {
  const opts = { stableLabel: '0.7.4-local.6', now: NOW };
  const seen = NOW - 5 * 60_000;

  const upstream = assessClientDevice({ version: '0.7.4', lastSeenAt: seen }, opts);
  assert.equal(upstream.state, 'old');
  assert.equal(upstream.family, false);
  assert.ok(upstream.issues[0].text.includes('原版客户端（v0.7.4）'));
  assert.equal(assessClientDevice({ version: '', lastSeenAt: seen }, opts).state, 'old', 'no version reported = not ours');

  const behind = assessClientDevice({ version: '0.7.4-local.5', lastSeenAt: seen }, opts);
  assert.equal(behind.state, 'behind');
  assert.deepEqual(behind.issues.map((i) => i.level), ['warn']);
  assert.ok(behind.issues[0].text.includes('v0.7.4-local.6'));

  assert.deepEqual(assessClientDevice({ version: '0.7.4-local.6', lastSeenAt: seen }, opts), { state: 'ok', family: true, behind: false, idle: false, issues: [] });
  // A canary device ahead of stable is fine; an unknown stable label never flags anything as behind.
  assert.equal(assessClientDevice({ version: '0.7.4-local.7', lastSeenAt: seen }, opts).state, 'ok');
  assert.equal(assessClientDevice({ version: '0.7.4-local.2', lastSeenAt: seen }, { now: NOW }).state, 'ok');
  assert.equal(assessClientDevice({ version: '0.7.4-local.9', lastSeenAt: seen }, { stableLabel: '0.8.0-local.1', now: NOW }).state, 'behind');

  // Plain version numbers: 1.0.0 and up is a family build; first-generation builds are behind any of them.
  const plainOpts = { stableLabel: '1.0.1', now: NOW };
  assert.equal(assessClientDevice({ version: '1.0.1', lastSeenAt: seen }, plainOpts).state, 'ok');
  assert.equal(assessClientDevice({ version: '1.0.0', lastSeenAt: seen }, plainOpts).state, 'behind');
  assert.equal(assessClientDevice({ version: '1.0.10', lastSeenAt: seen }, { stableLabel: '1.0.9', now: NOW }).state, 'ok');
  assert.equal(assessClientDevice({ version: '0.7.4-local.6', lastSeenAt: seen }, plainOpts).state, 'behind');
  assert.equal(assessClientDevice({ version: '0.7.5', lastSeenAt: seen }, plainOpts).state, 'old', 'upstream stays at 0.x');

  // Self-check details (owner's view only).
  const broken = assessClientDevice({ version: '0.7.4-local.5', lastSeenAt: seen, diag: { updErr: 'disk full', pending: '0.7.4-local.6', hook: false } }, opts);
  assert.equal(broken.state, 'bad');
  assert.ok(broken.issues.some((i) => i.text.includes('自动更新失败：disk full（待装 v0.7.4-local.6）')));
  assert.ok(broken.issues.some((i) => i.text.includes('hook 未启用')));

  const wrongAccount = assessClientDevice(
    { version: '0.7.4-local.6', lastSeenAt: seen, diag: { acct: { status: 'mismatch', src: [{ s: 'ide-state', m: false }, { s: 'desktop-app-storage', m: true }] } } },
    opts,
  );
  assert.equal(wrongAccount.state, 'warn');
  assert.ok(wrongAccount.issues[0].text.includes('不一致的登录记录：ide-state'));
  assert.equal(assessClientDevice({ version: '0.7.4-local.6', lastSeenAt: seen, accountStatus: 'mismatch' }, opts).state, 'warn');
  // "Cannot read the account" is a note, not a problem.
  assert.equal(assessClientDevice({ version: '0.7.4-local.6', lastSeenAt: seen, diag: { acct: { status: 'unknown' } } }, opts).state, 'ok');

  // A device nobody has used for a week is listed but not nagged about, even on the upstream client.
  const idle = assessClientDevice({ version: '0.7.4', lastSeenAt: NOW - 8 * 24 * HOUR }, opts);
  assert.equal(idle.state, 'idle');
  assert.equal(assessClientDevice({ version: '0.7.4-local.6', lastSeenAt: NOW - 3 * 24 * HOUR }, opts).issues[0].level, 'note');

  assert.ok(assessClientDevice({ version: '0.7.4', lastSeenAt: seen }, { ...opts, lang: 'en' }).issues[0].text.startsWith('Still on the upstream client'));
});

test('the board and the console receive what the status views need', async () => {
  const REPO = 'owner/family-client';
  const fetchFn = async (url) => {
    if (String(url).includes('/download/')) return new Response('{"name":"agy-family","version":"0.7.4","build":6}', { status: 200 });
    return new Response('{}', { status: 200 });
  };
  const app = createApp({
    db: createSqliteAdapter(':memory:'),
    adminKey: 'device-health-test-key',
    publicBaseUrl: 'https://board.example.com',
    envDefaults: { clientReleaseRepo: REPO },
    fetchFn,
    nowFn: () => NOW,
  });
  const ADMIN = { 'X-Admin-Key': 'device-health-test-key' };
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(new Request(`https://board.example.com${path}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const member = await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Alice' } })).json();
  await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Bob' } });
  const sync = (deviceId, version) =>
    req('/api/sync', { method: 'POST', headers: { Authorization: `Bearer ${member.token}` }, body: { deviceId, client: { kind: 'cli', version }, buckets: [] } });
  assert.equal((await sync('dev_alice_windows1', '0.7.4')).status, 200);
  assert.equal((await sync('dev_alice_linux001', '0.7.4-local.6')).status, 200);

  // Owner's view: waits for the release manifest, so the newest build is known on the first open.
  const overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  assert.deepEqual([overview.clientBuilds.stable, overview.clientBuilds.canary], ['0.7.4-local.6', '0.7.4-local.6']);
  const alice = overview.members.find((m) => m.name === 'Alice');
  assert.deepEqual(alice.devices.map((d) => d.clientVersion).sort(), ['0.7.4', '0.7.4-local.6']);
  assert.deepEqual(overview.members.find((m) => m.name === 'Bob').devices, []);

  // Public board: every device of a member with its version, plus the newest stable label.
  const board = await (await req('/api/board')).json();
  assert.equal(board.clientBuilds.stable, '0.7.4-local.6');
  const boardAlice = board.members.find((m) => m.name === 'Alice');
  assert.deepEqual(boardAlice.recentDevices.map((d) => d.clientVersion).sort(), ['0.7.4', '0.7.4-local.6']);
  const states = boardAlice.recentDevices.map((d) => assessClientDevice({ version: d.clientVersion, lastSeenAt: d.lastSeenAt }, { stableLabel: board.clientBuilds.stable, now: NOW }).state).sort();
  assert.deepEqual(states, ['ok', 'old']);
});

test('the page carries the device status views and its script still parses', () => {
  const html = renderDashboardHtml({ boardTitle: 'Devices' });
  for (const id of ['deviceHealthBanner', 'adminDeviceHealth']) assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new vm.Script(script));
  for (const fn of ['function renderClientStateTag(', 'function renderAdminDeviceHealth(', 'function renderDeviceHealthBanner(', 'const assessClientDevice = function assessClientDevice(']) {
    assert.ok(script.includes(fn), `missing ${fn}`);
  }
  assert.doesNotMatch(html, /text-overflow\s*:\s*ellipsis/i);
});

test('a device that is behind: updating by itself, stuck for days, or needing a manual update', () => {
  const DAY = 24 * HOUR;
  const opts = { stableLabel: '1.0.8', now: NOW };
  // Just released: nothing to do.
  const fresh = assessClientDevice({ version: '1.0.7', lastSeenAt: NOW - HOUR }, { ...opts, stableSince: NOW - 2 * HOUR });
  assert.deepEqual([fresh.state, fresh.manual, fresh.staleDays], ['behind', undefined, undefined]);
  // Kept syncing for three days after the release without updating: worth a look.
  const stuck = assessClientDevice({ version: '1.0.7', lastSeenAt: NOW - HOUR }, { ...opts, stableSince: NOW - 3 * DAY - 2 * HOUR });
  assert.deepEqual([stuck.state, stuck.staleDays], ['warn', 3]);
  assert.ok(stuck.issues[0].text.includes('3 天'));
  // Not used since the release: simply waiting for its next use, however long ago that release was.
  const unused = assessClientDevice({ version: '1.0.7', lastSeenAt: NOW - 4 * DAY }, { ...opts, stableSince: NOW - 3 * DAY });
  assert.deepEqual([unused.state, unused.staleDays], ['behind', undefined]);
  // Auto-update switched off (the public board only gets this one flag; admin views get the whole self-check).
  for (const device of [{ autoUpdateOff: true }, { diag: { autoUpdate: false } }]) {
    const manual = assessClientDevice({ version: '1.0.7', lastSeenAt: NOW - HOUR, ...device }, opts);
    assert.deepEqual([manual.state, manual.manual], ['warn', true]);
    assert.equal(manual.issues.filter((i) => i.text.includes('自动更新')).length, 1, 'said once, not twice');
    assert.ok(manual.issues[0].text.includes('agy-family update'));
  }
  // Off but already current: nothing about a manual update.
  assert.equal(assessClientDevice({ version: '1.0.8', lastSeenAt: NOW - HOUR, autoUpdateOff: true }, opts).manual, undefined);
});

test('board tags: the name speaks for the device in use, other devices that need something are named', async () => {
  const { SCRIPT_DEVICES } = await import('../packages/server-core/src/ui/script-devices.mjs');
  // The script also wires a click handler at load: a stand-in document is enough.
  const document = { getElementById: () => ({ addEventListener() {} }), addEventListener() {} };
  const ctx = vm.createContext({ lang: 'zh', esc: (s) => String(s), assessClientDevice, document });
  vm.runInContext(SCRIPT_DEVICES, ctx);
  const now = Date.now();
  const d = { clientBuilds: { stable: '1.0.15' } };
  const dev = (tag, clientVersion, agoMs) => ({ tag, clientVersion, lastSeenAt: now - agoMs });
  const render = (devices, lastDeviceTag) => {
    const m = { lastSeenAt: now, lastDeviceTag, recentDevices: devices };
    return { name: ctx.renderClientStateTag(m, d), chip: ctx.renderDeviceLagChip(m, d) };
  };

  // In use on the new build, a spare machine not opened since the release: no old version next to the name.
  const spare = render([dev('#912d', '1.0.15', 60_000), dev('#0ae1', '1.0.13', 36 * HOUR)], '#912d');
  assert.match(spare.name, /class="ver-quiet mono"[^>]*>v1\.0\.15</);
  assert.equal(spare.name.replace(/<[^>]+>/g, ''), 'v1.0.15', 'visible text: the version only');
  assert.match(spare.name, /title="#912d v1\.0\.15（最新） \| #0ae1 v1\.0\.13（待更新） · 最新版 v1\.0\.15"/);
  assert.match(spare.chip, /ntag-warn[^>]*>#0ae1 待更新</);
  assert.match(spare.chip, /title="#0ae1 还是 v1\.0\.13，最新是 v1\.0\.15"/);

  // The device in use is the one behind: the name says so, the device row has nothing to add.
  const inUse = render([dev('#912d', '1.0.13', 60_000), dev('#0ae1', '1.0.15', 36 * HOUR)], '#912d');
  assert.match(inUse.name, /ntag-warn[^>]*>v1\.0\.13 · 待更新</);
  assert.equal(inUse.chip, '');

  // One device, behind.
  const single = render([dev('#912d', '1.0.13', 60_000)], '#912d');
  assert.match(single.name, />v1\.0\.13 · 待更新</);
  assert.equal(single.chip, '');

  // A second machine still on the upstream client is named in red; two behind are listed together.
  const mixed = render([dev('#912d', '1.0.15', 60_000), dev('#aaaa', '0.7.4', HOUR), dev('#bbbb', '1.0.14', HOUR), dev('#cccc', '1.0.13', 2 * HOUR)], '#912d');
  assert.match(mixed.chip, /ntag-over[^>]*>#aaaa 是原版 · 需换新版</);
  assert.match(mixed.chip, /ntag-warn[^>]*>#bbbb、#cccc 待更新</);

  // A machine unseen for over a week is left out; everything current shows just the version.
  assert.equal(render([dev('#912d', '1.0.15', 60_000), dev('#0ae1', '1.0.13', 8 * 24 * HOUR)], '#912d').chip, '');
  const current = render([dev('#912d', '1.0.15', 60_000), dev('#0ae1', '1.0.15', HOUR)], '#912d');
  assert.match(current.name, /class="ver-quiet mono"[^>]*>v1\.0\.15</);
  assert.equal(current.chip, '');
});
