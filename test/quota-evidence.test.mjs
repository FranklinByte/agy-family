// Unclaimed quota drops are written down for good: recorded once (with one push to the owner), kept up to date while
// the stretch grows, marked cleared if late usage explains it, and announced on the owner's board only.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 20, 0, 0, 0); // 08:00 Beijing
const RESET = T0 + 5 * 24 * H;

async function setup() {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const clock = { now: T0 };
  const pushes = [];
  const fetchFn = async (url, init) => {
    pushes.push({ url: String(url), body: String(init?.body || '') });
    return new Response('{}', { status: 200 });
  };
  const app = createApp({ db, adminKey: 'k', fetchFn, nowFn: () => clock.now });
  const raw = async (path, { method = 'GET', headers = {}, body } = {}) =>
    app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }));
  const call = async (path, opts) => (await raw(path, opts)).json();
  const admin = (path, opts = {}) => call(path, { ...opts, headers: { 'X-Admin-Key': 'k', ...(opts.headers || {}) } });
  await call('/api/board');
  await db.run("INSERT INTO settings (key, value, updated_at) VALUES ('webhookUrl', ?, ?)", [JSON.stringify('https://hooks.example.com/agy'), T0]);
  return { db, clock, pushes, call, admin };
}

async function addMember(db, id, name) {
  await db.run('INSERT INTO members (id, name, token_hash, active, created_at, role, quota_pct) VALUES (?, ?, ?, 1, ?, ?, ?)', [id, name, 'h_' + id, T0 - 10 * H, 'member', 25]);
  await db.run(
    `INSERT INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_ip, last_country, last_city, last_seen_at, first_seen_at)
     VALUES (?, ?, 'Windows', 'cli', '1.0.15', '', '', '', ?, ?)`,
    [id, 'dev_' + id + '_0001', T0 + 30 * H, T0 - 10 * H],
  );
  await db.run('INSERT INTO device_sync_coverage (member_id, device_id, through_at) VALUES (?, ?, ?)', [id, 'dev_' + id + '_0001', T0 + 30 * H]);
}

const reading = (db, at, pct) => db.run('INSERT INTO quota_readings (pool, observed_at, remaining_pct, reset_at, member_id) VALUES (?, ?, ?, ?, ?)', ['gemini-weekly', at, pct, RESET, 'mA']);
const usage = (db, memberId, hourMs) => db.run(
  `INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
   VALUES (?, ?, ?, 'cli', 'Gemini 4 Neon', 100000, 10000, 0, 0, 5, 0, ?)`,
  [memberId, 'dev_' + memberId + '_0001', hourMs, hourMs + H],
);

test('an unclaimed drop is recorded once, grows with the stretch, and is cleared (not deleted) when late usage explains it', async () => {
  const { db, clock, pushes, call, admin } = await setup();
  await addMember(db, 'mA', 'Ann');
  await addMember(db, 'mB', 'Ben');
  await usage(db, 'mA', T0 + 1 * H);
  await reading(db, T0 + 2 * H, 50);
  await reading(db, T0 + 3 * H, 49.5); // Ann's hour: claimed
  await reading(db, T0 + 6 * H, 49.5);
  await reading(db, T0 + 7 * H, 48.5); // nobody from 04:00 on
  clock.now = T0 + 40 * H;

  let audit = await admin('/api/admin/quota-audit');
  assert.equal(audit.evidence.length, 1);
  const rec = audit.evidence[0];
  assert.deepEqual([rec.id, rec.start, rec.end, rec.dropPct, rec.clearedAt, rec.recordedAt], ['gemini-weekly:' + (T0 + 6 * H), T0 + 6 * H, T0 + 7 * H, 1, null, clock.now]);
  assert.equal(rec.evidence.windowText, '12-20 13:30 – 12-20 15:15');
  assert.deepEqual(rec.evidence.people.map((p) => [p.name, p.devices.map((d) => d.kind)]), [['Ann', ['clean']], ['Ben', ['clean']]]);
  assert.equal(pushes.length, 1, 'the owner is told once');
  assert.ok(pushes[0].body.includes('没人认领') && pushes[0].body.includes('48.5%'));

  // The owner's board carries a banner; a visitor's board carries nothing about it.
  assert.deepEqual((await admin('/api/board')).quotaEvidence, { open: 1, latest: { id: rec.id, label: 'Gemini', startText: '12-20 14:00', endText: '12-20 15:00', dropPct: 1 } });
  assert.equal((await call('/api/board')).quotaEvidence, undefined);

  // Looking again changes nothing and tells nobody again.
  clock.now += H;
  audit = await admin('/api/admin/quota-audit');
  assert.equal(audit.evidence.length, 1);
  assert.equal(audit.evidence[0].recordedAt, T0 + 40 * H);
  assert.equal(pushes.length, 1);

  // The next reading falls further with still nobody using it: the same record grows.
  await reading(db, T0 + 8 * H, 48);
  audit = await admin('/api/admin/quota-audit');
  assert.deepEqual([audit.evidence.length, audit.evidence[0].id, audit.evidence[0].end, audit.evidence[0].dropPct], [1, rec.id, T0 + 8 * H, 1.5]);
  assert.equal(pushes.length, 1);

  // Ben's device uploads an hour it had kept back: the stretch is explained after all. The record stays, cleared.
  await usage(db, 'mB', T0 + 6 * H);
  clock.now += H;
  audit = await admin('/api/admin/quota-audit');
  assert.equal(audit.evidence.length, 1);
  assert.deepEqual([audit.evidence[0].clearedAt, audit.evidence[0].clearedReason], [clock.now, 'claimed-later']);
  assert.deepEqual((await admin('/api/board')).quotaEvidence, { open: 0, latest: null });
  assert.deepEqual(audit.members, [], 'cleared records do not count against anyone');
});

test('the owner dismisses the banner; the record stays', async () => {
  const { db, clock, admin } = await setup();
  await addMember(db, 'mA', 'Ann');
  await reading(db, T0 + 2 * H, 50);
  await reading(db, T0 + 3 * H, 49);
  clock.now = T0 + 40 * H;
  await admin('/api/admin/quota-audit');
  assert.equal((await admin('/api/board')).quotaEvidence.open, 1);
  assert.deepEqual(await admin('/api/admin/quota-evidence/ack', { method: 'POST', body: {} }), { ok: true });
  assert.deepEqual((await admin('/api/board')).quotaEvidence, { open: 0, latest: null });
  const audit = await admin('/api/admin/quota-audit');
  assert.equal(audit.evidence.length, 1);
  assert.equal(audit.evidence[0].ackedAt, T0 + 40 * H);
  assert.equal(audit.evidence[0].clearedAt, null);
  assert.equal(audit.members.find((m) => m.name === 'Ann').stretches, 1);
});

test('a member\'s sync is enough to write a new record down, without the owner opening anything', async () => {
  const { db, clock, admin, call } = await setup();
  const ann = await admin('/api/admin/members', { method: 'POST', body: { usageFrom: 0, name: 'Ann', quotaPct: 25 } });
  await reading(db, T0 + 2 * H, 50);
  await reading(db, T0 + 3 * H, 49);
  clock.now = T0 + 6 * H;
  const res = await call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + ann.token },
    body: { deviceId: 'dev_ann_00001', client: { kind: 'cli', version: '1.0.15' }, syncedAt: clock.now, usageThroughAt: clock.now, lookbackDays: 31, incompleteSync: false, buckets: [], odometer: { dbFiles: 1, allTimeSteps: 0, allTimeTokens: 0 } },
  });
  assert.equal(res.ok, true);
  const rows = await db.all('SELECT id, drop_pct FROM quota_evidence');
  assert.deepEqual(rows.map((r) => [r.id, r.drop_pct]), [['gemini-weekly:' + (T0 + 2 * H), 1]]);
});
