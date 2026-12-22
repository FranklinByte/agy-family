import assert from 'node:assert/strict';
import test from 'node:test';

import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { classifyQuotaPoolForModel } from '../packages/server-core/src/stats/quota-reconcile.mjs';
import { attributePoolByTime, SETTLED_FROM_MS, usageNotInFigure } from '../packages/server-core/src/stats/quota-timeline.mjs';
import { quotaWeightOf, sanitizeQuotaWeights } from '../packages/server-core/src/stats/quota-weights.mjs';
import { computeUnclaimedDrops, recordQuotaReadings } from '../packages/server-core/src/stats/quota-audit.mjs';

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const RESET = Date.UTC(2027, 0, 2, 7, 0, 0);
const START = RESET - 168 * H;
const POOL = 'gemini-weekly';
const reading = (at, pct) => ({ pool: POOL, observed_at: at, remaining_pct: pct, reset_at: RESET });
const bucket = (member, hourMs, usd, extra = {}) => ({ member_id: member, bucket_hour_ms: hourMs, model: 'Gemini 4 Neon', input_tokens: 1000, output_tokens: 0, cache_read_tokens: 0, steps: 5, est_usd: usd, ...extra });
const split = (o) => attributePoolByTime({
  info: { pool: POOL, remainingPct: o.remaining, observedAt: o.at, resetAt: RESET, cycleStartMs: START }, readings: o.readings, settled: o.settled !== false,
  buckets: o.buckets, family: 'gemini', classify: (m) => classifyQuotaPoolForModel(m), costOf: (b) => b.est_usd, memberIds: new Set(o.members || ['A', 'B']),
});

test('a dip that Google gives back is charged to nobody, and an idle member does not move', () => {
  const readings = [reading(START + H, 90), reading(START + 2 * H, 90), reading(START + 3 * H, 85.5), reading(START + 4 * H, 88), reading(START + 5 * H, 88)];
  const buckets = [bucket('A', START, 10), bucket('B', START + 2 * H, 10)];
  const before = split({ readings: readings.slice(0, 2), buckets, remaining: 90, at: START + 2 * H });
  const during = split({ readings: readings.slice(0, 3), buckets, remaining: 85.5, at: START + 3 * H });
  const after = split({ readings, buckets, remaining: 88, at: START + 5 * H });
  for (const t of [before, during, after]) assert.equal(t.byMember.get('A').pct, 10, 'A stopped after the first hour');
  assert.equal(during.byMember.get('B').pct, 4.5);
  assert.equal(after.byMember.get('B').pct, 2, 'half of the dip came back');
  assert.equal(after.attributedPct + after.unattributedPct, 12, 'the parts add up to the figure');
  // The list of lows gives A less every time the pool dips deeper than it ends up.
  const lows = split({ readings, buckets, remaining: 88, at: START + 5 * H, settled: false });
  assert.notEqual(lows.byMember.get('A').pct, 10);
});

test('what someone no longer on the board used is not billed to the others', () => {
  const t = split({ readings: [reading(START + 2 * H, 80)], buckets: [bucket('A', START, 5), bucket('gone', START, 15)], remaining: 80, at: START + 3 * H });
  assert.equal(t.byMember.get('A').pct, 5);
  assert.equal(t.departedPct, 15);
  assert.equal(t.unattributedPct, 0);
});

test('each day of a member\'s share is kept, in the board\'s time zone', () => {
  const t = split({ readings: [reading(START + 2 * H, 95), reading(START + 30 * H, 92)], buckets: [bucket('A', START, 5), bucket('A', START + 29 * H, 5)], remaining: 92, at: START + 31 * H });
  assert.deepEqual(t.byMember.get('A').daily, { '2026-12-26': 5, '2026-12-27': 3 });
});

test('usage the figure does not show yet counts at once, and stops counting when the figure has it or half an hour is over', () => {
  const now = START + 50 * H;
  const rateOf = (pct, usd) => (usd >= 20 ? pct / usd : 0.05);
  const marks = [{ at: now - 40 * MIN, remaining: 90, usage: { A: 60, B: 40 } }, { at: now - 32 * MIN, remaining: 90, usage: { A: 60, B: 40 } }, { at: now - 5 * MIN, remaining: 90, usage: { A: 75, B: 40 } }];
  const burst = usageNotInFigure({ marks, usage: new Map([['A', 90], ['B', 40]]), remaining: 90, now, rateOf });
  assert.equal(burst.rate, 0.1, '10% for $100 up to the mark; the $30 still to come does not thin it out');
  assert.equal(Math.round(burst.byMember.get('A').pct * 10) / 10, 3);
  assert.equal(burst.byMember.has('B'), false);
  const half = usageNotInFigure({ marks, usage: new Map([['A', 90], ['B', 40]]), remaining: 88.5, now, rateOf });
  assert.equal(Math.round(half.byMember.get('A').pct * 10) / 10, 1.5);
  const all = usageNotInFigure({ marks, usage: new Map([['A', 90], ['B', 40]]), remaining: 86, now, rateOf });
  assert.equal(all.byMember.size, 0);
  assert.equal(usageNotInFigure({ marks, usage: new Map([['A', 90]]), remaining: 90, now: now + 2 * H, rateOf }), null, 'the reader has stopped: no marks to go by');
});

test('Carbon takes three times the quota of its list price; a board can set its own weights', () => {
  assert.equal(quotaWeightOf('Gemini 4 Carbon'), 3);
  for (const m of ['Gemini 4 Neon', 'Gemini 4 Hydrogen', 'Gemini Helium', 'Claude Opus 5.5']) assert.equal(quotaWeightOf(m), 1);
  assert.equal(quotaWeightOf('Gemini 4 Carbon', { quotaWeights: { 'gemini-4-carbon': 2 } }), 2);
  assert.equal(sanitizeQuotaWeights({ 'Gemini 4 Neon': 1.5 }).value['gemini-4-neon'], 1.5);
  assert.equal(sanitizeQuotaWeights({ x: 0 }).ok, false);
});

// --- through the board --------------------------------------------------------------------------------------------

async function board({ start, reset, manager = true }) {
  let now = start;
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://b.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  const admin = { 'X-Admin-Key': 'k' };
  await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { overQuotaAction: 'auto-lock', splitByTimeFromMs: 0 } });
  if (manager) await call('/api/admin/members', { method: 'POST', headers: admin, body: { name: 'Own', role: 'manager', quotaPct: 0 } });
  const people = {};
  const add = async (name, quotaPct = 50) => { people[name] = await call('/api/admin/members', { method: 'POST', headers: admin, body: { name, quotaPct, usageFrom: 0, email: name.toLowerCase() + '@example.com' } }); return people[name]; };
  let steps = 0;
  const sync = (name, buckets = [], { quota, extra = {} } = {}) => {
    const hash = hashEmailSha256(name.toLowerCase() + '@example.com');
    steps += 10;
    return call('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + people[name].token }, body: {
      deviceId: 'dev_' + name.toLowerCase() + '_00001', client: { kind: 'cli', version: '1.0.17' }, account: { emailHash: hash, status: 'verified' }, syncedAt: now, usageThroughAt: now, lookbackDays: 7,
      odometer: { dbFiles: 1, allTimeSteps: steps, allTimeTokens: steps * 1000 }, buckets,
      ...(quota !== undefined ? { subscriptionQuota: { observedAt: now, planTier: 'Google AI Ultra', emailHash: hash, buckets: { [POOL]: { remainingFraction: quota, resetTime: new Date(reset).toISOString() } } } } : {}), ...extra } });
  };
  const serverReads = (pct) => call('/api/admin/master-quota', { method: 'POST', headers: admin, body: { source: 'server-agy', observedAt: now, planTier: 'Google AI Ultra', buckets: { [POOL]: { remainingFraction: pct / 100, resetTime: new Date(reset).toISOString() }, '3p-weekly': { remainingFraction: 1, resetTime: new Date(reset).toISOString() } } } });
  const show = async () => { const b = await call('/api/board?period=cycle', { headers: admin }); return { b, pct: (n) => b.members.find((m) => m.name === n)?.subscriptionUsage.gemini.memberPoolPct, of: (n) => b.members.find((m) => m.name === n) }; };
  return { db, call, admin, people, add, sync, serverReads, show, at: (t) => { now = t; }, now: () => now };
}
// $1 of input: Neon $3/M, Carbon $4/M.
const neon = (hourMs, usd) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: Math.round(usd / 3 * 1e6), outputTokens: 0, cacheReadTokens: 0, steps: Math.max(1, Math.round(usd * 10)) });
const carbon = (hourMs, usd) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Carbon', inputTokens: Math.round(usd / 4 * 1e6), outputTokens: 0, cacheReadTokens: 0, steps: Math.max(1, Math.round(usd * 10)) });

test('board: the server\'s reading decides while it is fresh, a member\'s wrong one does not; without the reader members count again', async () => {
  const x = await board({ start: START + 2 * H, reset: RESET });
  await x.add('Ann'); await x.add('Ben');
  await x.serverReads(90);
  await x.sync('Ann', [neon(START + H, 30)]);
  await x.sync('Ben', [], { quota: 0.75 });
  assert.equal((await x.show()).b.masterSubscriptionQuota.gemini.weeklyPct, 90);
  assert.equal((await x.show()).pct('Ann'), 10);
  x.at(START + 3 * H);
  await x.sync('Ben', [], { quota: 0.8 });
  assert.equal((await x.show()).b.masterSubscriptionQuota.gemini.weeklyPct, 80, 'an hour without the reader: the members\' figures stand in');
});

test('board: a cycle that began before the switch still reads and weighs as it did', async () => {
  const reset = SETTLED_FROM_MS + 2 * DAY;
  const x = await board({ start: SETTLED_FROM_MS - 2 * DAY, reset });
  await x.add('Ann'); await x.add('Ben');
  const h = Math.floor(x.now() / H) * H;
  await x.serverReads(90);
  await x.sync('Ann', [carbon(h, 10)]);
  await x.sync('Ben', [neon(h, 10)], { quota: 0.88 });
  const s = await x.show();
  assert.equal(s.b.masterSubscriptionQuota.gemini.weeklyPct, 88);
  assert.equal(s.pct('Ann'), s.pct('Ben'), 'no Carbon weight yet');
});

test('board: in a new cycle Carbon weighs three times in the shares, while the dollars shown stay list price', async () => {
  const x = await board({ start: START + H, reset: RESET });
  await x.add('Ann'); await x.add('Ben');
  await x.sync('Ann', [carbon(START, 10)]);
  await x.sync('Ben', [neon(START, 10)]);
  x.at(START + 2 * H);
  await x.serverReads(92);
  const s = await x.show();
  assert.equal(s.pct('Ann'), 6);
  assert.equal(s.pct('Ben'), 2);
  assert.equal(s.of('Ann').subscriptionUsage.gemini.memberUsd, 10);
});

test('board: a burst right after a reading is seen within minutes, not at the next full hour', async () => {
  const x = await board({ start: START + 20 * H, reset: RESET });
  await x.add('Ann', 25); await x.add('Ben', 75);
  await x.sync('Ann', [neon(START + 10 * H, 100)]);
  await x.sync('Ben', [neon(START + 10 * H, 100)]);
  await x.serverReads(60);
  assert.equal((await x.show()).pct('Ann'), 20);
  for (const m of [10, 20, 30]) { x.at(START + 20 * H + m * MIN); await x.serverReads(60); }
  x.at(START + 20 * H + 35 * MIN);
  const r = await x.sync('Ann', [neon(START + 10 * H, 100), neon(START + 20 * H, 40)]);
  assert.equal((await x.show()).pct('Ann'), 28, '$40 at 0.2% a dollar, though Google still says 60%');
  assert.equal(r.member.lock.locked, true);
});

test('board without an owner among its members: the server\'s readings are archived and used all the same', async () => {
  const x = await board({ start: START + H, reset: RESET, manager: false });
  await x.add('Ann');
  await x.serverReads(97.12345);
  const rows = await x.db.all("SELECT remaining_pct FROM quota_reading_log WHERE pool = ? AND device_id = 'owner-console'", [POOL]);
  assert.deepEqual(rows.map((r) => r.remaining_pct), [97.12345]);
});

test('board: removing someone mid-week leaves everyone else\'s share alone and creates no evidence', async () => {
  const x = await board({ start: START + H, reset: RESET });
  await x.add('Ann'); await x.add('Bad');
  await x.serverReads(100);
  x.at(START + 2 * H);
  await x.sync('Ann', [neon(START + H, 10)]);
  await x.sync('Bad', [neon(START + H, 30)]);
  x.at(START + 3 * H);
  await x.serverReads(80);
  assert.equal((await x.show()).pct('Ann'), 5);
  await x.call('/api/admin/members/' + x.people.Bad.member.id, { method: 'DELETE', headers: x.admin });
  x.at(START + 30 * H);
  await x.serverReads(80);
  await x.sync('Ann', [neon(START + H, 10)]);
  const s = await x.show();
  assert.equal(s.pct('Ann'), 5);
  assert.equal(s.of('Ann').subscriptionUsage.gemini.departedPct, 15);
  const audit = await computeUnclaimedDrops(x.db, { now: x.now() });
  assert.equal(audit.pools[0].stretches.length, 0);
});

test('an owner override no longer keeps a device from ever finishing its sync', async () => {
  const x = await board({ start: START + 10 * H, reset: RESET });
  const ann = await x.add('Ann');
  await x.sync('Ann', []);
  await x.db.run('INSERT INTO account_overrides (member_id, device_id, from_at, until_at, note, created_at) VALUES (?, ?, ?, ?, ?, ?)', [ann.member.id, 'dev_ann_00001', START + 5 * H, START + 6 * H, 'own account', x.now()]);
  x.at(START + 11 * H);
  const r = await x.sync('Ann', [neon(START + 5 * H, 5), neon(START + 9 * H, 1), neon(START + 10 * H, 2)]);
  assert.equal(r.acceptedBuckets, 3, 'acknowledged, so the client stops resending them');
  assert.equal(r.usageThroughAt, x.now());
  const hours = await x.db.all('SELECT bucket_hour_ms h FROM usage_buckets ORDER BY h');
  assert.deepEqual(hours.map((b) => b.h), [START + 9 * H, START + 10 * H], 'but the hour on the other account is not counted');
});

test('evidence: a dip that came back is no evidence, and one incident stays one record as the window slides', async () => {
  const x = await board({ start: START, reset: RESET });
  await x.add('Ann');
  const put = async (at, pct) => { x.at(at); await x.serverReads(pct); };
  await put(START + H, 99); await put(START + 5 * H, 97); await put(START + 6 * H, 99); await put(START + 9 * H, 99);
  const at = (t) => computeUnclaimedDrops(x.db, { now: t, days: 2 });
  assert.equal((await at(START + 10 * H)).pools[0].stretches.length, 0, '99 → 97 → 99');
  await put(START + 20 * H, 95); await put(START + 21 * H, 92); await put(START + 22 * H, 89); await put(START + 26 * H, 89);
  const whole = (await at(START + 30 * H)).pools[0].stretches;
  assert.equal(whole.length, 1);
  assert.equal(whole[0].dropPct, 10);
  assert.equal((await at(START + 68.5 * H)).pools[0].stretches.length, 0, 'half of it out of the window: it is already on record');
});

test('a reading without one of the pools is not 0% of it', async () => {
  const x = await board({ start: START + H, reset: RESET });
  await x.call('/api/board');
  await recordQuotaReadings(x.db, { configured: true, source: 'server-agy', observedAt: x.now(), gemini: { weeklyPct: 90, weeklyResetAt: RESET }, thirdParty: { weeklyPct: null, weeklyResetAt: null } }, { now: x.now() });
  const rows = await x.db.all('SELECT pool, remaining_pct p FROM quota_readings');
  assert.deepEqual(rows.map((r) => [r.pool, r.p]), [[POOL, 90]]);
});
