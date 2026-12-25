import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { clientConfigDir, joinFamilyBoard } from '../packages/cli/src/client-state.mjs';
import { adminApiRequest } from '../packages/cli/src/host.mjs';
import { evaluateSessionWatermarks } from '../packages/server-core/src/quota-alerts.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const now = Date.UTC(2026, 11, 22, 17, 38, 0);
const mark = (id, steps, tokens, minAgo = 10) => ({ id: id.repeat(12), steps, tokens, lastTsMs: now - minAgo * 60_000 });
const first = (...marks) => evaluateSessionWatermarks({ prevJson: null, incomingSessions: marks, now }).nextJson;
const next = (prevJson, ...marks) => evaluateSessionWatermarks({ prevJson, incomingSessions: marks, now });
const seen = (r) => [r.vanishedCount, r.vanishedSteps, r.shrunkenCount, r.shrunkenSteps];

test('a conversation that goes on in another file is not a deleted one', () => {
  // The case of 12-23 01:38: 130 steps gone, a new conversation with those steps and a few more.
  const r = next(first(mark('a', 130, 39_508_754), mark('b', 200, 50_000_000)), mark('b', 200, 50_000_000), mark('c', 134, 41_000_000));
  assert.deepEqual(seen(r), [0, 0, 0, 0]);
  assert.deepEqual(Object.keys(JSON.parse(r.nextJson)).sort(), ['b'.repeat(12), 'c'.repeat(12)], 'the old mark is dropped');

  // A Side Question copy that was there before takes over the original's steps.
  const side = next(first(mark('a', 130, 39_000_000), mark('c', 3, 900_000)), mark('c', 133, 39_900_000));
  assert.deepEqual(seen(side), [0, 0, 0, 0]);

  // Most of the steps move, a few stay; then they all come back. Neither is a loss.
  const part = next(first(mark('a', 130, 39_000_000)), mark('a', 5, 1_000_000), mark('c', 125, 38_000_000));
  assert.deepEqual(seen(part), [0, 0, 0, 0]);
  assert.deepEqual(seen(next(part.nextJson, mark('a', 130, 39_000_000))), [0, 0, 0, 0]);
});

test('a deleted conversation is still found', () => {
  const before = first(mark('a', 130, 39_000_000), mark('b', 200, 50_000_000), mark('d', 60, 9_000_000));
  // Plainly gone; the others only grew by normal use.
  assert.deepEqual(seen(next(before, mark('b', 210, 53_000_000), mark('d', 60, 9_000_000))), [1, 130, 0, 0]);
  // New conversations that are too small, also when they add up to enough.
  assert.deepEqual(seen(next(before, mark('b', 200, 50_000_000), mark('d', 60, 9_000_000), mark('e', 70, 20_000_000), mark('f', 70, 20_000_000))), [1, 130, 0, 0]);
  // Enough steps but not the tokens: filler turns.
  assert.deepEqual(seen(next(before, mark('b', 200, 50_000_000), mark('d', 60, 9_000_000), mark('e', 140, 300_000))), [1, 130, 0, 0]);
  // One new conversation explains one lost one, not two.
  assert.deepEqual(seen(next(before, mark('b', 200, 50_000_000), mark('e', 135, 40_000_000))), [1, 60, 0, 0]);
  // A conversation cut down with nothing gained elsewhere.
  assert.deepEqual(seen(next(before, mark('a', 20, 5_000_000), mark('b', 200, 50_000_000), mark('d', 60, 9_000_000))), [0, 0, 1, 110]);
  // Reported once.
  const gone = next(before, mark('b', 200, 50_000_000), mark('d', 60, 9_000_000));
  assert.deepEqual(seen(next(gone.nextJson, mark('b', 200, 50_000_000), mark('d', 60, 9_000_000))), [0, 0, 0, 0]);
});

const runNode = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;

test('with the real client: the copy goes on after its original is deleted (no event), then the copy goes too (event)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-moved-'));
  t.after(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} });
  mkdirSync(clientConfigDir(home), { recursive: true });
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.port;
  const ann = await adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Ann' } });
  await joinFamilyBoard(ann.inviteUri, { home });
  const sync = () => runNode(process.execPath, ['--import', preload, cli, 'sync', '--no-probe'], {
    env: { ...process.env, ORCA_USER_DATA_PATH: join(home, 'orca'), T3CODE_HOME: join(home, '.t3'), GEMINI_HOME: join(home, '.gemini'),
      USERPROFILE: home, HOME: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: url },
  });
  const dir = join(home, '.gemini', 'antigravity', 'conversations');
  mkdirSync(dir, { recursive: true });
  const start = Date.now() - 40 * 60_000;
  const append = (file, from, count) => {
    const db = new DatabaseSync(join(dir, file));
    db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
    const ins = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
    for (let i = from; i < from + count; i++) ins.run(makeStepMetadata({ tsMs: start + i * 1000, input: 1000 + i }));
    db.close();
  };
  const state = async () => ({
    steps: (await server.db.get('SELECT SUM(steps) AS n FROM usage_buckets')).n,
    wipes: (await server.db.all("SELECT severity FROM integrity_events WHERE kind IN ('session.wipe', 'odometer.shrink', 'bucket.rollback')")).length,
  });

  append('original.db', 0, 130);
  append('other.db', 500, 20);
  await sync();
  assert.deepEqual(await state(), { steps: 150, wipes: 0 });
  await new Promise((r) => setTimeout(r, 30));
  copyFileSync(join(dir, 'original.db'), join(dir, 'branch.db'));
  append('branch.db', 200, 7);
  await sync();
  assert.deepEqual(await state(), { steps: 157, wipes: 0 });
  rmSync(join(dir, 'original.db'));
  append('branch.db', 300, 2);
  await sync();
  assert.deepEqual(await state(), { steps: 159, wipes: 0 }, 'every step is still on disk');
  rmSync(join(dir, 'branch.db'));
  await sync();
  assert.equal((await state()).wipes >= 1, true, 'now the history is really gone');
});
