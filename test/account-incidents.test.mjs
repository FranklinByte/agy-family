// Evidence for the owner: why the master account could not be read and who used it before, the daily reconciliation, and
// what is kept of a member who is deleted.
import assert from 'node:assert/strict';
import test from 'node:test';

import { reportFailure } from '../scripts/server-quota-reader.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { classifyReaderError, cleanReaderError, segmentsFromMarks } from '../packages/server-core/src/stats/account-incidents.mjs';
import { judgeDay, settledLoss } from '../packages/server-core/src/stats/quota-daily-check.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 11, 29, 4, 0, 0); // noon in Beijing, after every "from the next reset" switch
const RESET = T0 + 4 * DAY;

test('agy\'s own words decide what happened', () => {
  for (const [text, kind] of [
    ['agy failed (usage, exit 1): {"code": 403, "message": "This service has been disabled in this account for violation of Terms of Service."}', 'tos'],
    ['agy usage did not succeed: {"status":"ERROR","reason":"TOS_VIOLATION"}', 'tos'],
    ['Verify your account to continue using Antigravity.', 'verify'],
    ['VALIDATION_REQUIRED', 'verify'],
    ['This account is not eligible for Antigravity.', 'ineligible'],
    ['agy usage returned no quota pools', 'ineligible'],
    ['agy failed (usage, exit 1): Error: 403 PERMISSION_DENIED', 'denied'],
    ['agy failed (login, exit 1): Error: not signed in; run \'agy login\' to sign in', 'signin'],
    ['agy failed (usage, exit 1): Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.', 'signin'],
    ['oauth2: "invalid_grant" "Token has been expired or revoked."', 'signin'],
    ['agy failed (usage, exit 1): Error: timed out waiting for authentication', 'network'],
    ['agy failed (login, exit 1): dial tcp: lookup host: no such host', 'network'],
    ['agy failed (login, exit 2): something new', 'other'],
  ]) assert.equal(classifyReaderError(text), kind, text);
});

test('the error is kept without addresses, tokens or query strings', () => {
  const t = cleanReaderError('Blocked master.account@gmail.com from 94.1.2.3, appeal at https://support.google.com/appeal?token=abc123 with ya29.a0AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
  assert.doesNotMatch(t, /master\.account|94\.1\.2\.3|abc123|ya29\.a0/);
  assert.match(t, /Blocked/);
});

test('who used it in which ten minutes; what arrived long after it was used is left out', () => {
  const marks = [[0, {}], [10, { A: 2 }], [20, { A: 3, B: 1 }], [30, { A: 4, B: 2 }], [40, { A: 4, B: 2, C: 9 }], [50, { A: 4, B: 2.5, C: 9 }]]
    .map(([m, usage]) => ({ pool: 'gemini-weekly', at: T0 + m * MIN, cycleStart: 1, usage }));
  const s = segmentsFromMarks(marks, (id) => (id === 'C' ? 0 : 10), { from: T0, to: T0 + H });
  assert.deepEqual(s.map((x) => [(x.from - T0) / MIN, (x.to - T0) / MIN, x.users.map((u) => u.id + u.gemini).sort()]), [[0, 10, ['A2']], [10, 30, ['A2', 'B2']], [40, 50, ['B0.5']]]);
});

async function board() {
  const db = createSqliteAdapter(':memory:');
  const clock = { now: T0 };
  const app = createApp({ db, adminKey: 'k', nowFn: () => clock.now, fetchFn: async () => new Response('{}') });
  const call = async (path, method = 'GET', body, headers = { 'X-Admin-Key': 'k' }) => {
    const res = await app(new Request('https://b.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }));
    const j = await res.json().catch(() => ({}));
    assert.ok(res.ok, path + ' ' + res.status + ' ' + JSON.stringify(j).slice(0, 200));
    return j;
  };
  const who = {};
  for (const name of ['Ann', 'Ben']) who[name] = await call('/api/admin/members', 'POST', { name });
  await db.run('UPDATE members SET created_at = ?', [T0 - 30 * DAY]);
  const use = (name, at, model = 'Gemini 4 Neon', tokens = 1_000_000) => call('/api/sync', 'POST', {
    deviceId: 'dev_' + name.toLowerCase() + '_000001', client: { kind: 'cli', version: '1.0.17' }, syncedAt: clock.now, usageThroughAt: clock.now, lookbackDays: 7,
    odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: tokens },
    buckets: at.map((h) => ({ hourMs: Math.floor(h / H) * H, source: 'cli', model, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 5 })),
  }, { Authorization: 'Bearer ' + who[name].token });
  const read = (pct) => call('/api/admin/master-quota', 'POST', { source: 'server-agy', observedAt: clock.now, geminiWeeklyPct: pct, geminiWeeklyResetAt: RESET });
  const fail = (error) => call('/api/admin/quota-reader-failure', 'POST', { error });
  return { db, clock, call, who, use, read, fail };
}

test('a blocked account: the 72 hours before are kept at once, in order of last use, and the owner is told', async () => {
  const { db, clock, call, use, read, fail } = await board();
  await read(90);
  clock.now += 5 * MIN;
  await use('Ben', [clock.now]);
  clock.now += 5 * MIN;
  await read(89);
  clock.now += 5 * MIN;
  await use('Ann', [clock.now]);
  clock.now += 5 * MIN;
  await read(88);
  const ok = clock.now;
  clock.now += 10 * MIN;
  const r = await fail('agy failed (usage, exit 1): This service has been disabled in this account for violation of Terms of Service. Contact a@b.com');
  assert.deepEqual([r.kind, r.kept], ['tos', true]);
  const e = await call('/api/admin/evidence');
  assert.equal(e.incidents.length, 1);
  const x = e.incidents[0];
  assert.deepEqual([x.kind, x.startedAt, x.lastOkAt, x.endedAt], ['tos', clock.now, ok, null]);
  assert.match(x.errors[0].text, /disabled in this account/);
  assert.doesNotMatch(JSON.stringify(x), /a@b\.com/);
  assert.deepEqual(x.evidence.lastUsers.map((u) => [u.name, u.exact, u.devices]), [['Ann', true, ['#0001']], ['Ben', true, ['#0001']]]);
  assert.deepEqual(x.evidence.segments.map((s) => s.users.map((u) => u.name)), [['Ben'], ['Ann']]);
  assert.equal(x.evidence.hours.length, 2);

  const own = await call('/api/board');
  assert.deepEqual([own.accountIncident.kind, own.accountIncident.kept, own.accountIncident.acked], ['tos', true, false]);
  const visitor = await call('/api/board', 'GET', undefined, {});
  assert.equal(visitor.accountIncident, undefined);
  assert.equal(visitor.dailySuspect, undefined);

  // Back again: it ends, the record stays, and once seen the note goes.
  clock.now += 20 * MIN;
  await read(88);
  assert.equal((await call('/api/admin/evidence')).incidents[0].endedAt, clock.now);
  // The ten-minute marks are what the next record is made of: a month later they are still there.
  const marks = async () => (await db.get('SELECT COUNT(*) AS n FROM quota_usage_marks')).n;
  const had = await marks();
  clock.now += 30 * DAY;
  await call('/api/admin/master-quota', 'POST', { source: 'server-agy', observedAt: clock.now, geminiWeeklyPct: 99, geminiWeeklyResetAt: clock.now + 5 * DAY });
  assert.ok(await marks() > had);
  await call('/api/admin/evidence/ack', 'POST', {});
  assert.equal((await call('/api/board')).accountIncident, null);
  assert.equal((await call('/api/admin/evidence')).incidents.length, 1);
});

test('one missed reading is no incident; a lost sign-in is kept from the second on; a dead network never is', async () => {
  const { clock, call, read, fail } = await board();
  await read(90);
  clock.now += 10 * MIN;
  await fail('agy failed (usage, exit 1): Error: timed out waiting for authentication');
  clock.now += 10 * MIN;
  await read(90);
  let e = await call('/api/admin/evidence');
  assert.deepEqual([e.incidents.length, e.blips], [0, 1]);
  assert.equal((await call('/api/board')).accountIncident, null);

  for (let i = 0; i < 6; i++) { clock.now += 10 * MIN; await fail('dial tcp: connection refused'); }
  e = await call('/api/admin/evidence');
  assert.deepEqual([e.incidents[0].kind, e.incidents[0].evidence, e.incidents[0].failures], ['network', null, 6]);
  clock.now += 10 * MIN;
  await fail('Error: not signed in; run agy login');
  e = await call('/api/admin/evidence');
  assert.equal(e.incidents.length, 1, 'the same incident');
  assert.equal(e.incidents[0].kind, 'signin', 'the most telling reason stands');
  assert.ok(e.incidents[0].evidence);
});

test('the owner can keep a record at any time', async () => {
  const { clock, call, use } = await board();
  await use('Ann', [clock.now - 3 * H]);
  await call('/api/admin/evidence', 'POST', { note: 'Ben says his own account is gone' });
  const x = (await call('/api/admin/evidence')).incidents[0];
  assert.deepEqual([x.kind, x.evidence.lastUsers.map((u) => u.name), x.errors[0].text], ['manual', ['Ann'], 'Ben says his own account is gone']);
  assert.equal((await call('/api/board')).accountIncident, null);
});

test('what the pool lost for good: dips that come back do not count, a reset in between does not either, a hole is no answer', () => {
  const at = (h, pct, reset = RESET) => ({ at: T0 + h * H, pct, resetAt: reset });
  assert.equal(settledLoss([at(0, 90), at(1, 80), at(2, 88), at(3, 85)], T0, T0 + 3 * H), 5);
  assert.equal(settledLoss([at(0, 90), at(1, 80), at(2, 88), at(3, 85)], T0, T0 + H), 2, 'midnight falls into a dip');
  assert.equal(settledLoss([at(0, 90), at(1, 88), at(3, 85)], T0, T0 + 3 * H), null);
  const r1 = T0 + 1.5 * H;
  assert.equal(Math.round(settledLoss([at(0, 20, r1), at(1, 18, r1), at(2, 99, r1 + 7 * DAY), at(3, 97, r1 + 7 * DAY)], T0, T0 + 3 * H)), 5);
});

test('a day is suspicious only well beyond what usage explains, and not while a device may still upload', () => {
  assert.equal(judgeDay({ drop: 15.4, expected: 15.2 }), 'ok');
  assert.equal(judgeDay({ drop: 10, expected: 6.5 }), 'ok', 'less than 4 points');
  assert.equal(judgeDay({ drop: 26, expected: 21 }), 'ok', 'less than 30%');
  assert.equal(judgeDay({ drop: 15.4, expected: 10.9 }), 'suspect');
  assert.equal(judgeDay({ drop: 15.4, expected: 10.9, waiting: true }), 'wait');
  assert.equal(judgeDay({ drop: null, expected: 3 }), 'gaps');
});

test('daily reconciliation: a day with hidden use is flagged for the owner, names who cannot be ruled out, and bills nobody', async () => {
  const { db, clock, call, use } = await board();
  // Two full days of readings: 0.05 points an hour with usage to match on the first, 10 points more on the second.
  const day1 = Date.UTC(2026, 11, 29, 16, 0, 0); // midnight in Beijing
  let pct = 90;
  for (let t = day1; t <= day1 + 2 * DAY + 2 * H; t += 30 * MIN) {
    if (t > day1 + DAY && t <= day1 + DAY + 10 * H) pct -= 0.5;
    await db.run('INSERT INTO quota_reading_log (pool, observed_at, received_at, remaining_pct, reset_at, member_id, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)', ['gemini-weekly', t, t, pct, RESET + 3 * DAY, 'x', 'owner-console']);
  }
  clock.now = day1 + 2 * DAY + 30 * H;
  await use('Ann', [day1 + DAY + 3 * H]);
  const d = (await call('/api/admin/evidence')).daily;
  const by = Object.fromEntries(d.days.map((x) => [x.day, x]));
  assert.equal(by['2026-12-30'].status, 'ok');
  assert.deepEqual([by['2026-12-31'].status, by['2026-12-31'].drop], ['suspect', 10]);
  assert.ok(by['2026-12-31'].expected < 1);
  assert.deepEqual(by['2026-12-31'].unaccounted, [{ name: 'Ben', tag: '', kind: 'no-device' }]);
  const b = await call('/api/board');
  assert.equal(b.dailySuspect.day, '2026-12-31');
  assert.equal(b.members.find((m) => m.name === 'Ben').usedTokens, 0);
  await call('/api/admin/evidence/ack', 'POST', {});
  assert.equal((await call('/api/board')).dailySuspect, null);
});

test('deleting a member files what they did first; nothing in the file lets anyone sign in or write to them', async () => {
  const { db, clock, call, who, use } = await board();
  await use('Ben', [clock.now - 30 * H, clock.now]);
  await db.run("INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES ('e2', 'pool', '共享订阅池', 'x', 'quota.unattributed', 'warn', '池子掉了', ?)", [clock.now - H]);
  await db.run("INSERT INTO integrity_events (id, member_id, member_name, device_id, kind, severity, summary, detected_at) VALUES ('e1', ?, 'Ben', 'dev_ben_000001', 'hook.off', 'warn', '关掉了拦截', ?)", [who.Ben.member.id, clock.now - H]);
  await db.run("UPDATE members SET email_address = 'ben@example.com' WHERE id = ?", [who.Ben.member.id]);
  await call('/api/admin/members/' + who.Ben.member.id, 'DELETE');
  const e = await call('/api/admin/evidence');
  assert.deepEqual(e.removed.map((r) => r.name), ['Ben']);
  const r = await call('/api/admin/removed-members/' + who.Ben.member.id);
  assert.equal(r.devices.length, 1);
  assert.equal(r.hours.length, 2);
  assert.deepEqual(r.events.map((x) => x.kind), ['hook.off']);
  assert.doesNotMatch(JSON.stringify(r), /ben@example\.com|token_hash/);
  assert.ok(!JSON.stringify(r).includes(who.Ben.token));
  // Their hours still count, under their name, should something come up later.
  await call('/api/admin/evidence', 'POST', {});
  assert.match((await call('/api/admin/evidence')).incidents[0].evidence.lastUsers[0].name, /^Ben/);
  assert.deepEqual((await call('/api/admin/evidence')).incidents[0].evidence.events, []);
});

test('the reader hands agy\'s words to the board, and a board that is down does not matter', async () => {
  let got = null;
  assert.equal(await reportFailure({ boardUrl: 'http://b', adminKey: 'k', error: 'TOS_VIOLATION', fetchFn: async (u, o) => { got = [u, o.headers['X-Admin-Key'], JSON.parse(o.body).error]; return { ok: true }; } }), true);
  assert.deepEqual(got, ['http://b/api/admin/quota-reader-failure', 'k', 'TOS_VIOLATION']);
  assert.equal(await reportFailure({ boardUrl: 'http://b', adminKey: 'k', error: 'x', fetchFn: async () => { throw new Error('down'); } }), false);
});
