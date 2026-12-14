import assert from 'node:assert/strict';
import test from 'node:test';

import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 14, 0, 0); // 22:00 Beijing

test('an owner override keeps a device off the family account from a given time, and keeps that hour as it was', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = T0 + 8 * 60_000;
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', email: 'ann@example.com', quotaPct: 25 } });
  const familyHash = hashEmailSha256('ann@example.com');
  const sync = (buckets) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: {
      deviceId: 'dev_ann_00001',
      client: { kind: 'cli', version: '1.0.8' },
      // The client keeps claiming the family account: it did not notice the switch.
      account: { emailHash: familyHash, status: 'verified' },
      usageThroughAt: now,
      buckets,
    },
  });
  const steps = async (hourMs) => {
    const row = await db.get('SELECT steps FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms = ?', [ann.member.id, hourMs]);
    return row ? row.steps : 0;
  };
  const bucket = (hourMs, n) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Hydrogen', inputTokens: n * 1000, outputTokens: n * 100, cacheReadTokens: 0, steps: n });

  assert.equal((await sync([bucket(T0, 6)])).ok, true);
  assert.equal(await steps(T0), 6);

  // The owner records that this device left the family account at 22:09.
  await db.run('INSERT INTO account_overrides (member_id, device_id, from_at, until_at, note, created_at) VALUES (?, ?, ?, NULL, ?, ?)',
    [ann.member.id, 'dev_ann_00001', T0 + 9 * 60_000, 'switched to own account', now]);
  now = T0 + 19 * 60_000;
  const paused = await sync([bucket(T0, 11)]);
  assert.equal(paused.pausedByAccountMismatch, true);
  assert.equal(await steps(T0), 6, 'usage after the switch is not counted');
  const member = await db.get('SELECT last_account_status FROM members WHERE id = ?', [ann.member.id]);
  assert.equal(member.last_account_status, 'mismatch');

  // Back on the family account at 23:30: the override is closed. The 22:00 hour keeps its value even when the
  // client uploads it again; hours after the override count as usual.
  await db.run('UPDATE account_overrides SET until_at = ? WHERE member_id = ?', [T0 + 90 * 60_000, ann.member.id]);
  now = T0 + 2 * H + 5 * 60_000;
  const back = await sync([bucket(T0, 11), bucket(T0 + H, 4), bucket(T0 + 2 * H, 3)]);
  assert.equal(back.pausedByAccountMismatch, false);
  assert.equal(await steps(T0), 6);
  assert.equal(await steps(T0 + H), 0, 'the 23:00 hour is partly inside the override');
  assert.equal(await steps(T0 + 2 * H), 3);
});

test('an override for a device ends by itself once that device\'s client reports the live account (1.0.10+)', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const db = createSqliteAdapter(':memory:');
  let now = T0 + 20 * 60_000;
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', email: 'ann@example.com', quotaPct: 25 } });
  const familyHash = hashEmailSha256('ann@example.com');
  await db.run('INSERT INTO account_overrides (member_id, device_id, from_at, until_at, note, created_at) VALUES (?, ?, ?, NULL, ?, ?)',
    [ann.member.id, 'dev_ann_00001', T0 + 9 * 60_000, 'switched to own account', now]);
  await db.run("INSERT INTO account_overrides (member_id, device_id, from_at, until_at, note, created_at) VALUES (?, '*', ?, NULL, 'owner decision', ?)",
    [ann.member.id, T0 + 9 * 60_000, now]);
  const sync = (version, source, buckets = []) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId: 'dev_ann_00001', client: { kind: 'extension', version }, account: { emailHash: familyHash, status: 'verified', source }, usageThroughAt: now, buckets },
  });
  const open = async () => (await db.all('SELECT device_id FROM account_overrides WHERE member_id = ? AND until_at IS NULL ORDER BY device_id', [ann.member.id])).map((r) => r.device_id);

  // An old client, or a new one that could only read the stored record (app closed), does not end it.
  assert.equal((await sync('1.0.9', 'desktop-hub')).pausedByAccountMismatch, true);
  assert.equal((await sync('1.0.10', 'desktop-app-storage')).pausedByAccountMismatch, true);
  assert.deepEqual(await open(), ['*', 'dev_ann_00001']);

  // 1.0.10 asking the running app: the device's own override ends now; the member-wide one is the owner's and stays.
  now = T0 + 2 * H + 5 * 60_000;
  await sync('1.0.10', 'desktop-hub');
  assert.deepEqual(await open(), ['*']);
  const ended = await db.get("SELECT until_at, note FROM account_overrides WHERE device_id = 'dev_ann_00001'");
  assert.equal(ended.until_at, now);
  assert.match(ended.note, /ended automatically/);
});
