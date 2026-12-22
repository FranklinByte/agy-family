// One conversation database that can never be read must not stop everything else from being reported (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { buildSyncPayload, hashEmailSha256, scanLocalUsage } from '../packages/core/src/index.mjs';
import { isBusyReadError } from '../packages/core/src/scanner.mjs';
import { runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { collectClientDiag } from '../packages/cli/src/diagnostics.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 22, 2, 0, 0);

function conversation(path, metas) {
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const ins = db.prepare('INSERT INTO steps (step_type, status, metadata) VALUES (15, 3, ?)');
  for (const m of metas) ins.run(m);
  db.close();
}
const step = (i) => makeStepMetadata({ tsMs: T0 + i * 1000, input: 10_000 + i, output: 500, cacheRead: 0 });
// Usage without any timestamp: a step this client cannot place in an hour.
const oddStep = (n) => Buffer.from([0x4a, 0x05, 0x10, 0xe8, 0x07, 0x18, n]); // field 9 { input 1000, output n }

function setup(t, name) {
  const home = mkdtempSync(join(tmpdir(), `agf-bad-${name}-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  let cache = null;
  let failures = null;
  const scan = async (now, opts = {}) => {
    const s = await scanLocalUsage({ home, now, fileCache: cache, failures, ...opts });
    failures = s.nextFailures;
    if (!s.readFailed) cache = s.nextCache;
    return s;
  };
  return { home, dir, scan };
}

test('a database that keeps failing is left out after three tries, and the rest is reported', async (t) => {
  const { dir, scan } = setup(t, 'skip');
  conversation(join(dir, 'good.db'), [step(1), step(2)]);
  writeFileSync(join(dir, 'broken.db'), '');

  assert.equal((await scan(T0)).readFailed, true);
  assert.equal((await scan(T0 + MIN)).readFailed, true);
  const third = await scan(T0 + 3 * MIN);
  assert.equal(third.readFailed, false);
  assert.equal(third.complete, true);
  assert.equal(third.skippedDbs, 1);
  assert.equal(third.entries.length, 2);
  assert.equal((await scan(T0 + 4 * MIN)).readFailed, false, 'and it stays left out');

  // It is tried at every scan: once it reads, it counts, and nothing is marked any more.
  rmSync(join(dir, 'broken.db'));
  conversation(join(dir, 'broken.db'), [step(5)]);
  const back = await scan(T0 + 5 * MIN);
  assert.equal(back.entries.length, 3);
  assert.equal(back.skippedDbs, 0);
  assert.deepEqual(back.nextFailures, {});
});

test('three quick tries are not enough, and a changed file starts again', async (t) => {
  const { dir, scan } = setup(t, 'quick');
  conversation(join(dir, 'good.db'), [step(1)]);
  writeFileSync(join(dir, 'broken.db'), 'not a database, but long enough to be looked at'.repeat(20));
  for (let i = 0; i < 5; i++) assert.equal((await scan(T0 + i * 1000)).readFailed, true, 'a file being created is given a minute');
  writeFileSync(join(dir, 'broken.db'), 'something else that is still not a database'.repeat(30));
  assert.equal((await scan(T0 + 2 * MIN)).readFailed, true, 'another content: the tries start again');
});

test('a broken file the app keeps writing to does not hold the sync back for good', async (t) => {
  const { dir, scan } = setup(t, 'busy-broken');
  conversation(join(dir, 'good.db'), [step(1)]);
  let s;
  for (let i = 0; i <= 6; i++) {
    writeFileSync(join(dir, 'broken.db'), 'x'.repeat(600 + i));
    s = await scan(T0 + i * 6 * MIN);
    if (i < 5) assert.equal(s.readFailed, true, `try ${i}`);
  }
  assert.equal(s.readFailed, false);
  assert.equal(s.skippedDbs, 1);
});

test('a busy or locked database always means "later", however often', async (t) => {
  const { dir, scan } = setup(t, 'locked');
  conversation(join(dir, 'good.db'), [step(1)]);
  conversation(join(dir, 'held.db'), [step(2)]);
  const holder = new DatabaseSync(join(dir, 'held.db'));
  holder.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
  // The real reader waits 1.5 s for the lock at every try; once is enough to see the error SQLite gives.
  const real = await scan(T0);
  assert.equal(real.readFailed, true);
  holder.exec('COMMIT');
  holder.close();
  const { createNodeSqliteReader } = await import('../packages/core/src/scanner.mjs');
  const node = await createNodeSqliteReader();
  const reader = {
    name: 'fake',
    readStepMetadata(file) {
      if (file.endsWith('held.db')) throw Object.assign(new Error('database is locked'), { errcode: 5 });
      return node.readStepMetadata(file);
    },
  };
  for (let i = 1; i < 8; i++) {
    utimesSync(join(dir, 'held.db'), new Date(T0 + i), new Date(T0 + i)); // never served from the cache
    const s = await scan(T0 + i * 10 * MIN, { reader });
    assert.equal(s.readFailed, true, `try ${i}`);
    assert.equal(s.skippedDbs, 0);
  }
});

test('one step in an unknown form is left out on its own, also while the conversation goes on', async (t) => {
  const { dir, scan } = setup(t, 'step');
  const file = join(dir, 'chat.db');
  conversation(file, [step(1), oddStep(1)]);
  assert.equal((await scan(T0)).readFailed, true);
  conversation(file, [step(2)]);
  assert.equal((await scan(T0 + 2 * MIN)).readFailed, true);
  conversation(file, [step(3)]); // the file changed every time; the step is still the same one
  const s = await scan(T0 + 4 * MIN);
  assert.equal(s.readFailed, false);
  assert.equal(s.entries.length, 3);
  assert.equal(s.skippedDbs, 1);
  assert.equal((await scan(T0 + 5 * MIN)).skippedDbs, 1, 'still reported when the file comes from the cache');
  conversation(file, [step(4)]);
  const next = await scan(T0 + 6 * MIN);
  assert.equal(next.readFailed, false, 'the known odd step does not start another round of tries');
  assert.equal(next.entries.length, 4);
});

test('what a file had already counted stays counted when it breaks: no smaller totals, no "history deleted" on the board', async (t) => {
  const { home, dir } = setup(t, 'board');
  const db = createSqliteAdapter(':memory:');
  let clock = T0 + 60 * MIN;
  const app = createApp({ db, adminKey: 'k', publicBaseUrl: 'https://bad.example.com', nowFn: () => clock });
  const fetchFn = (url, init) => app(new Request(url, init));
  const made = await (await app(new Request('https://bad.example.com/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob', role: 'member', email: 'bob@gmail.com' }),
  }))).json();
  const cfgDir = join(home, '.config', 'agy-family');
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ email: 'bob@gmail.com' }));
  const cfg = { url: 'https://bad.example.com', token: made.token, memberId: made.member.id, expectedEmailHash: hashEmailSha256('bob@gmail.com'), joinedAt: 1 };
  writeFileSync(join(cfgDir, 'client.json'), JSON.stringify(cfg));

  const recent = (i) => makeStepMetadata({ tsMs: Date.now() - 30 * MIN + i * 1000, input: 10_000 + i, output: 500, cacheRead: 0 });
  conversation(join(dir, 'big.db'), Array.from({ length: 80 }, (_, i) => recent(i)));
  conversation(join(dir, 'other.db'), [recent(100)]);
  clock = Date.now();
  await runHeadlessSync({ cfg, home, fetchFn });
  const before = await db.get('SELECT max_db_files AS f, last_all_time_steps AS s FROM device_odometers');
  assert.deepEqual({ ...before }, { f: 2, s: 81 });

  // The big conversation is cut short on disk.
  const whole = readFileSync(join(dir, 'big.db'));
  writeFileSync(join(dir, 'big.db'), whole.subarray(0, Math.floor(whole.length / 2)));
  assert.ok(statSync(join(dir, 'big.db')).size < whole.length);
  conversation(join(dir, 'other.db'), [recent(101)]);
  await assert.rejects(runHeadlessSync({ cfg, home, fetchFn }));
  await assert.rejects(runHeadlessSync({ cfg, home, fetchFn }));
  // The tries are kept although those syncs failed; let the minute pass.
  const triesFile = join(cfgDir, 'scan-failures.json');
  const tries = JSON.parse(readFileSync(triesFile, 'utf8'));
  for (const k of Object.keys(tries)) { tries[k].first -= 2 * MIN; tries[k].since -= 2 * MIN; }
  writeFileSync(triesFile, JSON.stringify(tries));
  clock = Date.now();
  const res = await runHeadlessSync({ cfg, home, fetchFn });
  assert.equal(res.usageSyncComplete, true);

  const after = await db.get('SELECT last_db_files AS f, last_all_time_steps AS s FROM device_odometers');
  assert.deepEqual({ ...after }, { f: 2, s: 82 }, 'the broken file keeps its 80 steps, the other one adds its new step');
  assert.equal((await db.get('SELECT SUM(steps) AS n FROM usage_buckets')).n, 82);
  // (hook.off only says that this test home has no hooks installed.)
  assert.deepEqual(await db.all("SELECT kind FROM integrity_events WHERE kind <> 'hook.off'"), []);
  // Only the number leaves the device.
  const payload = JSON.parse(readFileSync(join(cfgDir, 'last-payload.json'), 'utf8'));
  assert.equal(payload.client.diag.badDbs, 1);
  assert.equal(JSON.stringify(payload).includes('big.db'), false);
});

test('the self-check carries the number only when there is one', () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-bad-diag-'));
  try {
    assert.equal('badDbs' in collectClientDiag({ home, account: { skippedDbs: 0 } }), false);
    assert.equal(collectClientDiag({ home, account: { skippedDbs: 2 } }).badDbs, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildSyncPayload hands the tries through and tells the self-check', async (t) => {
  const { home, dir } = setup(t, 'payload');
  conversation(join(dir, 'good.db'), [step(1)]);
  writeFileSync(join(dir, 'broken.db'), '');
  let failures = null;
  let seen = null;
  let out;
  for (const min of [10, 12, 14]) {
    out = await buildSyncPayload({ home, deviceId: 'dev12345678', now: T0 + min * MIN, scanFailures: failures, activeEmailHash: '', buildClientDiag: (a) => { seen = a.skippedDbs; return null; } });
    failures = out.scan.nextFailures;
  }
  assert.equal(out.scan.readFailed, false);
  assert.equal(seen, 1);
  assert.ok(out.payload.usageThroughAt, 'the sync counts as complete');
});

test('steps that could be read before and no longer can stay counted', async (t) => {
  const { dir, scan } = setup(t, 'steps-gone');
  const file = join(dir, 'chat.db');
  conversation(file, [step(1), step(2), step(3)]);
  assert.equal((await scan(T0)).entries.length, 3);
  const db = new DatabaseSync(file);
  db.prepare('UPDATE steps SET metadata = ? WHERE rowid = 1').run(oddStep(1));
  db.prepare('UPDATE steps SET metadata = ? WHERE rowid = 2').run(oddStep(2));
  db.close();
  await scan(T0 + MIN);
  await scan(T0 + 2 * MIN);
  const s = await scan(T0 + 4 * MIN);
  assert.equal(s.readFailed, false);
  assert.equal(s.entries.length, 3);
  assert.equal(s.odometer.allTimeSteps, 3);
});

test('what counts as busy', () => {
  assert.equal(isBusyReadError(Object.assign(new Error('x'), { errcode: 517 })), true, 'SQLITE_BUSY_SNAPSHOT');
  assert.equal(isBusyReadError(Object.assign(new Error('x'), { code: 'EBUSY' })), true);
  assert.equal(isBusyReadError(new Error('database table is locked')), true);
  assert.equal(isBusyReadError(Object.assign(new Error('database disk image is malformed'), { errcode: 11 })), false);
  assert.equal(isBusyReadError(new Error('no such table: steps')), false);
});
