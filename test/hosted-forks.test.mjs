// T3 Code / standalone ACP forks (1.0.16, from upstream #26): a fork copies its parent conversation's whole database,
// so every inherited step is billed once, and the board lets each device recount once under counting revision 2.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { buildSyncPayload, scanLocalUsage, SCAN_CACHE_VERSION, writeCountingRev } from '../packages/core/src/index.mjs';
import { decideRecount, SERVER_COUNTING_REV } from '../packages/server-core/src/counting.mjs';
import { ensureSchema } from '../packages/server-core/src/schema.mjs';
import { createSqliteAdapter } from '../packages/server-node/src/db-sqlite.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

test('t3code and acp forked conversation DBs bill inherited steps once, keep fingerprints, and survive parent removal', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-t3-fork-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const slot = 'a'.repeat(64);
  const t3Dir = join(home, '.t3', 'userdata', 'providers', 'antigravity', slot, 'antigravity-acp', 'conversations');
  const acpDir = join(home, '.gemini', 'antigravity-acp', 'conversations');
  mkdirSync(t3Dir, { recursive: true });
  mkdirSync(acpDir, { recursive: true });

  const now = Date.now() - 60_000;
  let seq = 1;
  const appendSteps = (dbPath, count, startOffsetMs = 0) => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const stmt = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (let i = 0; i < count; i++) {
      stmt.run(makeStepMetadata({ tsMs: now + startOffsetMs + i * 1000, input: 1000 + seq++, output: 200, cacheRead: 5000 }));
    }
    db.close();
  };

  // parent (3) -> fork1 (+1) and fork2 (+2) -> fork3 (+2): 19 steps on disk, 8 real ones. File names sort the
  // forks before the parent, so the order cannot come from the names.
  const parent = join(t3Dir, 'z-parent.db');
  const fork1 = join(t3Dir, 'm-fork1.db');
  const fork2 = join(t3Dir, 'b-fork2.db');
  const fork3 = join(t3Dir, 'a-fork3.db');
  appendSteps(parent, 3, 0);
  writeFileSync(fork1, readFileSync(parent));
  appendSteps(fork1, 1, 10_000);
  writeFileSync(fork2, readFileSync(parent));
  appendSteps(fork2, 2, 20_000);
  writeFileSync(fork3, readFileSync(fork2));
  appendSteps(fork3, 2, 30_000);
  // Standalone ACP: parent (2) -> fork (+1) = 3 real steps.
  const acpParent = join(acpDir, 'parent.db');
  const acpFork = join(acpDir, 'fork.db');
  appendSteps(acpParent, 2, 40_000);
  writeFileSync(acpFork, readFileSync(acpParent));
  appendSteps(acpFork, 1, 50_000);

  const roots = [
    { source: 't3code', rootId: 'userdata/' + slot, dir: t3Dir },
    { source: 'acp', rootId: 'default', dir: acpDir },
  ];
  const count = (res, source) => res.entries.filter((e) => e.source === source).length;

  const cold = await scanLocalUsage({ home, roots });
  assert.equal(count(cold, 't3code'), 8);
  assert.equal(count(cold, 'acp'), 3);
  assert.equal(cold.odometer.allTimeSteps, 11);
  for (const fp of [parent, fork1, fork2, fork3, acpParent, acpFork]) {
    assert.equal(cold.nextCache[fp].v, SCAN_CACHE_VERSION);
    assert.equal(cold.nextCache[fp].fingerprints.length, cold.nextCache[fp].entries.length);
  }
  const visited = [];
  cold.visitCountedSteps((_e, _s, _f, digest) => visited.push(digest));
  assert.equal(visited.length, 11);

  // From the cache, and from a version-6 cache (no t3code/acp fingerprints): the same.
  const cached = await scanLocalUsage({ home, roots, fileCache: cold.nextCache });
  assert.equal(cached.cachedDbs, 6);
  assert.deepEqual([count(cached, 't3code'), count(cached, 'acp')], [8, 3]);
  const v6 = JSON.parse(JSON.stringify(cold.nextCache));
  for (const item of Object.values(v6)) {
    item.v = 6;
    delete item.fingerprints;
  }
  const upgraded = await scanLocalUsage({ home, roots, fileCache: v6 });
  assert.equal(upgraded.scannedDbs, 6);
  assert.deepEqual([count(upgraded, 't3code'), count(upgraded, 'acp')], [8, 3]);

  // The parent deleted: its forks still hold every step once.
  rmSync(parent);
  const orphaned = await scanLocalUsage({ home, roots, fileCache: upgraded.nextCache });
  assert.equal(count(orphaned, 't3code'), 8);

  const built = await buildSyncPayload({ home, roots, now: now + 60_000, fileCache: orphaned.nextCache, refreshPersonalQuota: false, activeEmailHash: 'c'.repeat(64) });
  assert.deepEqual(built.payload.buckets.map((b) => [b.source, b.steps]), [['acp', 3], ['t3code', 8]]);
});

test('a device already on counting revision 1 recounts under 2 without taking the Side Question copies out of its ledger again', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agy-rev2-ledger-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  const T0 = Date.UTC(2026, 11, 18, 2, 0, 0);
  const db = new DatabaseSync(join(dir, 'parent.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  for (let i = 0; i < 3; i++) db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: T0 + i * 60_000, input: 30_000 + i }));
  db.close();
  writeFileSync(join(dir, 'side.db'), readFileSync(join(dir, 'parent.db')));

  const scan = await scanLocalUsage({ home });
  const family = 'f'.repeat(64);
  const sample = scan.entries[0];
  const key = `${Math.floor(sample.ts / 3_600_000) * 3_600_000}|${sample.source}|${sample.model}`;
  // Two real non-family steps in the ledger, nothing from copies (revision 1 never counted them).
  const ledger = { expectedEmailHash: family, initialized: true, updatedAt: T0, dupCorrectedRev: 1,
    lastRaw: {}, excluded: { [key]: { in: 0, out: 0, cache: 0, think: 0, steps: 2 } } };
  writeCountingRev(home, 1, T0);
  const built = await buildSyncPayload({ home, deviceId: 'dev_rev2_01', refreshPersonalQuota: false,
    syncedHashes: { [key]: 'old' }, expectedEmailHash: family, activeEmailHash: family, accountLedger: ledger, now: T0 + 4 * 3_600_000 });
  assert.equal(built.payload.recount, true, 'revision 1 -> 2 recounts once');
  assert.equal(built.nextAccountLedger.excluded[key].steps, 2, 'nothing subtracted a second time');
  assert.equal(built.nextAccountLedger.dupCorrectedRev, 1);
});

test('the board lets a device that recounted under revision 1 recount once more under revision 2', async () => {
  assert.equal(SERVER_COUNTING_REV, 2);
  const db = createSqliteAdapter(':memory:');
  await ensureSchema(db);
  const member = { id: 'mem_a', name: 'Ann' };
  await db.run('INSERT INTO device_counting (member_id, device_id, rev, reduced_usd, reduced_steps, started_at, applied_at) VALUES (?, ?, 1, 0, 0, 1, 1)', [member.id, 'dev_a']);
  const ask = (rev) => decideRecount(db, { body: { recount: true, countingRev: rev }, member, deviceId: 'dev_a',
    deviceDiag: { build: '1.0.16', codeOk: true }, accountStatus: 'verified', clientVersion: '1.0.16' });
  assert.equal((await ask(1)).recount, false, 'an old client cannot recount again');
  assert.equal((await ask(2)).recount, true);
  await db.run('UPDATE device_counting SET rev = 2');
  const done = await ask(2);
  assert.deepEqual([done.recount, done.settle], [false, true], 'once per revision');
});
