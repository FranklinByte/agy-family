// Family notices: admin-written announcements that everyone who can open the board may read.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createApp } from '../packages/server-core/src/index.mjs';
import { NOTICE_BODY_MAX, NOTICE_TITLE_MAX, sanitizeNoticeInput } from '../packages/server-core/src/notices.mjs';
import { latestClientBuilds } from '../packages/server-core/src/client-download.mjs';
import { renderDashboardHtml } from '../packages/server-core/src/ui.mjs';
import { noticeBodyHtml } from '../packages/server-core/src/ui/notices.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const ADMIN = { 'X-Admin-Key': 'notice-test-admin-key' };

function makeApp({ envDefaults = {}, fetchFn = async () => new Response('{}', { status: 200 }) } = {}) {
  const clock = { now: Date.UTC(2026, 11, 13, 12, 0, 0) };
  const app = createApp({
    db: createSqliteAdapter(':memory:'),
    adminKey: ADMIN['X-Admin-Key'],
    publicBaseUrl: 'https://board.example.com',
    envDefaults,
    fetchFn,
    nowFn: () => clock.now,
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(
      new Request(`https://board.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
  return { req, clock };
}

test('notice input: title required, lengths capped, control characters dropped', () => {
  assert.equal(sanitizeNoticeInput(null).error, '请求内容无效。');
  assert.ok(sanitizeNoticeInput({ title: '   ' }).error);
  assert.ok(sanitizeNoticeInput({ title: 'x'.repeat(NOTICE_TITLE_MAX + 1) }).error);
  assert.ok(sanitizeNoticeInput({ title: 'ok', body: 'x'.repeat(NOTICE_BODY_MAX + 1) }).error);

  const ok = sanitizeNoticeInput({ title: ' 本周\n额度\u0000说明 ', body: 'line1\r\nline2\u0007\n\n\n\n\n\nend', pinned: true });
  assert.deepEqual(ok.value, { title: '本周 额度 说明', body: 'line1\nline2\n\n\nend', pinned: 1, remind: 1 });
  // A new notice is a must-read unless the admin switches that off.
  assert.deepEqual(sanitizeNoticeInput({ title: 't' }).value, { title: 't', body: '', pinned: 0, remind: 1 });
  assert.equal(sanitizeNoticeInput({ title: 't', remind: false }).value.remind, 0);
  assert.deepEqual(sanitizeNoticeInput({ remindAgain: true }, { partial: true }).value, { remindAgain: true });

  // Edits may send only what changed, but must send something.
  assert.deepEqual(sanitizeNoticeInput({ pinned: false }, { partial: true }).value, { pinned: 0 });
  assert.ok(sanitizeNoticeInput({}, { partial: true }).error);
  assert.ok(sanitizeNoticeInput({ title: '' }, { partial: true }).error);
});

test('notice text is escaped; only http(s) addresses become links', () => {
  assert.equal(noticeBodyHtml('<img src=x onerror=alert(1)> & "q"'), '<p>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;</p>');
  assert.equal(
    noticeBodyHtml('看这里：https://example.com/a?b=1&c=2。谢谢'),
    '<p>看这里：<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1&amp;c=2</a>。谢谢</p>',
  );
  assert.equal(noticeBodyHtml('javascript:alert(1) data:text/html,x'), '<p>javascript:alert(1) data:text/html,x</p>');
  // A quote ends the address, so nothing can break out of the href attribute.
  const tricky = noticeBodyHtml('https://example.com/"onmouseover="alert(1)');
  assert.ok(tricky.startsWith('<p><a href="https://example.com/" target="_blank"'));
  assert.ok(!/<a[^>]*onmouseover/.test(tricky));
  assert.equal(noticeBodyHtml(''), '');
  assert.equal(noticeBodyHtml(null), '');
});

test('notices can be formatted: headings, bold, lists, quotes, code — and still cannot inject markup', () => {
  const html = noticeBodyHtml([
    '## 现在的情况',
    '本周 **Claude** 只剩 40%。',
    '第二行同一段',
    '',
    '- 第一项 https://example.com/x',
    '· 第二项',
    '1. 编号一',
    '2、编号二',
    '> 引用的一句',
    '【提醒】Claude 很少，运行 `agy-family update`',
    '【小标题】',
    '---',
    '12.5% 不是编号，12 月 14 日也不是',
  ].join('\n'));
  assert.equal(html, [
    '<div class="nb-h nb-h2">现在的情况</div>',
    '<p>本周 <strong>Claude</strong> 只剩 40%。<br>第二行同一段</p>',
    '<ul><li>第一项 <a href="https://example.com/x" target="_blank" rel="noopener noreferrer">https://example.com/x</a></li><li>第二项</li></ul>',
    '<ol><li>编号一</li><li>编号二</li></ol>',
    '<blockquote>引用的一句</blockquote>',
    '<p><strong>【提醒】</strong>Claude 很少，运行 <code>agy-family update</code></p>',
    '<div class="nb-h nb-h2">【小标题】</div>',
    '<hr>',
    '<p>12.5% 不是编号，12 月 14 日也不是</p>',
  ].join(''));
  // Formatting marks around markup still only produce escaped text.
  const evil = noticeBodyHtml('## <script>alert(1)</script>\n- **<img src=x onerror=1>**\n> `<b>`');
  assert.ok(!/<script|<img|<b>/.test(evil));
  assert.ok(evil.includes('&lt;script&gt;') && evil.includes('<strong>&lt;img src=x onerror=1&gt;</strong>') && evil.includes('<code>&lt;b&gt;</code>'));
});

test('notices API: only the admin writes, board viewers read, the board carries a summary', async () => {
  const { req, clock } = makeApp();

  // Writing needs the admin key.
  assert.equal((await req('/api/admin/notices', { method: 'POST', body: { title: 'x' } })).status, 401);
  assert.equal((await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '' } })).status, 400);

  const empty = await (await req('/api/board', { headers: ADMIN })).json();
  assert.deepEqual(empty.notices, { count: 0, latestAt: 0, latest: null, pinned: null, remind: [] });

  const first = await req('/api/admin/notices', {
    method: 'POST',
    headers: ADMIN,
    body: { title: '欢迎上车', body: '规则见 https://example.com/rules', pinned: true },
  });
  assert.equal(first.status, 201);
  const firstId = (await first.json()).notice.id;
  assert.match(firstId, /^ntc_[0-9a-f]+$/);

  clock.now += 3_600_000;
  const second = await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '本周额度已重置' } });
  const secondId = (await second.json()).notice.id;

  // Pinned first, then newest first.
  const list = (await (await req('/api/notices', { headers: ADMIN })).json()).notices;
  assert.deepEqual(list.map((n) => n.id), [firstId, secondId]);
  assert.equal(list[0].body, '规则见 https://example.com/rules');
  assert.equal(list[0].pinned, true);

  const board = await (await req('/api/board', { headers: ADMIN })).json();
  assert.equal(board.notices.count, 2);
  assert.equal(board.notices.latestAt, clock.now);
  assert.equal(board.notices.latest.id, secondId);
  assert.equal(board.notices.pinned.id, firstId);
  assert.equal(board.notices.latest.body, undefined, 'the summary never carries notice bodies');

  // Access follows the board: members-only boards hide notices from strangers, public boards show them.
  await req('/api/admin/settings', { method: 'PATCH', headers: ADMIN, body: { boardAccessMode: 'cli-only' } });
  assert.equal((await req('/api/notices')).status, 401);
  await req('/api/admin/settings', { method: 'PATCH', headers: ADMIN, body: { boardAccessMode: 'public' } });
  const publicRes = await req('/api/notices');
  assert.equal(publicRes.status, 200);
  assert.equal(publicRes.headers.get('Access-Control-Allow-Origin'), null);
  assert.equal((await publicRes.json()).notices.length, 2);

  // Edit: unpin the first one; an unknown id is a 404.
  clock.now += 60_000;
  const patched = await req(`/api/admin/notices/${firstId}`, { method: 'PATCH', headers: ADMIN, body: { pinned: false, title: '欢迎上车（已更新）' } });
  assert.equal(patched.status, 200);
  const patchedNotice = (await patched.json()).notice;
  assert.equal(patchedNotice.title, '欢迎上车（已更新）');
  assert.equal(patchedNotice.body, '规则见 https://example.com/rules', 'fields that were not sent are kept');
  assert.equal(patchedNotice.updatedAt, clock.now);
  assert.equal((await req('/api/admin/notices/ntc_missing', { method: 'PATCH', headers: ADMIN, body: { pinned: true } })).status, 404);
  assert.equal((await req(`/api/admin/notices/${firstId}`, { method: 'PATCH', body: { pinned: true } })).status, 401);

  const afterEdit = (await (await req('/api/notices')).json()).notices;
  assert.deepEqual(afterEdit.map((n) => n.id), [secondId, firstId]);
  assert.equal((await (await req('/api/board')).json()).notices.pinned, null);

  // Delete.
  assert.equal((await req(`/api/admin/notices/${secondId}`, { method: 'DELETE' })).status, 401);
  assert.equal((await req(`/api/admin/notices/${secondId}`, { method: 'DELETE', headers: ADMIN })).status, 200);
  const adminData = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.equal(adminData.memberCount, 0);
  const adminList = adminData.notices;
  assert.deepEqual(adminList.map((n) => n.id), [firstId]);
});

test('the board page carries the notices UI and its script still parses', async () => {
  const { req } = makeApp();
  for (const path of ['/', '/notices']) {
    const res = await req(path);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Content-Type'), /text\/html/);
  }
  const html = renderDashboardHtml({ boardTitle: 'Notices' });
  for (const id of ['noticeBtn', 'noticeDot', 'noticeBanner', 'noticeOverlay', 'pane-notices', 'noticeSaveBtn', 'adminNoticeList']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  const script = html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
  assert.doesNotThrow(() => new vm.Script(script), 'page script must be valid JavaScript');
  assert.ok(script.includes('function renderNoticeSummary('));
  assert.ok(script.includes('const noticeBodyHtml = function noticeBodyHtml(text)') || script.includes('const noticeBodyHtml = function'));
});

test('must-read notices stay on the web page: clients never receive them; confirmations are kept per member', async () => {
  const { req, clock } = makeApp();
  const newMember = async (name) =>
    (await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { usageFrom: 0, name } })).json());
  const alice = await newMember('Alice');
  const bob = await newMember('Bob');
  const as = (m) => ({ Authorization: `Bearer ${m.token}` });
  const feedOf = async (m) => (await (await req('/api/member/status', { headers: as(m) })).json()).family;

  const post = async (body) => (await (await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body })).json()).notice;
  const must = await post({ title: '明天换装新版本', body: '正文' });
  clock.now += 1000;
  const quiet = await post({ title: '只是备注', remind: false });
  clock.now += 1000;
  const second = await post({ title: '第二条必读', body: '短正文' });
  assert.equal(must.remind, true);
  assert.equal(quiet.remind, false);

  // Nothing reaches the clients, neither with a status probe nor with a sync: Antigravity is never interrupted.
  assert.deepEqual((await feedOf(alice)).notices, []);
  const sync = await (
    await req('/api/sync', { method: 'POST', headers: as(alice), body: { deviceId: 'dev_alice_0001', client: { kind: 'cli', version: '1.0.6' }, buckets: [] } })
  ).json();
  assert.equal(sync.ok, true);
  assert.deepEqual(sync.family.notices, []);

  // The board pops up both must-read notices, newest first.
  let board = await (await req('/api/board')).json();
  assert.deepEqual(board.notices.remind, [{ id: second.id, title: '第二条必读' }, { id: must.id, title: '明天换装新版本' }]);

  // Confirmations (still accepted from older clients) need a valid member token; junk ids are ignored.
  assert.equal((await req('/api/member/notices/ack', { method: 'POST', body: { ids: [must.id] } })).status, 401);
  assert.equal((await req('/api/member/notices/ack', { method: 'POST', headers: { Authorization: 'Bearer nope' }, body: { ids: [must.id] } })).status, 401);
  const ack = await (
    await req('/api/member/notices/ack', { method: 'POST', headers: as(alice), body: { ids: [must.id, 'ntc_ffffffffffff', '../x', 42] } })
  ).json();
  assert.deepEqual(ack, { ok: true, acked: [must.id] });

  // The owner sees who confirmed.
  let admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.equal(admin.memberCount, 2);
  assert.deepEqual(admin.notices.find((n) => n.id === must.id).ackedBy.map((a) => a.name), ['Alice']);
  assert.deepEqual(admin.notices.find((n) => n.id === second.id).ackedBy, []);

  // An anonymous visitor's confirmation is not stored (their browser remembers it), and must come from the page.
  assert.equal((await req('/api/notices/ack', { method: 'POST', body: { ids: [second.id] } })).status, 403);
  const anon = await (
    await req('/api/notices/ack', { method: 'POST', headers: { 'X-Requested-With': 'agy-family' }, body: { ids: [second.id] } })
  ).json();
  assert.deepEqual(anon, { ok: true, stored: false, acked: [] });

  // Switching "must-read" off takes it out of the pop-up.
  await req(`/api/admin/notices/${second.id}`, { method: 'PATCH', headers: ADMIN, body: { remind: false } });
  board = await (await req('/api/board')).json();
  assert.deepEqual(board.notices.remind, [{ id: must.id, title: '明天换装新版本' }]);

  // "Remind everyone again" forgets the confirmations without marking the notice as edited.
  clock.now += 60 * 60_000;
  const before = (await (await req('/api/admin/notices', { headers: ADMIN })).json()).notices.find((n) => n.id === must.id);
  await req(`/api/admin/notices/${must.id}`, { method: 'PATCH', headers: ADMIN, body: { remindAgain: true } });
  admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  const after = admin.notices.find((n) => n.id === must.id);
  assert.deepEqual(after.ackedBy, []);
  assert.equal(after.updatedAt, before.updatedAt);

  // Deleting a notice removes its confirmations; removing a member removes theirs.
  await req('/api/member/notices/ack', { method: 'POST', headers: as(bob), body: { ids: [must.id] } });
  assert.equal((await req(`/api/admin/members/${bob.member.id}`, { method: 'DELETE', headers: ADMIN })).status, 200);
  admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.deepEqual(admin.notices.find((n) => n.id === must.id).ackedBy, []);
  assert.equal((await req(`/api/admin/notices/${must.id}`, { method: 'DELETE', headers: ADMIN })).status, 200);
});

test('clients learn about a new build from their regular requests', async () => {
  const REPO = 'owner/family-client';
  const calls = [];
  const manifests = { stable: '{"name":"agy-family","version":"0.7.4","build":5}', canary: '{"name":"agy-family","version":"0.7.4","build":6}' };
  const fetchFn = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith('/latest/download/manifest.json')) return new Response(manifests.stable, { status: 200 });
    if (String(url).endsWith('/download/canary/manifest.json')) return new Response(manifests.canary, { status: 200 });
    return new Response('{}', { status: 200 });
  };

  assert.equal(latestClientBuilds({ repo: '', fetchFn }), null, 'no release repo, no hint');
  const t0 = Date.UTC(2026, 11, 13, 12, 0, 0);
  // A member request never waits for GitHub: the first answer is empty and the refresh runs behind it.
  const deferred = [];
  const cold = latestClientBuilds({ repo: REPO, fetchFn, now: t0, defer: (p) => deferred.push(p) });
  assert.deepEqual({ stable: cold.stable, canary: cold.canary }, { stable: '', canary: '' });
  assert.equal(deferred.length, 1, 'the refresh is handed to the runtime to finish after the response');
  // A second request during the refresh does not start another one.
  assert.equal(latestClientBuilds({ repo: REPO, fetchFn, now: t0 + 5 }).refreshing, cold.refreshing);
  await cold.refreshing;
  assert.equal(calls.length, 2);
  const warm = latestClientBuilds({ repo: REPO, fetchFn, now: t0 + 60_000 });
  assert.deepEqual({ stable: warm.stable, canary: warm.canary }, { stable: '0.7.4-local.5', canary: '0.7.4-local.6' });
  assert.equal(warm.refreshing, null, 'fresh cache: no upstream fetch at all');
  assert.equal(calls.length, 2);
  // After the cache expires the old label is still served while a newly promoted build is fetched.
  manifests.stable = '{"name":"agy-family","version":"0.7.4","build":6}';
  const expired = latestClientBuilds({ repo: REPO, fetchFn, now: t0 + 6 * 60_000 });
  assert.equal(expired.stable, '0.7.4-local.5');
  await expired.refreshing;
  assert.equal(latestClientBuilds({ repo: REPO, fetchFn, now: t0 + 6 * 60_000 + 1 }).stable, '0.7.4-local.6');

  // Garbage or an unreachable manifest yields an empty label, never an exception; a label that was good
  // before survives a failed refresh.
  const broken = async (url) => (String(url).includes('canary') ? Promise.reject(new Error('down')) : new Response('<html>', { status: 200 }));
  const bad = latestClientBuilds({ repo: REPO, fetchFn: broken, now: t0 });
  await bad.refreshing;
  const badAfter = latestClientBuilds({ repo: REPO, fetchFn: broken, now: t0 + 1 });
  assert.deepEqual({ stable: badAfter.stable, canary: badAfter.canary }, { stable: '', canary: '' });
  let outage = false;
  const flaky = async (url) => (outage ? new Response('gateway', { status: 502 }) : fetchFn(url));
  await latestClientBuilds({ repo: REPO, fetchFn: flaky, now: t0 }).refreshing;
  outage = true;
  await latestClientBuilds({ repo: REPO, fetchFn: flaky, now: t0 + 6 * 60_000 }).refreshing;
  assert.equal(latestClientBuilds({ repo: REPO, fetchFn: flaky, now: t0 + 6 * 60_000 + 1 }).stable, '0.7.4-local.6');

  // The hint rides on the member status probe.
  const { req } = makeApp({ envDefaults: { clientReleaseRepo: REPO }, fetchFn });
  const member = await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { usageFrom: 0, name: 'Carol' } })).json();
  const status = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${member.token}` } })).json();
  assert.equal(status.ok, true);
  assert.deepEqual(status.family.build, { stable: '0.7.4-local.6', canary: '0.7.4-local.6' });

  // Plain version numbers (1.0.0 and up) carry no build counter; a bare 0.x manifest is not a family build.
  const plainFetch = async (url) =>
    new Response(String(url).includes('canary') ? '{"name":"agy-family","version":"1.0.1"}' : '{"name":"agy-family","version":"1.0.0"}', { status: 200 });
  await latestClientBuilds({ repo: REPO, fetchFn: plainFetch, now: t0 }).refreshing;
  const plain = latestClientBuilds({ repo: REPO, fetchFn: plainFetch, now: t0 + 1 });
  assert.deepEqual({ stable: plain.stable, canary: plain.canary }, { stable: '1.0.0', canary: '1.0.1' });
  const upstreamish = async () => new Response('{"name":"agy-family","version":"0.7.5"}', { status: 200 });
  await latestClientBuilds({ repo: REPO, fetchFn: upstreamish, now: t0 }).refreshing;
  assert.equal(latestClientBuilds({ repo: REPO, fetchFn: upstreamish, now: t0 + 1 }).stable, '');

  // And it never slows the probe down: with GitHub hanging, the answer still comes back at once.
  let release;
  const hanging = (url) => (String(url).includes('github.com') ? new Promise((resolve) => { release = () => resolve(new Response('{}', { status: 200 })); }) : fetchFn(url));
  const slow = makeApp({ envDefaults: { clientReleaseRepo: REPO }, fetchFn: hanging });
  const m2 = await (await slow.req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { usageFrom: 0, name: 'Dave' } })).json();
  const started = Date.now();
  const probe = await (await slow.req('/api/member/status', { headers: { Authorization: `Bearer ${m2.token}` } })).json();
  assert.equal(probe.ok, true);
  assert.deepEqual(probe.family.build, { stable: '', canary: '' });
  assert.ok(Date.now() - started < 1000, 'the probe did not wait for the upstream fetch');
  release?.();
});

test('every board instance tells clients about the newest build, even a freshly started one', async () => {
  const { sharedClientBuilds } = await import('../packages/server-core/src/client-download.mjs');
  const { ensureSchema } = await import('../packages/server-core/src/schema.mjs');
  const REPO = 'owner/family-client';
  const db = createSqliteAdapter(':memory:');
  await ensureSchema(db);
  const t0 = Date.UTC(2026, 11, 13, 12, 0, 0);

  // Instance A reaches GitHub and learns about 1.0.5; its refresh is written to the shared database.
  const instanceA = async (url) => new Response(String(url).includes('canary') ? '{"name":"agy-family","version":"1.0.6"}' : '{"name":"agy-family","version":"1.0.5"}', { status: 200 });
  const deferred = [];
  const first = await sharedClientBuilds({ db, repo: REPO, fetchFn: instanceA, now: t0, defer: (p) => deferred.push(p) });
  assert.deepEqual(first, { stable: '', canary: '' }, 'a cold instance with an empty database knows nothing yet');
  await Promise.all(deferred);

  // Instance B has just started (empty memory, GitHub slow): it answers from the database at once.
  let release;
  const instanceB = () => new Promise((resolve) => { release = () => resolve(new Response('{}', { status: 200 })); });
  const started = Date.now();
  const fromB = await sharedClientBuilds({ db, repo: REPO, fetchFn: instanceB, now: t0 + 1000 });
  assert.deepEqual([fromB.stable, fromB.canary], ['1.0.5', '1.0.6']);
  assert.ok(fromB.stableSince > 0, 'and since when that stable build has been known');
  assert.ok(Date.now() - started < 1000);
  release?.();

  // An instance whose memory is older than the database never answers with the older label.
  const stale = async (url) => new Response(String(url).includes('canary') ? '{"name":"agy-family","version":"1.0.4"}' : '{"name":"agy-family","version":"1.0.4"}', { status: 200 });
  await (await import('../packages/server-core/src/client-download.mjs')).latestClientBuilds({ repo: REPO, fetchFn: stale, now: t0 }).refreshing;
  const fromStale = await sharedClientBuilds({ db, repo: REPO, fetchFn: stale, now: t0 + 2000 });
  assert.deepEqual([fromStale.stable, fromStale.canary], ['1.0.5', '1.0.6']);

  // The owner's view waits for the refresh, so it is current on the first open.
  const db2 = createSqliteAdapter(':memory:');
  await ensureSchema(db2);
  const fresh = async () => new Response('{"name":"agy-family","version":"1.0.7"}', { status: 200 });
  assert.deepEqual(await sharedClientBuilds({ db: db2, repo: REPO, fetchFn: fresh, now: t0, wait: true }), { stable: '1.0.7', canary: '1.0.7' });
});

test('the owner can tell who has seen a notice, who has not, and who chose "do not show again"', async () => {
  const { req, clock } = makeApp();
  const newMember = async (body) => (await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { usageFrom: 0, ...body } })).json());
  const owner = await newMember({ name: 'Owner', role: 'manager' });
  const alice = await newMember({ name: 'Alice' });
  const bob = await newMember({ name: 'Bob' });
  const carol = await newMember({ name: 'Carol' });
  const PAGE = { 'X-Requested-With': 'agy-family' };
  const post = (path, body, headers = PAGE) => req(path, { method: 'POST', headers, body });
  const notice = (await (await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '请换新版' } })).json()).notice;
  const stateOf = async () => (await (await req('/api/admin/notices', { headers: ADMIN })).json());
  const row = async () => (await stateOf()).notices.find((n) => n.id === notice.id);

  // Nobody has opened it yet. The owner writes the notices and is not part of the audience.
  let state = await stateOf();
  assert.equal(state.memberCount, 3);
  assert.deepEqual(state.audience.map((m) => m.name), ['Alice', 'Bob', 'Carol']);
  assert.deepEqual((await row()).unseen.map((m) => m.name), ['Alice', 'Bob', 'Carol']);

  // Must come from the page; a visitor who has not said who they are is not recorded.
  assert.equal((await post('/api/notices/seen', { ids: [notice.id] }, {})).status, 403);
  assert.deepEqual(await (await post('/api/notices/seen', { ids: [notice.id] })).json(), { ok: true, stored: false, seen: [] });
  assert.deepEqual(await (await post('/api/notices/seen', { ids: [notice.id], me: 'mem_nobody' })).json(), { ok: true, stored: false, seen: [] });
  assert.deepEqual((await row()).seenBy, []);

  // Alice picked her name on the public board and had the notice on screen, twice.
  const firstSeen = clock.now;
  assert.deepEqual(await (await post('/api/notices/seen', { ids: [notice.id, 'ntc_ffffffffffff', 7], me: alice.member.id })).json(), {
    ok: true,
    stored: true,
    seen: [notice.id],
  });
  clock.now += 5 * 60_000;
  await post('/api/notices/seen', { ids: [notice.id], me: alice.member.id });
  let n = await row();
  assert.deepEqual(n.seenBy, [{ memberId: alice.member.id, name: 'Alice', at: firstSeen, claimed: true, lastAt: clock.now, views: 2 }]);
  assert.deepEqual(n.unseen.map((m) => m.name), ['Bob', 'Carol']);
  assert.deepEqual(n.ackedBy, []);

  // Bob chose "do not show again": that also counts as seen. The owner's own views are not listed.
  await post('/api/notices/ack', { ids: [notice.id], me: bob.member.id });
  await post('/api/notices/seen', { ids: [notice.id], me: owner.member.id });
  n = await row();
  assert.deepEqual(n.seenBy.map((v) => v.name), ['Alice', 'Bob']);
  assert.deepEqual(n.ackedBy.map((a) => a.name), ['Bob']);
  assert.deepEqual(n.unseen.map((m) => m.name), ['Carol']);

  // "Remind everyone again" starts the count over; removing a member removes their records.
  await req(`/api/admin/notices/${notice.id}`, { method: 'PATCH', headers: ADMIN, body: { remindAgain: true } });
  n = await row();
  assert.deepEqual([n.seenBy, n.ackedBy, n.unseen.length], [[], [], 3]);
  await post('/api/notices/seen', { ids: [notice.id], me: carol.member.id });
  assert.equal((await req(`/api/admin/members/${carol.member.id}`, { method: 'DELETE', headers: ADMIN })).status, 200);
  n = await row();
  assert.deepEqual([n.seenBy, n.unseen.map((m) => m.name)], [[], ['Alice', 'Bob']]);
});

test('the owner is immune to quota verdicts: usage is shown, never "over"', async () => {
  const { req } = makeApp();
  const newMember = async (body) => (await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { usageFrom: 0, ...body } })).json());
  const owner = await newMember({ name: 'Owner', role: 'manager', quotaPct: 0 });
  const alice = await newMember({ name: 'Alice', quotaPct: 0 });
  const bucket = (model) => ({ hourMs: Date.UTC(2026, 11, 13, 11, 0, 0), source: 'cli', model, inputTokens: 900_000, outputTokens: 200_000, cacheReadTokens: 0, steps: 4 });
  for (const [m, dev] of [[owner, 'dev_owner_0001'], [alice, 'dev_alice_0001']]) {
    const res = await req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${m.token}` },
      body: { deviceId: dev, client: { kind: 'cli', version: '1.0.6' }, buckets: [bucket('Claude Opus 5.5')] },
    });
    assert.equal(res.status, 200);
  }
  const board = await (await req('/api/board')).json();
  const ownerRow = board.members.find((m) => m.name === 'Owner');
  const aliceRow = board.members.find((m) => m.name === 'Alice');
  assert.ok(ownerRow.usedUsd > 0, 'the owner usage is still shown');
  assert.equal(ownerRow.quotaImmune, true);
  assert.equal(ownerRow.quotaStatus, 'ok');
  assert.equal(ownerRow.capStatus, 'ok');
  // An ordinary member on a 0% share with usage is still flagged.
  assert.equal(aliceRow.quotaImmune, false);
  assert.equal(aliceRow.quotaStatus, 'over');
  assert.equal(board.summary.overQuotaCount, 1);

  const detail = await (await req(`/api/board/member/${owner.member.id}`)).json();
  assert.equal(detail.quota.immune, true);
  for (const win of ['period', 'today', 'weekly', 'cycle']) assert.equal(detail.quota[win].quotaStatus, 'ok');
});

test('an expired notice is kept but asks for nothing: no pop-up, no banner, listed last', async () => {
  const { req, clock } = makeApp();
  const post = async (body) => (await (await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body })).json()).notice;
  const old = await post({ title: 'Install the family build', body: 'Run the command once.', pinned: true });
  clock.now += 60_000;
  const other = await post({ title: 'Weekly note', remind: false });
  const patch = (id, body) => req(`/api/admin/notices/${id}`, { method: 'PATCH', headers: ADMIN, body });

  assert.equal((await patch(old.id, { expired: true })).status, 200);
  const board = await (await req('/api/board')).json();
  assert.equal(board.notices.pinned, null, 'no longer pinned');
  assert.deepEqual(board.notices.remind, [], 'no longer a must-read');
  assert.equal(board.notices.latest.id, other.id);
  assert.equal(board.notices.count, 1);

  const list = (await (await req('/api/notices')).json()).notices;
  assert.deepEqual(list.map((n) => [n.id, n.expired, n.pinned, n.remind]), [
    [other.id, false, false, false],
    [old.id, true, false, false],
  ]);
  assert.equal(list[1].updatedAt, list[1].createdAt, 'expiring is not an edit of the text');

  // Only expired notices left: nothing at all for the banner or the unread dot.
  await patch(other.id, { expired: true });
  const quiet = (await (await req('/api/board')).json()).notices;
  assert.deepEqual([quiet.count, quiet.latestAt, quiet.latest, quiet.pinned, quiet.remind], [0, 0, null, null, []]);

  // Restoring lists it again without switching the pop-up or pinning back on.
  await patch(old.id, { expired: false });
  const restored = (await (await req('/api/notices')).json()).notices.find((n) => n.id === old.id);
  assert.deepEqual([restored.expired, restored.pinned, restored.remind], [false, false, false]);
});

test('a notice with an expiry time expires by itself, exactly like one the admin marked', async () => {
  const { req, clock } = makeApp();
  const H = 3_600_000;
  assert.ok(sanitizeNoticeInput({ title: 't', expiresAt: 'not a date' }).error);
  assert.equal(sanitizeNoticeInput({ title: 't', expiresAt: '2026-12-15T20:00:00+08:00' }).value.expiresAt, Date.UTC(2026, 11, 15, 12, 0, 0));
  assert.equal(sanitizeNoticeInput({ expiresAt: null }, { partial: true }).value.expiresAt, null);

  const until = clock.now + 2 * H;
  const posted = await (await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '临时公告', body: '## 要点', pinned: true, remind: true, expiresAt: until } })).json();
  assert.equal(posted.notice.expiresAt, until);
  let board = await (await req('/api/board')).json();
  assert.equal(board.notices.count, 1);
  assert.equal(board.notices.remind.length, 1);

  // Past the time: no pop-up, not pinned, out of the summary, listed as expired.
  clock.now = until + 1;
  board = await (await req('/api/board')).json();
  assert.equal(board.notices.count, 0);
  const listed = (await (await req('/api/notices')).json()).notices.find((n) => n.id === posted.notice.id);
  assert.deepEqual([listed.expired, listed.pinned, listed.remind], [true, false, false]);

  // Restoring it drops the time that has passed (otherwise it would expire again at once); a new time can be set.
  await req('/api/admin/notices/' + posted.notice.id, { method: 'PATCH', headers: ADMIN, body: { expired: false } });
  let n = (await (await req('/api/notices')).json()).notices.find((x) => x.id === posted.notice.id);
  assert.deepEqual([n.expired, n.expiresAt], [false, null]);
  await req('/api/admin/notices/' + posted.notice.id, { method: 'PATCH', headers: ADMIN, body: { expiresAt: clock.now + H } });
  n = (await (await req('/api/notices')).json()).notices.find((x) => x.id === posted.notice.id);
  assert.equal(n.expiresAt, clock.now + H);
  clock.now += 2 * H;
  n = (await (await req('/api/notices')).json()).notices.find((x) => x.id === posted.notice.id);
  assert.equal(n.expired, true);
});
