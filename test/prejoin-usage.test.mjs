import assert from 'node:assert/strict';
import test from 'node:test';

import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;
const JOIN = Date.UTC(2026, 11, 12, 11, 7, 0); // 12-12 19:07 Beijing
const JOIN_HOUR = Math.floor(JOIN / H) * H;

function setup() {
  return import('../packages/server-core/src/index.mjs').then(({ createApp }) => {
    const db = createSqliteAdapter(':memory:');
    const clock = { now: JOIN };
    const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => clock.now });
    const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
      (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
    return { db, clock, call };
  });
}

const bucket = (hourMs, n) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: n * 1000, outputTokens: n * 100, cacheReadTokens: 0, steps: n });

test('usage from before a member joined is acknowledged but kept out of every count', async () => {
  const { db, clock, call } = await setup();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', quotaPct: 25 } });
  clock.now = JOIN + 3 * H;
  const old = Date.UTC(2026, 11, 9, 2, 0, 0); // 12-09 10:00 Beijing, three days before joining
  const res = await call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: {
      deviceId: 'dev_ann_00001',
      client: { kind: 'cli', version: '1.0.13' },
      buckets: [bucket(old, 40), bucket(JOIN_HOUR, 3), bucket(JOIN_HOUR + 2 * H, 5)],
    },
  });
  // All three are acknowledged, so the client never resends the old hour.
  assert.equal(res.ok, true);
  assert.equal(res.acceptedBuckets, 3);
  assert.equal(res.acceptedBucketIndexes, undefined);

  const counted = await db.all('SELECT bucket_hour_ms, steps FROM usage_buckets WHERE member_id = ? ORDER BY bucket_hour_ms', [ann.member.id]);
  assert.deepEqual(counted.map((r) => r.steps), [3, 5], 'the join hour itself still counts');
  const kept = await db.all('SELECT bucket_hour_ms, steps FROM usage_buckets_prejoin WHERE member_id = ?', [ann.member.id]);
  assert.deepEqual(kept.map((r) => [r.bucket_hour_ms, r.steps]), [[old, 40]], 'the old hour is kept aside, not lost');

  const board = await call('/api/board?period=7d');
  const row = board.members.find((m) => m.name === 'Ann');
  assert.equal(row.steps, 8);
  const detail = await call('/api/board/member/' + ann.member.id + '?period=7d');
  assert.equal(detail.periodSteps, 8);
  const trendUsd = detail.daily7d.reduce((s, d) => s + (Number(d.usd) || 0), 0);
  assert.ok(Math.abs(trendUsd - row.usedUsd) < 1e-6, 'the 7-day trend has nothing from before joining');

  // The owner can let earlier history count for later uploads.
  await call('/api/admin/members/' + ann.member.id, { method: 'PATCH', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0 } });
  const again = await call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId: 'dev_ann_00002', client: { kind: 'cli', version: '1.0.13' }, buckets: [bucket(old, 7)] },
  });
  assert.equal(again.acceptedBuckets, 1);
  const now7 = await db.get('SELECT steps FROM usage_buckets WHERE member_id = ? AND device_id = ?', [ann.member.id, 'dev_ann_00002']);
  assert.equal(now7.steps, 7);
});

test('rows stored before this change move aside once, at start-up', async () => {
  const { ensureSchema } = await import('../packages/server-core/src/schema.mjs');
  const { db, call } = await setup();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', quotaPct: 25 } });
  // A board from before: no side table, old hours sitting in usage_buckets.
  await db.run('DROP TABLE usage_buckets_prejoin');
  const ins = 'INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1, 0, 0, ?, 0.5, 1)';
  await db.run(ins, [ann.member.id, 'dev_a', JOIN_HOUR - 50 * H, 'desktop', 'm', 9]);
  await db.run(ins, [ann.member.id, 'dev_a', JOIN_HOUR, 'desktop', 'm', 4]);
  await ensureSchema(db);
  const counted = await db.all('SELECT steps FROM usage_buckets WHERE member_id = ?', [ann.member.id]);
  assert.deepEqual(counted.map((r) => r.steps), [4]);
  const kept = await db.all('SELECT steps FROM usage_buckets_prejoin WHERE member_id = ?', [ann.member.id]);
  assert.deepEqual(kept.map((r) => r.steps), [9]);
  // Running again changes nothing.
  await ensureSchema(db);
  assert.equal((await db.all('SELECT steps FROM usage_buckets_prejoin')).length, 1);
  assert.equal((await db.all('SELECT steps FROM usage_buckets')).length, 1);
});
