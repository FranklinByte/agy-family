import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { hashEmailSha256 } from '../packages/core/src/account.mjs';
import { ingestStatusLineQuotaPayload } from '../packages/core/src/quota.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { computeUnclaimedDrops } from '../packages/server-core/src/stats/quota-audit.mjs';
import { settledLoss } from '../packages/server-core/src/stats/quota-daily-check.mjs';
import { cycleStartAt, cycleStartHour, refillsIn } from '../packages/server-core/src/stats/quota-refills.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const MIN = 60_000;
const H = 60 * MIN;
const DAY = 24 * H;
const RESET = Date.UTC(2027, 0, 2, 7, 0, 0);
const START = RESET - 7 * DAY;
const POOL = 'gemini-weekly';
const list = (...rows) => rows.map(([at, pct, resetAt = RESET]) => ({ at: START + at, pct, resetAt }));

test('a refill is a jump to a full pool with the reset time unchanged, and the next reading agrees', () => {
  // The two of 2026-12-25.
  const one = refillsIn(list([5 * DAY, 35.8], [5 * DAY + 10 * MIN, 99.6], [5 * DAY + 20 * MIN, 99.4]));
  assert.deepEqual(one, [{ at: START + 5 * DAY, seenAt: START + 5 * DAY + 10 * MIN, resetAt: RESET, fromPct: 35.8, toPct: 99.6 }]);
  assert.equal(refillsIn(list([DAY, 32.4], [DAY + 10 * MIN, 100], [DAY + 20 * MIN, 100])).length, 1);
  // Google's figure creeping back, the most seen in a week, at any height.
  assert.equal(refillsIn(list([DAY, 55], [DAY + 10 * MIN, 57.5], [DAY + 20 * MIN, 58.5])).length, 0);
  assert.equal(refillsIn(list([DAY, 96], [DAY + 10 * MIN, 98.5], [DAY + 20 * MIN, 98.5])).length, 0);
  // One odd answer, and one nobody has confirmed yet.
  assert.equal(refillsIn(list([DAY, 35], [DAY + 10 * MIN, 100], [DAY + 20 * MIN, 34.9])).length, 0);
  assert.equal(refillsIn(list([DAY, 35], [DAY + 10 * MIN, 100])).length, 0);
  // The weekly reset itself, with the new reset time or still with the old one.
  assert.equal(refillsIn(list([7 * DAY - MIN, 35], [7 * DAY + 9 * MIN, 100, RESET + 7 * DAY], [7 * DAY + 19 * MIN, 100, RESET + 7 * DAY])).length, 0);
  assert.equal(refillsIn(list([7 * DAY - 9 * MIN, 35], [7 * DAY + MIN, 100], [7 * DAY + 11 * MIN, 100, RESET + 7 * DAY])).length, 0);
});

test('the cycle begins at its refill and ends when Google says; a refill of another week changes nothing', () => {
  const refill = { at: START + 5 * DAY - 51_000, seenAt: START + 5 * DAY + 9 * MIN, resetAt: RESET, fromPct: 35.8, toPct: 99.6 };
  assert.equal(cycleStartAt(RESET, refill), refill.at);
  assert.equal(cycleStartHour(RESET, refill), START + 5 * DAY);
  assert.equal(cycleStartAt(RESET + 7 * DAY, refill), RESET);
  assert.equal(cycleStartAt(RESET, null), START);
  assert.equal(cycleStartAt(null, refill), 0);
});

test('daily reconciliation: a refill gives back nothing that was used', () => {
  const readings = [];
  for (let t = 0; t <= 3 * DAY; t += 10 * MIN) readings.push({ at: START + t, pct: 100 - (t / DAY) * 20, resetAt: RESET });
  for (let t = 3 * DAY + 10 * MIN; t <= 5 * DAY; t += 10 * MIN) readings.push({ at: START + t, pct: 100 - ((t - 3 * DAY) / DAY) * 6, resetAt: RESET });
  const loss = (a, b) => Math.round(settledLoss(readings, START + a, START + b) * 10) / 10;
  assert.equal(loss(DAY, 2 * DAY), 20, 'a day before it');
  assert.equal(loss(3 * DAY, 4 * DAY), 6, 'a day after it');
  assert.equal(loss(2.5 * DAY, 3.5 * DAY), 13, 'the day it happened: both parts');
});

async function board() {
  let now = START + 2 * H;
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
  const admin = { 'X-Admin-Key': 'k' };
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://b.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { overQuotaAction: 'auto-lock' } });
  const people = {};
  for (const name of ['Ann', 'Ben']) people[name] = await call('/api/admin/members', { method: 'POST', headers: admin, body: { name, quotaPct: 50, usageFrom: 0, email: name.toLowerCase() + '@example.com' } });
  const iso = new Date(RESET).toISOString();
  let steps = 0;
  const sync = (name, buckets = [], weekly) => {
    const hash = hashEmailSha256(name.toLowerCase() + '@example.com');
    steps += 10;
    return call('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + people[name].token }, body: {
      deviceId: 'dev_' + name.toLowerCase() + '_00001', client: { kind: 'cli', version: '1.0.19' }, account: { emailHash: hash, status: 'verified' }, syncedAt: now, usageThroughAt: now, lookbackDays: 7,
      odometer: { dbFiles: 1, allTimeSteps: steps, allTimeTokens: steps * 1000 }, buckets,
      ...(weekly !== undefined ? { subscriptionQuota: { observedAt: now, planTier: 'Google AI Ultra', emailHash: hash, buckets: { [POOL]: { remainingFraction: weekly, resetTime: iso } } } } : {}) } });
  };
  const reads = (pct, claude = 90) => call('/api/admin/master-quota', { method: 'POST', headers: admin, body: { source: 'server-agy', observedAt: now, planTier: 'Google AI Ultra',
    buckets: { [POOL]: { remainingFraction: pct / 100, resetTime: iso }, '3p-weekly': { remainingFraction: claude / 100, resetTime: iso } } } });
  const show = async () => { const b = await call('/api/board?period=cycle', { headers: admin }); return { b, of: (n) => b.members.find((m) => m.name === n) }; };
  return { db, admin, call, sync, reads, show, at: (t) => { now = START + t; } };
}
const neon = (t, usd) => ({ hourMs: START + t, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: Math.round(usd / 3 * 1e6), outputTokens: 0, cacheReadTokens: 0, steps: Math.round(usd * 10) });
const opus = (t, usd) => ({ hourMs: START + t, source: 'desktop', model: 'Claude Opus 5.5', inputTokens: Math.round(usd * 1e5), outputTokens: 0, cacheReadTokens: 0, steps: Math.round(usd * 10) });

test('board: after a refill shares, usage and locks start anew; the reset stays Google\'s; the other pool is left alone', async () => {
  const x = await board();
  await x.reads(100, 100);
  x.at(3 * H);
  await x.sync('Ann', [neon(2 * H, 60), opus(2 * H, 2)]);
  await x.reads(40, 90);
  let s = await x.show();
  assert.equal(s.of('Ann').subscriptionUsage.gemini.memberPoolPct, 60);
  assert.equal(s.of('Ann').lock.locked, true, 'over the 50% share');

  // Google fills Gemini up; the first full reading alone changes no share.
  x.at(5 * DAY);
  await x.reads(40, 90);
  x.at(5 * DAY + 10 * MIN);
  await x.reads(99.6, 90);
  x.at(5 * DAY + 20 * MIN);
  await x.reads(99.6, 90);
  x.at(5 * DAY + 70 * MIN);
  await x.sync('Ben', [neon(5 * DAY, 4)]);
  await x.reads(96, 90);
  s = await x.show();
  const [ann, ben] = [s.of('Ann').subscriptionUsage.gemini, s.of('Ben').subscriptionUsage.gemini];
  assert.equal(ann.memberPoolPct, 0, 'what Ann used before the refill is over');
  assert.equal(ben.memberPoolPct, 4);
  assert.equal(ann.memberUsd, 0);
  assert.equal(ben.memberUsd, 4);
  assert.equal(s.of('Ann').lock.locked, false);
  assert.equal(ann.resetAt, RESET, 'the end of the cycle is Google\'s');
  assert.equal(ann.cycleStartMs, START + 5 * DAY);
  assert.equal(ann.refilledAt, START + 5 * DAY + 10 * MIN);
  assert.equal(Math.round(s.b.summary.totalUsd), 4, '本周期 counts from the refill too');
  // Claude was not filled up: Ann's part of it stands.
  assert.equal(s.of('Ann').subscriptionUsage.thirdParty.memberPoolPct, 10);
  assert.equal(s.of('Ann').subscriptionUsage.thirdParty.refilledAt, undefined);
});

test('board: a device that still reports the figure from before the refill is no forger, and does not decide', async () => {
  const x = await board();
  await x.reads(100);
  x.at(3 * H);
  await x.sync('Ann', [neon(2 * H, 60)]);
  await x.reads(36);
  for (const [m, pct] of [[0, 36], [10, 99.6], [20, 99.5]]) { x.at(5 * DAY + m * MIN); await x.reads(pct); }
  x.at(5 * DAY + 25 * MIN);
  await x.sync('Ann', [], 0.36);
  const outliers = async () => (await x.db.all("SELECT * FROM integrity_events WHERE kind = 'quota.outlier'")).length;
  assert.equal(await outliers(), 0);
  assert.equal((await x.show()).b.masterSubscriptionQuota.gemini.weeklyPct, 99.5);
  // Nor when the server has not read for an hour.
  x.at(5 * DAY + 80 * MIN);
  await x.sync('Ann', [], 0.36);
  assert.equal(await outliers(), 0);
  assert.equal((await x.show()).b.masterSubscriptionQuota.gemini.weeklyPct, 99.5);
});

test('board: quota used by nobody known is still noticed after a refill', async () => {
  const x = await board();
  await x.reads(100);
  x.at(3 * H);
  await x.sync('Ann', [neon(2 * H, 60)]);
  await x.sync('Ben', []);
  await x.reads(36);
  for (const [m, pct] of [[0, 36], [10, 100], [20, 100], [30, 97]]) { x.at(5 * DAY + m * MIN); await x.reads(pct); }
  x.at(6 * DAY + 2 * H);
  await x.sync('Ann', []); await x.sync('Ben', []);
  await x.reads(97);
  const r = await computeUnclaimedDrops(x.db, { now: START + 6 * DAY + 2 * H });
  const drops = r.pools[0].stretches.map((s) => [s.status, Math.round(s.unclaimedPct * 10) / 10]);
  assert.deepEqual(drops, [['unclaimed', 3]]);
});

test('client: the low figure from before a refill is given up, an old full figure from another window is not taken', () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-refill-'));
  try {
    const at = (min) => START + 5 * DAY + min * MIN;
    const seen = (min, left) => ingestStatusLineQuotaPayload({ email: 'ann@example.com', quota: { [POOL]: { remaining_fraction: left, remainingFraction: left, reset_time: new Date(RESET).toISOString(), resetTime: new Date(RESET).toISOString() } } },
      { home, now: at(min) }).quota.buckets[POOL].remainingFraction;
    assert.equal(seen(0, 0.36), 0.36);
    assert.equal(seen(2, 1), 0.36, 'two minutes later: another window that has not refreshed');
    assert.equal(seen(30, 0.98), 0.98, 'half an hour later: filled up');
    assert.equal(seen(31, 0.97), 0.97);
    assert.equal(seen(60, 0.972), 0.97, 'creeping back is still ignored');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
