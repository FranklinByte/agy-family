import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { scrubDiagnosticText } from '../packages/core/src/scrub.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

// What anybody on the internet, or one member with a grudge, can do to a board that is open to read.

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 25, 4, 0, 0);
const ADMIN = { 'X-Admin-Key': 'k' };
const PAGE = { 'X-Requested-With': 'agy-family' };

async function board(db = createSqliteAdapter(':memory:')) {
  const clock = { now: T0 };
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => clock.now });
  const req = (path, { method = 'GET', headers = {}, body } = {}) =>
    app(new Request('https://b.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const call = async (path, o) => (await req(path, o)).json();
  const member = (name, extra = {}) => call('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name, quotaPct: 50, usageFrom: 0, email: name.toLowerCase() + '.secret@gmail.com', ...extra } });
  const sync = (m, body) => call('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + m.token }, body: {
    deviceId: 'dev_' + m.member.name.toLowerCase() + '_00001', client: { kind: 'cli', version: '1.0.19', ...(body.diag ? { diag: body.diag } : {}) },
    account: { emailHash: hashEmailSha256(m.member.name.toLowerCase() + '.secret@gmail.com'), status: 'verified' }, buckets: [], ...body, diag: undefined } });
  const signIn = async (m) => {
    const { ticket } = await call('/api/auth/ticket', { method: 'POST', headers: { Authorization: 'Bearer ' + m.token }, body: {} });
    const res = await req('/auth/enter?t=' + ticket);
    return { Cookie: res.headers.get('set-cookie').split(';')[0] };
  };
  const events = async () => (await db.all('SELECT kind, severity FROM integrity_events ORDER BY detected_at, kind')).map((e) => e.kind + ':' + e.severity);
  return { db, clock, req, call, member, sync, signIn, events };
}

test('one request with a huge error text does not hold the board up', async () => {
  const x = await board();
  const ann = await x.member('Ann');
  for (const text of [')'.repeat(400_000) + 'a', '"('.repeat(200_000), 'a.'.repeat(200_000), 'a@'.repeat(200_000), ('q'.repeat(3990) + ' ').repeat(100)]) {
    const t = performance.now();
    const res = await x.sync(ann, { diag: { v: 1, build: '1.0.19', acct: {}, updErr: text } });
    assert.ok(res.ok !== false);
    assert.ok(performance.now() - t < 1500, Math.round(performance.now() - t) + ' ms for ' + text.slice(0, 8));
  }
  // Cutting a long text never leaves half an address behind.
  for (let n = 3970; n < 4005; n++) assert.equal(scrubDiagnosticText('q '.repeat(10) + 'w'.repeat(n) + ' ann.secret@gmail.com', { max: 300 }).includes('secret'), false);
  assert.equal(scrubDiagnosticText('boom: ann.secret@gmail.com ' + 'x '.repeat(9000)).startsWith('boom: <email>'), true);
});

test('visitors get no e-mail address, not even a masked one; the owner still does', async () => {
  const x = await board();
  const own = await x.member('Own', { role: 'manager' });
  const ann = await x.member('Ann');
  await x.sync(ann, { diag: { v: 1, build: '1.0.19', acct: {} } });
  await x.call('/api/admin/master-quota', { method: 'POST', headers: ADMIN, body: { source: 'server-agy', observedAt: T0, planTier: 'Google AI Ultra', buckets: { 'gemini-weekly': { remainingFraction: 0.9, resetTime: new Date(T0 + 50 * H).toISOString() } } } });
  await x.call('/api/admin/settings', { method: 'PATCH', headers: ADMIN, body: { maskPublicEmail: false } });
  const paths = ['/api/board', '/api/board?period=cycle', '/api/board/member/' + ann.member.id, '/api/board/member/' + own.member.id, '/api/notices'];
  for (const headers of [{}, await x.signIn(ann), { Authorization: 'Bearer ' + ann.token }]) {
    for (const p of paths) assert.equal(/gmail|\*\*\*@|\.secret/.test(await (await x.req(p, { headers })).text()), false, p);
  }
  assert.equal((await x.call('/api/board', { headers: ADMIN })).members.find((m) => m.name === 'Ann').email, 'ann.secret@gmail.com');
});

test('a visitor who says they are a member cannot keep a must-read notice from that member', async () => {
  const x = await board();
  const ann = await x.member('Ann');
  const { notice } = await x.call('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '必读' } });
  const cookie = await x.signIn(ann);
  const asks = async () => (await x.call('/api/board', { headers: cookie })).notices.remind.length;
  const seen = async () => { const n = (await x.call('/api/admin/notices', { headers: ADMIN })).notices[0]; return [n.seenBy.map((v) => Boolean(v.claimed)), n.ackedBy.map((v) => Boolean(v.claimed))]; };
  assert.equal(await asks(), 1);
  await x.call('/api/notices/ack', { method: 'POST', headers: PAGE, body: { ids: [notice.id], me: ann.member.id } });
  assert.equal(await asks(), 1, 'still shown to the real Ann');
  assert.deepEqual(await seen(), [[true], [true]], 'the owner sees that nobody was signed in');
  await x.call('/api/notices/ack', { method: 'POST', headers: { ...PAGE, ...cookie }, body: { ids: [notice.id] } });
  assert.equal(await asks(), 0);
  assert.deepEqual(await seen(), [[false], [false]]);
  // Saying it again afterwards takes nothing back.
  await x.call('/api/notices/ack', { method: 'POST', headers: PAGE, body: { ids: [notice.id], me: ann.member.id } });
  await x.call('/api/notices/seen', { method: 'POST', headers: PAGE, body: { ids: [notice.id], me: ann.member.id } });
  assert.deepEqual(await seen(), [[false], [false]]);
});

test('a board from before keeps its notice records when it is upgraded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agf-notice-'));
  try {
    const old = new DatabaseSync(join(dir, 'b.db'));
    old.exec(`CREATE TABLE notice_acks (notice_id TEXT NOT NULL, member_id TEXT NOT NULL, acked_at INTEGER NOT NULL, PRIMARY KEY (notice_id, member_id));
      CREATE TABLE notice_views (notice_id TEXT NOT NULL, member_id TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, views INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (notice_id, member_id));
      INSERT INTO notice_acks VALUES ('ntc_aaaaaaaaaaaa', 'mem_x', 1);`);
    old.close();
    const db = createSqliteAdapter(join(dir, 'b.db'));
    const x = await board(db);
    const ann = await x.member('Ann');
    const { notice } = await x.call('/api/admin/notices', { method: 'POST', headers: ADMIN, body: { title: '必读' } });
    assert.deepEqual((await x.call('/api/notices/ack', { method: 'POST', headers: PAGE, body: { ids: [notice.id], me: ann.member.id } })).acked, [notice.id]);
    assert.equal((await db.get("SELECT claimed FROM notice_acks WHERE member_id = 'mem_x'")).claimed, 0);
    db.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a preflight is answered, not an error', async () => {
  const x = await board();
  for (const p of ['/', '/api/board', '/api/sync', '/api/admin/overview', '/api/auth/me']) assert.equal((await x.req(p, { method: 'OPTIONS' })).status, 204, p);
  assert.equal((await x.req('/api/board', { method: 'OPTIONS' })).headers.get('access-control-allow-origin'), '*');
  assert.equal((await x.req('/api/admin/overview', { method: 'OPTIONS' })).headers.get('access-control-allow-origin'), null);
});

const odo = (dbFiles, allTimeSteps) => ({ dbFiles, allTimeSteps, allTimeTokens: allTimeSteps * 1000 });
const bucket = (hourMs, steps) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: steps * 50_000, outputTokens: 0, cacheReadTokens: 0, steps });

test('deleting conversations is no risk: kept for the record, no flag, and what was reported stays counted', async () => {
  const x = await board();
  const ann = await x.member('Ann');
  const hour = T0 - H;
  await x.sync(ann, { odometer: odo(1255, 73_879), buckets: [bucket(hour, 69)] });
  // The morning of 12-25: a few conversations gone every half hour, new ones in between.
  let [files, steps] = [1255, 73_879];
  for (let i = 0; i < 8; i++) {
    x.clock.now += 30 * 60_000;
    await x.sync(ann, { odometer: odo(files += 2, steps += 90) });
    x.clock.now += 5 * 60_000;
    await x.sync(ann, { odometer: odo(files -= 3, steps -= 115), buckets: i === 0 ? [bucket(hour, 19)] : [] });
  }
  const list = await x.events();
  assert.deepEqual([...new Set(list)], ['bucket.rollback:info', 'odometer.shrink:info']);
  assert.equal(list.length, 2, 'once in six hours, not every time');
  assert.equal((await x.db.get('SELECT SUM(steps) AS n FROM usage_buckets')).n, 69);
  const shown = (await x.call('/api/board', { headers: ADMIN })).members[0];
  assert.equal(shown.integrityFlags7d, 0);
});

test('what deletions do not explain still stands out', async () => {
  const x = await board();
  const [ann, ben] = [await x.member('Ann'), await x.member('Ben')];
  const hour = T0 - H;
  // An hour that got smaller with every conversation still there.
  await x.sync(ann, { odometer: odo(40, 5000), buckets: [bucket(hour, 100), bucket(hour - H, 90)] });
  x.clock.now += 10 * 60_000;
  await x.sync(ann, { odometer: odo(40, 5000), buckets: [bucket(hour, 10), bucket(hour - H, 9)] });
  assert.deepEqual(await x.events(), ['bucket.rollback:high']);
  // Nearly all history gone at once.
  await x.sync(ben, { odometer: odo(174, 184_854) });
  x.clock.now += 10 * 60_000;
  await x.sync(ben, { odometer: odo(99, 11_034) });
  assert.deepEqual(await x.events(), ['bucket.rollback:high', 'odometer.shrink:warn']);
});

test('many deletions do not use up the room for an hour nothing explains', async () => {
  const x = await board();
  const ann = await x.member('Ann');
  const hours = [1, 2, 3, 4, 5].map((n) => T0 - n * H);
  await x.sync(ann, { odometer: odo(100, 5000), buckets: hours.map((h) => bucket(h, 100)) });
  for (let i = 0; i < 4; i++) { x.clock.now += 10 * 60_000; await x.sync(ann, { odometer: odo(99 - i, 4900 - i * 100), buckets: [bucket(hours[i], 10)] }); }
  x.clock.now += 10 * 60_000;
  await x.sync(ann, { odometer: odo(96, 4600), buckets: [bucket(hours[4], 10)] });
  assert.equal((await x.events()).filter((e) => e === 'bucket.rollback:high').length, 1);
});
