// Family notices: admin-written announcements that everyone who can open the board may read.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createApp } from '../packages/server-core/src/index.mjs';
import { NOTICE_BODY_MAX, NOTICE_FEED_BODY_MAX, NOTICE_TITLE_MAX, sanitizeNoticeInput } from '../packages/server-core/src/notices.mjs';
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
  assert.equal(noticeBodyHtml('<img src=x onerror=alert(1)> & "q"'), '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;q&quot;');
  assert.equal(
    noticeBodyHtml('看这里：https://example.com/a?b=1&c=2。谢谢'),
    '看这里：<a href="https://example.com/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">https://example.com/a?b=1&amp;c=2</a>。谢谢',
  );
  assert.equal(noticeBodyHtml('javascript:alert(1) data:text/html,x'), 'javascript:alert(1) data:text/html,x');
  // A quote ends the address, so nothing can break out of the href attribute.
  const tricky = noticeBodyHtml('https://example.com/"onmouseover="alert(1)');
  assert.ok(tricky.startsWith('<a href="https://example.com/" target="_blank"'));
  assert.ok(!/<a[^>]*onmouseover/.test(tricky));
  assert.equal(noticeBodyHtml(''), '');
  assert.equal(noticeBodyHtml(null), '');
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

test('must-read notices follow a member until that member confirms them', async () => {
  const { req, clock } = makeApp();
  const newMember = async (name) =>
    (await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name } })).json());
  const alice = await newMember('Alice');
  const bob = await newMember('Bob');
  const as = (m) => ({ Authorization: `Bearer ${m.token}` });
  const feedOf = async (m) => (await (await req('/api/member/status', { headers: as(m) })).json()).family;

  assert.deepEqual((await feedOf(alice)).notices, [], 'nothing to remind about yet');

  const post = async (body) => (await (await req('/api/admin/notices', { method: 'POST', headers: ADMIN, body })).json()).notice;
  const must = await post({ title: '明天换装新版本', body: 'x'.repeat(NOTICE_FEED_BODY_MAX + 50) });
  clock.now += 1000;
  const quiet = await post({ title: '只是备注', remind: false });
  clock.now += 1000;
  const second = await post({ title: '第二条必读', body: '短正文' });
  assert.equal(must.remind, true);
  assert.equal(quiet.remind, false);

  // The client feed: only must-read notices, oldest first, long bodies cut and flagged.
  const feed = await feedOf(alice);
  assert.deepEqual(feed.notices.map((n) => n.id), [must.id, second.id]);
  assert.equal(feed.notices[0].body.length, NOTICE_FEED_BODY_MAX);
  assert.equal(feed.notices[0].truncated, true);
  assert.equal(feed.notices[1].body, '短正文');

  // A sync carries the same feed.
  const sync = await (
    await req('/api/sync', { method: 'POST', headers: as(alice), body: { deviceId: 'dev_alice_0001', client: { kind: 'cli', version: '0.7.4-local.5' }, buckets: [] } })
  ).json();
  assert.equal(sync.ok, true);
  assert.deepEqual(sync.family.notices.map((n) => n.id), [must.id, second.id]);

  // Confirming needs a valid member token; unknown and malformed ids are ignored.
  assert.equal((await req('/api/member/notices/ack', { method: 'POST', body: { ids: [must.id] } })).status, 401);
  assert.equal((await req('/api/member/notices/ack', { method: 'POST', headers: { Authorization: 'Bearer nope' }, body: { ids: [must.id] } })).status, 401);
  const ack = await (
    await req('/api/member/notices/ack', { method: 'POST', headers: as(alice), body: { ids: [must.id, 'ntc_ffffffffffff', '../x', 42] } })
  ).json();
  assert.deepEqual(ack, { ok: true, acked: [must.id] });

  // Alice is no longer reminded of that one; Bob still is.
  assert.deepEqual((await feedOf(alice)).notices.map((n) => n.id), [second.id]);
  assert.deepEqual((await feedOf(bob)).notices.map((n) => n.id), [must.id, second.id]);

  // The owner sees who confirmed.
  let admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.equal(admin.memberCount, 2);
  assert.deepEqual(admin.notices.find((n) => n.id === must.id).ackedBy.map((a) => a.name), ['Alice']);
  assert.deepEqual(admin.notices.find((n) => n.id === second.id).ackedBy, []);

  // On the board, an anonymous visitor's confirmation is not stored (their browser remembers it instead),
  // and the request must come from the page itself.
  assert.equal((await req('/api/notices/ack', { method: 'POST', body: { ids: [second.id] } })).status, 403);
  const anon = await (
    await req('/api/notices/ack', { method: 'POST', headers: { 'X-Requested-With': 'agy-family' }, body: { ids: [second.id] } })
  ).json();
  assert.deepEqual(anon, { ok: true, stored: false, acked: [] });
  const board = await (await req('/api/board')).json();
  assert.deepEqual(board.notices.remind, [{ id: second.id, title: '第二条必读' }, { id: must.id, title: '明天换装新版本' }]);

  // Switching "must-read" off stops the reminder for everyone.
  await req(`/api/admin/notices/${second.id}`, { method: 'PATCH', headers: ADMIN, body: { remind: false } });
  assert.deepEqual((await feedOf(alice)).notices, []);
  assert.deepEqual((await feedOf(bob)).notices.map((n) => n.id), [must.id]);

  // "Remind everyone again" forgets the confirmations.
  await req(`/api/admin/notices/${must.id}`, { method: 'PATCH', headers: ADMIN, body: { body: '改过的内容', remindAgain: true } });
  assert.deepEqual((await feedOf(alice)).notices.map((n) => n.body), ['改过的内容']);
  admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.deepEqual(admin.notices.find((n) => n.id === must.id).ackedBy, []);

  // Deleting a notice removes its confirmations; removing a member removes theirs.
  await req('/api/member/notices/ack', { method: 'POST', headers: as(bob), body: { ids: [must.id] } });
  assert.equal((await req(`/api/admin/members/${bob.memberId || bob.member?.id || bob.id}`, { method: 'DELETE', headers: ADMIN })).status, 200);
  admin = await (await req('/api/admin/notices', { headers: ADMIN })).json();
  assert.deepEqual(admin.notices.find((n) => n.id === must.id).ackedBy, []);
  assert.equal((await req(`/api/admin/notices/${must.id}`, { method: 'DELETE', headers: ADMIN })).status, 200);
  assert.deepEqual((await feedOf(alice)).notices, []);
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
  const member = await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Carol' } })).json();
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
  const m2 = await (await slow.req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Dave' } })).json();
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
  assert.deepEqual(await sharedClientBuilds({ db, repo: REPO, fetchFn: instanceB, now: t0 + 1000 }), { stable: '1.0.5', canary: '1.0.6' });
  assert.ok(Date.now() - started < 1000);
  release?.();

  // An instance whose memory is older than the database never answers with the older label.
  const stale = async (url) => new Response(String(url).includes('canary') ? '{"name":"agy-family","version":"1.0.4"}' : '{"name":"agy-family","version":"1.0.4"}', { status: 200 });
  await (await import('../packages/server-core/src/client-download.mjs')).latestClientBuilds({ repo: REPO, fetchFn: stale, now: t0 }).refreshing;
  assert.deepEqual(await sharedClientBuilds({ db, repo: REPO, fetchFn: stale, now: t0 + 2000 }), { stable: '1.0.5', canary: '1.0.6' });

  // The owner's view waits for the refresh, so it is current on the first open.
  const db2 = createSqliteAdapter(':memory:');
  await ensureSchema(db2);
  const fresh = async () => new Response('{"name":"agy-family","version":"1.0.7"}', { status: 200 });
  assert.deepEqual(await sharedClientBuilds({ db: db2, repo: REPO, fetchFn: fresh, now: t0, wait: true }), { stable: '1.0.7', canary: '1.0.7' });
});
