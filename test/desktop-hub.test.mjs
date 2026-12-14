import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  defaultDesktopAppStoragePaths,
  desktopHubDir,
  detectLocalActiveAccountHash,
  hashEmailSha256,
  readEmailFromDesktopHub,
} from '../packages/core/src/account.mjs';

// The Desktop App's stored record keeps the first sign-in; its running language server knows the account in use.
test('the desktop surface follows the running app\'s signed-in account, not the stale stored record', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-hub-'));
  try {
    const family = 'family.owner@gmail.com';
    const appStorage = defaultDesktopAppStoragePaths({ home })[0];
    mkdirSync(join(appStorage, '..'), { recursive: true });
    writeFileSync(appStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': family }), 'utf8');
    const expectedEmailHash = hashEmailSha256(family);

    // App closed: only the stored record is there.
    const closed = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, desktopHub: async () => ({ email: '' }), readSystemCredential: false });
    assert.equal(closed.emailHash, expectedEmailHash);
    assert.equal(closed.source, 'desktop-app-storage');

    // App open and switched to the member's own account in its settings.
    const switched = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, desktopHub: async () => ({ email: 'Member.Own@gmail.com' }), readSystemCredential: false });
    assert.equal(switched.emailHash, hashEmailSha256('member.own@gmail.com'));
    assert.equal(switched.source, 'desktop-hub');
    assert.equal(switched.desktopHub, 'ok');
    assert.equal(closed.desktopHub, 'none');
    assert.deepEqual(switched.surfaces.map((x) => [x.source, x.matches]), [['desktop-hub', false]]);

    // The live answer also wins over an IDE record on the family account.
    const both = await detectLocalActiveAccountHash({ home, clientKind: 'cli', expectedEmailHash, desktopHub: async () => ({ email: 'member.own@gmail.com' }), readSystemCredential: false });
    assert.equal(both.bySource.desktop, hashEmailSha256('member.own@gmail.com'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('readEmailFromDesktopHub asks only live hubs on 127.0.0.1, newest first, with their CSRF token', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-hub2-'));
  try {
    const dir = desktopHubDir(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'hub_1111.json'), JSON.stringify({ pid: 101, httpPort: 1111, csrfToken: 'tok-dead' }));
    writeFileSync(join(dir, 'hub_2222.json'), JSON.stringify({ pid: 202, httpPort: 2222, csrfToken: 'tok-live' }));
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push([url, init.headers['x-codeium-csrf-token']]);
      return new Response(JSON.stringify({ userStatus: { email: 'Someone@Gmail.com', name: 'x' } }), { status: 200 });
    };
    const res = await readEmailFromDesktopHub({ home, fetchFn, isAlive: (pid) => pid === 202 });
    assert.equal(res.email, 'someone@gmail.com');
    assert.deepEqual(calls, [['http://127.0.0.1:2222/exa.language_server_pb.LanguageServerService/GetUserStatus', 'tok-live']]);

    // Nothing answering: no email, no throw.
    const none = await readEmailFromDesktopHub({ home, fetchFn: async () => { throw new Error('refused'); }, isAlive: () => true });
    assert.equal(none.email, '');
    // No hub directory at all.
    assert.equal((await readEmailFromDesktopHub({ home: join(home, 'nowhere'), fetchFn })).email, '');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a device on another account does not send the family quota slot it read before switching', async () => {
  const { buildSyncPayload } = await import('../packages/core/src/sync.mjs');
  const { writeLocalQuotaCache } = await import('../packages/core/src/quota.mjs');
  const home = mkdtempSync(join(tmpdir(), 'agf-hubq-'));
  try {
    const family = 'family.owner@gmail.com';
    const familyHash = hashEmailSha256(family);
    const now = Date.UTC(2026, 11, 14, 14, 0, 0);
    writeLocalQuotaCache({ accounts: { [familyHash]: { emailHash: familyHash, observedAt: now - 20 * 60_000, planTier: 'Google AI Ultra',
      buckets: { 'gemini-weekly': { remainingFraction: 0.576, resetTime: new Date(now + 4 * 86_400_000).toISOString() } } } } }, { home });
    const appStorage = defaultDesktopAppStoragePaths({ home })[0];
    mkdirSync(join(appStorage, '..'), { recursive: true });
    const build = async (email) => {
      writeFileSync(appStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': email }), 'utf8');
      return (await buildSyncPayload({ deviceId: 'hub_quota_dev', clientKind: 'extension', home, expectedEmailHash: familyHash, now, refreshPersonalQuota: false, buildClientDiag: (acct) => ({ v: 1, seen: acct }) })).payload;
    };
    const onFamily = await build(family);
    assert.equal(onFamily.account.status, 'verified');
    assert.equal(onFamily.subscriptionQuota.buckets['gemini-weekly'].remainingFraction, 0.576);
    const switched = await build('member.own@gmail.com');
    assert.equal(switched.account.status, 'mismatch');
    assert.equal(switched.subscriptionQuota, undefined, 'the old family figure is not passed off as current');
    // The self-check says why, so the owner can see it on the board.
    assert.equal(switched.client.diag.seen.quotaWithheld, true);
    assert.equal(onFamily.client.diag.seen.quotaWithheld, false);
    assert.equal(switched.client.diag.seen.desktopHub, 'none');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a slow answer from the running app keeps its last reported account instead of the stale record', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-hubc-'));
  try {
    const family = 'family.owner@gmail.com';
    const appStorage = defaultDesktopAppStoragePaths({ home })[0];
    mkdirSync(join(appStorage, '..'), { recursive: true });
    writeFileSync(appStorage, JSON.stringify({ 'agy.onboarding.lastLoginUsername': family }), 'utf8');
    const expectedEmailHash = hashEmailSha256(family);
    const now = Date.UTC(2026, 11, 14, 14, 0, 0);
    const own = hashEmailSha256('member.own@gmail.com');
    const first = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, now, readSystemCredential: false, desktopHub: async () => ({ email: 'member.own@gmail.com', running: true }) });
    assert.equal(first.emailHash, own);
    // App still open but busy: the remembered answer stands.
    const busy = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, now: now + 60_000, readSystemCredential: false, desktopHub: async () => ({ email: '', running: true }) });
    assert.equal(busy.emailHash, own);
    assert.equal(busy.source, 'desktop-hub-cache');
    assert.equal(busy.desktopHub, 'busy');
    // App closed: back to the stored record.
    const closed = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, now: now + 120_000, readSystemCredential: false, desktopHub: async () => ({ email: '', running: false }) });
    assert.equal(closed.source, 'desktop-app-storage');
    // Remembered answers expire.
    const later = await detectLocalActiveAccountHash({ home, clientKind: 'extension', expectedEmailHash, now: now + 30 * 60_000, readSystemCredential: false, desktopHub: async () => ({ email: '', running: true }) });
    assert.equal(later.source, 'desktop-app-storage');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
