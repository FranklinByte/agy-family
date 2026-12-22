import assert from 'node:assert/strict';
import test from 'node:test';

import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { hashEmailSha256 } from '../packages/core/src/account.mjs';

// 12-19: lastboor, locked on Claude, used Gemini Helium while the board still knew it only as "Model #1557". The board
// raised "绕过锁定" (high). Usage of a model the board cannot place in a pool is now a notice, not a bypass.
test('under a one-pool lock, a model the board does not know is a notice; the locked pool going up is still a bypass', async () => {
  const H = 3_600_000;
  let clock = Date.UTC(2026, 11, 22, 4, 0, 0);
  const curHour = Math.floor(clock / H) * H;
  const resetIso = new Date(clock + 4 * 24 * H).toISOString();
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', publicBaseUrl: 'https://b.example.com', nowFn: () => clock });
  const req = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://b.example.com' + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }))).json();
  const admin = { 'X-Admin-Key': 'k' };
  await req('/api/admin/settings', { method: 'PATCH', headers: admin, body: { overQuotaAction: 'auto-lock' } });
  const mgr = await req('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Mgr', role: 'manager', quotaPct: 50 } });
  const bob = await req('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Bob', role: 'member', email: 'bob@gmail.com', quotaPct: 50 } });
  const bobHash = hashEmailSha256('bob@gmail.com');
  let odo = 0;
  const sync = (who, dev, buckets, subQuota, emailHash = '') => {
    odo += 10;
    return req('/api/sync', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + who.token },
      body: {
        deviceId: dev, syncedAt: clock, usageThroughAt: clock, lookbackDays: 31,
        odometer: { dbFiles: 1, allTimeSteps: odo, allTimeTokens: odo * 100_000 },
        buckets,
        ...(emailHash ? { account: { emailHash } } : {}),
        ...(subQuota ? { subscriptionQuota: subQuota } : {}),
      },
    });
  };
  // Bob goes over his Claude share (52% of the pool for a 50% share); Gemini is fine.
  await sync(mgr, 'dev_mgr', [{ hourMs: curHour, source: 'cli', model: 'Gemini 4 Neon', inputTokens: 10_000, steps: 1 }], {
    observedAt: clock,
    buckets: { 'gemini-weekly': { remainingFraction: 0.96, resetTime: resetIso }, '3p-weekly': { remainingFraction: 0.48, resetTime: resetIso } },
  });
  const first = await sync(bob, 'dev_bob', [{ hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 5_000_000, steps: 12 }], null, bobHash);
  assert.deepEqual(first.member.lock.lockedPools, ['thirdParty']);

  const events = (kind) => db.all('SELECT kind, severity, summary FROM integrity_events WHERE kind = ?', [kind]);

  // A turn already running when its client was told is nobody's bypass, even in the locked pool.
  clock += 5 * 60_000;
  await sync(bob, 'dev_bob', [{ hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 5_100_000, steps: 13 }], null, bobHash);
  assert.equal((await events('lock.bypassed')).length, 0);

  // Later: only a model the board does not know went up.
  clock += 7 * 60_000;
  await sync(bob, 'dev_bob', [{ hourMs: curHour, source: 'cli', model: 'Model #1999', inputTokens: 300_000, steps: 5 }], null, bobHash);
  const notices = await events('lock.unknown-model');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].severity, 'info');
  assert.match(notices[0].summary, /看板还不认识的模型（Model #1999，\+5 轮/);
  assert.match(notices[0].summary, /不算绕过锁定/);
  assert.equal((await events('lock.bypassed')).length, 0);

  // Five more minutes: the locked Claude pool itself goes up. That is still a bypass.
  clock += 5 * 60_000;
  await sync(bob, 'dev_bob', [{ hourMs: curHour, source: 'cli', model: 'Claude Opus 5.5', inputTokens: 5_600_000, steps: 14 }], null, bobHash);
  const bypass = await events('lock.bypassed');
  assert.equal(bypass.length, 1);
  assert.equal(bypass[0].severity, 'high');
  db.close();
});
