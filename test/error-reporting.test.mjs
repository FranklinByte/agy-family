// Error reporting: what a member's device tells the board when something goes wrong, and what never leaves it.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assessClientDevice } from '../packages/core/src/device-health.mjs';
import { scrubDiagnosticText } from '../packages/core/src/scrub.mjs';
import { collectClientDiag, diagForReport } from '../packages/cli/src/diagnostics.mjs';
import {
  collectDiagReport,
  maybeSendRequestedReport,
  readClientErrors,
  recentErrorsForDiag,
  recordClientError,
  reportNow,
} from '../packages/cli/src/error-log.mjs';
import { clientConfigDir } from '../packages/cli/src/client-state.mjs';
import { saveFamilyFeed } from '../packages/cli/src/family-feed.mjs';
import { sanitizeDeviceDiag, sanitizeDiagReport } from '../packages/server-core/src/device-diag.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const tmpHome = (t, prefix) => {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
};

test('privacy filter: no e-mails, tokens, user names, project paths or invite links survive', () => {
  const home = 'C:\\Users\\Alex';
  const s = (text, opts = {}) => scrubDiagnosticText(text, { home, ...opts });

  // Our own files keep their place (that is what makes an error useful); the user name does not.
  assert.equal(s("ENOENT: open 'C:\\Users\\Alex\\.config\\agy-family\\client.json'"), "ENOENT: open '~/.config/agy-family/client.json'");
  assert.equal(
    s('at readDb (file:///C:/Users/Alex/.config/agy-family/app/builds/1.0.1/packages/core/src/scanner.mjs:120:7)'),
    'at readDb (~/.config/agy-family/app/builds/1.0.1/packages/core/src/scanner.mjs:120:7)',
  );
  assert.equal(s('open /home/bob/.gemini/antigravity/conversations/x.db'), 'open ~/.gemini/antigravity/conversations/x.db');
  assert.equal(
    s('open ~/Library/Application Support/Antigravity IDE/User/globalStorage/state.vscdb: SQLITE_BUSY'),
    'open ~/Library/Application_Support/Antigravity_IDE/User/globalStorage/state.vscdb: SQLITE_BUSY',
  );
  assert.equal(s('spawn C:\\Program Files\\nodejs\\node.exe ENOENT'), 'spawn C:/Program_Files/nodejs/node.exe ENOENT');

  // Anything else on disk is not ours to report.
  assert.equal(s('at open (/Users/alice/work/secret-client/app.js:3:1)'), 'at open (~/<path>)');
  assert.equal(s('cwd D:\\work\\clientX\\repo'), 'cwd <path>');
  assert.equal(s('open /Users/carol/Library/Application Support/Code/User/settings.json'), 'open ~/<path>');
  assert.equal(s('C:\\Users\\SomeoneElse\\Desktop\\plan.docx'), '~/<path>', 'other Windows user names too');

  // Secrets and identities.
  assert.equal(s('Sync failed (401): Invalid token agf_1234567890abcdef for alice.smith@gmail.com'), 'Sync failed (401): Invalid token <redacted> for <email>');
  assert.equal(s('Authorization: Bearer ya29.a0AfH6SMBxyz'), 'Authorization: Bearer <redacted>');
  assert.equal(s('client GOCSPX-abcdefghijkl secret'), 'client <redacted> secret');
  assert.equal(s('hash 44c3b1a0f9e8d7c6b5a4938271605f4e3d2c1b0a99887766554433221100ffee mismatch'), 'hash <redacted> mismatch');
  assert.equal(s('join agyfam://join?d=eyJ1cmwiOiJodHRwczovL2Zvby5jb20ifQ now'), 'join agyfam://<invite> now');
  assert.equal(s('{"token":"abc123","password": "hunter2"}'), '{"token":"<redacted>","password": "<redacted>"}');

  // Web addresses keep host and path only.
  assert.equal(s('fetch https://user:pw@board.example.com/api/sync?key=abc#x failed: ECONNRESET'), 'fetch https://board.example.com/api/sync failed: ECONNRESET');

  // Ordinary messages are untouched; long text is cut.
  assert.equal(s("TypeError: Cannot read properties of undefined (reading 'lock')"), "TypeError: Cannot read properties of undefined (reading 'lock')");
  assert.equal(s('x'.repeat(500), { max: 50 }).length, 50);

  // Filtering twice (device, then board) changes nothing.
  for (const raw of [
    "open 'C:\\Users\\Alex\\Documents\\x.txt' for a@b.com",
    'at f (/Users/alice/work/app.js:3:1) token agf_1234567890abcdef',
    'fetch https://board.example.com/api/sync?key=1 join agyfam://join?d=xyz',
    '诊断（测试）：open ~/.config/agy-family/client.json',
  ]) {
    const once = s(raw);
    assert.equal(scrubDiagnosticText(once), once, raw);
  }

  // The board does not know the device's home directory and still removes the common layouts.
  assert.equal(scrubDiagnosticText('open /Users/dave/.gemini/x and C:\\Users\\Eve\\proj'), 'open ~/.gemini/x and ~/<path>');
});

test('error log: deduplicated, bounded, filtered, and carried by the self-check', (t) => {
  const home = tmpHome(t, 'agy-errlog-');
  const t0 = Date.UTC(2026, 11, 13, 9, 0, 0);
  const boom = new Error(`open '${join(home, 'projects', 'secret', 'x.txt')}' failed for me@example.com`);
  boom.code = 'ENOENT';

  recordClientError('sync', boom, { home, now: t0 });
  recordClientError('sync', boom, { home, now: t0 + 1000 });
  recordClientError('nonsense-stage', new Error('weird'), { home, now: t0 + 2000 });
  let list = readClientErrors(home);
  assert.equal(list.length, 2);
  const syncErr = list.find((e) => e.stage === 'sync');
  assert.equal(syncErr.count, 2);
  assert.equal(syncErr.first, t0);
  assert.equal(syncErr.at, t0 + 1000);
  assert.equal(syncErr.code, 'ENOENT');
  assert.equal(syncErr.msg, "open '~/<path>' failed for <email>");
  assert.ok(!JSON.stringify(list).includes(home.replace(/\\/g, '/').split('/').pop()), 'temp dir name never stored');
  assert.equal(list.find((e) => e.msg === 'weird').stage, 'cli', 'unknown stages fall back to cli');
  assert.ok(syncErr.stack.every((f) => f.startsWith('at ')));

  // HTTP statuses become codes.
  recordClientError('sync', new Error('Sync failed (503): unavailable'), { home, now: t0 + 3000 });
  assert.equal(readClientErrors(home)[0].code, 'HTTP_503');

  // At most 20 entries; a week-old entry is dropped.
  for (let i = 0; i < 30; i++) recordClientError('update', new Error(`failure ${i}`), { home, now: t0 + 10_000 + i });
  assert.equal(readClientErrors(home).length, 20);
  recordClientError('notice', new Error('fresh'), { home, now: t0 + 8 * 24 * 3600 * 1000 });
  assert.deepEqual(readClientErrors(home).map((e) => e.msg), ['fresh']);

  // The launcher's own record (it cannot import the filter) is filtered when read.
  mkdirSync(join(home, '.config', 'agy-family', 'app'), { recursive: true });
  writeFileSync(
    join(home, '.config', 'agy-family', 'app', 'launch-error.json'),
    JSON.stringify({ at: Date.now(), count: 3, code: 'ERR_MODULE_NOT_FOUND', msg: 'Cannot find module ~/.config/agy-family/app/builds/1.0.2/x.mjs imported by me@x.com', label: '1.0.2' }),
  );
  const launcher = readClientErrors(home).find((e) => e.stage === 'launcher');
  assert.equal(launcher.code, 'ERR_MODULE_NOT_FOUND');
  assert.equal(launcher.count, 3);
  assert.ok(launcher.msg.includes('~/.config/agy-family/app/builds/1.0.2/x.mjs') && launcher.msg.includes('<email>'));

  // The self-check carries the newest few, compactly; the board re-validates them.
  const diag = collectClientDiag({ home, hookEnabled: true });
  assert.ok(diag.errs.length >= 1 && diag.errs.length <= 6);
  assert.deepEqual(Object.keys(diag.errs[0]).sort().filter((k) => !['code', 'st'].includes(k)), ['at', 'msg', 'n', 'stage']);
  const cjk = sanitizeDeviceDiag({ ...diag, errs: [{ at: 1, stage: 'sync', msg: "诊断（测试）：open '~/<path>' for <email>" }] });
  assert.equal(cjk.errs[0].msg, "诊断（测试）：open '~/<path>' for <email>", 'Chinese punctuation and placeholders survive the board');
  const onBoard = sanitizeDeviceDiag({ ...diag, errs: [...diag.errs, { at: 1, stage: 'sync', msg: 'leak alice@example.com C:\\Users\\Alice\\work\\x' }, { stage: 'evil', msg: 'x', at: 1 }] });
  assert.ok(onBoard.errs.every((e) => !/alice@|Alice/.test(e.msg)));
  assert.ok(!onBoard.errs.some((e) => e.stage === 'evil'));
});

test('detailed report: useful, and still without personal data', (t) => {
  const home = tmpHome(t, 'agy-report-');
  mkdirSync(join(home, '.gemini', 'antigravity', 'conversations'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity', 'conversations', 'a.db'), '');
  writeFileSync(join(home, '.gemini', 'antigravity', 'conversations', 'b.db'), '');
  mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
  writeFileSync(
    join(home, '.gemini', 'config', 'hooks.json'),
    JSON.stringify({ 'agy-family': { PreInvocation: [{ command: `node "${join(home, 'npm', 'node_modules', 'agy-family', 'x.mjs')}"` }], Stop: [] } }),
  );
  mkdirSync(clientConfigDir(home), { recursive: true });
  writeFileSync(join(clientConfigDir(home), 'last-result.json'), JSON.stringify({ localSavedAt: 5, acceptedBuckets: 3, usageSyncComplete: true }));
  recordClientError('sync', new Error(`boom at ${join(home, 'Documents', 'client-work')} for bob@example.com`), { home });

  const report = collectDiagReport({ home });
  assert.equal(report.v, 1);
  assert.equal(report.hooks.pre, 'npm-copy');
  assert.equal(report.hooks.stop, 'missing');
  assert.equal(report.antigravity.conversations.desktop, 2);
  assert.equal(report.antigravity.conversations.cli, -1);
  assert.equal(report.sync.accepted, 3);
  assert.equal(report.errors[0].msg, 'boom at ~/<path> for <email>');
  const text = JSON.stringify(report);
  assert.ok(!text.includes(home) && !text.includes(home.replace(/\\/g, '/')), 'no home path anywhere');
  assert.ok(!/@example\.com/.test(text));

  // The board accepts plain JSON only, filtered again, bounded.
  const clean = sanitizeDiagReport({ v: 1, a: { b: { c: { d: { e: { f: 'too deep' } } } } }, 'bad key!': 1, s: 'mail me@x.com', fn: () => 1, n: Infinity, list: Array.from({ length: 50 }, (_, i) => i) });
  assert.equal(clean.a.b.c.d.e, null, 'depth is limited');
  assert.equal(clean['bad key!'], undefined);
  assert.equal(clean.s, 'mail <email>');
  assert.equal(clean.fn, null);
  assert.equal(clean.n, null);
  assert.equal(clean.list.length, 30);
  assert.equal(sanitizeDiagReport({ v: 2 }), null);
  assert.equal(sanitizeDiagReport({ v: 1, big: Array.from({ length: 30 }, () => Array.from({ length: 30 }, () => 'y'.repeat(300))) }), null, 'oversized reports are refused');
});

function makeBoard() {
  const clock = { now: Date.UTC(2026, 11, 13, 12, 0, 0) };
  const app = createApp({
    db: createSqliteAdapter(':memory:'),
    adminKey: 'err-test-admin',
    publicBaseUrl: 'https://board.example.com',
    fetchFn: async () => new Response('{}', { status: 200 }),
    nowFn: () => clock.now,
  });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(new Request(`https://board.example.com${path}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }));
  // Lets client code talk to this in-memory board.
  const fetchFn = (url, init = {}) => app(new Request(String(url), init));
  return { req, clock, fetchFn };
}
const ADMIN = { 'X-Admin-Key': 'err-test-admin' };

test('board: failure reports, diagnosis requests and detailed reports', async () => {
  const { req, clock } = makeBoard();
  const alice = await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Alice' } })).json();
  const as = { Authorization: `Bearer ${alice.token}` };
  const diag = { v: 1, build: '1.0.2', channel: 'stable', managed: true, autoUpdate: true, acct: { status: 'verified', primary: 'ide-state', src: [] }, errs: [{ at: clock.now - 1000, stage: 'sync', code: 'HTTP_500', msg: 'Sync failed (500)', n: 4 }] };

  // Auth and validation.
  assert.equal((await req('/api/member/report', { method: 'POST', body: { deviceId: 'dev1', diag } })).status, 401);
  assert.equal((await req('/api/member/report', { method: 'POST', headers: as, body: { diag } })).status, 400);
  assert.equal((await req('/api/member/report', { method: 'POST', headers: as, body: { deviceId: 'dev_alice_01', report: { v: 9 } } })).status, 413);

  // A device that never synced reports its failure: the owner sees it, with the error.
  const r1 = await (await req('/api/member/report', { method: 'POST', headers: as, body: { deviceId: 'dev_alice_01', diag } })).json();
  assert.deepEqual(r1, { ok: true, diag: true, report: false });
  let overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  let dev = overview.members.find((m) => m.name === 'Alice').devices[0];
  assert.equal(dev.neverSynced, true);
  assert.equal(dev.clientVersion, '1.0.2');
  assert.equal(dev.diag.errs[0].code, 'HTTP_500');
  assert.equal(assessClientDevice({ version: dev.clientVersion, lastSeenAt: dev.lastSeenAt, diag: dev.diag }, { now: clock.now }).state, 'warn');

  // The owner asks for a detailed report: the member's next status probe carries the request.
  assert.equal((await req('/api/admin/members/mem_nope/diagnose', { method: 'POST', headers: ADMIN })).status, 404);
  assert.equal((await req(`/api/admin/members/${alice.member.id}/diagnose`, { method: 'POST' })).status, 401);
  const asked = await (await req(`/api/admin/members/${alice.member.id}/diagnose`, { method: 'POST', headers: ADMIN })).json();
  assert.equal(asked.requestedAt, clock.now);
  const status = await (await req('/api/member/status', { headers: as })).json();
  assert.equal(status.family.diagRequestedAt, clock.now);
  overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  assert.equal(overview.members.find((m) => m.name === 'Alice').diagRequestedAt, clock.now);

  // The device answers; the owner reads it.
  clock.now += 60_000;
  const report = { v: 1, at: clock.now, build: '1.0.2', hooks: { pre: 'launcher' }, errors: [{ msg: 'x for leak@example.com' }] };
  const r2 = await (await req('/api/member/report', { method: 'POST', headers: as, body: { deviceId: 'dev_alice_01', diag, report } })).json();
  assert.deepEqual(r2, { ok: true, diag: true, report: true });
  overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  dev = overview.members.find((m) => m.name === 'Alice').devices[0];
  assert.equal(dev.reportAt, clock.now);
  assert.equal((await req(`/api/admin/devices/${alice.member.id}/dev_alice_01/report`)).status, 401);
  const got = await (await req(`/api/admin/devices/${alice.member.id}/dev_alice_01/report`, { headers: ADMIN })).json();
  assert.equal(got.report.hooks.pre, 'launcher');
  assert.equal(got.report.errors[0].msg, 'x for <email>', 'filtered again on the board');
  assert.equal(got.report.receivedAt, clock.now);
  assert.equal((await req(`/api/admin/devices/${alice.member.id}/dev_unknown/report`, { headers: ADMIN })).status, 404);

  // Requests expire after a day, can be withdrawn, and disappear with the member.
  clock.now += 25 * 3600 * 1000;
  assert.equal((await (await req('/api/member/status', { headers: as })).json()).family.diagRequestedAt, undefined);
  await req(`/api/admin/members/${alice.member.id}/diagnose`, { method: 'POST', headers: ADMIN });
  await req(`/api/admin/members/${alice.member.id}/diagnose`, { method: 'DELETE', headers: ADMIN });
  assert.equal((await (await req('/api/member/status', { headers: as })).json()).family.diagRequestedAt, undefined);

  // A member cannot fill the board with fake devices.
  for (let i = 0; i < 12; i++) await req('/api/member/report', { method: 'POST', headers: as, body: { deviceId: `dev_fake_${i}`, diag } });
  overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  assert.ok(overview.members.find((m) => m.name === 'Alice').devices.length <= 8);
});

test('client: answers a diagnosis request once, and reports failed syncs at most every 10 minutes', async (t) => {
  const home = tmpHome(t, 'agy-client-report-');
  const { req, clock, fetchFn } = makeBoard();
  const bob = await (await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Bob' } })).json();
  const cfg = { url: 'https://board.example.com', token: bob.token };
  const dir = clientConfigDir(home);
  mkdirSync(dir, { recursive: true });
  recordClientError('sync', new Error('Sync failed (500): boom'), { home, now: clock.now });
  const calls = [];
  const spy = (url, init) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    return fetchFn(url, init);
  };

  // No request: nothing is sent.
  assert.equal((await maybeSendRequestedReport({ home, cfg, deviceId: 'dev_bob_1', fetchFn: spy, now: clock.now })).sent, false);
  assert.equal(calls.length, 0);

  // The owner asks; the feed (from the next probe or sync) carries it; the device answers once.
  const asked = await (await req(`/api/admin/members/${bob.member.id}/diagnose`, { method: 'POST', headers: ADMIN })).json();
  const status = await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json();
  saveFamilyFeed(dir, status.family, clock.now);
  const diag = diagForReport({ home, hookEnabled: true });
  const sent = await maybeSendRequestedReport({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: spy, now: clock.now + 1000 });
  assert.equal(sent.sent, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith('/api/member/report'));
  assert.equal(calls[0].body.report.errors[0].code, 'HTTP_500');
  assert.ok(!JSON.stringify(calls[0].body).includes(home), 'no local paths in what was sent');
  assert.equal((await maybeSendRequestedReport({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: spy, now: clock.now + 2000 })).already, true);
  assert.equal(calls.length, 1);
  const overview = await (await req('/api/admin/overview', { headers: ADMIN })).json();
  assert.ok(overview.members.find((m) => m.name === 'Bob').devices[0].reportAt);
  assert.ok(asked.requestedAt);

  // A newer request is answered again.
  clock.now += 3600_000;
  await req(`/api/admin/members/${bob.member.id}/diagnose`, { method: 'POST', headers: ADMIN });
  saveFamilyFeed(dir, (await (await req('/api/member/status', { headers: { Authorization: `Bearer ${bob.token}` } })).json()).family, clock.now);
  assert.equal((await maybeSendRequestedReport({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: spy, now: clock.now + 1000 })).sent, true);

  // Failure reports outside a sync: throttled, and never throwing even when the board is unreachable.
  const before = calls.length;
  assert.equal((await reportNow({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: spy, now: clock.now })).sent, true);
  assert.equal((await reportNow({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: spy, now: clock.now + 60_000 })).throttled, true);
  assert.equal(calls.length, before + 1);
  const down = await reportNow({ home, cfg, deviceId: 'dev_bob_1', diag, fetchFn: async () => { throw new Error('offline'); }, now: clock.now + 11 * 60_000 });
  assert.equal(down.sent, false);
  assert.ok(recentErrorsForDiag(home).length >= 1);
});

test('account evidence: enough for the owner to see why an account is (not) recognised, with nothing private in it', async (t) => {
  const { collectAccountEvidence, readAccountEvents, recordAccountEvent } = await import('../packages/cli/src/account-evidence.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const home = tmpHome(t, 'agy-evidence-');
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  const family = 'family.member@example.com';
  const other = 'someone.else@example.org';
  const expected = hashEmailSha256(family);
  const cfgDir = clientConfigDir(home);
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });

  // A CLI-only Mac as in the field report: no token file, the account is only known from the status line, and the
  // CLI's log shows an older sign-in with another account followed by the family one.
  writeFileSync(
    join(cfgDir, 'active-account.json'),
    JSON.stringify({
      emailHash: expected,
      source: 'statusline',
      observedAt: now - 30 * 60_000,
      cli: { emailHash: expected, source: 'statusline', observedAt: now - 30 * 60_000 },
    }),
  );
  writeFileSync(
    join(home, '.gemini', 'antigravity-cli', 'cli.log'),
    [`t=1 level=info msg="auth" email=${other}`, `t=2 level=info msg="auth" "email":"${family}"`, 't=3 msg="login ok"'].join('\n'),
  );
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ statusLine: { type: 'command', command: 'node /x/agy-family/launcher.mjs hook-run statusline', enabled: true } }));
  writeFileSync(join(cfgDir, 'last-payload.json'), JSON.stringify({ syncedAt: now - 5 * 60_000, account: { status: 'verified', source: 'hook-cache' } }));

  // The timeline: a mismatch, then recognised again. Repeats are not recorded twice.
  assert.equal(recordAccountEvent({ home, now: now - 3600_000, account: { accountStatus: 'mismatch', primarySource: 'cli-token', surfaces: [{ source: 'cli-token', matches: false }] } }), true);
  assert.equal(recordAccountEvent({ home, now: now - 1800_000, account: { accountStatus: 'verified', primarySource: 'hook-cache', surfaces: [] } }), true);
  assert.equal(recordAccountEvent({ home, now: now - 60_000, account: { accountStatus: 'verified', primarySource: 'hook-cache', surfaces: [] } }), false);
  assert.deepEqual(readAccountEvents(home).map((e) => [e.status, e.primary, e.src]), [['mismatch', 'cli-token', 'cli-token(no)'], ['verified', 'hook-cache', '']]);

  const ev = await collectAccountEvidence({ home, expectedEmailHash: expected, now, platform: 'darwin', env: {}, runTools: false });
  assert.equal(ev.bound, true);
  assert.deepEqual(ev.files.find((f) => f.k === 'cli-token'), { k: 'cli-token', exists: false });
  assert.equal(ev.files.find((f) => f.k === 'cli-settings').exists, true);
  assert.deepEqual(ev.remembered.cli, { source: 'statusline', ageMin: 30, matches: true });
  assert.deepEqual(ev.statusLineTap, { installed: true, enabled: true, chained: false });
  const log = ev.cliLogs.find((f) => f.k === 'cli-log');
  assert.deepEqual([log.signIns, log.accounts, log.lastMatches, log.anyMatches], [2, 2, true, true]);
  assert.deepEqual([ev.detected.primary, ev.detected.matches, ev.detected.cli], ['hook-cache', true, true]);
  // Upstream's gate: a keyring sign-in on macOS counts as "no CLI login" for the client's own quota check.
  assert.equal(ev.quotaProbe.reason, 'no-cli-login');
  assert.deepEqual(ev.lastSync, { status: 'verified', source: 'hook-cache', ageMin: 5, paused: false });
  assert.equal(ev.events.length, 2);
  // Steps that would touch the real machine's credential store or run `agy` are skipped here.
  assert.equal('osStore' in ev || 'agy' in ev || 'quotaCredential' in ev, false);

  // Nothing private: no address, no part of one, no hash.
  const text = JSON.stringify(ev);
  for (const secret of [family, other, 'example.com', 'example.org', 'family.member', expected, hashEmailSha256(other), home]) {
    assert.equal(text.includes(secret), false, `leaked ${secret}`);
  }

  // The board keeps the whole section when it filters the report.
  const stored = sanitizeDiagReport({ v: 1, at: now, account: ev });
  assert.deepEqual(stored.account.remembered.cli, ev.remembered.cli);
  assert.equal(stored.account.events[0].src, 'cli-token(no)');
  assert.equal(stored.account.detected.primary, 'hook-cache');
  assert.equal(stored.account.quotaProbe.reason, 'no-cli-login');
});
