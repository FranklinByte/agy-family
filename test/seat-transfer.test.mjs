// 车位转让: a member leaves mid-week and a friend takes the seat with another Gmail and other computers.
import assert from 'node:assert/strict';
import test from 'node:test';

import { carryBucketsToSeatHolders, departedSyncState, seatHolderMap, SEAT_SYNC_GRACE_MS } from '../packages/server-core/src/seat-transfer.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 2, 0, 0);

async function setup() {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const clock = { now: T0 + 4 * H };
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => clock.now });
  const raw = async (path, { method = 'GET', headers = {}, body } = {}) =>
    app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const call = async (path, opts) => (await raw(path, opts)).json();
  const admin = (path, opts = {}) => raw(path, { ...opts, headers: { 'X-Admin-Key': 'k', ...(opts.headers || {}) } });
  await call('/api/board');
  return { db, clock, raw, call, admin };
}

const bucket = (hourMs, steps) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: steps * 10_000, outputTokens: steps * 1_000, cacheReadTokens: steps * 50_000, steps });
const syncBody = (clock, deviceId, buckets) => ({
  deviceId,
  client: { kind: 'cli', version: '1.0.15' },
  syncedAt: clock.now,
  usageThroughAt: clock.now,
  lookbackDays: 31,
  incompleteSync: false,
  buckets,
});

test('seat holders: a seat passed on twice ends with whoever holds it now; buckets lose their device', () => {
  const departed = [
    { id: 'a', name: 'Ann', successor_id: 'b', left_at: 1 },
    { id: 'b', name: 'Bea', successor_id: 'c', left_at: 2 },
  ];
  assert.deepEqual([...seatHolderMap(departed)], [['a', 'c'], ['b', 'c']]);
  const carried = carryBucketsToSeatHolders([{ member_id: 'a', device_id: 'd1', steps: 3 }, { member_id: 'x', device_id: 'd2', steps: 1 }], departed);
  assert.deepEqual(carried, [{ member_id: 'c', device_id: '', steps: 3, carriedFrom: 'Ann' }, { member_id: 'x', device_id: 'd2', steps: 1 }]);
  assert.deepEqual(departedSyncState({ active: 0, left_at: 10 * H + 5 }, 10 * H + 6), { departed: true, open: true, lastHourMs: 10 * H });
  assert.equal(departedSyncState({ active: 0, left_at: 10 * H }, 10 * H + SEAT_SYNC_GRACE_MS + 1).open, false);
  assert.deepEqual(departedSyncState({ active: 0, left_at: null }, 0), { departed: false, open: false }, 'paused, not departed');
});

test('transfer: the week stays with the seat, nobody else pays for it, the leaver may send late hours for a day', async () => {
  const { db, clock, raw, call, admin } = await setup();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Ann', quotaPct: 50, email: 'ann@gmail.com' } });
  const bob = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Bob', quotaPct: 50 } });
  const sync = (who, deviceId, buckets) => raw('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + who.token }, body: syncBody(clock, deviceId, buckets) });

  // The master account's Gemini week is 40% used; Ann and Bob used the same.
  const reading = await (await admin('/api/admin/master-quota', { method: 'POST', body: {
    planTier: 'Google AI Ultra', gemini5hPct: 100, geminiWeeklyPct: 60, geminiWeeklyResetAt: clock.now + 3 * 86_400_000, thirdParty5hPct: 100, thirdPartyWeeklyPct: 100,
  } })).json();
  assert.equal(reading.ok, true);
  clock.now += 60_000;
  assert.equal((await sync(ann, 'dev_ann_00001', [bucket(T0, 10)])).status, 200);
  assert.equal((await sync(bob, 'dev_bob_00001', [bucket(T0, 10)])).status, 200);
  const before = await call('/api/board?period=cycle');
  const pct = (b, name) => b.members.find((m) => m.name === name).subscriptionUsage.gemini.memberPoolPct;
  assert.equal(pct(before, 'Ann'), 20);
  assert.equal(pct(before, 'Bob'), 20);

  // Ann leaves; Dan takes the seat with his own Gmail.
  clock.now += 60_000;
  const handOverAt = clock.now;
  const res = await admin(`/api/admin/members/${ann.member.id}/transfer`, { method: 'POST', body: { name: 'Dan', email: 'dan@gmail.com' } });
  assert.equal(res.status, 201);
  const dan = await res.json();
  assert.equal(dan.member.name, 'Dan');
  assert.equal(dan.member.quotaPct, 50);
  assert.match(dan.inviteUri, /^agyfam:\/\/join\?/);
  assert.equal(dan.from.syncUntil, handOverAt + SEAT_SYNC_GRACE_MS);
  const annRow = await db.get('SELECT active, left_at, successor_id FROM members WHERE id = ?', [ann.member.id]);
  assert.deepEqual({ ...annRow }, { active: 0, left_at: handOverAt, successor_id: dan.member.id });

  // Ann's week counts against the seat (Dan), not spread over Bob; the owner's board says whose it was.
  const after = await (await admin('/api/board?period=cycle')).json();
  assert.deepEqual(after.members.map((m) => m.name).sort(), ['Bob', 'Dan']);
  const danRow = after.members.find((m) => m.name === 'Dan');
  assert.equal(danRow.subscriptionUsage.gemini.memberPoolPct, 20);
  assert.deepEqual(danRow.subscriptionUsage.gemini.inherited, { pct: 20, from: ['Ann'] });
  assert.equal(danRow.seatFrom[0].name, 'Ann');
  assert.equal(pct(after, 'Bob'), 20, 'Bob does not pay for Ann');
  assert.equal(after.members.find((m) => m.name === 'Bob').subscriptionUsage.gemini.inherited, null);
  // Everyone else sees the same figures and no trace of the hand-over (owner, 2026-12-18).
  const visitor = await call('/api/board?period=cycle');
  const danSeen = visitor.members.find((m) => m.name === 'Dan');
  assert.equal(danSeen.subscriptionUsage.gemini.memberPoolPct, 20);
  assert.equal(pct(visitor, 'Bob'), 20);
  assert.doesNotMatch(JSON.stringify(visitor), /seatFrom|inherited|Ann/);
  const detailSeen = await call('/api/board/member/' + dan.member.id + '?period=cycle');
  assert.equal(detailSeen.name, 'Dan');
  assert.doesNotMatch(JSON.stringify(detailSeen), /seatFrom|inherited|Ann/);
  const detailOwner = await (await admin('/api/board/member/' + dan.member.id + '?period=cycle')).json();
  assert.match(JSON.stringify(detailOwner), /"inherited":\{"pct":20,"from":\["Ann"\]\}/);

  // For a day Ann's own computer may still send hours up to the hand-over; later hours are not taken.
  clock.now += H;
  const late = await sync(ann, 'dev_ann_00001', [bucket(T0, 12), bucket(Math.floor(handOverAt / H) * H + H, 5)]);
  assert.equal(late.status, 200);
  const lateJson = await late.json();
  assert.equal(lateJson.acceptedBuckets, 1);
  assert.equal(lateJson.member.lock.locked, false);
  const annBuckets = await db.all('SELECT bucket_hour_ms, steps FROM usage_buckets WHERE member_id = ? ORDER BY bucket_hour_ms', [ann.member.id]);
  assert.deepEqual(annBuckets.map((r) => [r.bucket_hour_ms, r.steps]), [[T0, 12]]);
  // Another device of Ann's is refused; her client is told it is not locked.
  assert.equal((await sync(ann, 'dev_ann_00099', [bucket(T0, 1)])).status, 403);
  const status = await call('/api/member/status', { headers: { Authorization: 'Bearer ' + ann.token } });
  assert.equal(status.left, true);
  assert.equal(status.lock.locked, false);
  // After the day her token no longer syncs.
  clock.now = handOverAt + SEAT_SYNC_GRACE_MS + 60_000;
  const closed = await sync(ann, 'dev_ann_00001', [bucket(T0, 13)]);
  assert.equal(closed.status, 401);
  assert.equal((await closed.json()).left, true);

  // Ann cannot simply be switched back on, nor her seat handed on again; the owner sees where it went.
  assert.equal((await admin(`/api/admin/members/${ann.member.id}`, { method: 'PATCH', body: { active: true } })).status, 400);
  assert.equal((await admin(`/api/admin/members/${ann.member.id}/transfer`, { method: 'POST', body: { name: 'Eve' } })).status, 400);
  const overview = await (await admin('/api/admin/overview')).json();
  const annAdmin = overview.members.find((m) => m.id === ann.member.id);
  assert.equal(annAdmin.successor_name, 'Dan');
  assert.equal(annAdmin.left_at, handOverAt);
});

test('transfer: checks before anything changes', async () => {
  const { call, admin } = await setup();
  const own = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Owner', role: 'manager', quotaPct: 0 } });
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', email: 'ann@gmail.com' } });
  const post = (id, body) => admin(`/api/admin/members/${id}/transfer`, { method: 'POST', body });
  assert.equal((await post(own.member.id, { name: 'Dan' })).status, 400, 'not the owner');
  assert.equal((await post(ann.member.id, { name: '' })).status, 400, 'needs a name');
  assert.equal((await post(ann.member.id, { name: 'owner' })).status, 400, 'name already in use');
  assert.equal((await post(ann.member.id, { name: 'Dan', email: 'Ann@gmail.com' })).status, 400, 'same Gmail');
  assert.equal((await post('mem_nobody', { name: 'Dan' })).status, 404);
  // A departed member no longer holds one of the six seats.
  assert.equal((await post(ann.member.id, { name: 'Dan' })).status, 201);
  for (const name of ['M3', 'M4', 'M5', 'M6']) {
    assert.equal((await admin('/api/admin/members', { method: 'POST', body: { name } })).status, 201, name);
  }
  assert.equal((await admin('/api/admin/members', { method: 'POST', body: { name: 'M7' } })).status, 400);
});

test('quota audit: hours of a member who handed the seat on still claim the drops they caused', async () => {
  const { db, clock, raw, call, admin } = await setup();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Ann', quotaPct: 50 } });
  const bob = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Bob', quotaPct: 50 } });
  const sync = (who, deviceId, buckets) => raw('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + who.token }, body: syncBody(clock, deviceId, buckets) });
  // The pool fell 1% while Bob was at work, and hours later 1% while Ann was.
  clock.now = T0 + 9 * H;
  assert.equal((await sync(bob, 'dev_bob_00001', [bucket(T0, 10)])).status, 200);
  assert.equal((await sync(ann, 'dev_ann_00001', [bucket(T0 + 6 * H, 10)])).status, 200);
  const resetAt = T0 + 5 * 86_400_000;
  for (const [at, pct] of [[T0 + 600_000, 60.25], [T0 + 3_000_000, 59.25], [T0 + 3 * H, 59.25], [T0 + 6 * H + 600_000, 59.25], [T0 + 6 * H + 3_000_000, 58.25]]) {
    await db.run('INSERT INTO quota_readings (pool, observed_at, remaining_pct, reset_at, member_id) VALUES (?, ?, ?, ?, ?)', ['gemini-weekly', at, pct, resetAt, bob.member.id]);
  }
  const audit = async () => (await (await admin('/api/admin/quota-audit')).json()).pools.find((p) => p.key === 'gemini');
  assert.deepEqual((await audit()).stretches, []);

  // Ann hands her seat on: her drop is still hers, not "unclaimed".
  clock.now += 60_000;
  assert.equal((await admin(`/api/admin/members/${ann.member.id}/transfer`, { method: 'POST', body: { name: 'Dan' } })).status, 201);
  clock.now += 60_000;
  assert.deepEqual((await audit()).stretches, []);
});
