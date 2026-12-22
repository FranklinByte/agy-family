// A client that learns the name of a model must not send again, or charge anew, what it had recorded by number.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;

test('the board leaves out old Helium hours from the two builds that got them wrong, and nothing else', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 11, 22, 16, 30);
  const app = createApp({ db, adminKey: 'k', nowFn: () => now });
  const call = async (path, body, headers = { 'X-Admin-Key': 'k' }) => (await app(new Request('https://b.example.com' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }))).json();
  const stored = async (build, model, hoursAgo) => {
    const m = await call('/api/admin/members', { name: 'M' + Math.random().toString(36).slice(2, 8) });
    await db.run('UPDATE members SET created_at = ?', [now - 30 * 24 * H]);
    const r = await call('/api/sync', {
      deviceId: 'dev_x_000001', client: { kind: 'cli', version: '0.7.4', diag: { v: 1, build, acct: {} } }, syncedAt: now, usageThroughAt: now, lookbackDays: 7,
      odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: 1000 },
      buckets: [{ hourMs: Math.floor(now / H) * H - hoursAgo * H, source: 'desktop', model, inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 5 }],
    }, { Authorization: 'Bearer ' + m.token });
    assert.equal(r.error, undefined);
    const n = (await db.get('SELECT COUNT(*) AS n FROM usage_buckets WHERE member_id = ?', [m.member.id])).n;
    await db.run('DELETE FROM members');
    return n;
  };
  assert.equal(await stored('1.0.18', 'Gemini Helium', 80), 0);
  assert.equal(await stored('1.0.18', 'Gemini Helium', 0), 1, 'new usage counts');
  assert.equal(await stored('1.0.18', 'Gemini 4 Neon', 80), 1);
  assert.equal(await stored('1.0.16', 'Model #1557', 80), 1);
  assert.equal(await stored('1.0.19', 'Gemini Helium', 80), 1);
});
