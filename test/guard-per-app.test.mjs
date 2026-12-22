// The share guard judges each app by that app's own sign-in, never by another app's (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { defaultDesktopAppStoragePaths, defaultIdeStateDbPaths, desktopHubDir, hashEmailSha256, writeActiveAccountCache } from '../packages/core/src/index.mjs';
import { detectHookSurface, handlePreInvocation } from '../packages/cli/src/hook.mjs';

const FAMILY = 'fam@example.com';
const OWN = 'me@example.com';

function lockedMember(t, cfg = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agf-perapp-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(dir, 'client.json'), JSON.stringify({ url: 'https://perapp.example.com', token: 'agf_t', memberId: 'm1', expectedEmailHash: hashEmailSha256(FAMILY), ...cfg }));
  writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ syncedAt: now, localSavedAt: now, member: { id: 'm1', lock: { locked: true, source: 'auto-quota', mode: 'auto', lockedPools: ['thirdParty'] } } }));
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const record = (email) => ({ 'agy.onboarding.lastLoginUsername': email });
  const ideDb = (file, rows) => {
    mkdirSync(dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT PRIMARY KEY, value BLOB)');
    for (const [k, v] of Object.entries(rows)) db.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run(k, v);
    db.close();
  };
  return {
    home,
    now,
    desktopRecord: (email) => put(defaultDesktopAppStoragePaths({ home })[0], JSON.stringify(record(email))),
    ideRecord: (email) => ideDb(defaultIdeStateDbPaths({ home })[0], { 'google.google-antigravity': JSON.stringify({ 'antigravity-storage': record(email) }) }),
    forkRecord: (email) => ideDb(defaultIdeStateDbPaths({ home })[1], { antigravityAuthStatus: JSON.stringify({ email }) }),
    cliToken: (email, name = 'antigravity-oauth-token') => put(join(home, '.gemini', 'antigravity-cli', name), JSON.stringify({ email })),
    async live(app, email) {
      const asked = { n: 0 };
      const server = createServer((_req, res) => { asked.n++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ userStatus: { email } })); });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      t.after(() => { server.closeAllConnections?.(); server.close(); });
      put(join(desktopHubDir(home, app), `hub_${server.address().port}.json`), JSON.stringify({ httpPort: server.address().port, csrfToken: 'x', pid: process.pid }));
      return asked;
    },
    // The first call of a turn and a call inside it are both checked.
    async stopped(folder) {
      const out = [];
      for (const invocationNum of [0, 4]) {
        const r = await handlePreInvocation(
          { conversationId: 'c', rootConversationId: 'c', invocationNum, modelName: 'Claude Opus 5.5', lastUserInput: 'hi', transcriptPath: join(home, ...folder.split('/'), 'brain', 'c', 't.jsonl') },
          { home, now, fetchFn: async () => { throw new Error('offline'); } },
        );
        out.push(r.terminationBehavior === 'terminate');
      }
      assert.equal(out[0], out[1], 'turn start and mid-turn agree');
      return out[0];
    },
  };
}

test('which app a call comes from', () => {
  const at = (p) => detectHookSurface({ transcriptPath: p });
  assert.equal(at('C:\\Users\\x\\.gemini\\antigravity\\brain\\c\\t.jsonl'), 'desktop');
  assert.equal(at('/home/x/.gemini/antigravity-ide/brain/c/t.jsonl'), 'ide');
  assert.equal(at('/home/x/.gemini/antigravity-cli/brain/c/t.jsonl'), 'cli');
  assert.equal(at('/home/x/.t3/userdata/providers/antigravity/' + 'a'.repeat(64) + '/antigravity-acp/brain/c/t.jsonl'), 'cli');
  assert.equal(at(''), 'cli');
});

test('a personal account in the Desktop App does not let a locked CLI or IDE through', async (t) => {
  const cli = lockedMember(t);
  cli.desktopRecord(OWN);
  assert.equal(await cli.stopped('.gemini/antigravity-cli'), true, 'the CLI left no evidence of its own');

  const ide = lockedMember(t);
  ide.ideRecord(FAMILY);
  await ide.live('antigravity', OWN);
  assert.equal(await ide.stopped('.gemini/antigravity-ide'), true);
  assert.equal(await ide.stopped('.gemini/antigravity'), false, 'the Desktop App itself is on the personal account');
});

test('the family account in one app does not stop another app on the member\'s own account', async (t) => {
  const m = lockedMember(t);
  await m.live('antigravity', FAMILY);
  m.ideRecord(OWN);
  m.cliToken(OWN);
  assert.equal(await m.stopped('.gemini/antigravity-ide'), false);
  assert.equal(await m.stopped('.gemini/antigravity-cli'), false);
  assert.equal(await m.stopped('.gemini/antigravity'), true);
});

test('the CLI goes by what its status line last said; the Desktop App is not even asked', async (t) => {
  const m = lockedMember(t);
  const asked = await m.live('antigravity', OWN);
  writeActiveAccountCache(hashEmailSha256(FAMILY), { home: m.home, slot: 'cli', source: 'statusline', now: m.now });
  assert.equal(await m.stopped('.gemini/antigravity-cli'), true);
  writeActiveAccountCache(hashEmailSha256(OWN), { home: m.home, slot: 'cli', source: 'statusline', now: m.now });
  assert.equal(await m.stopped('.gemini/antigravity-cli'), false);
  assert.equal(asked.n, 0);
});

test('an IDE that can be asked counts more than its stored record', async (t) => {
  const m = lockedMember(t);
  m.ideRecord(FAMILY);
  await m.live('antigravity-ide', OWN);
  assert.equal(await m.stopped('.gemini/antigravity-ide'), false);
});

test('the 1.x fork shares the Desktop App\'s folder: its record speaks for it when the app has none', async (t) => {
  const own = lockedMember(t);
  own.forkRecord(OWN);
  assert.equal(await own.stopped('.gemini/antigravity'), false);
  // A standalone IDE next to it changes nothing.
  own.ideRecord(FAMILY);
  assert.equal(await own.stopped('.gemini/antigravity'), false);
  assert.equal(await own.stopped('.gemini/antigravity-ide'), true);
});

test('T3 Code with an unreadable sign-in is not judged by the CLI\'s account, unless the member chose that', async (t) => {
  const folder = '.t3/userdata/providers/antigravity/' + 'b'.repeat(64) + '/antigravity-acp';
  const m = lockedMember(t);
  m.cliToken(OWN);
  assert.equal(await m.stopped(folder), true);
  const trusting = lockedMember(t, { trustHostedSources: true });
  trusting.cliToken(OWN);
  assert.equal(await trusting.stopped(folder), false);
});
