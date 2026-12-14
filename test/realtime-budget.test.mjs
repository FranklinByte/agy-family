import assert from 'node:assert/strict';
import test from 'node:test';

import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;

// Google's pool figure can trail usage by half an hour. Usage reported after the latest reading must count at once
// (at the cycle's own rate), so a runaway session is judged on what it used, not on when the figure moves.
test('usage newer than the pool reading counts at once; members get a per-pool budget for the client', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const T0 = Date.UTC(2026, 11, 14, 2, 0, 0);
  const RESET = T0 + 4 * 24 * H;
  let now = T0 + 5 * 60_000;
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const admin = { 'X-Admin-Key': 'k' };
  await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { overQuotaAction: 'auto-lock' } });
  const add = (name) => call('/api/admin/members', { method: 'POST', headers: admin, body: { name, email: name.toLowerCase() + '@example.com', quotaPct: 25 } });
  const [bob, cho] = [await add('Bob'), await add('Cho')];
  const sync = (m, name, remaining, buckets = []) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + m.token },
    body: {
      deviceId: 'dev_' + name.toLowerCase() + '_00001',
      client: { kind: 'cli', version: '1.0.9' },
      account: { emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'), status: 'verified' },
      syncedAt: now,
      usageThroughAt: now,
      lookbackDays: 7,
      buckets,
      subscriptionQuota: {
        observedAt: now,
        planTier: 'Google AI Ultra',
        emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'),
        buckets: { '3p-weekly': { remainingFraction: remaining, resetTime: new Date(RESET).toISOString() } },
      },
    },
  });
  const opus = (hourMs, inputTokens, steps) => ({ hourMs, source: 'cli', model: 'Claude Opus 5.5', inputTokens, outputTokens: 0, cacheReadTokens: 0, steps });
  const status = (m) => call('/api/member/status', { headers: { Authorization: 'Bearer ' + m.token } });

  // Bob uses $3 of Claude and the pool drops 100% -> 90%: 10 points for $3.
  await sync(bob, 'Bob', 0.9, [opus(T0, 750_000, 10)]);
  await sync(cho, 'Cho', 0.9);
  let bobStatus = await status(bob);
  assert.equal(bobStatus.lock.locked, false);
  assert.ok(bobStatus.budget.thirdParty.headroomUsd > 4 && bobStatus.budget.thirdParty.headroomUsd < 5, 'about 15 points left at ~3.33 points per dollar');

  // An hour later Bob burns $10 more while Google's figure still says 90%.
  now = T0 + H + 20 * 60_000;
  await sync(bob, 'Bob', 0.9, [opus(T0 + H, 2_500_000, 30)]);
  await sync(cho, 'Cho', 0.9);
  const board = await call('/api/board?period=cycle', { headers: admin });
  const bobPool = board.members.find((m) => m.name === 'Bob').subscriptionUsage.thirdParty;
  assert.ok(bobPool.memberPoolPct > 40, 'the $10 not yet in the pool figure is counted at once (~10 + 33 points)');
  assert.equal(bobPool.pendingUsd, 10);
  bobStatus = await status(bob);
  assert.equal(bobStatus.lock.locked, true, 'over the share without waiting for Google');
  // Only the Claude pool has figures here, so the lock is not scoped to one pool.
  assert.ok(!bobStatus.lock.lockedPools || bobStatus.lock.lockedPools.includes('thirdParty'));
  assert.equal(bobStatus.budget.thirdParty.headroomUsd, 0);
  const choStatus = await status(cho);
  assert.equal(choStatus.lock.locked, false);
  assert.ok(choStatus.budget.thirdParty.headroomUsd > 7, 'Cho still has her whole 25%');
  assert.ok(choStatus.budget.thirdParty.usdPerStep > 0);
});
