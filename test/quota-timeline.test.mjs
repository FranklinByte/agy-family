import assert from 'node:assert/strict';
import test from 'node:test';

import { attributePoolByTime } from '../packages/server-core/src/stats/quota-timeline.mjs';
import { computeSubscriptionQuotaAllocation, classifyQuotaPoolForModel } from '../packages/server-core/src/stats/quota-reconcile.mjs';
import { lookupRates } from '../packages/core/src/pricing.mjs';

const H = 3_600_000;
const RESET = Date.UTC(2026, 11, 26, 7, 0, 0);
const START = RESET - 168 * H;
const POOL = 'gemini-weekly';

const reading = (at, pct, resetAt = RESET) => ({ pool: POOL, observed_at: at, remaining_pct: pct, reset_at: resetAt });
// One hour of usage; the weight is est_usd through costOf.
const bucket = (member, hourMs, usd, extra = {}) => ({ member_id: member, device_id: 'd_' + member, bucket_hour_ms: hourMs, model: 'Gemini 4 Neon',
  input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, steps: 5, est_usd: usd, ...extra });
const run = ({ readings, buckets, remainingPct, observedAt, members = ['A', 'B', 'C'] }) => attributePoolByTime({
  info: { pool: POOL, remainingPct, observedAt, resetAt: RESET, cycleStartMs: Math.floor(START / H) * H },
  readings, buckets, family: 'gemini', classify: (m) => classifyQuotaPoolForModel(m), costOf: (b) => b.est_usd, memberIds: new Set(members),
});

test('a member who stopped is not charged for later drops (no drift while idle)', () => {
  const t = run({
    readings: [reading(START + 2 * H, 90), reading(START + 3 * H, 90)],
    buckets: [bucket('A', START, 10), bucket('A', START + H, 10), bucket('B', START + 4 * H, 5)],
    remainingPct: 70,
    observedAt: START + 6 * H,
  });
  assert.equal(t.byMember.get('A').pct, 10, 'A used the pool while it went 100 -> 90');
  assert.equal(t.byMember.get('B').pct, 20, 'B alone was using it while it went 90 -> 70, however little B reported');
  assert.equal(t.byMember.get('A').soloPct, 10);
  assert.equal(t.unattributedPct, 0);
  assert.equal(t.consumedPct, 30);
  // The cycle's usage share would have charged A 30 x 20/25 = 24.
});

test('a stretch used by several members is split by their usage in it', () => {
  const t = run({
    readings: [],
    buckets: [bucket('A', START + H, 30), bucket('B', START + H, 10)],
    remainingPct: 92,
    observedAt: START + 2 * H + 5 * 60_000,
  });
  assert.equal(t.byMember.get('A').pct, 6);
  assert.equal(t.byMember.get('B').pct, 2);
  assert.equal(t.byMember.get('A').sharedPct, 6);
  assert.equal(t.byMember.get('A').soloPct, 0);
  assert.equal(t.byMember.get('A').activeDropPct, 8);
});

test('a drop with nobody using the pool, even in the hour before, is charged to nobody', () => {
  const t = run({
    readings: [reading(START + 2 * H, 95), reading(START + 10 * H, 95)],
    buckets: [bucket('A', START, 5)],
    remainingPct: 85,
    observedAt: START + 10 * H + 20 * 60_000,
  });
  assert.equal(t.byMember.get('A').pct, 5);
  assert.equal(t.unattributedPct, 10);
  assert.equal(t.attributedPct, 5);
});

test('an empty short stretch takes the usage of the hour before it (the figure can trail the usage)', () => {
  const t = run({
    readings: [reading(START + 5 * H + 10 * 60_000, 100)],
    buckets: [bucket('A', START + 4 * H, 4), bucket('C', START + 2 * H, 50)],
    remainingPct: 97,
    observedAt: START + 5 * H + 20 * 60_000,
  });
  // (5:10, 5:20] has no usage of its own; 4:10–5:10 has A's hour, C's is too early.
  assert.equal(t.byMember.get('A').pct, 3);
  assert.equal(t.byMember.get('C'), undefined);
  assert.equal(t.unattributedPct, 0);
});

test('an empty stretch also takes usage just after it (a device clock a few minutes off)', () => {
  const t = run({
    readings: [reading(START + 4 * H, 95)],
    buckets: [bucket('A', START + 4 * H, 2), bucket('B', START + 6 * H, 9)],
    remainingPct: 95,
    observedAt: START + 7 * H,
  });
  // 100 -> 95 by 4:00:00; A's hour starts right then (A's clock is behind), B's is far later.
  assert.equal(t.byMember.get('A').pct, 5);
  assert.equal(t.byMember.get('B'), undefined);
});

test('usage in the hour of the current reading counts before it; a sparse gap is shared by everyone in it', () => {
  const t = run({
    readings: [reading(START + H, 100)],
    // A in the night, B at the hour of the reading (after the reading time inside that hour still counts).
    buckets: [bucket('A', START + 3 * H, 10), bucket('B', START + 9 * H, 10)],
    remainingPct: 80,
    observedAt: START + 9 * H + 10 * 60_000,
  });
  assert.equal(t.byMember.get('A').pct, 10);
  assert.equal(t.byMember.get('B').pct, 10);
});

test('readings of another reset window and stale higher readings are ignored; a creep-up scales to the current figure', () => {
  const t = run({
    readings: [reading(START + H, 80, RESET + 5 * 24 * H), reading(START + 2 * H, 90), reading(START + 3 * H, 95), reading(START + 4 * H, 88)],
    buckets: [bucket('A', START + H, 1), bucket('B', START + 3 * H, 1)],
    remainingPct: 89,
    observedAt: START + 5 * H,
  });
  // 100 -> 90 by 2h (A), 90 -> 88 by 4h (B); the current 89 is above the low: 12 points scaled to 11.
  assert.equal(t.consumedPct, 11);
  assert.ok(Math.abs(t.byMember.get('A').pct - 10 * 11 / 12) <= 0.05);
  assert.ok(Math.abs(t.byMember.get('B').pct - 2 * 11 / 12) <= 0.05);
});

test('a low far below the current figure is scaled to it; the way of splitting never changes mid-week', () => {
  const t = run({
    readings: [reading(START + H, 40), reading(START + 3 * H, 30)],
    buckets: [bucket('A', START, 1), bucket('B', START + 2 * H, 1)],
    remainingPct: 80,
    observedAt: START + 5 * H,
  });
  // 60 + 10 points of lows for a pool that really lost 20.
  assert.equal(t.byMember.get('A').pct, 17.1);
  assert.equal(t.byMember.get('B').pct, 2.9);
});

test('hours a departed member used count for the seat holder and are reported as inherited', () => {
  const t = run({
    readings: [],
    buckets: [bucket('A', START + H, 6, { carriedFrom: 'Old' }), bucket('A', START + 2 * H, 2)],
    remainingPct: 92,
    observedAt: START + 3 * H,
  });
  assert.equal(t.byMember.get('A').pct, 8);
  assert.equal(t.byMember.get('A').carriedPct, 6);
});

const master = (remainingPct, observedAt) => ({
  configured: true, source: 'server-agy', observedAt, planTier: 'Google AI Ultra',
  windowObservedAt: { 'gemini-weekly': observedAt, '3p-weekly': observedAt },
  gemini: { weeklyPct: remainingPct, weeklyResetAt: RESET },
  thirdParty: { weeklyPct: 100, weeklyResetAt: RESET },
});
const membersRaw = [{ id: 'A', name: 'A', role: 'member', active: 1 }, { id: 'B', name: 'B', role: 'member', active: 1 }];
const devices = [
  { member_id: 'A', device_id: 'd_A', through_at: RESET, last_seen_at: RESET },
  { member_id: 'B', device_id: 'd_B', through_at: RESET, last_seen_at: RESET },
];
const quotasMap = new Map([['A', { quotaPct: 50 }], ['B', { quotaPct: 50 }]]);
// $1 of Neon per 1M input tokens at $3: 333,334 tokens ≈ $1.
const neon = (member, hourMs, usd) => bucket(member, hourMs, usd, { input_tokens: Math.round((usd / 3) * 1_000_000), output_tokens: 0 });

test('the board split uses the readings when it has them, and the cycle share without them', () => {
  const now = START + 7 * H;
  const input = {
    masterSubscriptionQuota: master(60, START + 6 * H),
    buckets: [neon('A', START, 20), neon('B', START + 4 * H, 5)],
    membersRaw, devices, quotasMap, now, settings: {},
  };
  const readings = [reading(START + 2 * H, 80), reading(START + 3 * H, 80)];
  const byTime = computeSubscriptionQuotaAllocation({ ...input, readings });
  const a = byTime.byMemberId.get('A').gemini;
  const b = byTime.byMemberId.get('B').gemini;
  assert.equal(a.memberPoolPct, 20);
  assert.equal(b.memberPoolPct, 20);
  assert.equal(a.audit.method, 'timeline');
  assert.equal(a.audit.soloPct, 20);
  assert.equal(a.unreportedPct, 0);

  const byShare = computeSubscriptionQuotaAllocation(input);
  assert.equal(byShare.byMemberId.get('A').gemini.memberPoolPct, 32, '40 x 20/25');
  assert.equal(byShare.byMemberId.get('A').gemini.audit.method, 'cycle-share');
});

test('a drop nobody reported is left out of every share and of the pool rate', () => {
  const now = START + 12 * H;
  const r = computeSubscriptionQuotaAllocation({
    masterSubscriptionQuota: master(70, START + 11 * H),
    buckets: [neon('A', START, 20)],
    readings: [reading(START + 2 * H, 90), reading(START + 5 * H, 90)],
    membersRaw, devices, quotasMap, now, settings: {},
  });
  const a = r.byMemberId.get('A').gemini;
  assert.equal(a.memberPoolPct, 10);
  assert.equal(a.unreportedPct, 20);
  assert.equal(r.byMemberId.get('B').gemini.memberPoolPct, 0);
  assert.equal(a.ratePctPerUsd, 0.5, '10 points for $20, not 30');
});

test('Gemini 4 Carbon and Argon fall back to the models.dev / upstream #30 price', () => {
  for (const model of ['Gemini 4 Carbon', 'gemini-4-argon']) {
    const r = lookupRates(model, { useLocalSources: false, fallback: true });
    assert.equal(r.input, 4);
    assert.equal(r.output, 20);
    assert.equal(r.cacheRead, 0.2);
  }
  assert.equal(lookupRates('Gemini 4 Neon', { useLocalSources: false, fallback: true }).input, 3);
});

test('a cycle that began before the switch keeps the old split to its end', async () => {
  const { SPLIT_BY_TIME_FROM_MS } = await import('../packages/server-core/src/stats/quota-timeline.mjs');
  // The week running when the owner asked (reset 2026-12-19 14:59 UTC+8) keeps the old split; the next one does not.
  const runningWeekReset = Date.UTC(2026, 11, 19, 6, 59, 3);
  assert.ok(runningWeekReset - 168 * H < SPLIT_BY_TIME_FROM_MS && runningWeekReset >= SPLIT_BY_TIME_FROM_MS);
  const input = {
    masterSubscriptionQuota: master(60, START + 6 * H),
    buckets: [neon('A', START, 20), neon('B', START + 4 * H, 5)],
    readings: [reading(START + 2 * H, 80), reading(START + 3 * H, 80)],
    membersRaw, devices, quotasMap, now: START + 7 * H, settings: {},
  };
  const before = computeSubscriptionQuotaAllocation({ ...input, timelineFromMs: START + H });
  assert.equal(before.byMemberId.get('A').gemini.audit.method, 'cycle-share');
  assert.equal(before.byMemberId.get('A').gemini.memberPoolPct, 32);
  const after = computeSubscriptionQuotaAllocation({ ...input, timelineFromMs: START });
  assert.equal(after.byMemberId.get('A').gemini.audit.method, 'timeline');
  assert.equal(after.byMemberId.get('A').gemini.memberPoolPct, 20);
});

// Through the board itself: members' syncs record the readings, the board splits a cycle after the switch by time.
for (const [label, T0, method, bob, cho, splitFrom] of [
  ['after the switch', Date.UTC(2026, 11, 22, 2, 0, 0), 'timeline', 10, 20],
  ['before the switch', Date.UTC(2026, 11, 14, 2, 0, 0), 'cycle-share', 22.5, 7.5],
  ['before the switch on a board set to switch at once (board two)', Date.UTC(2026, 11, 14, 2, 0, 0), 'timeline', 10, 20, 0],
]) {
  test('the board splits a weekly pool ' + (method === 'timeline' ? 'by time' : 'by the cycle share') + ' for a cycle ' + label, async () => {
    const { createSqliteAdapter } = await import('../packages/server-node/src/db-sqlite.mjs');
    const { createApp } = await import('../packages/server-core/src/index.mjs');
    const { hashEmailSha256 } = await import('../packages/core/src/account.mjs');
    const RESET_AT = T0 + 5 * 24 * H;
    let now = T0 - H;
    const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => now });
    const call = async (path, { method: m = 'GET', headers = {}, body } = {}) =>
      (await app(new Request('https://board.example.com' + path, { method: m, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
    const admin = { 'X-Admin-Key': 'k' };
    const add = (name) => call('/api/admin/members', { method: 'POST', headers: admin, body: { name, email: name.toLowerCase() + '@example.com', quotaPct: 50 } });
    const [b, c] = [await add('Bob'), await add('Cho')];
    if (splitFrom !== undefined) {
      const bad = await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { splitByTimeFromMs: -5 } });
      assert.match(String(bad.error), /splitByTimeFromMs/);
      const ok = await call('/api/admin/settings', { method: 'PATCH', headers: admin, body: { splitByTimeFromMs: splitFrom } });
      assert.equal(ok.settings.splitByTimeFromMs, splitFrom);
    }
    now = T0 + H + 5 * 60_000;
    const sync = (m, name, remaining, buckets = []) => call('/api/sync', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + m.token },
      body: {
        deviceId: 'dev_' + name.toLowerCase() + '_00001',
        client: { kind: 'cli', version: '1.0.16' },
        account: { emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'), status: 'verified' },
        syncedAt: now, usageThroughAt: now, lookbackDays: 7, buckets,
        subscriptionQuota: {
          observedAt: now, planTier: 'Google AI Ultra', emailHash: hashEmailSha256(name.toLowerCase() + '@example.com'),
          buckets: { '3p-weekly': { remainingFraction: remaining, resetTime: new Date(RESET_AT).toISOString() } },
        },
      },
    });
    // $3 and $1 of Claude Opus 5.5 input at $4/1M (models.dev, the fallback here).
    const opus = (hourMs, usd) => ({ hourMs, source: 'cli', model: 'Claude Opus 5.5', inputTokens: usd * 250_000, outputTokens: 0, cacheReadTokens: 0, steps: 5 });
    // Bob uses the pool in the first hour (100 -> 90 by 1:05); only Cho uses it in the third (90 -> 70 by 3:05).
    await sync(b, 'Bob', 0.9, [opus(T0, 3)]);
    await sync(c, 'Cho', 0.9);
    now = T0 + 3 * H + 5 * 60_000;
    await sync(c, 'Cho', 0.7, [opus(T0 + 2 * H, 1)]);
    await sync(b, 'Bob', 0.7, [opus(T0, 3)]);
    const board = await call('/api/board?period=cycle', { headers: admin });
    const pool = (name) => board.members.find((m) => m.name === name).subscriptionUsage.thirdParty;
    assert.equal(pool('Bob').audit.method, method);
    assert.equal(pool('Bob').memberPoolPct, bob);
    assert.equal(pool('Cho').memberPoolPct, cho);
  });
}
