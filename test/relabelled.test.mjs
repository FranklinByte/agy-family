// A client that learns the name of a model must not send again, or charge anew, what it had recorded by number.
import assert from 'node:assert/strict';
import test from 'node:test';

import { createApp } from '../packages/server-core/src/index.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';

const H = 3_600_000;

test('the board leaves out old Helium hours from the two builds that got them wrong, and nothing else', async () => {
  const db = createSqliteAdapter(':memory:');
  const now = Date.UTC(2026, 11, 22, 16, 30);
  const app = createApp({ db, adminKey: 'k', nowFn: () => now });
  const call = async (path, body, headers = { 'X-Admin-Key': 'k' }) => (await app(new Request('https://b.example.com' + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }))).json();
  const stored = async (build, model, hoursAgo) => {
    const m = await call('/api/admin/members', { name: 'M' + Math.random().toString(36).slice(2, 8) });
    await db.run('UPDATE members SET created_at = ?', [now - 30 * 24 * H]);
    const r = await call('/api/sync', {
      deviceId: 'dev_x_000001', client: { kind: 'cli', version: '0.7.4', diag: { v: 1, build, acct: {} } }, syncedAt: now, usageThroughAt: now, lookbackDays: 7,
      odometer: { dbFiles: 1, allTimeSteps: 5, allTimeTokens: 1000 },
      buckets: [{ hourMs: Math.floor(now / H) * H - hoursAgo * H, source: 'desktop', model, inputTokens: 1000, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, steps: 5 }],
    }, { Authorization: 'Bearer ' + m.token });
    assert.equal(r.error, undefined);
    const n = (await db.get('SELECT COUNT(*) AS n FROM usage_buckets WHERE member_id = ?', [m.member.id])).n;
    await db.run('DELETE FROM members');
    return n;
  };
  assert.equal(await stored('1.0.18', 'Gemini Helium', 80), 0);
  assert.equal(await stored('1.0.18', 'Gemini Helium', 0), 1, 'new usage counts');
  assert.equal(await stored('1.0.18', 'Gemini 4 Neon', 80), 1);
  assert.equal(await stored('1.0.16', 'Model #1557', 80), 1);
  assert.equal(await stored('1.0.19', 'Gemini Helium', 80), 1);
});

// --- The client: a home whose memory was written by a version that knew Helium only by number ---------------------------

async function member(t) {
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const { runHeadlessSync } = await import('../packages/cli/src/hook.mjs');
  const { checkpointUsage } = await import('../packages/cli/src/usage-checkpoint.mjs');
  const { makeStepMetadata } = await import('./fixtures/usage.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-relabel-'));
  const db = createSqliteAdapter(':memory:');
  const app = createApp({ db, adminKey: 'k', publicBaseUrl: 'https://r.example.com' });
  const requests = [];
  const fetchFn = (url, init) => { if (init?.body) requests.push(JSON.parse(init.body)); return app(new Request(url, init)); };
  const made = await (await app(new Request('https://r.example.com/api/admin/members', { method: 'POST', headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Bob', role: 'member', email: 'fam@example.com' }) }))).json();
  await db.run('UPDATE members SET created_at = ?', [Date.now() - 30 * 24 * H]);
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://r.example.com', token: made.token, memberId: made.member.id, expectedEmailHash: hashEmailSha256('fam@example.com'), joinedAt: 1 };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const cli = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(cli, 'conversations'), { recursive: true });
  const chats = new Map();
  t.after(() => { for (const c of chats.values()) c.close(); rmSync(home, { recursive: true, force: true }); });
  const hour = Math.floor(Date.now() / H) * H;
  let n = 0;
  const file = (name) => join(dir, name);
  return {
    db, requests,
    signIn: (email) => writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email })),
    turn(chat, steps, hoursAgo, modelEnum) {
      if (!chats.has(chat)) { const c = new DatabaseSync(join(cli, 'conversations', chat + '.db')); c.exec('PRAGMA journal_mode=WAL; CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)'); chats.set(chat, c); }
      const add = chats.get(chat).prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < steps; i++) add.run(makeStepMetadata({ tsMs: hour - hoursAgo * H + (n % 1000), input: 1000 + n++, output: 100, cacheRead: 0, modelEnum }));
    },
    turnEnds: () => checkpointUsage({ home, cfg }),
    sync: () => runHeadlessSync({ cfg, home, fetchFn }),
    // What a version without the name would have written: the number wherever the name stands now.
    asBefore(number) {
      for (const f of ['scan-cache.json', 'account-ledger.json', 'synced-hashes.json']) writeFileSync(file(f), readFileSync(file(f), 'utf8').replaceAll('Gemini Helium', 'Model #' + number));
    },
    read: (f) => JSON.parse(readFileSync(file(f), 'utf8')),
    write: (f, v) => writeFileSync(file(f), JSON.stringify(v)),
    rows: async () => (await db.all('SELECT bucket_hour_ms h, model, steps FROM usage_buckets ORDER BY h, model')).map((r) => [(hour - Number(r.h)) / H, r.model, Number(r.steps)]),
    events: async () => (await db.all("SELECT kind FROM integrity_events WHERE kind <> 'hook.off'")).map((e) => e.kind),
  };
}

test('an update that learns a name sends nothing again and charges no personal usage', async (t) => {
  const m = await member(t);
  m.signIn('me@example.com');
  m.turn('a', 40, 5, 1557); // on the member's own account
  await m.sync();
  m.signIn('fam@example.com');
  m.turn('a', 6, 3, 1557);
  m.turn('b', 9, 3, 1557); // two conversations in one hour
  await m.sync();
  assert.deepEqual(await m.rows(), [[3, 'Gemini Helium', 15]]);
  m.asBefore(1557);
  const before = m.requests.length;
  m.turn('a', 2, 0, 1557); // reading conversation a again brings all of its old hours up by name
  await m.sync();
  assert.deepEqual(m.requests.slice(before).flatMap((r) => r.buckets.map((b) => [b.model, b.steps])), [['Gemini Helium', 2]]);
  assert.deepEqual(await m.rows(), [[3, 'Gemini Helium', 15], [0, 'Gemini Helium', 2]], 'not the 40 personal ones');
  assert.deepEqual(await m.events(), []);
  for (const f of ['scan-cache.json', 'account-ledger.json', 'synced-hashes.json']) assert.doesNotMatch(JSON.stringify(m.read(f)), /Model #/, f);
});

test('what 1.0.17 and 1.0.18 mixed up is put right: the entry under the number counts', async (t) => {
  const m = await member(t);
  m.signIn('me@example.com');
  m.turn('a', 40, 5, 1557);
  await m.sync();
  m.signIn('fam@example.com');
  m.turn('a', 6, 3, 1557);
  await m.sync();
  m.asBefore(1557);
  // Those builds: conversation a read again, its old hours under the name as well, the personal one taken for the family's.
  const ledger = m.read('account-ledger.json');
  const hashes = m.read('synced-hashes.json');
  for (const k of Object.keys(ledger.lastRaw)) if (k.includes('Model #')) { const to = k.replace('Model #1557', 'Gemini Helium'); ledger.lastRaw[to] = { ...ledger.lastRaw[k] }; hashes[to] = '1:1:1:1:1:1'; }
  m.write('account-ledger.json', ledger);
  m.write('synced-hashes.json', hashes);
  m.turn('a', 2, 0, 1557);
  await m.sync();
  assert.deepEqual(await m.rows(), [[3, 'Gemini Helium', 6], [0, 'Gemini Helium', 2]]);
  assert.deepEqual(await m.events(), []);
});

test('two numbers of one model in the same hour: the board gets the sum it never had', async (t) => {
  const { renameLedgerModels } = await import('../packages/core/src/relabel.mjs');
  const snap = (n) => ({ in: n, out: 0, cache: 0, think: 0, steps: n });
  const r = renameLedgerModels(
    { initialized: true, lastRaw: { '1|cli|Model #1557': snap(5), '1|cli|Model #1558': snap(3), '1|cli|Gemini 4 Neon': snap(9) }, excluded: { '1|cli|Model #1558': snap(2) } },
    { '1|cli|Model #1557': '5:0:0:0:5:0.1', '1|cli|Model #1558': '1:0:0:0:1:0.1', '1|cli|Gemini 4 Neon': 'x' },
  );
  assert.deepEqual(r.ledger.lastRaw, { '1|cli|Gemini 4 Neon': snap(9), '1|cli|Gemini Helium': snap(8) });
  assert.deepEqual(r.ledger.excluded, { '1|cli|Gemini Helium': snap(2) });
  assert.deepEqual(r.hashes, { '1|cli|Gemini 4 Neon': 'x' });
  // Under the name as well (1.0.17, 1.0.18): what stands there goes, also where the number has nothing to put in its place.
  const both = renameLedgerModels(
    { initialized: true, lastRaw: { '1|cli|Model #1557': snap(5), '1|cli|Gemini Helium': snap(4) }, excluded: { '1|cli|Gemini Helium': snap(4) } },
    { '1|cli|Gemini Helium': '4:0:0:0:4:0.1' },
  );
  assert.deepEqual([both.ledger.lastRaw, both.ledger.excluded, both.hashes], [{ '1|cli|Gemini Helium': snap(5) }, {}, {}]);
  const same = { ledger: { lastRaw: { '1|cli|Model #1562': snap(1) } }, hashes: {} };
  assert.equal(renameLedgerModels(same.ledger, same.hashes).ledger, same.ledger, 'a number still unknown stays');
});
