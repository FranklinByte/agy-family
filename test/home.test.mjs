// The page members land on: the answer it gives for each situation, the self-check, and what visitors do not receive.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { SCRIPT_HOME } from '../packages/server-core/src/ui/script-home.mjs';
import { renderDashboardHtml } from '../packages/server-core/src/ui.mjs';
import { checkDevice, withoutSuspects } from '../packages/server-core/src/self-check.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const DAY = 864e5;
const now = Date.now();
const RESET = now + 4 * DAY;
function home({ me = '', lang = 'zh' } = {}) {
  const el = { innerHTML: '', firstChild: null, contains: () => false, addEventListener() {}, open: false };
  const ctx = vm.createContext({
    lang, myMemberId: me, console, Date, Math, Number, Object, Array, Infinity, String, isFinite, lastBoardData: null, expandedMemberId: null,
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'), fmtAgo: () => '3 小时前', FAM_ICON_SVG: { gemini: '', claude: '' },
    ownerLast: (l) => [...l].sort((a, b) => Number(a.quotaImmune || false) - Number(b.quotaImmune || false)), compareSemver: (a, b) => (a === b ? 0 : a < b ? -1 : 1),
    document: { getElementById: (id) => (id === 'home' ? el : null), addEventListener() {}, activeElement: null }, localStorage: { setItem() {} },
  });
  vm.runInContext(SCRIPT_HOME, ctx);
  return { ctx, render: (d) => { ctx.renderHome(d); return el.innerHTML; } };
}
const key = (i) => new Date(now - i * DAY + 8 * 36e5).toISOString().slice(0, 10);
const pool = (used, extra = {}) => ({ available: true, memberQuotaPct: 25, memberPoolPct: used, poolConsumedPct: 40, poolRemainingPct: 60, resetAt: RESET, cycleStartMs: RESET - 7 * DAY, daily: {}, audit: {}, ...extra });
const member = (name, g, c, extra = {}) => ({ id: name, name, color: '#123', quotaPct: 25, subscriptionUsage: { gemini: g, thirdParty: c }, lock: { locked: false }, recentDevices: [], accountStatus: 'verified', ...extra });
const data = (members, extra = {}) => ({ summary: { quotaMode: 'subscription' }, rules: { timezoneOffsetMin: 480 }, members, clientBuilds: { stable: '1.0.17' }, viewer: {}, ...extra });
const answer = (m, extra) => { const h = home({ me: m.name }).render(data([m, member('Other', pool(1), pool(1))], extra)); return [/<h2>(.*?)<\/h2>/.exec(h)[1], /<\/h2><p>(.*?)<\/p>/.exec(h)[1], h]; };

test('the first line answers: can I go on using it, and until when', () => {
  let [t, b] = answer(member('Ann', pool(5, { daily: { [key(1)]: 2 } }), pool(0)));
  assert.equal(t, '放心用');
  assert.match(b, /够用到.* 重置/);
  [t, b] = answer(member('Ann', pool(27, {}), pool(0), { lock: { locked: true, source: 'auto-quota', lockedPools: ['gemini'], until: RESET } }));
  assert.equal(t, '你这周的 Gemini 用完了');
  assert.match(b, /自动恢复。Claude 还能接着用/);
  [t, b] = answer(member('Ann', pool(1), pool(1), { lock: { locked: true, source: 'manual', reason: '周末再说' } }));
  assert.equal(t, '管理员暂停了你的使用');
  assert.match(b, /周末再说/);
  [t, b] = answer(member('Ann', pool(1), pool(21)));
  assert.equal(t, '你的 Claude 快用完了');
  assert.match(b, /还能用 4%/);
  [t] = answer(member('Ann', pool(12, { daily: { [key(0)]: 6, [key(1)]: 6 } }), pool(0)));
  assert.equal(t, '照这几天的用法，Gemini 撑不到重置');
  [t, b] = answer(member('Ann', pool(1), pool(1, { poolConsumedPct: 95, poolRemainingPct: 5 })));
  assert.equal(t, '全车的 Claude 快见底了', 'an unused share is no use when the pool is empty');
  [t] = answer(member('Own', pool(0), pool(0), { quotaImmune: true }));
  assert.equal(t, '你是主号，不设份额');
});

test('a visitor who has not said who they are is asked once, and still sees the whole family', () => {
  const h = home().render(data([member('Ann', pool(5), pool(0)), member('Ben', pool(3), pool(2))]));
  assert.match(h, /你是哪位？/);
  assert.match(h, /data-hm-me="Ann"/);
  assert.match(h, /每个人用了多少/);
  assert.match(h, /还剩 <strong>60%<\/strong>/);
});

test('the owner is told when the server has stopped reading the quota', () => {
  const d = data([member('Ann', pool(5), pool(0))]);
  assert.doesNotMatch(home().render({ ...d, serverReaderAt: now - 12 * 60_000 }), /没读到额度/);
  assert.match(home().render({ ...d, serverReaderAt: now - 50 * 60_000 }), /没读到额度/);
  assert.doesNotMatch(home().render(d), /没读到额度/, 'visitors are not told');
});

test('self-check: one quiet line when all is well; open, with the command, when the member has to do something', () => {
  const dev = (extra) => ({ tag: '#abcd', platform: 'macOS', version: '1.0.17', lastSeenAt: now, account: 'family', guard: true, unreadable: 0, resting: false, todo: [], ...extra });
  const m = member('Ann', pool(5), pool(0));
  let h = answer(m, { selfChecks: { Ann: [dev()] } })[2];
  assert.match(h, /data-hm-fold="check"><summary>.*设备都正常/);
  h = answer(m, { selfChecks: { Ann: [dev({ guard: false, todo: ['guard'] })] } })[2];
  assert.match(h, /data-hm-fold="check" open>/);
  assert.match(h, /data-hm-copy="agy-family hook on"/);
  // An automatic update needs nobody: it does not open the box or turn it amber.
  h = answer(m, { selfChecks: { Ann: [dev({ version: '1.0.15', todo: ['update'] })] } })[2];
  assert.doesNotMatch(h, /data-hm-fold="check" open>/);
  // Not signed in: only what the board shows everyone, and how to see the rest.
  h = answer({ ...m, recentDevices: [{ tag: '#abcd', platform: 'macOS', clientVersion: '1.0.17', lastSeenAt: now }] })[2];
  assert.match(h, /设备上报正常/);
  assert.match(h, /\/family open/);
  assert.doesNotMatch(h, /超额拦截已装好/);
});

test('checkDevice: what each device needs, from its own report', () => {
  const row = (diag, extra = {}) => ({ device_id: 'dev_x_12345678', platform: 'Linux', client_version: '1.0.17', last_seen_at: now, diag_json: JSON.stringify(diag), ...extra });
  const ok = { hooks: { pre: 'launcher', stop: 'launcher' }, acct: { status: 'verified' }, autoUpdate: true };
  assert.deepEqual(checkDevice(row(ok), { stable: '1.0.17', now }).todo, []);
  assert.deepEqual(checkDevice(row({ ...ok, hooks: { pre: 'none' } }), { stable: '1.0.17', now }).todo, ['guard']);
  assert.deepEqual(checkDevice(row({ ...ok, autoUpdate: false }, { client_version: '1.0.16' }), { stable: '1.0.17', now }).todo, ['update-by-hand']);
  assert.deepEqual(checkDevice(row({ ...ok, t3: { dirs: 3, hooked: 2 } }), { stable: '1.0.17', now }).todo, ['t3']);
  assert.deepEqual(checkDevice(row({ hooks: { pre: 'none' } }, { last_seen_at: now - 9 * DAY }), { stable: '1.0.17', now }).todo, [], 'nobody uses this computer');
});

test('visitors do not learn who was on another account, nor anyone\'s device checks', async () => {
  const p = withoutSuspects({ members: [{ id: 'a', subscriptionUsage: { gemini: { suspectPeers: ['Ben'], x: 1 }, thirdParty: { suspectPeers: [] } } }], summary: { quotaWindows: [{ pool: 'g', suspectMembers: ['Ben'], suspectMemberIds: ['b'] }], subscriptionPools: { gemini: { suspectMembers: ['Ben'], left: 1 } } }, creditsReconciliation: { latest: { balance: 1, note: 'private' } } });
  assert.doesNotMatch(JSON.stringify(p), /Ben|private|suspect/);
  assert.equal(p.members[0].subscriptionUsage.gemini.x, 1);
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', fetchFn: async () => new Response('{}') });
  const get = async (h) => (await app(new Request('https://b.example.com/api/board', { headers: h }))).json();
  await app(new Request('https://b.example.com/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ann' }) }));
  assert.equal((await get({})).selfChecks, undefined);
  assert.ok((await get({ 'X-Admin-Key': 'k' })).selfChecks);
});

test('signed in with /family open, a member gets their own device checks and nobody else\'s', async () => {
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', publicBaseUrl: 'https://b.example.com', fetchFn: async () => new Response('{}') });
  const call = (path, method = 'GET', headers = {}, body) => app(new Request('https://b.example.com' + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const who = {};
  for (const name of ['Ann', 'Ben']) {
    who[name] = await (await call('/api/admin/members', 'POST', { 'X-Admin-Key': 'k' }, { name })).json();
    const t = Date.now();
    await call('/api/sync', 'POST', { Authorization: 'Bearer ' + who[name].token }, { deviceId: 'dev_' + name.toLowerCase() + '_000001', client: { kind: 'cli', version: '1.0.17' }, syncedAt: t, usageThroughAt: t, lookbackDays: 7, odometer: { dbFiles: 0, allTimeSteps: 0, allTimeTokens: 0 }, buckets: [] });
  }
  const ticket = await (await call('/api/auth/ticket', 'POST', { Authorization: 'Bearer ' + who.Ann.token }, { ttlSec: 60 })).json();
  const u = new URL(ticket.enterUrl);
  const cookie = (await call(u.pathname + u.search)).headers.get('set-cookie').split(';')[0];
  const mine = await (await call('/api/board', 'GET', { Cookie: cookie })).json();
  assert.equal(mine.viewer.memberId, who.Ann.member.id);
  assert.deepEqual(Object.keys(mine.selfChecks), [who.Ann.member.id]);
  assert.equal(mine.selfChecks[who.Ann.member.id].length, 1);
});

test('the page keeps every control the scripts wire up, and its script parses', () => {
  const html = renderDashboardHtml();
  for (const id of ['home', 'fullBoard', 'refreshBtn', 'autoRefreshSelect', 'rangeTrigger', 'sourceFilter', 'noticeBtn', 'guideBtn', 'adminBtn', 'langBtn', 'themeBtn', 'exportCsvBtn', 'boardVersionBadge', 'memberRows', 'hourlyChart', 'modelList']) {
    assert.equal(html.split(' id="' + id + '"').length, 2, id);
  }
  new vm.Script(html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>')));
});

test('the page itself scrolls: nothing pins it to one screen', () => {
  const html = renderDashboardHtml();
  const css = html.slice(html.indexOf('<style>') + 7, html.indexOf('</style>')).replace(/\/\*[\s\S]*?\*\//g, '');
  let seen = 0;
  for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const names = sel.split(',').map((x) => x.trim());
    if (!names.some((x) => ['html', 'body', '.shell', 'main.shell', 'main'].includes(x))) continue;
    seen += 1;
    assert.doesNotMatch(body, /overflow(-y)?:\s*hidden/, sel.trim() + ' must not stop the page from scrolling');
    if (!names.includes('html')) assert.doesNotMatch(body, /(^|[;\s])(height|max-height):\s*100/, sel.trim());
  }
  assert.ok(seen > 2);
});
