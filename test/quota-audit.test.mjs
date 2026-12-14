// Unclaimed quota drops: stretches where Google's weekly quota fell but reported usage cannot account for it.
import assert from 'node:assert/strict';
import test from 'node:test';

import { ensureSchema } from '../packages/server-core/src/schema.mjs';
import {
  computeUnclaimedDrops,
  deviceAccountStatements,
  recordQuotaReadings,
} from '../packages/server-core/src/stats/quota-audit.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 13, 0, 0, 0); // 08:00 Beijing
const RESET = T0 + 5 * 24 * H;

async function freshDb() {
  const db = createSqliteAdapter(':memory:');
  await ensureSchema(db);
  return db;
}

async function addMember(db, id, name, role = 'member') {
  await db.run('INSERT INTO members (id, name, token_hash, active, created_at, role, quota_pct) VALUES (?, ?, ?, 1, ?, ?, ?)', [
    id, name, 'h_' + id, T0 - 10 * H, role, role === 'manager' ? 0 : 25,
  ]);
}

async function addDevice(db, memberId, deviceId, platform, { lastSeenAt, throughAt }) {
  await db.run(
    `INSERT INTO member_devices (member_id, device_id, platform, client_kind, client_version, last_ip, last_country, last_city, last_seen_at, first_seen_at)
     VALUES (?, ?, ?, 'cli', '1.0.7', '', '', '', ?, ?)`,
    [memberId, deviceId, platform, lastSeenAt, T0 - 10 * H],
  );
  if (throughAt) await db.run('INSERT INTO device_sync_coverage (member_id, device_id, through_at) VALUES (?, ?, ?)', [memberId, deviceId, throughAt]);
}

// Neon at $3 / $15 per million input / output: 1M input + 200k output = $6.
async function addUsage(db, memberId, deviceId, hourMs, scale = 1) {
  await db.run(
    `INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
     VALUES (?, ?, ?, 'cli', 'Gemini 4 Neon', ?, ?, 0, 0, 10, 0, ?)`,
    [memberId, deviceId, hourMs, 1_000_000 * scale, 200_000 * scale, hourMs + H],
  );
}

const quotaAt = (at, pct) => ({
  configured: true,
  source: 'sync',
  observedAt: at,
  gemini: { weeklyPct: pct, weeklyResetAt: RESET },
  thirdParty: { weeklyPct: 100, weeklyResetAt: RESET },
});

test('quota readings: only drops within a reset window, unchanged ones thinned out, stale higher ones skipped', async () => {
  const db = await freshDb();
  const rec = (at, pct) => recordQuotaReadings(db, quotaAt(at, pct), { memberId: 'm1', now: at });
  await rec(T0, 90);
  await rec(T0 + 2 * 60_000, 90); // unchanged, too soon: skipped
  await rec(T0 + 15 * 60_000, 90); // unchanged but 15 min later: kept
  await rec(T0 + 20 * 60_000, 89.5);
  await rec(T0 + 25 * 60_000, 89.7); // a slower device's older value: skipped
  await rec(T0 + 20 * 60_000, 80); // not newer than the last reading: skipped
  const rows = await db.all("SELECT observed_at, remaining_pct FROM quota_readings WHERE pool = 'gemini-weekly' ORDER BY observed_at");
  assert.deepEqual(rows.map((r) => [r.observed_at - T0, r.remaining_pct]), [[0, 90], [15 * 60_000, 90], [20 * 60_000, 89.5]]);
});

test('device account timeline: one row per run of the same state', async () => {
  const db = await freshDb();
  const sync = (at, status) => db.batch(deviceAccountStatements({ memberId: 'm1', deviceId: 'd1', status, now: at }));
  await sync(T0, 'verified');
  await sync(T0 + H, 'verified');
  await sync(T0 + 2 * H, 'mismatch');
  await sync(T0 + 3 * H, 'mismatch');
  await sync(T0 + 4 * H, 'verified');
  const rows = await db.all('SELECT status, first_at, last_at FROM device_account_log ORDER BY first_at');
  assert.deepEqual(rows.map((r) => [r.status, (r.first_at - T0) / H, (r.last_at - T0) / H]), [
    ['verified', 0, 1],
    ['mismatch', 2, 3],
    ['verified', 4, 4],
  ]);
  // Two different states in the same millisecond: the later one wins, nothing throws.
  await sync(T0 + 5 * H, 'mismatch');
  await sync(T0 + 5 * H, 'verified');
  const last = await db.get('SELECT status FROM device_account_log ORDER BY first_at DESC LIMIT 1');
  assert.equal(last.status, 'verified');
});

test('a drop nobody reported is listed with each member\'s evidence; drops covered by reported usage are not', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  await addMember(db, 'mB', 'Ben');
  await addMember(db, 'mC', 'Cho');
  await addMember(db, 'mO', 'Owner', 'manager');
  const late = T0 + 30 * H;
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: late, throughAt: late });
  await addDevice(db, 'mB', 'devBen0002', 'Windows', { lastSeenAt: late, throughAt: late });
  await addDevice(db, 'mC', 'devCho0003', 'Linux', { lastSeenAt: T0 + 1 * H, throughAt: T0 + 1 * H }); // went quiet early
  await addDevice(db, 'mO', 'devOwn0004', 'Windows', { lastSeenAt: late, throughAt: late });
  // Ben was on another account during the second stretch.
  await db.batch(deviceAccountStatements({ memberId: 'mB', deviceId: 'devBen0002', status: 'mismatch', now: T0 + 11 * H }));
  await db.batch(deviceAccountStatements({ memberId: 'mB', deviceId: 'devBen0002', status: 'mismatch', now: T0 + 13 * H }));

  // Three sessions by Ann that the quota follows ($6 per hour ≈ 0.6% each hour): these teach the rate.
  const readings = [];
  let pct = 95;
  for (const startHour of [2, 5, 8]) {
    readings.push([T0 + startHour * H, pct]);
    await addUsage(db, 'mA', 'devAnn0001', T0 + startHour * H);
    await addUsage(db, 'mA', 'devAnn0001', T0 + (startHour + 1) * H);
    pct -= 1.2;
    readings.push([T0 + (startHour + 2) * H, pct]);
  }
  // Hours 11–13: the quota falls 2.0% and nobody reported anything.
  readings.push([T0 + 11 * H, pct]);
  pct -= 2.0;
  readings.push([T0 + 13 * H, pct]);
  for (const [at, value] of readings) await recordQuotaReadings(db, quotaAt(at, Math.round(value * 10) / 10), { memberId: 'mA', now: at });

  const report = await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 });
  const gemini = report.pools.find((p) => p.key === 'gemini');
  assert.equal(gemini.rate.basis, 'median');
  assert.ok(Math.abs(gemini.rate.pctPerUsd - 0.1) < 0.001, 'about 1.2% per $12');
  assert.equal(gemini.stretches.length, 1, 'only the unexplained stretch is listed');

  const s = gemini.stretches[0];
  assert.deepEqual([s.start, s.end, s.dropPct, s.claimedUsd, s.unclaimedPct, s.status], [T0 + 11 * H, T0 + 13 * H, 2, 0, 2, 'unclaimed']);
  assert.equal(s.startText, '12-13 19:00', 'times are Beijing time');
  const kinds = Object.fromEntries(s.people.map((p) => [p.name, p.devices.map((d) => d.kind)]));
  assert.deepEqual(kinds, { Ann: ['clean'], Ben: ['other-account'], Cho: ['silent'], Owner: ['clean'] });
  assert.ok(s.people.find((p) => p.name === 'Cho').devices[0].text.includes('没有联络看板'));

  // The Claude pool never moved: nothing to report there.
  assert.deepEqual(report.pools.find((p) => p.key === 'thirdParty').stretches, []);
});

test('a stretch still waiting for a device to upload says so instead of accusing anyone', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: T0 + 3 * H, throughAt: T0 + 1 * H });
  await recordQuotaReadings(db, quotaAt(T0 + 1 * H, 90), { now: T0 + 1 * H });
  await recordQuotaReadings(db, quotaAt(T0 + 3 * H, 89), { now: T0 + 3 * H });
  const s = (await computeUnclaimedDrops(db, { now: T0 + 4 * H, days: 2 })).pools[0].stretches[0];
  assert.equal(s.status, 'waiting');
  assert.equal(s.people[0].devices[0].kind, 'pending');
});

test('a drop far bigger than what was reported at the same time is listed too', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  await addMember(db, 'mB', 'Ben');
  const late = T0 + 30 * H;
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: late, throughAt: late });
  await addDevice(db, 'mB', 'devBen0002', 'Windows', { lastSeenAt: late, throughAt: late });
  // Three clean sessions teach about 0.1% per $1.
  let pct = 95;
  const readings = [];
  for (const startHour of [1, 4, 7]) {
    readings.push([T0 + startHour * H, pct]);
    await addUsage(db, 'mA', 'devAnn0001', T0 + startHour * H, 2);
    pct -= 1.2;
    readings.push([T0 + (startHour + 1) * H, pct]);
  }
  // Hour 12: Ben reports $6 (about 0.6%) but the quota falls 3%.
  readings.push([T0 + 12 * H, pct]);
  await addUsage(db, 'mB', 'devBen0002', T0 + 12 * H);
  pct -= 3;
  readings.push([T0 + 13 * H, pct]);
  for (const [at, value] of readings) await recordQuotaReadings(db, quotaAt(at, Math.round(value * 10) / 10), { now: at });

  const g = (await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 })).pools[0];
  assert.equal(g.rate.basis, 'median');
  assert.equal(g.stretches.length, 1);
  const s = g.stretches[0];
  assert.equal(s.dropPct, 3);
  assert.ok(Math.abs(s.claimedPct - 0.6) < 0.05, 'Ben\'s reported share');
  assert.ok(s.unclaimedPct >= 2.3 && s.unclaimedPct <= 2.5);
  assert.equal(s.people.find((p) => p.name === 'Ben').devices[0].kind, 'reported');
  assert.ok(g.cycle.claimedPct != null, 'the whole cycle is compared once the rate is measured');
});

test('the reading archive keeps every device\'s full-precision readings, all four pools, and exports them', async () => {
  const { archiveQuotaReading, loadQuotaReadingLog } = await import('../packages/server-core/src/stats/quota-audit.mjs');
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  // The shape a synced reading has after the board normalises it (flat fields).
  const q = (at, gw, g5) => ({
    observedAt: at,
    geminiWeeklyPct: gw,
    geminiWeeklyResetAt: RESET,
    gemini5hPct: g5,
    gemini5hResetAt: T0 + 5 * H,
    thirdPartyWeeklyPct: 99.937624,
    thirdPartyWeeklyResetAt: RESET,
    thirdParty5hPct: 100,
    thirdParty5hResetAt: null,
  });
  await archiveQuotaReading(db, q(T0, 87.26823, 92.32017), { memberId: 'mA', deviceId: 'devAnn0001', now: T0 });
  await archiveQuotaReading(db, q(T0 + 60_000, 87.26823, 92.32017), { memberId: 'mA', deviceId: 'devAnn0001', now: T0 + 60_000 }); // unchanged, 1 min later
  await archiveQuotaReading(db, q(T0 + 120_000, 87.25101, 92.11876), { memberId: 'mA', deviceId: 'devAnn0001', now: T0 + 120_000 });
  await archiveQuotaReading(db, { ...q(T0 + 180_000, 50, 50), source: 'manual' }, { memberId: 'mA', deviceId: 'devAnn0001', now: T0 + 180_000 });

  const rows = await loadQuotaReadingLog(db, { since: 0 });
  const gw = rows.filter((r) => r.pool === 'gemini-weekly');
  assert.deepEqual(gw.map((r) => r.remainingPct), [87.26823, 87.25101], 'full precision, unchanged repeat thinned, hand-typed ignored');
  assert.deepEqual([...new Set(rows.map((r) => r.pool))].sort(), ['3p-5h', '3p-weekly', 'gemini-5h', 'gemini-weekly']);
  assert.equal(gw[0].member, 'Ann');
  assert.equal(gw[0].device, '#0001');

  // The nested shape of the reconciled master quota is read too.
  await archiveQuotaReading(db, { observedAt: T0 + 240_000, gemini: { weeklyPct: 87.2401, weeklyResetAt: RESET } }, { memberId: 'mA', deviceId: 'owner-console', now: T0 + 240_000 });
  assert.ok((await loadQuotaReadingLog(db, { since: 0 })).some((r) => r.remainingPct === 87.2401 && r.device === '主号上报'));
});

test('full-precision readings make much smaller unclaimed drops visible', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  const late = T0 + 30 * H;
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: late, throughAt: late });
  // 0.12345% gone with nothing reported: below the 0.3% bar for rounded readings, above the 0.05% bar for fine ones.
  await recordQuotaReadings(db, quotaAt(T0 + 2 * H, 87.26823), { now: T0 + 2 * H });
  await recordQuotaReadings(db, quotaAt(T0 + 3 * H, 87.14478), { now: T0 + 3 * H });
  const s = (await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 })).pools[0].stretches;
  assert.equal(s.length, 1);
  assert.equal(s[0].dropPct, 0.1235);
  assert.equal(s[0].endPct, 87.14478);
});

test('end to end: a verified member\'s synced reading lands in the archive at full precision; another account\'s does not', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  const now = T0 + 2 * H;
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const m = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { name: 'Ann', email: 'ann@example.com', quotaPct: 25 } });
  const sync = (email, fraction, deviceId) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + m.token },
    body: {
      deviceId,
      client: { kind: 'cli', version: '1.0.8' },
      account: { emailHash: hashEmailSha256(email), status: 'verified' },
      buckets: [],
      subscriptionQuota: {
        observedAt: now,
        planTier: 'Google AI Ultra',
        emailHash: hashEmailSha256(email),
        buckets: { 'gemini-weekly': { remainingFraction: fraction, resetTime: new Date(RESET).toISOString() } },
      },
    },
  });
  assert.equal((await sync('ann@example.com', 0.8726823, 'dev_ann_00001')).ok, true);
  assert.equal((await sync('someone-else@example.com', 0.5, 'dev_ann_00002')).ok, true);
  const out = await call('/api/admin/quota-readings?days=1', { headers: { 'X-Admin-Key': 'k' } });
  assert.deepEqual(out.readings.map((r) => [r.pool, r.remainingPct, r.member, r.device]), [['gemini-weekly', 87.26823, 'Ann', '#0001']]);
});

test('本周期 on the board follows the plan\'s weekly quota window', async () => {
  const { getPeriodWindow } = await import('../packages/server-core/src/stats/caps-lock.mjs');
  const reset = Date.UTC(2026, 11, 19, 6, 59, 3); // Google's next weekly reset
  const now = Date.UTC(2026, 11, 13, 16, 30); // 12-14 00:30 Beijing
  const w = getPeriodWindow('cycle', { now, weeklyResetAt: reset });
  assert.deepEqual([w.basis, w.startMs, w.endMs, w.resetAt], ['weekly-quota', reset - 7 * 24 * H, now, reset]);
  assert.equal(w.fromDate, '2026-12-12');
  // No fresh reading since the reset passed: the next week has begun.
  const later = getPeriodWindow('cycle', { now: reset + 3 * H, weeklyResetAt: reset });
  assert.equal(later.startMs, reset);
  // Without a known reset: the monthly cycle, as before (caps and alerts keep using it).
  assert.equal(getPeriodWindow('cycle', { now }).basis, undefined);
});

test('a low reading rejected as a possible forgery is cleared once another member reads the same; a forged one stays', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
  let now = T0 + 2 * H;
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const admin = { 'X-Admin-Key': 'k' };
  const add = (name) => call('/api/admin/members', { method: 'POST', headers: admin, body: { name, email: name.toLowerCase() + '@example.com', quotaPct: 25 } });
  const [ann, ben, cho, dee] = [await add('Ann'), await add('Ben'), await add('Cho'), await add('Dee')];
  const read = (m, name, fraction) => call('/api/sync', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + m.token },
    body: {
      deviceId: 'dev_' + name.toLowerCase() + '_00001',
      client: { kind: 'cli', version: '1.0.8' },
      account: { emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'), status: 'verified' },
      buckets: [],
      subscriptionQuota: {
        observedAt: now,
        planTier: 'Google AI Ultra',
        emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'),
        buckets: { '3p-weekly': { remainingFraction: fraction, resetTime: new Date(RESET).toISOString() } },
      },
    },
  });
  const outlierOf = async (memberId) => (await call('/api/admin/overview', { headers: admin })).integrityEvents
    .find((e) => e.kind === 'quota.outlier' && e.member_id === memberId);

  // Two members see 87.6%; minutes later Ben's device is the first to see a real drop to 54.3%.
  await read(ann, 'Ann', 0.876);
  await read(cho, 'Cho', 0.876);
  now += 6 * 60_000;
  await read(ben, 'Ben', 0.543);
  assert.equal((await outlierOf(ben.member.id)).severity, 'high');
  // A minute later Cho's device reads the same drop: Ben's reading was real.
  now += 60_000;
  await read(cho, 'Cho', 0.536);
  const cleared = await outlierOf(ben.member.id);
  assert.equal(cleared.severity, 'info');
  assert.match(cleared.summary, /随后 Cho 的设备也读到 53\.6%/);

  // Dee claims 10% while everyone else keeps seeing about 53%: nobody confirms it, so it stays a risk.
  now += 2 * 60_000;
  await read(dee, 'Dee', 0.1);
  now += 60_000;
  await read(ann, 'Ann', 0.53);
  await read(cho, 'Cho', 0.53);
  assert.equal((await outlierOf(dee.member.id)).severity, 'high');
});
