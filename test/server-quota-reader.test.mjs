// The server-side quota reader: `agy usage --json` (official agy, master account) → the board's master reading.
import assert from 'node:assert/strict';
import test from 'node:test';

import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { bucketsFromUsage, emailFromStatus } from '../scripts/server-quota-reader.mjs';

// The shape agy 1.6.0 prints (trimmed).
const usage = {
  status: 'SUCCESS',
  usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  command: {
    name: 'usage',
    data: {
      groups: [
        { name: 'Gemini Models', buckets: [
          { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.09853582829236984, reset_time: '2026-12-19T06:59:03Z' },
          { id: 'gemini-5h', window: '5h', remaining_fraction: 0.8456891775131226, reset_time: '2026-12-18T17:20:15Z' },
        ] },
        { name: 'Claude and GPT models', buckets: [
          { id: '3p-weekly', window: 'weekly', remaining_fraction: 0.39953920245170593, reset_time: '2026-12-19T07:00:10Z' },
          { id: '3p-5h', window: '5h', remaining_fraction: 1 },
        ] },
      ],
    },
  },
};

test('agy usage output becomes the board\'s quota buckets; the signed-in account is read from agy login --status', () => {
  assert.deepEqual(bucketsFromUsage(usage), {
    'gemini-weekly': { remainingFraction: 0.09853582829236984, resetTime: '2026-12-19T06:59:03Z' },
    'gemini-5h': { remainingFraction: 0.8456891775131226, resetTime: '2026-12-18T17:20:15Z' },
    '3p-weekly': { remainingFraction: 0.39953920245170593, resetTime: '2026-12-19T07:00:10Z' },
    '3p-5h': { remainingFraction: 1 },
  });
  assert.throws(() => bucketsFromUsage({ status: 'ERROR' }));
  assert.throws(() => bucketsFromUsage({ status: 'SUCCESS', command: { data: { groups: [{ buckets: [{ id: 'other', remaining_fraction: 0.5 }] }] } } }));
  assert.equal(emailFromStatus('Signed in as Master.Account@gmail.com (Google OAuth).'), 'master.account@gmail.com');
  assert.equal(emailFromStatus('Error: not signed in'), '');
});

test('the board takes the reading as the master\'s (not as a hand-typed figure) and refuses another account', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 11, 18, 16, 30);
  const app = createApp({ db, adminKey: 'k', nowFn: () => now });
  const post = (body) => app(new Request('https://b.example.com/api/admin/master-quota', { method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  await app(new Request('https://b.example.com/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Owner', role: 'manager', quotaPct: 0, email: 'master.account@gmail.com' }) }));
  const payload = (email) => ({ source: 'server-agy', observedAt: now, emailHash: hashEmailSha256(email), buckets: bucketsFromUsage(usage) });

  assert.equal((await post(payload('master.account@gmail.com'))).status, 200);
  const rows = await db.all("SELECT pool, remaining_pct FROM quota_readings ORDER BY pool");
  assert.deepEqual(rows.map((r) => r.pool), ['3p-weekly', 'gemini-weekly'], 'recorded as readings, so the quota check can use them');
  const archived = await db.all("SELECT pool, remaining_pct FROM quota_reading_log WHERE pool = 'gemini-weekly'");
  assert.equal(archived[0].remaining_pct, 9.85358, 'archived at the board\'s full precision (0.00001%)');

  const other = await post(payload('someone.else@gmail.com'));
  assert.equal(other.status, 409);
});
