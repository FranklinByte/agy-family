// Members' devices no longer read the quota (the family's server does), and what they send names nobody (1.0.17).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { buildSyncPayload, hashEmailSha256, ingestStatusLineQuotaPayload, shouldAutoProbeQuota, writeActiveAccountCache } from '../packages/core/src/index.mjs';
import { runHeadlessSync } from '../packages/cli/src/hook.mjs';

const EMAIL = 'family.member@gmail.com';
const HASH = hashEmailSha256(EMAIL);
const figures = (left) => ({ email: EMAIL, plan_tier: 'ULTRA', quota: { 'gemini-weekly': { remaining_fraction: left, reset_time: new Date(Date.now() + 86_400_000).toISOString() } } });

function device(t, { joined = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agf-memberquota-'));
  t.after(() => { try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {} });
  const cli = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(join(cli, 'conversations'), { recursive: true });
  mkdirSync(join(home, '.config', 'agy-family'), { recursive: true });
  // Everything the old client needed to start agy for a reading: a sign-in, a CLI that has run before, a binary.
  writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email: EMAIL }));
  writeFileSync(join(cli, 'installation_id'), 'x');
  const cfg = { url: 'https://quota.example.com', token: 'agf_t', memberId: 'm1', expectedEmailHash: HASH, joinedAt: 1 };
  if (joined) writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify(cfg));
  return { home, cfg, probeState: join(home, '.config', 'agy-family', 'last-quota-probe.json') };
}

test('a bound member sends the figures the status line had anyway, without address, plan or name', async (t) => {
  const { home } = device(t);
  ingestStatusLineQuotaPayload(figures(0.5), { home });
  const { payload } = await buildSyncPayload({ home, deviceId: 'dev12345678', expectedEmailHash: HASH });
  assert.deepEqual(Object.keys(payload.subscriptionQuota).sort(), ['buckets', 'emailHash', 'isMasterExplicit', 'observedAt', 'source']);
  assert.equal(payload.subscriptionQuota.emailHash, HASH, 'the bound account, which the board gave us');
  assert.equal(payload.subscriptionQuota.buckets['gemini-weekly'].remainingFraction, 0.5);
  const text = JSON.stringify(payload);
  for (const word of ['***', 'gmail', 'Ultra', 'ULTRA']) assert.equal(text.includes(word), false, word);
});

test('a device that is not bound to an account sends no hash and no figures', async (t) => {
  const { home } = device(t);
  ingestStatusLineQuotaPayload(figures(0.5), { home });
  writeActiveAccountCache(HASH, { home, slot: 'cli', source: 'statusline' });
  let diag = null;
  const { payload } = await buildSyncPayload({ home, deviceId: 'dev12345678', expectedEmailHash: '', buildClientDiag: (a) => { diag = a; return null; } });
  assert.equal(payload.account.status, 'unbound');
  assert.equal(payload.account.emailHash, null);
  assert.equal('subscriptionQuota' in payload, false);
  assert.equal(/[a-f0-9]{64}/.test(JSON.stringify(payload)), false);
  assert.equal(diag.quotaWithheld, false, 'not the "kept home after a switch" case');
});

test('/family sync and the background sync do not start agy, however old the last reading is', async (t) => {
  const { home, cfg, probeState } = device(t);
  process.env.AGY_BIN = process.execPath;
  t.after(() => { delete process.env.AGY_BIN; });
  if (process.platform === 'win32') {
    assert.equal(shouldAutoProbeQuota({ home, expectedEmailHash: HASH }).shouldProbe, true, 'the old client would have');
  }
  await runHeadlessSync({
    cfg, home,
    fetchFn: async (_u, init) => { const b = JSON.parse(init.body); return Response.json({ ok: true, acceptedBuckets: b.buckets.length, syncedAt: Date.now(), member: { id: 'm1', lock: { locked: false } } }); },
  });
  assert.equal(existsSync(probeState), false);

  // The same through the command line, in the isolated profile the other CLI tests use.
  const bodies = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const p of req) parts.push(p);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
    if (body) bodies.push(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body
      ? { ok: true, acceptedBuckets: body.buckets.length, syncedAt: Date.now(), usageThroughAt: body.usageThroughAt, member: { id: 'm1', lock: { locked: false } } }
      : { authenticated: true, memberId: 'm1', memberName: 'Bob', expectedEmailHash: HASH }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(home, '.config', 'agy-family', 'client.json'), JSON.stringify({ ...cfg, url: origin }));
  const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
  const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', preload, cli, 'sync', '--refresh-quota'], {
    env: { ...process.env, ORCA_USER_DATA_PATH: join(home, 'orca'), T3CODE_HOME: join(home, '.t3'), GEMINI_HOME: join(home, '.gemini'), USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: origin },
  });
  assert.equal(bodies.length, 1);
  assert.equal(existsSync(probeState), false);
  assert.match(stdout, /family server reads the quota/);
  assert.equal(JSON.stringify(JSON.parse(readFileSync(join(home, '.config', 'agy-family', 'last-payload.json'), 'utf8'))).includes(EMAIL), false);
});
