// Unclaimed quota drops: stretches where Google's weekly quota fell while nobody reported any usage, and the records kept of them.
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
async function addUsage(db, memberId, deviceId, hourMs, scale = 1, model = 'Gemini 4 Neon') {
  await db.run(
    `INSERT INTO usage_buckets (member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, thinking_tokens, steps, est_usd, updated_at)
     VALUES (?, ?, ?, 'cli', ?, ?, ?, 0, 0, 10, 0, ?)`,
    [memberId, deviceId, hourMs, model, 1_000_000 * scale, 200_000 * scale, hourMs + H],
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

test('a drop nobody reported is listed with each member\'s evidence; drops while someone was using it are not', async () => {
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
  // Ben was on another account during the unclaimed stretch.
  await db.batch(deviceAccountStatements({ memberId: 'mB', deviceId: 'devBen0002', status: 'mismatch', now: T0 + 12 * H }));
  await db.batch(deviceAccountStatements({ memberId: 'mB', deviceId: 'devBen0002', status: 'mismatch', now: T0 + 15 * H }));

  // Three sessions by Ann, however much they took: someone was using it, so they are not judged.
  const readings = [];
  let pct = 95;
  for (const [startHour, fall] of [[2, 1.2], [5, 4], [8, 0.4]]) {
    readings.push([T0 + startHour * H, pct]);
    await addUsage(db, 'mA', 'devAnn0001', T0 + startHour * H);
    await addUsage(db, 'mA', 'devAnn0001', T0 + (startHour + 1) * H);
    pct -= fall;
    readings.push([T0 + (startHour + 2) * H, pct]);
  }
  // Hours 13–15: the quota falls 2.0% and nobody reported anything from 11:00 on.
  readings.push([T0 + 13 * H, pct]);
  pct -= 1.2;
  readings.push([T0 + 14 * H, pct]);
  pct -= 0.8;
  readings.push([T0 + 15 * H, pct]);
  for (const [at, value] of readings) await recordQuotaReadings(db, quotaAt(at, Math.round(value * 10) / 10), { memberId: 'mA', now: at });

  const report = await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 });
  const gemini = report.pools.find((p) => p.key === 'gemini');
  assert.equal(gemini.stretches.length, 1, 'only the stretch nobody reported anything for');

  const s = gemini.stretches[0];
  assert.deepEqual([s.start, s.end, s.dropPct, s.unclaimedPct, s.status], [T0 + 13 * H, T0 + 15 * H, 2, 2, 'unclaimed']);
  assert.equal(s.startText, '12-13 21:00', 'times are Beijing time');
  assert.equal(s.windowText, '12-13 20:30 – 12-13 23:15', 'from 30 min before to 15 min after');
  assert.deepEqual(s.readings.map((r) => [r.text, r.pct, r.by]), [['12-13 21:00', 89.4, 'Ann'], ['12-13 22:00', 88.2, 'Ann'], ['12-13 23:00', 87.4, 'Ann']]);
  const kinds = Object.fromEntries(s.people.map((p) => [p.name, p.devices.map((d) => d.kind)]));
  assert.deepEqual(kinds, { Ann: ['clean'], Ben: ['other-account'], Cho: ['silent'], Owner: ['clean'] });
  assert.ok(s.people.find((p) => p.name === 'Cho').devices[0].text.includes('没有联络看板'));
  assert.deepEqual(s.unaccounted, [{ name: 'Cho', tag: '#0003', kind: 'silent' }], 'the evidence names the one device that could still have been it');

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

test('usage within half an hour before a drop claims it, usage that ended earlier does not; usage that starts after the reading does not', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  await addMember(db, 'mB', 'Ben');
  const late = T0 + 30 * H;
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: late, throughAt: late });
  await addDevice(db, 'mB', 'devBen0002', 'Windows', { lastSeenAt: late, throughAt: late });
  const at = (h, m = 0) => T0 + h * H + m * 60_000;
  await addUsage(db, 'mA', 'devAnn0001', at(10)); // until 11:00; Google shows it from 11:20 on
  await addUsage(db, 'mB', 'devBen0002', at(17), 0.01); // a few cents, until 18:00, before a 1% drop from 18:20: still not judged
  await addUsage(db, 'mB', 'devBen0002', at(22)); // starts after the 21:40 reading: cannot be in it
  for (const [t, pct] of [[at(11, 20), 90], [at(12), 87], [at(12, 10), 87], [at(12, 40), 86.5], [at(18, 20), 87], [at(18, 40), 86], [at(21), 86], [at(21, 40), 85]]) {
    await recordQuotaReadings(db, quotaAt(t, pct), { now: t });
  }
  const g = (await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 })).pools[0];
  assert.deepEqual(g.stretches.map((s) => [s.start, s.end, s.dropPct]), [[at(21), at(21, 40), 1], [at(12, 10), at(12, 40), 0.5]], 'newest first; the one at 12:10 began 70 min after anyone used it');
  assert.equal(g.stretches[0].people.find((p) => p.name === 'Ben').devices[0].kind, 'clean');
});

test('usage of a model the board cannot place claims drops in every pool', async () => {
  const db = await freshDb();
  await addMember(db, 'mA', 'Ann');
  const late = T0 + 30 * H;
  await addDevice(db, 'mA', 'devAnn0001', 'macOS', { lastSeenAt: late, throughAt: late });
  await addUsage(db, 'mA', 'devAnn0001', T0 + 2 * H, 1, 'Mystery Model 9');
  await addUsage(db, 'mA', 'devAnn0001', T0 + 8 * H, 1, 'Gemini 4 Neon');
  const q = (t, claude) => ({ configured: true, source: 'sync', observedAt: t, gemini: { weeklyPct: 90, weeklyResetAt: RESET }, thirdParty: { weeklyPct: claude, weeklyResetAt: RESET } });
  for (const [t, claude] of [[T0 + 2 * H, 80], [T0 + 3 * H, 79], [T0 + 8 * H, 79], [T0 + 9 * H, 78]]) await recordQuotaReadings(db, q(t, claude), { now: t });
  const claude = (await computeUnclaimedDrops(db, { now: T0 + 40 * H, days: 3 })).pools.find((p) => p.key === 'thirdParty');
  // The unknown model covers 02:00–03:00; Gemini usage does not explain a Claude drop.
  assert.deepEqual(claude.stretches.map((s) => s.start), [T0 + 8 * H]);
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

test('a reading by the server is enough to write an unclaimed drop down: nobody has to sync or open the page', async () => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const start = Date.now();
  let now = start;
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const read = async (minutes, pct) => {
    now = start + minutes * 60_000;
    const res = await app(new Request('https://b.example.com/api/admin/master-quota', {
      method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'server-agy', observedAt: now, geminiWeeklyPct: pct, geminiWeeklyResetAt: start + 5 * 24 * H }),
    }));
    assert.equal(res.status, 200);
  };
  await read(0, 90);
  await read(10, 90);
  assert.equal((await db.all('SELECT id FROM quota_evidence')).length, 0);
  await read(20, 88);
  const rows = await db.all('SELECT drop_pct FROM quota_evidence');
  assert.deepEqual(rows.map((r) => Number(r.drop_pct)), [2]);
});
