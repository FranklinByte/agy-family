import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { scanLocalUsage, shouldAutoProbeQuota } from '../packages/core/src/index.mjs';
import { COUNTING_REV } from '../packages/core/src/sync.mjs';
import { SERVER_COUNTING_REV } from '../packages/server-core/src/counting.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 2, 0, 0); // 12-14 10:00 Beijing
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function conversation(path, steps) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const ins = db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (?, ?, ?)');
  for (const s of steps) ins.run(15, 3, makeStepMetadata(s));
  db.close();
}

test('a Side Question copy of a conversation is billed once: the parent keeps its history, the copy its own turn', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-sidequestion-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  const step = (i, extra = {}) => ({ tsMs: T0 + i * 60_000, input: 10_000 + i, output: 1_000, cacheRead: 50_000, ...extra });
  // The parent has five turns; the same metadata twice in one conversation still counts twice.
  conversation(join(dir, 'parent.db'), [step(0), step(1), step(2), step(2), step(3)]);
  // An unrelated conversation with a turn that looks alike but is not the same step.
  conversation(join(dir, 'other.db'), [step(1, { tsMs: T0 + 90_000 })]);
  await wait(30); // The copy is created later, as Antigravity does when a Side Question opens.
  copyFileSync(join(dir, 'parent.db'), join(dir, 'a-side.db'));
  conversation(join(dir, 'a-side.db'), [step(10)]);

  const scan = await scanLocalUsage({ home });
  assert.equal(scan.complete, true);
  assert.equal(scan.entries.length, 5 + 1 + 1, 'parent 5 + the side turn + the other conversation');
  assert.equal(scan.duplicateSteps, 5);
  assert.ok(scan.duplicateTokens > 0);
  const steps = Object.fromEntries(scan.fileSummaries.map((f) => [f.file, f.steps]));
  assert.equal(steps['parent.db'], 5, 'the parent keeps its history although the copy sorts first by name');
  assert.equal(steps['a-side.db'], 1);
  assert.equal(steps['other.db'], 1);

  // Cached scans give the same answer.
  const again = await scanLocalUsage({ home, fileCache: scan.nextCache });
  assert.equal(again.entries.length, 7);
  assert.equal(again.duplicateSteps, 5);

  // Once the parent is deleted, the copy carries the history it holds.
  unlinkSync(join(dir, 'parent.db'));
  const orphan = await scanLocalUsage({ home, fileCache: again.nextCache });
  assert.equal(orphan.entries.length, 6 + 1);
  assert.equal(orphan.duplicateSteps, 0);
});

async function board() {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const db = createSqliteAdapter(':memory:');
  const clock = { now: T0 + 4 * H };
  const app = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => clock.now });
  const call = async (path, { method = 'GET', headers = {}, body } = {}) =>
    (await app(new Request('https://board.example.com' + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }))).json();
  await call('/api/board'); // schema
  await db.run('INSERT INTO client_build_fps (label, code_fp, seen_at) VALUES (?, ?, ?)', ['1.0.14', 'abcdef0123456789', clock.now]);
  return { db, clock, call };
}

const bucket = (hourMs, steps) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: steps * 10_000, outputTokens: steps * 1_000, cacheReadTokens: steps * 50_000, steps });

function syncBody({ clock, version, buckets, recount = false, code = 'abcdef0123456789', deviceId = 'dev_ann_00001', withDiag = true }) {
  return {
    deviceId,
    client: { kind: 'cli', version, ...(withDiag ? { diag: { v: 1, build: version, code } } : {}) },
    syncedAt: clock.now,
    usageThroughAt: clock.now,
    lookbackDays: 31,
    incompleteSync: false,
    odometer: { dbFiles: 2, allTimeSteps: buckets.reduce((a, b) => a + b.steps, 0), allTimeTokens: 1 },
    ...(version !== '1.0.13' ? { countingRev: SERVER_COUNTING_REV } : {}),
    ...(recount ? { recount: true } : {}),
    buckets,
  };
}

test('after the upgrade the board takes the recounted totals once, from the released build only, and says what came off', async () => {
  const { db, clock, call } = await board();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Ann', quotaPct: 25 } });
  const sync = (body) => call('/api/sync', { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token }, body });
  const stored = async (deviceId = 'dev_ann_00001') => (await db.get('SELECT steps FROM usage_buckets WHERE member_id = ? AND device_id = ? AND bucket_hour_ms = ?', [ann.member.id, deviceId, T0])).steps;

  // 1.0.13 counted a copied conversation twice: 10 steps in that hour.
  assert.equal((await sync(syncBody({ clock, version: '1.0.13', buckets: [bucket(T0, 10)] }))).ok, true);
  assert.equal(await stored(), 10);

  // 1.0.14 recounts: 6. Taken as is, no rollback alarm, reductions recorded.
  clock.now += H;
  const res = await sync(syncBody({ clock, version: '1.0.14', recount: true, buckets: [bucket(T0, 6), bucket(T0 + 2 * H, 3)] }));
  assert.equal(res.ok, true);
  assert.equal(res.countingRev, SERVER_COUNTING_REV);
  assert.equal(await stored(), 6);
  const row = await db.get('SELECT rev, reduced_steps, reduced_usd FROM device_counting WHERE member_id = ?', [ann.member.id]);
  assert.equal(row.rev, SERVER_COUNTING_REV);
  assert.equal(row.reduced_steps, 4);
  assert.ok(row.reduced_usd > 0);
  const events = await db.all('SELECT kind, severity, summary FROM integrity_events WHERE member_id = ?', [ann.member.id]);
  assert.deepEqual(events.map((e) => [e.kind, e.severity]), [['counting.recount', 'info']], 'only the recount note, no rollback or odometer alarm');
  assert.match(events[0].summary, /减少 4 轮/);

  // Only once: a later lower figure is a rollback again and the stored total stays.
  clock.now += H;
  const later = await sync(syncBody({ clock, version: '1.0.14', recount: true, buckets: [bucket(T0, 2)] }));
  assert.equal(later.countingRev, SERVER_COUNTING_REV);
  assert.equal(await stored(), 6);

  // A build the board cannot vouch for is declined (settled, so it stops asking) and keeps the higher totals.
  await sync(syncBody({ clock, version: '1.0.13', deviceId: 'dev_ann_00002', buckets: [bucket(T0, 9)] }));
  clock.now += H;
  const declined = await sync(syncBody({ clock, version: '1.0.14', deviceId: 'dev_ann_00002', code: '0000000000000000', recount: true, buckets: [bucket(T0, 4)] }));
  assert.equal(declined.countingRev, SERVER_COUNTING_REV);
  assert.equal(await stored('dev_ann_00002'), 9);

  // Right after a publish the board may not know the build's fingerprint yet: nothing is settled or replaced, and
  // the client asks again. Once the board knows it, the stored self-check is enough (clients resend it every 6 h).
  await sync(syncBody({ clock, version: '1.0.13', deviceId: 'dev_ann_00003', buckets: [bucket(T0, 8)] }));
  clock.now += H;
  const early = await sync(syncBody({ clock, version: '1.0.15', deviceId: 'dev_ann_00003', code: 'fedcba9876543210', recount: true, buckets: [bucket(T0, 5)] }));
  assert.equal(early.countingRev, 0);
  assert.equal(await stored('dev_ann_00003'), 8);
  await db.run('INSERT INTO client_build_fps (label, code_fp, seen_at) VALUES (?, ?, ?)', ['1.0.15', 'fedcba9876543210', clock.now]);
  clock.now += H;
  const vouched = await sync(syncBody({ clock, version: '1.0.15', deviceId: 'dev_ann_00003', withDiag: false, recount: true, buckets: [bucket(T0, 5)] }));
  assert.equal(vouched.countingRev, SERVER_COUNTING_REV);
  assert.equal(await stored('dev_ann_00003'), 5);
});

test('the quota probe never makes the first launch of the agy CLI', () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-cli-first-run-'));
  try {
    const bin = join(home, '.local', 'bin');
    const ps = join(home, 'Windows', 'System32', 'WindowsPowerShell', 'v1.0');
    mkdirSync(bin, { recursive: true });
    mkdirSync(ps, { recursive: true });
    mkdirSync(join(home, 'AppData', 'Roaming', 'Antigravity'), { recursive: true });
    writeFileSync(join(bin, 'agy.exe'), 'stub');
    writeFileSync(join(ps, 'powershell.exe'), 'stub');
    const env = { SystemRoot: join(home, 'Windows'), APPDATA: join(home, 'AppData', 'Roaming'), PATH: '' };
    const decide = () => shouldAutoProbeQuota({ home, expectedEmailHash: 'a'.repeat(64), now: T0, platform: 'win32', env });
    assert.equal(decide().reason, 'cli-never-run');
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'installation_id'), 'x');
    assert.notEqual(decide().reason, 'cli-never-run');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('upgrade path: a client that synced under the old counting recounts once, the board takes it, then deltas resume', async (t) => {
  const { buildSyncPayload, readCountingRev } = await import('../packages/core/src/index.mjs');
  const { pushClientSync } = await import('../packages/cli/src/client-state.mjs');
  const { readFileSync, existsSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'agf-recount-e2e-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  const { db, clock, call } = await board();
  const ann = await call('/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k' }, body: { usageFrom: 0, name: 'Ann', quotaPct: 25 } });
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const server = createApp({ db, adminKey: 'k', fetchFn: async () => new Response('{}'), nowFn: () => clock.now });
  const fetchFn = (url, init) => server(new Request(url, init));
  const cfg = { url: 'https://board.example.com', token: ann.token, memberId: ann.member.id };
  const deviceId = 'dev_e2e_000001';
  const diag = () => ({ v: 1, build: '1.0.14', code: 'abcdef0123456789' });
  const syncOnce = async () => {
    const hashesPath = join(home, '.config', 'agy-family', 'synced-hashes.json');
    const syncedHashes = existsSync(hashesPath) ? JSON.parse(readFileSync(hashesPath, 'utf8')) : null;
    const built = await buildSyncPayload({ home, deviceId, clientVersion: '1.0.14', refreshPersonalQuota: false, syncedHashes,
      buildClientDiag: diag, now: clock.now, lookbackDays: 31 });
    const res = await pushClientSync({ cfg, payload: built.payload, nextSyncedHashes: built.nextSyncedHashes,
      attributedHashes: built.attributedHashes, scan: built.scan, home, fetchFn });
    return { payload: built.payload, res };
  };
  const hourSteps = async () => (await db.all('SELECT SUM(steps) s FROM usage_buckets WHERE member_id = ?', [ann.member.id]))[0].s;

  const step = (i) => ({ tsMs: T0 + i * 60_000, input: 20_000 + i, output: 2_000, cacheRead: 80_000 });
  conversation(join(dir, 'parent.db'), [step(0), step(1), step(2)]);

  // A fresh install counts the new way from the start: no recount, marked done after its first sync.
  const first = await syncOnce();
  assert.equal(first.payload.recount, undefined);
  assert.equal(first.res.ok, true);
  assert.equal(readCountingRev(home), COUNTING_REV);
  assert.equal(await hourSteps(), 3);

  // Pretend this device synced under 1.0.13 with a Side Question copy counted twice.
  rmSync(join(home, '.config', 'agy-family', 'counting-rev.json'));
  await db.run('UPDATE usage_buckets SET steps = steps * 2, est_usd = est_usd * 2 WHERE member_id = ?', [ann.member.id]);
  await wait(30);
  copyFileSync(join(dir, 'parent.db'), join(dir, 'side.db'));
  conversation(join(dir, 'side.db'), [step(5)]);

  clock.now += H;
  const up = await syncOnce();
  assert.equal(up.payload.recount, true);
  assert.equal(up.payload.syncMode, 'full');
  assert.equal(up.res.countingRev, SERVER_COUNTING_REV);
  assert.equal(await hourSteps(), 4, 'the parent 3 + the side turn, the double count gone');
  assert.equal(readCountingRev(home), COUNTING_REV);
  const ev = await db.all("SELECT kind FROM integrity_events WHERE member_id = ? AND severity != 'info'", [ann.member.id]);
  assert.deepEqual(ev, [], 'no rollback or odometer alarm for the recount');

  clock.now += H;
  const next = await syncOnce();
  assert.equal(next.payload.recount, undefined);
  assert.equal(next.payload.syncMode, 'delta');
});

test('a copy that appeared on another account comes out of the ledger once, so the recount does not undercount', async (t) => {
  const { buildSyncPayload, aggregateHourlyBuckets } = await import('../packages/core/src/index.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-recount-ledger-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  const step = (i) => ({ tsMs: T0 + i * 60_000, input: 30_000 + i, output: 3_000, cacheRead: 90_000, thinking: 500 });
  conversation(join(dir, 'parent.db'), [step(0), step(1), step(2)]);
  await wait(30);
  copyFileSync(join(dir, 'parent.db'), join(dir, 'side.db'));
  conversation(join(dir, 'side.db'), [step(70)]); // the Side Question's own turn, the next hour

  const scan = await scanLocalUsage({ home });
  const hour = aggregateHourlyBuckets(scan.entries, { sinceMs: 0, now: T0 + 4 * H }).find((b) => b.hourMs === T0);
  const key = `${hour.hourMs}|${hour.source}|${hour.model}`;
  const family = 'f'.repeat(64);
  // The old client saw the copy appear while on another account and excluded it, plus 2 steps of real non-family use.
  const ledger = {
    expectedEmailHash: family, initialized: true, updatedAt: T0,
    lastRaw: { [key]: { in: hour.inputTokens * 2, out: hour.outputTokens * 2, cache: hour.cacheReadTokens * 2, think: hour.thinkingTokens * 2, steps: 6 } },
    excluded: { [key]: { in: hour.inputTokens + 200, out: hour.outputTokens, cache: hour.cacheReadTokens, think: hour.thinkingTokens, steps: 3 + 2 } },
  };
  const build = (accountLedger) => buildSyncPayload({ home, deviceId: 'dev_ledger_01', refreshPersonalQuota: false,
    syncedHashes: { [key]: 'old' }, expectedEmailHash: family, activeEmailHash: family, accountLedger, now: T0 + 4 * H });

  const first = await build(ledger);
  assert.equal(first.payload.recount, true);
  const sent = first.payload.buckets.find((b) => b.hourMs === T0);
  assert.equal(sent.steps, 1, 'only the 2 real non-family steps stay excluded: 3 - 2');
  assert.equal(first.nextAccountLedger.excluded[key].steps, 2);
  assert.equal(first.nextAccountLedger.excluded[key].in, 200);
  assert.equal(first.nextAccountLedger.dupCorrectedRev, 1);

  // A retried recount (the board did not settle it) starts from the corrected ledger and subtracts nothing more.
  const retry = await build(first.nextAccountLedger);
  assert.equal(retry.payload.recount, true);
  assert.equal(retry.payload.buckets.find((b) => b.hourMs === T0).steps, 1);
  assert.equal(retry.nextAccountLedger.excluded[key].steps, 2);
});
