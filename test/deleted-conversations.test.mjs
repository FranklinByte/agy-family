import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { applyAccountAttributionFilter, hashEmailSha256 } from '../packages/core/src/account.mjs';
import { encodeInviteUri } from '../packages/core/src/invite.mjs';
import { buildSyncPayload } from '../packages/core/src/sync.mjs';
import { scanLocalUsage } from '../packages/core/src/scanner.mjs';
import { clientConfigDir, joinFamilyBoard } from '../packages/cli/src/client-state.mjs';
import { handlePreInvocation } from '../packages/cli/src/hook.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const MIN = 60_000;
const H = 60 * MIN;
const T0 = Date.UTC(2026, 11, 25, 1, 0, 0); // 09:00 in Beijing
const FAMILY = hashEmailSha256('ann.family@gmail.com');
const OWN = hashEmailSha256('ann.own@gmail.com');

function machine(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-gone-'));
  t.after(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} });
  const dirs = { desktop: 'antigravity', ide: 'antigravity-ide', cli: 'antigravity-cli' };
  for (const k of Object.keys(dirs)) { dirs[k] = join(home, '.gemini', dirs[k], 'conversations'); mkdirSync(dirs[k], { recursive: true }); }
  const file = (app, name) => join(dirs[app], name + '.db');
  let nr = 0;
  const say = (path, tsMs, count = 1, extra = {}) => {
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (let i = 0; i < count; i++) ins.run(makeStepMetadata({ tsMs: tsMs + i * 7, input: 1000 + (nr += 1), output: 10, cacheRead: 0, ...extra }));
    db.close();
  };
  let cache = null;
  const scan = async (now) => { const s = await scanLocalUsage({ home, fileCache: cache, now }); cache = JSON.parse(JSON.stringify(s.nextCache)); return s; };
  return { home, dirs, file, say, scan, cache: () => cache };
}

test('an hour keeps everything used in it, also when conversations are deleted on the way', async (t) => {
  const m = machine(t);
  m.say(m.file('desktop', 'a'), T0 + MIN, 69);
  m.say(m.file('desktop', 'keep'), T0 + MIN, 5);
  assert.equal((await m.scan(T0 + 10 * MIN)).entries.length, 74);
  rmSync(m.file('desktop', 'a'));
  m.say(m.file('desktop', 'b'), T0 + 20 * MIN, 30);
  let s = await m.scan(T0 + 30 * MIN);
  assert.equal(s.entries.length, 104, '69 deleted + 5 + 30');
  assert.equal(s.deletedSteps, 69);
  // The board still learns that a conversation is gone.
  assert.deepEqual([s.odometer.dbFiles, s.odometer.allTimeSteps], [2, 35]);
  assert.equal(s.fileSummaries.some((f) => f.file === 'a.db'), false);
  // It stays that way on the following scans, and the replay sees the same steps as the totals.
  s = await m.scan(T0 + 40 * MIN);
  assert.equal(s.entries.length, 104);
  let visited = 0;
  s.visitCountedSteps(() => { visited += 1; });
  assert.equal(visited, 104);
  // Put back from the trash: counted once.
  m.say(m.file('desktop', 'c'), T0 + 41 * MIN, 1);
  rmSync(m.file('desktop', 'b'));
  await m.scan(T0 + 42 * MIN);
  assert.equal((await m.scan(T0 + 43 * MIN)).entries.length, 105);
  // After five weeks it no longer matters.
  s = await m.scan(T0 + 36 * 24 * H);
  assert.equal(s.deletedSteps, 0);
  assert.equal(Object.values(m.cache()).some((r) => r.gone), false);
});

test('a conversation that moves, is copied or comes back is never counted twice', async (t) => {
  const m = machine(t);
  const [a, side, moved] = [m.file('desktop', 'a'), m.file('desktop', 'side'), m.file('cli', 'moved')];
  m.say(a, T0, 40);
  await m.scan(T0 + H);
  const backup = join(m.home, 'backup.db');
  copyFileSync(a, backup);
  copyFileSync(a, side);
  m.say(side, T0 + H, 3);
  assert.equal((await m.scan(T0 + H)).entries.length, 43);
  rmSync(a); // the copy goes on
  assert.equal((await m.scan(T0 + H)).entries.length, 43);
  rmSync(side); // both gone
  assert.equal((await m.scan(T0 + H)).entries.length, 43);
  assert.equal((await m.scan(T0 + H)).entries.length, 43);
  copyFileSync(backup, moved); // the original comes back under another name, in another app
  let s = await m.scan(T0 + H);
  assert.equal(s.entries.length, 43);
  assert.equal(s.deletedSteps, 3);
  renameSync(moved, a);
  s = await m.scan(T0 + H);
  assert.equal(s.entries.length, 43);
  // The app wrote the steps anew (other bytes, the same figures).
  rmSync(a);
  await m.scan(T0 + H);
  const db = new DatabaseSync(backup);
  const rows = db.prepare('SELECT rowid, metadata FROM steps').all();
  for (const r of rows) db.prepare('UPDATE steps SET metadata = ? WHERE rowid = ?').run(Buffer.concat([Buffer.from(r.metadata), Buffer.from([0xa8, 0x06, 0x01])]), r.rowid);
  db.close();
  copyFileSync(backup, m.file('desktop', 'again'));
  assert.equal((await m.scan(T0 + H)).entries.length, 43);
});

test('at random: every step is counted exactly once, whatever happens to the files', async (t) => {
  let seed = 20261225;
  const rnd = (n) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0; return Math.floor((seed / 4294967296) * n); };
  for (let round = 0; round < 25; round++) {
    const m = machine(t);
    const files = [];
    let truth = 0;
    let id = 0;
    let pending = 0; // said since the last scan, per file: lost if the file goes before anybody saw it
    for (let step = 0; step < 14; step++) {
      const what = rnd(10);
      if (what < 4 || !files.length) {
        const f = files.length && rnd(2) ? files[rnd(files.length)] : m.file(['desktop', 'ide', 'cli'][rnd(3)], 'c' + (id += 1));
        const n = 1 + rnd(5);
        m.say(f, T0 + step * MIN, n);
        if (!files.includes(f)) files.push(f);
        truth += n;
      } else if (what < 6) {
        rmSync(files.splice(rnd(files.length), 1)[0]);
      } else if (what < 8) {
        const from = files[rnd(files.length)];
        const to = m.file(['desktop', 'cli'][rnd(2)], 'c' + (id += 1));
        copyFileSync(from, to);
        files.push(to);
      } else {
        const i = rnd(files.length);
        const to = m.file('desktop', 'c' + (id += 1));
        renameSync(files[i], to);
        files[i] = to;
      }
      const s = await m.scan(T0 + H);
      assert.equal(s.entries.length, truth, 'round ' + round + ', step ' + step + ', action ' + what);
      assert.equal(new Set(s.entries.map((e) => e.input)).size, truth);
      void pending;
    }
  }
});

test('deleting does not mix up whose usage it was', async (t) => {
  const m = machine(t);
  const now = T0 + 50 * MIN;
  let cache = null, ledger = null, hashes = null;
  const sync = async (account) => {
    const r = await buildSyncPayload({ home: m.home, deviceId: 'dev_x', expectedEmailHash: FAMILY, activeEmailHash: account, fileCache: cache, accountLedger: ledger, syncedHashes: hashes, now });
    cache = JSON.parse(JSON.stringify(r.scan.nextCache)); ledger = r.nextAccountLedger; hashes = r.nextSyncedHashes;
    return r.payload.buckets.reduce((n, b) => n + b.steps, 0);
  };
  m.say(m.file('desktop', 'fam'), T0, 20);
  assert.equal(await sync(FAMILY), 20);
  m.say(m.file('desktop', 'own'), T0 + MIN, 50);
  await sync(OWN);
  m.say(m.file('desktop', 'fam2'), T0 + 2 * MIN, 5);
  assert.equal(await sync(FAMILY), 25);
  rmSync(m.file('desktop', 'own')); // his own conversation: used to take the family's steps of that hour with it
  m.say(m.file('desktop', 'fam3'), T0 + 3 * MIN, 5);
  assert.equal(await sync(FAMILY), 30);
  rmSync(m.file('desktop', 'fam'));
  m.say(m.file('desktop', 'fam4'), T0 + 4 * MIN, 1);
  assert.equal(await sync(FAMILY), 31);
});

test('a hosted folder that went away or belongs to somebody else now does not count what was deleted in it', async (t) => {
  const m = machine(t);
  const slot = join(m.home, '.t3', 'userdata', 'providers', 'antigravity', 'a'.repeat(64), 'antigravity-acp', 'conversations');
  mkdirSync(slot, { recursive: true });
  m.say(join(slot, 'one.db'), T0, 10);
  m.say(join(slot, 'two.db'), T0, 4);
  assert.equal((await m.scan(T0 + H)).entries.length, 14);
  rmSync(join(slot, 'one.db'));
  assert.equal((await m.scan(T0 + H)).entries.length, 14, 'deleted in T3 Code, still counted');
  rmSync(join(m.home, '.t3'), { recursive: true });
  assert.equal((await m.scan(T0 + H)).entries.length, 0, 'the whole sign-in was removed');
  mkdirSync(slot, { recursive: true });
  m.say(join(slot, 'three.db'), T0, 2);
  assert.equal((await m.scan(T0 + H)).entries.length, 16);
});

// --- leaving and joining again ------------------------------------------------------------------------------------

function board(expected = FAMILY) {
  const invite = encodeInviteUri({ url: 'https://board.example', token: 'agf_0123456789abcdef0123456789abcdef' });
  const fetchFn = async () => Response.json({ authenticated: true, memberId: 'mem_ann', memberName: 'Ann', expectedEmailHash: expected });
  return { invite, fetchFn };
}

test('leaving and joining again does not bill the member for their own account', async (t) => {
  const m = machine(t);
  const dir = clientConfigDir(m.home);
  const file = join(dir, 'account-ledger.json');
  const { invite, fetchFn } = board();
  const now = T0 + 50 * MIN;
  const total = async (account, ledger) => {
    const r = await buildSyncPayload({ home: m.home, deviceId: 'dev_x', expectedEmailHash: FAMILY, activeEmailHash: account, accountLedger: ledger, now });
    writeFileSync(file, JSON.stringify(r.nextAccountLedger));
    return r.payload.buckets.reduce((n, b) => n + b.steps, 0);
  };
  const saved = () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
  await joinFamilyBoard(invite, { home: m.home, fetchFn });
  m.say(m.file('desktop', 'fam'), T0, 20);
  assert.equal(await total(FAMILY, saved()), 20);
  m.say(m.file('desktop', 'own'), T0 + MIN, 300);
  await total(OWN, saved());
  assert.equal(await total(FAMILY, saved()), 20);

  await handlePreInvocation({ prompt: '/family leave', invocationNum: 0 }, { home: m.home, now, fetchFn });
  rmSync(join(dir, 'client.json'), { force: true });
  await joinFamilyBoard(invite, { home: m.home, fetchFn });
  assert.equal(await total(FAMILY, saved()), 20, 'the 300 stay his own');
  // Another family account: nothing in the old ledger is of any use.
  rmSync(join(dir, 'client.json'), { force: true });
  await joinFamilyBoard(invite, { home: m.home, fetchFn: board(OWN).fetchFn });
  assert.equal(saved(), null);
});

test('hours the ledger has forgotten are not sent as the family\'s', () => {
  const day = 24 * H;
  const now = T0 + 60 * day;
  const raw = (hourMs) => ({ hourMs, source: 'desktop', model: 'Gemini 4 Neon', inputTokens: 100, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 1 });
  const ledger = { expectedEmailHash: FAMILY, initialized: true, lastRaw: {}, excluded: {}, appsFromMs: 0 };
  const run = (l) => applyAccountAttributionFilter([raw(T0), raw(now - day)], { expectedEmailHash: FAMILY, activeEmailHash: FAMILY, ledger: l, now }).buckets.length;
  assert.equal(run(ledger), 1);
  assert.equal(run(null), 2, 'a first sync has no ledger yet');
});
