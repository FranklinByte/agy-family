// Start-up cost, a worker that ends, and the new name of the sign-in file (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSyncPayload, detectLocalActiveAccountHash, hashEmailSha256, inspectHostedRootAuth, scanLocalUsage } from '../packages/core/src/index.mjs';
import { runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { drainPendingSync, wakePendingSync } from '../packages/cli/src/pending-sync.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

test('a hook does not load the board server: nothing the client imports at start reaches it', () => {
  const entry = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+'(\.[^']+)'|^\s*import\s+'(\.[^']+)'/gm)) visit(join(dirname(file), m[1] || m[2]));
  };
  visit(entry);
  const rel = [...seen].map((f) => f.replace(/\\/g, '/').split('/packages/')[1]);
  assert.ok(rel.includes('cli/src/hook.mjs') && rel.includes('core/src/quota.mjs'), 'the walk works');
  assert.deepEqual(rel.filter((f) => f.startsWith('server-')), []);
  assert.match(readFileSync(entry, 'utf8'), /await import\('\.\.\/\.\.\/server-node\/src\/server\.mjs'\)/, '"serve" still has it');
});

function deviceWithUsage(t, name) {
  const home = mkdtempSync(join(tmpdir(), `agf-${name}-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const chats = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(chats, { recursive: true });
  const db = new DatabaseSync(join(chats, 'a.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now() - 60_000 }));
  db.close();
  return home;
}

test('the background worker ends when the account cannot be recognised, instead of repeating for good', async (t) => {
  const home = deviceWithUsage(t, 'unknown');
  const cfg = { url: 'https://unknown.example.com', token: 'agf_t', memberId: 'm1', expectedEmailHash: hashEmailSha256('fam@example.com'), joinedAt: 1 };
  mkdirSync(join(home, '.config', 'agy-family'), { recursive: true });
  writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify(cfg));
  const run = async (answer) => {
    let worker;
    wakePendingSync({ home, cfg, cliPath: 'x', enqueue: true, spawnFn: (_e, a) => { worker = a[2]; return { pid: process.pid, unref() {} }; } });
    let clock = Date.now();
    let syncs = 0;
    let stop = false;
    const bodies = [];
    await drainPendingSync({
      home, worker, getConfig: () => cfg, now: () => clock, wait: async (ms) => { clock += ms; },
      sync: async () => {
        syncs++;
        if (syncs > 5) { stop = true; throw new Error('stop'); }
        return runHeadlessSync({ cfg, home, fetchFn: async (_u, init) => {
          if (!init.body) return Response.json({ authenticated: true, memberId: 'm1', memberName: 'Bob', expectedEmailHash: cfg.expectedEmailHash });
          const b = JSON.parse(init.body); bodies.push(b); return Response.json(answer(b));
        } });
      },
      shouldExit: () => stop,
    });
    return { syncs, bodies };
  };
  const ok = (b) => ({ ok: true, acceptedBuckets: b.buckets.length, syncedAt: Date.now(), member: { id: 'm1' } });
  const done = await run(ok);
  assert.equal(done.bodies[0].account.status, 'unknown');
  assert.equal(done.bodies[0].buckets.length, 1, 'the usage is reported');
  assert.equal('usageThroughAt' in done.bodies[0], false, 'and no coverage is claimed');
  assert.equal(done.syncs, 1);
  // Not everything taken: that is worth another try.
  rmSync(join(home, '.config', 'agy-family', 'synced-hashes.json'));
  assert.ok((await run((b) => ({ ...ok(b), acceptedBuckets: 0 }))).syncs > 5);
});

test('a sign-in stored under the newer "-unified" name is read, the last written one wins', async (t) => {
  const home = deviceWithUsage(t, 'unified');
  const family = hashEmailSha256('fam@example.com');
  const cli = join(home, '.gemini', 'antigravity-cli');
  const detect = async () => (await detectLocalActiveAccountHash({ home, platform: 'linux', env: {}, expectedEmailHash: family, desktopHub: false })).strictBySource.cli;
  assert.equal(await detect(), null);
  writeFileSync(join(cli, 'antigravity-oauth-token-unified'), JSON.stringify({ token: { id_token_email: 'fam@example.com' } }));
  assert.equal(await detect(), family);
  // The old file is still lying there, written earlier, with another account.
  writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email: 'old@example.com' }));
  utimesSync(join(cli, 'antigravity-oauth-token'), new Date(Date.now() - 86_400_000), new Date(Date.now() - 86_400_000));
  assert.equal(await detect(), family);
  rmSync(join(cli, 'antigravity-oauth-token'));
  rmSync(join(cli, 'antigravity-oauth-token-unified'));
  writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token-unified'), JSON.stringify({ email: 'fam@example.com' }));
  assert.equal(await detect(), family);

  // T3 Code: without this its usage was skipped and its guard could not tell the account.
  const t3 = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'd'.repeat(64), 'antigravity-acp');
  mkdirSync(join(t3, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(t3, 'conversations', 'b.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now() - 50_000, input: 7 }));
  db.close();
  writeFileSync(join(t3, 'antigravity-oauth-token-unified'), JSON.stringify({ email: 'fam@example.com' }));
  assert.equal(inspectHostedRootAuth(join(t3, 'conversations')).emailHash, family);
  const scan = await scanLocalUsage({ home, expectedEmailHash: family });
  assert.deepEqual(scan.entries.map((e) => e.source).sort(), ['cli', 't3code']);
  assert.equal(scan.skippedHostedDbs, 0);
  const { payload } = await buildSyncPayload({ home, deviceId: 'dev12345678', expectedEmailHash: family });
  assert.equal(payload.account.status, 'verified');
});
