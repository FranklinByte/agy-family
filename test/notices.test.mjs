// Family notices: admin-written announcements that everyone who can open the board may read.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { createApp } from '../packages/server-core/src/index.mjs';
import { NOTICE_BODY_MAX, NOTICE_TITLE_MAX, sanitizeNoticeInput } from '../packages/server-core/src/notices.mjs';
import { renderDashboardHtml } from '../packages/server-core/src/ui.mjs';
import { noticeBodyHtml } from '../packages/server-core/src/ui/notices.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const ADMIN = { 'X-Admin-Key': 'notice-test-admin-key' };

function makeApp() {
  const clock = { now: Date.UTC(2026, 11, 13, 12, 0, 0) };
  const app = createApp({
    db: createSqliteAdapter(':memory:'),
    adminKey: ADMIN['X-Admin-Key'],
    publicBaseUrl: 'https://board.example.com',
    fetchFn: async () => new Response('{}', { status: 200 }),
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
  assert.deepEqual(ok.value, { title: '本周 额度 说明', body: 'line1\nline2\n\n\nend', pinned: 1 });
  assert.deepEqual(sanitizeNoticeInput({ title: 't' }).value, { title: 't', body: '', pinned: 0 });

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
  assert.deepEqual(empty.notices, { count: 0, latestAt: 0, latest: null, pinned: null });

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
  const adminList = (await (await req('/api/admin/notices', { headers: ADMIN })).json()).notices;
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
