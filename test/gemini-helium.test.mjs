import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeModelName, resolveModelEnum } from '../packages/core/src/protobuf.mjs';
import { lookupRates } from '../packages/core/src/pricing.mjs';
import { classifyQuotaPoolForModel } from '../packages/server-core/src/stats/quota-reconcile.mjs';

const H = 3_600_000;

// Gemini Helium (released 2026-12-18) arrived as MODEL_PLACEHOLDER_M556..M559 (High, Medium, Low, XHigh), which clients
// reported as "Model #1557" etc.: no name, a guessed price, and in no weekly pool.
test('Gemini Helium: named, priced as Google prices it, and counted in the Gemini pool', () => {
  for (const id of [1556, 1557, 1558, 1559]) assert.equal(resolveModelEnum(id), 'Gemini Helium');
  assert.equal(normalizeModelName('Model #1557'), 'Gemini Helium');
  assert.equal(normalizeModelName('MODEL_PLACEHOLDER_M559'), 'Gemini Helium');
  assert.equal(classifyQuotaPoolForModel(normalizeModelName('Model #1557')), 'gemini');
  const r = lookupRates('Gemini Helium', { useLocalSources: false, fallback: true });
  assert.deepEqual([r.input, r.output, r.cacheRead, r.source], [1.5, 7.5, 0.075, 'builtin']);
});

test('an hour stored under the old name is replaced by the next report of it, not counted twice', async () => {
  const { createSqliteAdapter } = await import('../packages/server-node/src/db-sqlite.mjs');
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const T0 = Date.UTC(2026, 11, 20, 4, 0, 0);
  let now = T0 - 2 * H;
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const admin = { 'X-Admin-Key': 'k' };
  const ann = await call('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Ann', quotaPct: 50 } });
  const deviceId = 'dev_ann_000001';
  const bucket = (hourMs, model, inputTokens, steps) => ({ hourMs, source: 'desktop', model, inputTokens, outputTokens: 0, cacheReadTokens: 0, steps });
  const sync = (buckets) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId, client: { kind: 'cli', version: '1.0.16' }, syncedAt: now, usageThroughAt: now, lookbackDays: 7, buckets },
  });

  now = T0 + 30 * 60_000;
  await sync([bucket(T0 - H, 'Gemini 4 Neon', 1000, 1)]);
  // What the board stored before it knew the model (two hours, as the old name).
  for (const [hourMs, model] of [[T0, 'Model #1557'], [T0 + H, 'Model #1559']]) {
    await db.run(
      'INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at) VALUES (?, ?, ?, ?, ?, 400000, 0, 0, 0, 4, 0.8, ?)',
      [ann.member.id, deviceId, hourMs, 'desktop', model, now],
    );
  }

  now = T0 + 2 * H + 10 * 60_000;
  // An old client sends the first hour again under the old name; a new one would send the second under the new name.
  const res = await sync([bucket(T0, 'Model #1557', 600_000, 6), bucket(T0 + H, 'Gemini Helium', 500_000, 5)]);
  assert.equal(res.integrityBlocked || 0, 0, 'not taken for a rollback');
  const rows = await db.all('SELECT bucket_hour_ms h, model, input_tokens i, steps s FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms >= ? ORDER BY h', [ann.member.id, T0]);
  assert.deepEqual(rows.map((r) => [r.h, r.model, r.i, r.s]), [[T0, 'Gemini Helium', 600_000, 6], [T0 + H, 'Gemini Helium', 500_000, 5]]);

  const board = await call('/api/board?period=today', { headers: admin });
  const me = board.members.find((m) => m.name === 'Ann');
  assert.equal(me.steps, 12, '1 Neon step + 6 + 5 Helium steps, each hour once');
});
