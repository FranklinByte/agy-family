// Per-device IP history: recorded on every sync, listed for the owner only, removed with the member.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createApp } from '../packages/server-core/src/index.mjs';
import { deviceIpStatements, DEVICE_IP_RETENTION_MS } from '../packages/server-core/src/device-ips.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const ADMIN = { 'X-Admin-Key': 'ip-test-admin-key' };

function makeApp() {
  const clock = { now: Date.UTC(2026, 11, 13, 12, 0, 0) };
  const app = createApp({
    db: createSqliteAdapter(':memory:'),
    adminKey: ADMIN['X-Admin-Key'],
    publicBaseUrl: 'https://board.example.com',
    fetchFn: async () => new Response('{}', { status: 200 }),
    nowFn: () => clock.now,
  });
  const req = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const res = await app(
      new Request(`https://board.example.com${path}`, {
        method,
        headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
      }),
    );
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { req, clock };
}

test('device IP history: each address is kept with first/last seen and sync count, for the owner only', async () => {
  const { req, clock } = makeApp();
  const created = await req('/api/admin/members', { method: 'POST', headers: ADMIN, body: { name: 'Alex', quotaPct: 25 } });
  assert.equal(created.status, 201);
  const token = created.json.token;
  const sync = (ip, country) =>
    req('/api/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': ip, ...(country ? { 'CF-IPCountry': country } : {}) },
      body: { deviceId: 'dev_alex_00001', client: { kind: 'cli', version: '1.0.7' }, usageThroughAt: clock.now, syncedAt: clock.now, lookbackDays: 31, buckets: [] },
    });

  const t0 = clock.now;
  assert.equal((await sync('203.0.113.7', 'JP')).status, 200);
  clock.now += 60_000;
  assert.equal((await sync('198.51.100.20')).status, 200);
  clock.now += 60_000;
  assert.equal((await sync('203.0.113.7')).status, 200);

  const ov = await req('/api/admin/overview', { headers: ADMIN });
  const dev = ov.json.members.find((m) => m.name === 'Alex').devices[0];
  assert.deepEqual(
    dev.ipHistory.map((r) => [r.ip, r.syncs, r.firstAt, r.lastAt, r.country]),
    [
      ['203.0.113.7', 2, t0, t0 + 120_000, 'JP'],
      ['198.51.100.20', 1, t0 + 60_000, t0 + 60_000, ''],
    ],
  );

  // Never on the public board.
  const board = await req('/api/board');
  assert.ok(!JSON.stringify(board.json).includes('ipHistory'));
  assert.ok(!JSON.stringify(board.json).includes('198.51.100.20'));

  // Removing the member removes the history.
  const del = await req(`/api/admin/members/${created.json.id || created.json.member?.id}`, { method: 'DELETE', headers: ADMIN });
  assert.equal(del.status, 200);
  const after = await req('/api/admin/overview', { headers: ADMIN });
  assert.equal(after.json.members.find((m) => m.name === 'Alex'), undefined);
});

test('device IP history ignores missing or odd addresses and drops stale ones', () => {
  assert.deepEqual(deviceIpStatements({ memberId: 'm', deviceId: 'd', ip: 'local' }), []);
  assert.deepEqual(deviceIpStatements({ memberId: 'm', deviceId: 'd', ip: '' }), []);
  assert.deepEqual(deviceIpStatements({ memberId: 'm', deviceId: 'd', ip: '<script>' }), []);
  const stmts = deviceIpStatements({ memberId: 'm', deviceId: 'd', ip: '2001:db8::1', now: 1_000_000_000_000 });
  assert.equal(stmts.length, 2);
  assert.deepEqual(stmts[1].params, ['m', 'd', 1_000_000_000_000 - DEVICE_IP_RETENTION_MS]);
});
