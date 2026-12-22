// Small state files are replaced by renaming; on Windows that fails while another hook process reads them (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { renameFileAtomic, writeTextAtomic } from '../packages/core/src/atomic-file.mjs';
import { hashEmailSha256 } from '../packages/core/src/index.mjs';
import { handlePreInvocation, runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const denied = (code = 'EPERM') => Object.assign(new Error(code), { code });

test('a rename refused because the file is in use is tried again on Windows, and only there', () => {
  const run = (failures, { platform = 'win32', code = 'EPERM' } = {}) => {
    let calls = 0;
    const waits = [];
    let error = null;
    try {
      renameFileAtomic('a', 'b', { platform, renameFn: () => { calls++; if (calls <= failures) throw denied(code); }, sleepFn: (ms) => waits.push(ms) });
    } catch (err) {
      error = err.code;
    }
    return { calls, waits, error };
  };
  assert.deepEqual(run(0), { calls: 1, waits: [], error: null });
  assert.deepEqual(run(3), { calls: 4, waits: [20, 40, 80], error: null });
  assert.deepEqual(run(99), { calls: 6, waits: [20, 40, 80, 160, 320], error: 'EPERM' }, 'gives up after about 0.6 s');
  assert.deepEqual(run(1, { code: 'ENOENT' }), { calls: 1, waits: [], error: 'ENOENT' });
  assert.deepEqual(run(1, { platform: 'linux' }), { calls: 1, waits: [], error: 'EPERM' });
});

test('a failed replacement leaves the old file and no temp file behind', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agf-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'taken.json')); // a folder cannot be replaced by a file on any system
  assert.throws(() => writeTextAtomic(join(dir, 'taken.json'), '{}'));
  writeTextAtomic(join(dir, 'ok.json'), '1');
  writeTextAtomic(join(dir, 'ok.json'), '2');
  assert.equal(readFileSync(join(dir, 'ok.json'), 'utf8'), '2');
  assert.deepEqual(readdirSync(dir).sort(), ['ok.json', 'taken.json']);
});

function member(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-saves-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://saves.example.com', token: 'agf_t', memberId: 'mem_bob', expectedEmailHash: hashEmailSha256('bob@gmail.com'), joinedAt: 1 };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  return { home, dir, cfg };
}

test('the board says locked but the answer cannot be saved: the prompt is stopped all the same', async (t) => {
  const { home, dir } = member(t);
  mkdirSync(join(dir, 'lock-state.json')); // every save of the lock state fails
  const lock = { locked: true, source: 'auto-quota', mode: 'auto', lockedPools: ['thirdParty'] };
  const ask = (response) => handlePreInvocation(
    { invocationNum: 0, lastUserInput: 'Refactor', modelName: 'Claude Opus 5.5', userEmail: 'bob@gmail.com' },
    { home, fetchFn: async () => response(), now: Date.now() },
  );
  const stopped = await ask(() => Response.json({ ok: true, checkedAt: Date.now(), memberId: 'mem_bob', lock }));
  assert.equal(stopped.terminationBehavior, 'terminate');

  // Known from the last sync, and the board does not answer now (or is an old one): still stopped.
  writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ syncedAt: 1, localSavedAt: 1, member: { id: 'mem_bob', lock } }));
  assert.equal((await ask(() => { throw new Error('offline'); })).terminationBehavior, 'terminate');
  assert.equal((await ask(() => new Response('', { status: 404 }))).terminationBehavior, 'terminate');
});

test('an accepted upload stays a finished sync when last-result.json cannot be saved, and the lock state is updated', async (t) => {
  const { home, dir, cfg } = member(t);
  mkdirSync(join(home, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ email: 'bob@gmail.com' }));
  const db = new DatabaseSync(join(home, '.gemini', 'antigravity-cli', 'conversations', 'a.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now() - 60_000 }));
  db.close();
  mkdirSync(join(dir, 'last-result.json'));
  const lock = { locked: true, source: 'manual', mode: 'locked' };
  const res = await runHeadlessSync({
    cfg,
    home,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(init.body);
      return Response.json({ ok: true, acceptedBuckets: body.buckets.length, syncedAt: Date.now(), usageThroughAt: body.usageThroughAt, member: { id: 'mem_bob', lock } });
    },
  });
  assert.equal(res.usageSyncComplete, true);
  assert.equal(JSON.parse(readFileSync(join(dir, 'lock-state.json'), 'utf8')).lock.locked, true);
});
