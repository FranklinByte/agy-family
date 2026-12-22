// Usage just before (or after) an account switch lands on the right side (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { applyAccountAttributionFilter, bucketFingerprint, bucketKey, buildSyncPayload, hashEmailSha256, writeCountingRev } from '../packages/core/src/index.mjs';
import { handleStop, installAntigravityIntegration, runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { drainPendingSync, wakePendingSync, withClientSyncLock } from '../packages/cli/src/pending-sync.mjs';
import { checkpointUsage } from '../packages/cli/src/usage-checkpoint.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const FAMILY = 'fam@example.com';
const OWN = 'me@example.com';
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

async function memberOnBoard(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-switch-'));
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', publicBaseUrl: 'https://switch.example.com' });
  const requests = [];
  const fetchFn = (url, init) => { if (init?.body) requests.push(JSON.parse(init.body)); return app(new Request(url, init)); };
  const made = await (await app(new Request('https://switch.example.com/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob', role: 'member', email: FAMILY }),
  }))).json();
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://switch.example.com', token: made.token, memberId: made.member.id, expectedEmailHash: hashEmailSha256(FAMILY), joinedAt: 1 };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const cli = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(cli, 'conversations'), { recursive: true });
  const chat = new DatabaseSync(join(cli, 'conversations', 'chat.db'));
  t.after(() => { chat.close(); rmSync(home, { recursive: true, force: true }); });
  chat.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const add = chat.prepare('INSERT INTO steps VALUES (15, 3, ?)');
  const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000; // everything in one hour: the hard case
  let n = 0;
  return {
    home,
    dir,
    db,
    requests,
    signIn: (email) => writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email })),
    turn(steps) { for (let i = 0; i < steps; i++) add.run(makeStepMetadata({ tsMs: hour + (n % 1000), input: 1000 + n++, output: 100, cacheRead: 0 })); },
    turnEnds: () => checkpointUsage({ home, cfg }),
    sync: () => runHeadlessSync({ cfg, home, fetchFn }),
    counted: async () => Number((await db.get('SELECT COALESCE(SUM(steps), 0) AS n FROM usage_buckets')).n),
    status: async () => (await db.get('SELECT last_account_status AS s FROM members')).s,
  };
}

test('the last family turn before a switch is counted, also while the member stays on the other account', async (t) => {
  const m = await memberOnBoard(t);
  m.signIn(FAMILY);
  m.turn(10);
  await m.sync();
  assert.equal(await m.counted(), 10);

  m.turn(40); // the turn that used up the share
  assert.deepEqual(await m.turnEnds(), { saved: true });
  m.signIn(OWN); // the member does what the lock message says
  m.turn(5);
  const res = await m.sync();
  assert.equal(await m.counted(), 50, 'the 40 family steps, not the 5 personal ones');
  assert.equal(await m.status(), 'mismatch', 'and the board knows the device is on another account now');
  assert.equal(res.pausedByAccountMismatch, true);
  assert.deepEqual(m.requests.slice(-2).map((r) => [r.account.status, r.buckets.length]), [['verified', 1], ['mismatch', 0]]);

  // Nothing is sent twice, and more personal use changes nothing.
  m.turn(7);
  await m.turnEnds();
  const before = m.requests.length;
  await m.sync();
  assert.deepEqual(m.requests.slice(before).map((r) => [r.account.status, r.buckets.length]), [['mismatch', 0]]);
  assert.equal(await m.counted(), 50);

  // Back on the family account in the same hour: only what is used from now on is added.
  m.signIn(FAMILY);
  m.turn(3);
  await m.turnEnds();
  await m.sync();
  assert.equal(await m.counted(), 53);
  assert.equal(await m.status(), 'verified');
  assert.deepEqual(await m.db.all("SELECT kind FROM integrity_events WHERE kind <> 'hook.off'"), []);
});

test('personal turns are not charged to the family when the member switches back before the next sync', async (t) => {
  const m = await memberOnBoard(t);
  m.signIn(FAMILY);
  m.turn(10);
  await m.sync();
  m.signIn(OWN);
  m.turn(40);
  await m.turnEnds();
  m.signIn(FAMILY);
  m.turn(2);
  await m.turnEnds();
  await m.sync();
  assert.equal(await m.counted(), 12);
});

test('attribution keeps the exact split over any order of turns, switches, syncs and hours', () => {
  let seed = 20261222;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const expected = 'a'.repeat(64);
  const other = 'b'.repeat(64);
  for (let round = 0; round < 60; round++) {
    const now = Date.UTC(2026, 11, 22, 12);
    const raw = new Map();
    const family = new Map();
    let ledger = null;
    let hashes = {};
    const board = new Map();
    let account = expected;
    const run = (send) => {
      const r = applyAccountAttributionFilter([...raw.values()].map((b) => ({ ...b })), { expectedEmailHash: expected, activeEmailHash: account, activeBySource: { cli: account }, syncedHashes: hashes, ledger, now });
      ledger = r.nextLedger;
      if (!send) return;
      for (const b of r.buckets) { board.set(bucketKey(b), b); hashes = { ...hashes, [bucketKey(b)]: bucketFingerprint(b) }; }
    };
    run(true);
    for (let i = 0; i < 40; i++) {
      if (rnd(3) === 0) account = account === expected ? other : expected;
      const key = `${now - rnd(3) * 3_600_000}`;
      const tokens = 1 + rnd(5000);
      const add = (map) => {
        const b = map.get(key) || { hourMs: Number(key), source: 'cli', model: 'Claude Opus 5.5', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 0, estUsd: 0 };
        b.inputTokens += tokens; b.steps += 1; map.set(key, b);
      };
      add(raw);
      if (account === expected) add(family);
      run(false); // the turn ends
      if (rnd(3) === 0) {
        run(true);
        for (const [k, b] of family) {
          const got = board.get(`${k}|cli|Claude Opus 5.5`);
          assert.deepEqual([got?.steps, got?.inputTokens], [b.steps, b.inputTokens], `round ${round}, event ${i}`);
        }
        assert.equal(board.size, family.size, 'no hour with personal use only');
      }
    }
  }
});

test('without knowing what the board has, and during a recount, nothing is sent from another account', async (t) => {
  const m = await memberOnBoard(t);
  m.signIn(FAMILY);
  m.turn(10);
  await m.sync();
  m.turn(20);
  await m.turnEnds();
  m.signIn(OWN);
  const build = (syncedHashes) => buildSyncPayload({
    home: m.home, deviceId: 'dev12345678', expectedEmailHash: hashEmailSha256(FAMILY), accountLedger: readJson(join(m.dir, 'account-ledger.json')), syncedHashes,
  });
  const hashes = readJson(join(m.dir, 'synced-hashes.json'));
  assert.equal((await build(hashes)).payload.buckets[0].steps, 30);
  assert.deepEqual((await build(null)).payload.buckets, [], 'e.g. the dry-run preview');
  writeCountingRev(m.home, 1); // the next sync is a recount
  const recount = await build(hashes);
  assert.equal(recount.payload.recount, true);
  assert.deepEqual([recount.payload.account.status, recount.payload.buckets.length], ['mismatch', 0]);
});

test('the worker settles the account right after each turn, before waiting for the interval', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-settle-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cfg = { url: 'https://board.test', token: 'fixture' };
  mkdirSync(join(home, '.config', 'agy-family'), { recursive: true });
  writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify(cfg));
  const workers = [];
  const options = { home, cliPath: '/bin/cli.mjs', spawnFn: (_exe, args) => { workers.push(args[2]); return { pid: process.pid, unref() {} }; } };
  installAntigravityIntegration(options);
  handleStop(options);
  let clock = 1_000_000;
  const log = [];
  let second = false;
  await drainPendingSync({
    home, worker: workers[0], getConfig: () => cfg, now: () => clock,
    wait: async (ms) => {
      if (!second && clock + ms >= 1_020_000) { second = true; handleStop(options); log.push(['stop', 1_020_000]); }
      clock += ms;
    },
    checkpoint: async () => { log.push(['settled', clock]); if (log.length === 1) throw new Error('a failed one does not stop the sync'); return { saved: true }; },
    sync: async () => { log.push(['sync', clock]); if (log.length === 2) handleStop(options); return { usageSyncComplete: true }; },
  });
  const at = (i) => log[i][1];
  assert.deepEqual(log.map((l) => l[0]), ['settled', 'sync', 'settled', 'stop', 'settled', 'sync']);
  assert.equal(at(1), 1_000_000);
  assert.equal(at(2), 1_000_000, 'the turn that ended during the upload: at once, not after the interval');
  assert.ok(at(4) - at(3) <= 3_000, 'a turn that ends while waiting: within seconds');
  assert.equal(at(5), 1_180_000, 'the interval itself is unchanged');
});

test('a busy conversation database gets the settling a few more tries, not endless ones', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-settle2-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cfg = { url: 'https://board.test', token: 'fixture' };
  let worker;
  wakePendingSync({ home, cfg, cliPath: 'x', enqueue: true, spawnFn: (_e, a) => { worker = a[2]; return { pid: process.pid, unref() {} }; } });
  let clock = 1_000_000;
  let tries = 0;
  let syncs = 0;
  await drainPendingSync({
    home, worker, getConfig: () => cfg, now: () => clock, wait: async (ms) => { clock += ms; },
    checkpoint: async () => { tries++; return { saved: false, reason: 'incomplete' }; },
    sync: async () => { syncs++; if (syncs < 2) throw new Error('incomplete'); return { usageSyncComplete: true }; },
  });
  assert.equal(syncs, 2);
  assert.equal(tries, 6);
});

test('settling does not wait forever for another sync, and leaves unbound members alone', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-settle3-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  await withClientSyncLock(home, async () => {
    const started = Date.now();
    await assert.rejects(withClientSyncLock(home, async () => {}, { maxWaitMs: 300 }));
    assert.ok(Date.now() - started < 3_000);
  });
  assert.deepEqual(await checkpointUsage({ home, cfg: { url: 'x', token: 'y' }, buildFn: () => assert.fail('no scan needed') }), { saved: false, reason: 'unbound' });
});
