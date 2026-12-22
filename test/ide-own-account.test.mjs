// The Desktop App and the standalone IDE report under one usage source but sign in separately: each one's usage goes by its
// own account (1.0.18). Before, whichever account the open Desktop App was on decided for both, so an IDE on the family's
// account went unrecorded while the Desktop App was on the member's own, and personal IDE use was charged to the family.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { applyAccountAttributionFilter, bucketFingerprint, bucketKey, defaultDesktopAppStoragePaths, defaultIdeStateDbPaths, desktopHubDir, hashEmailSha256, writeActiveAccountCache } from '../packages/core/src/index.mjs';
import { runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { checkpointUsage } from '../packages/cli/src/usage-checkpoint.mjs';
import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const FAMILY = 'fam@example.com';
const OWN = 'me@example.com';
const H = 3_600_000;

async function memberOnBoard(t, { ide = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agf-twoapps-'));
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', publicBaseUrl: 'https://two.example.com' });
  const requests = [];
  const fetchFn = (url, init) => { if (init?.body) requests.push(JSON.parse(init.body)); return app(new Request(url, init)); };
  const made = await (await app(new Request('https://two.example.com/api/admin/members', {
    method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob', role: 'member', email: FAMILY }),
  }))).json();
  await db.run('UPDATE members SET created_at = ?', [Date.now() - 30 * 24 * H]);
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://two.example.com', token: made.token, memberId: made.member.id, expectedEmailHash: hashEmailSha256(FAMILY), joinedAt: 1 };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const chats = {};
  for (const [name, folder] of [['desktop', 'antigravity'], ...(ide ? [['ide', 'antigravity-ide']] : [])]) {
    const conv = join(home, '.gemini', folder, 'conversations');
    mkdirSync(conv, { recursive: true });
    const chat = chats[name] = new DatabaseSync(join(conv, 'chat.db'));
    chat.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  }
  t.after(() => { for (const c of Object.values(chats)) c.close(); rmSync(home, { recursive: true, force: true }); });
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const record = (email) => ({ 'agy.onboarding.lastLoginUsername': email });
  let live = '';
  const server = createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ userStatus: { email: live } })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const hubFile = join(desktopHubDir(home), `hub_${server.address().port}.json`);
  const hour = Math.floor(Date.now() / H) * H;
  let n = 0;
  return {
    home, dir, db, requests,
    desktopOpen(email) { live = email; put(hubFile, JSON.stringify({ httpPort: server.address().port, csrfToken: 'x', pid: process.pid })); },
    desktopClosed: () => rmSync(hubFile, { force: true }),
    desktopRecord: (email) => put(defaultDesktopAppStoragePaths({ home })[0], JSON.stringify(record(email))),
    ideSignIn(email) {
      const file = defaultIdeStateDbPaths({ home })[0];
      mkdirSync(dirname(file), { recursive: true });
      const s = new DatabaseSync(file);
      s.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
      s.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run('google.google-antigravity', JSON.stringify({ 'antigravity-storage': record(email) }));
      s.close();
    },
    turn(name, steps, hoursAgo = 0) { const add = chats[name].prepare('INSERT INTO steps VALUES (15, 3, ?)'); for (let i = 0; i < steps; i++) add.run(makeStepMetadata({ tsMs: hour - hoursAgo * H + (n % 1000), input: 1000 + n++, output: 100, cacheRead: 0 })); },
    turnEnds: () => checkpointUsage({ home, cfg }),
    sync: () => runHeadlessSync({ cfg, home, fetchFn }),
    counted: async () => Number((await db.get('SELECT COALESCE(SUM(steps), 0) AS n FROM usage_buckets')).n),
    ideBy: async () => JSON.parse((await db.get('SELECT diag_json AS j FROM device_diagnostics'))?.j || '{}').acct?.ideBy,
    status: async () => (await db.get('SELECT last_account_status AS s FROM members')).s,
    ledger: () => JSON.parse(readFileSync(join(dir, 'account-ledger.json'), 'utf8')),
  };
}

test('the IDE on the family\'s account is counted while the Desktop App is open on the member\'s own', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(OWN);
  m.ideSignIn(FAMILY);
  await m.sync();
  m.turn('ide', 7);
  m.turn('desktop', 30);
  await m.turnEnds();
  await m.sync();
  assert.equal(await m.counted(), 7, 'the IDE\'s 7, not the Desktop App\'s 30');
  assert.equal(await m.status(), 'verified', 'the device uses the family\'s account');
  assert.equal(await m.ideBy(), 'record', 'the owner sees that this rests on what the IDE has stored');
  assert.deepEqual([...new Set(m.requests.flatMap((r) => r.buckets.map((b) => b.source)))], ['desktop'], 'sent as before: one source, no app name');
  assert.ok(m.requests.every((r) => r.buckets.every((b) => !('app' in b))));
  m.turn('ide', 3);
  m.turn('desktop', 5);
  await m.sync();
  assert.equal(await m.counted(), 10);
  // Nothing new: the device stays what it is, and says so once.
  const before = m.requests.length;
  await m.sync();
  assert.deepEqual(m.requests.slice(before).map((r) => [r.account.status, r.buckets.length]), [['verified', 0]]);
  assert.equal(await m.status(), 'verified');
  assert.deepEqual(await m.db.all("SELECT kind FROM integrity_events WHERE kind <> 'hook.off'"), []);
});

test('the IDE on the member\'s own account is not charged to the family while the Desktop App is on it', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(FAMILY);
  m.ideSignIn(OWN);
  await m.sync();
  m.turn('ide', 30);
  m.turn('desktop', 7);
  await m.sync();
  assert.equal(await m.counted(), 7);
  assert.equal(await m.status(), 'verified');
  // The IDE signs in to the family's account in the same hour: only what it uses from now on is added.
  m.ideSignIn(FAMILY);
  m.turn('ide', 4);
  await m.sync();
  assert.equal(await m.counted(), 11);
});

test('switching the Desktop App does not touch what the IDE uses, turn by turn', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(FAMILY);
  m.ideSignIn(FAMILY);
  m.turn('desktop', 5);
  m.turn('ide', 5);
  await m.sync();
  assert.equal(await m.counted(), 10);
  m.turn('desktop', 2);
  await m.turnEnds();
  m.desktopOpen(OWN);
  m.turn('desktop', 9);
  m.turn('ide', 1);
  await m.turnEnds();
  await m.sync();
  assert.equal(await m.counted(), 13, 'two before the switch, one in the IDE');
});

test('an IDE that was signed in once but is not used does not speak for the device', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(OWN);
  m.ideSignIn(FAMILY);
  m.turn('ide', 5, 48);
  await m.sync();
  await m.sync();
  assert.equal(await m.status(), 'mismatch');
});

test('once the Desktop App is closed, its last live answer counts more than its old record', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopRecord(OWN); // left over from onboarding
  m.ideSignIn(FAMILY);
  m.desktopOpen(FAMILY);
  m.turn('ide', 1);
  await m.sync();
  m.turn('desktop', 6);
  m.desktopClosed();
  await m.sync();
  assert.equal(await m.counted(), 7);
});

test('what the IDE\'s last turn said counts more than the record it has stored', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(OWN);
  m.ideSignIn(FAMILY); // left behind by a way of switching that does not touch it
  await m.sync();
  writeActiveAccountCache(hashEmailSha256(OWN), { home: m.home, slot: 'ide', source: 'hook' });
  m.turn('ide', 9);
  await m.sync();
  assert.equal(await m.counted(), 0);
  assert.equal(await m.status(), 'mismatch');
  assert.equal(await m.ideBy(), undefined);
  writeActiveAccountCache(hashEmailSha256(FAMILY), { home: m.home, slot: 'ide', source: 'hook' });
  m.turn('ide', 2);
  await m.sync();
  assert.equal(await m.counted(), 2);
  assert.equal(await m.ideBy(), 'live');
});

test('an IDE without a readable sign-in goes by the Desktop App, as before', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(FAMILY);
  m.turn('ide', 5);
  await m.sync();
  assert.equal(await m.counted(), 5);
});

test('without an IDE folder nothing changes', async (t) => {
  const m = await memberOnBoard(t, { ide: false });
  m.desktopOpen(OWN);
  m.ideSignIn(FAMILY);
  await m.sync();
  m.turn('desktop', 5);
  await m.sync();
  assert.equal(await m.counted(), 0);
  assert.equal(await m.status(), 'mismatch');
});

test('an update in the middle of an hour leaves every hour already sent alone', async (t) => {
  const m = await memberOnBoard(t);
  m.desktopOpen(FAMILY);
  m.ideSignIn(FAMILY);
  m.turn('desktop', 5, 1);
  m.turn('ide', 4, 1);
  m.turn('ide', 2);
  await m.sync();
  // The ledger as 1.0.17 and earlier left it: one entry for both apps, no hour from which they are apart.
  const file = join(m.dir, 'account-ledger.json');
  const old = m.ledger();
  for (const part of [old.lastRaw, old.excluded]) for (const k of Object.keys(part)) if (k.includes('|ide|')) { const to = k.replace('|ide|', '|desktop|'); part[to] ||= { in: 0, out: 0, cache: 0, think: 0, steps: 0 }; for (const f of Object.keys(part[to])) part[to][f] += part[k][f]; delete part[k]; }
  delete old.appsFromMs;
  writeFileSync(file, JSON.stringify(old));
  const sent = m.requests.length;
  await m.sync();
  assert.deepEqual(m.requests.slice(sent).flatMap((r) => r.buckets), [], 'nothing to correct');
  assert.equal(await m.counted(), 11);
  assert.ok(m.ledger().appsFromMs > Date.now(), 'from the next hour on');
  assert.deepEqual(Object.keys(m.ledger().lastRaw).filter((k) => k.includes('|ide|')), []);
});

test('over any order of turns, switches, syncs, hours and an update in between, the board has exactly the family\'s usage', () => {
  let seed = 20261223;
  const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 12) % n; }; // the low bits of such a sequence repeat
  const fam = 'a'.repeat(64);
  const own = 'b'.repeat(64);
  let apart = 0;
  for (let round = 0; round < 400; round++) {
    let now = Date.UTC(2026, 11, 22, 12, 20);
    const raw = { desktop: new Map(), ide: new Map() };
    const family = new Map();
    let ledger = null;
    let hashes = {};
    const board = new Map();
    const on = { desktop: fam, ide: fam };
    const updateAt = round % 3 === 0 ? 0 : 5 + rnd(15); // a third starts on the new version
    let updatedHour = -1;
    const run = (old, send) => {
      const parts = [...[...raw.desktop.values()].map((b) => ({ ...b })), ...[...raw.ide.values()].map((b) => ({ ...b, app: 'ide' }))];
      let input = parts;
      if (old) { // one bucket for both, as the scan used to give it
        const both = new Map();
        for (const { app, ...b } of parts) { const k = bucketKey(b); const x = both.get(k); if (x) { x.inputTokens += b.inputTokens; x.steps += b.steps; } else both.set(k, { ...b }); }
        input = [...both.values()];
      }
      const r = applyAccountAttributionFilter(input, { expectedEmailHash: fam, activeEmailHash: on.desktop, activeBySource: { desktop: on.desktop }, activeByApp: on, syncedHashes: hashes, ledger, now });
      ledger = r.nextLedger;
      if (old) delete ledger.appsFromMs;
      if (!send) return;
      for (const b of r.buckets) {
        assert.ok(!('app' in b));
        const k = bucketKey(b);
        assert.ok(!board.has(k) || board.get(k).steps <= b.steps, 'never less than before');
        board.set(k, b); hashes = { ...hashes, [k]: bucketFingerprint(b) };
      }
    };
    run(updateAt > 0, true);
    for (let i = 0; i < 45; i++) {
      const old = i < updateAt;
      if (rnd(4) === 0) now += H;
      if (i === updateAt && updateAt) updatedHour = Math.floor(now / H); // the hour of the new version's first run
      // Up to and including the hour of the update the apps are not told apart yet: they switch together until then.
      const together = old || Math.floor(now / H) === updatedHour;
      if (rnd(3) === 0) { const to = rnd(2) ? fam : own; if (together) on.desktop = on.ide = to; else on[rnd(2) ? 'desktop' : 'ide'] = to; }
      if (together && on.desktop !== on.ide) on.ide = on.desktop;
      const app = rnd(2) ? 'desktop' : 'ide';
      if (on.desktop !== on.ide) apart++;
      const hourMs = Math.floor(now / H) * H;
      const add = (map) => { const b = map.get(hourMs) || { hourMs, source: 'desktop', model: 'Claude Opus 5.5', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 0, estUsd: 0 }; b.inputTokens += tokens; b.steps += 1; map.set(hourMs, b); };
      const tokens = 1 + rnd(5000);
      add(raw[app]);
      if (on[app] === fam) add(family);
      run(old, false);
      if (rnd(3) === 0) {
        run(old, true);
        for (const [h, b] of family) {
          const got = board.get(`${h}|desktop|Claude Opus 5.5`);
          assert.deepEqual([got?.steps, got?.inputTokens], [b.steps, b.inputTokens], `round ${round}, event ${i}`);
        }
        assert.equal(board.size, family.size, 'no hour with personal use only');
      }
    }
  }
  assert.ok(apart > 500, 'the apps really were on different accounts much of the time');
});
