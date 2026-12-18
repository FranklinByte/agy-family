// T3 Code runs Antigravity with a config folder of its own per sign-in and reads hooks.json from there, so the guard
// hook is copied into each (1.0.16); inside T3 the guard goes by the account that T3 sign-in uses.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  handlePreInvocation,
  hostedAppDataDirFromPayload,
  installAntigravityIntegration,
  syncHostedHookConfigs,
  t3AgentConfigDirs,
  uninstallAntigravityIntegration,
} from '../packages/cli/src/hook.mjs';

const hex = (c) => c.repeat(64);
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const makeJwt = (email) => ['e30', Buffer.from(JSON.stringify({ email })).toString('base64url'), 'sig'].join('.');

function t3Profile(home, slot, { state = 'userdata', withConfig = true } = {}) {
  const base = join(home, '.t3', state, 'providers', 'antigravity', slot);
  mkdirSync(join(base, 'antigravity-acp', 'conversations'), { recursive: true });
  if (withConfig) mkdirSync(join(base, 'config'), { recursive: true });
  return base;
}

test('the guard hook is mirrored into every T3 Code agent folder, others\' hooks kept, and leaves with ours', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-t3-hooks-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = t3Profile(home, hex('a'));
  const b = t3Profile(home, hex('b'), { state: 'dev' });
  const c = t3Profile(home, hex('c'));
  t3Profile(home, hex('d'), { withConfig: false }); // not started yet: left alone
  mkdirSync(join(home, '.t3', 'userdata', 'providers', 'antigravity', 'not-a-slot', 'config'), { recursive: true });
  writeFileSync(join(a, 'config', 'hooks.json'), JSON.stringify({ theirs: { Stop: [{ type: 'command', command: 'x' }] } }));
  writeFileSync(join(c, 'config', 'hooks.json'), '{ not json');

  assert.deepEqual(t3AgentConfigDirs({ home, env: {} }), [join(a, 'config'), join(c, 'config'), join(b, 'config')]);

  const info = installAntigravityIntegration({ home, executable: '/usr/bin/node', cliPath: '/opt/agf/launcher.mjs', platform: 'linux' });
  assert.equal(info.hostedHookFiles, 3);
  const ours = readJson(join(home, '.gemini', 'config', 'hooks.json'))['agy-family'];
  assert.ok(ours.PreInvocation[0].command.includes('pre-invocation'));
  assert.deepEqual(readJson(join(a, 'config', 'hooks.json')), { theirs: { Stop: [{ type: 'command', command: 'x' }] }, 'agy-family': ours });
  assert.deepEqual(readJson(join(b, 'config', 'hooks.json')), { 'agy-family': ours });
  assert.equal(readFileSync(join(c, 'config', 'hooks.json'), 'utf8'), '{ not json', 'a file we cannot read is left as it is');

  // Nothing to do the second time; a sign-in T3 adds later gets it at the next sync.
  assert.equal(syncHostedHookConfigs({ home, env: {} }).changed, 0);
  const e = t3Profile(home, hex('e'));
  assert.deepEqual(syncHostedHookConfigs({ home, env: {} }), { dirs: 4, changed: 1 });
  assert.deepEqual(readJson(join(e, 'config', 'hooks.json')), { 'agy-family': ours });

  uninstallAntigravityIntegration({ home });
  assert.deepEqual(readJson(join(a, 'config', 'hooks.json')), { theirs: { Stop: [{ type: 'command', command: 'x' }] } });
  assert.deepEqual(readJson(join(b, 'config', 'hooks.json')), {});
});

test('T3CODE_HOME moves the folders (userdata only)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agf-t3-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const custom = join(home, 'elsewhere');
  const dir = join(custom, 'userdata', 'providers', 'antigravity', hex('f'), 'config');
  mkdirSync(dir, { recursive: true });
  t3Profile(home, hex('a'));
  assert.deepEqual(t3AgentConfigDirs({ home, env: { T3CODE_HOME: custom } }), [dir]);
});

test('inside T3 Code the guard goes by the T3 sign-in, not by the machine\'s other Antigravity sign-ins', async (t) => {
  const { createApp } = await import('../packages/server-core/src/index.mjs');
  const { createSqliteAdapter } = await import('../packages/server-node/src/db-sqlite.mjs');
  const { hashEmailSha256 } = await import('../packages/core/src/index.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-t3-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let clock = Date.UTC(2026, 11, 18, 12, 0, 0);
  const app = createApp({ db: createSqliteAdapter(':memory:'), adminKey: 'k', publicBaseUrl: 'https://t3.example.com', nowFn: () => clock });
  const appFetch = (url, init) => app(new Request(url, init));
  const admin = (path, method, body) => app(new Request('https://t3.example.com' + path, { method, headers: { 'X-Admin-Key': 'k', 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  const bob = await (await admin('/api/admin/members', 'POST', { name: 'Bob', role: 'member', email: 'bob@gmail.com' })).json();
  mkdirSync(join(home, '.config', 'agy-family'), { recursive: true });
  writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify({
    url: 'https://t3.example.com', token: bob.token, memberId: bob.member.id, expectedEmailHash: hashEmailSha256('bob@gmail.com'),
  }));
  // The machine's own CLI is signed in to another account (as on the member's Linux box).
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt('bob.personal@gmail.com') }));
  await admin(`/api/admin/members/${bob.member.id}`, 'PATCH', { lockMode: 'locked', lockReason: '本周额度用完', lockDurationHours: 4 });
  clock += 65_000;

  const family = t3Profile(home, hex('a'));
  writeFileSync(join(family, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt('bob@gmail.com') }));
  const other = t3Profile(home, hex('b'));
  writeFileSync(join(other, 'antigravity-acp', 'antigravity-oauth-token'), JSON.stringify({ id_token: makeJwt('someone.else@gmail.com') }));
  // What T3 Code's agent sends (no e-mail in it): the transcript lives in that sign-in's app-data folder.
  const payload = (base) => ({
    hookEventName: 'PreInvocation', invocationNum: 0, lastUserInput: 'Refactor module', modelName: 'gemini-4-hydrogen-low',
    transcriptPath: join(base, 'antigravity-acp', 'brain', 'c1', 'transcript.jsonl'),
    artifactDirectoryPath: join(base, 'antigravity-acp', 'brain', 'c1'),
  });
  assert.equal(hostedAppDataDirFromPayload(payload(family)), join(family, 'antigravity-acp'));

  const blocked = await handlePreInvocation(payload(family), { home, fetchFn: appFetch, now: clock });
  assert.equal(blocked.terminationBehavior, 'terminate', 'T3 on the family account is stopped while locked');
  const passed = await handlePreInvocation(payload(other), { home, fetchFn: appFetch, now: clock + 1000 });
  assert.equal(passed.terminationBehavior, undefined, 'T3 on another account is not the family pool');
});
