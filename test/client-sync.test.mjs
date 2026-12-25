import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fetchBoardSummary, fetchMemberLockStatus, pushSyncPayload, requestWebLoginTicket, fetchMemberIdentity, pushMasterQuotaToServer,
  hashEmailSha256, diffSyncBuckets, encodeInviteUri, HOUR_MS } from '../packages/core/src/index.mjs';
import { adminApiRequest, savedBoardCredentials, upsertHostEntry } from '../packages/cli/src/host.mjs';
import { clientConfigDir, joinFamilyBoard, pushClientSync } from '../packages/cli/src/client-state.mjs';
import { startNodeServer } from '../packages/server-node/src/server.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const runNode = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/cli/bin/agy-family.mjs', import.meta.url));
// `--import` takes a module specifier: a bare Windows path (C:\...) is read as a URL with scheme `c:` and rejected,
// so pass the file URL, which works on every platform.
const preload = new URL('./fixtures/isolated-cli.mjs', import.meta.url).href;
function profile(t) {
  const home = mkdtempSync(join(tmpdir(), 'agf-client-'));
  // Windows keeps a just-closed SQLite file locked for a moment: retry, and never fail a test over a temp folder.
  t.after(() => {
    try { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });
  mkdirSync(clientConfigDir(home), { recursive: true });
  return home;
}
function runCli(home, origin, args, input = '') {
  const run = runNode(process.execPath, ['--import', preload, cli, ...args], {
    env: { ...process.env, ORCA_USER_DATA_PATH: join(home, 'orca'), T3CODE_HOME: join(home, '.t3'),
      GEMINI_HOME: join(home, '.gemini'), USERPROFILE: home, HOME: home,
      APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'), AGY_TEST_PROFILE: home, AGY_TEST_BOARD_ORIGIN: origin, AGY_FAMILY_ADMIN_KEY: 'ambient-test' },
  });
  run.child.stdin.end(input);
  return run;
}

// This local server records only fixture requests. All boards share an origin but
// have different base paths, including one that differs only in path case.
test('CLI credentials follow the complete selected board URL and explicit keys work', async (t) => {
  const home = profile(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        ok: true,
        summary: {},
        members: [],
        scope: 'member',
        ticket: 'agt_0123456789abcdef0123456789abcdef',
      }),
    );
  });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise((done) => server.close(done)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const a = `${origin}/team`, b = `${origin}/Team`, other = `${origin}/other`;
  const hosts = { active: 'a', hosts: [{ id: 'a', url: `${a}/`, adminKey: 'a-key' }, { id: 'b', url: b, adminKey: 'b-key' }] };
  writeFileSync(join(clientConfigDir(home), 'hosts.json'), JSON.stringify(hosts));
  writeFileSync(join(clientConfigDir(home), 'client.json'), JSON.stringify({ url: `${a}/`, token: 'member-a', viewKey: 'view-a' }));
  for (const args of [['invite', 'New'], ['open', '--link'], ['open', '--joined', '--link'], ['master', 'set'], ['status']]) {
    await assert.rejects(runCli(home, origin, [...args, '--url', other]));
  }
  assert.equal(requests.length, 0);
  await runCli(home, origin, ['status', '--group', 'b']);
  await runCli(home, origin, ['open', '--link', '--url', `${b}/`]);
  await runCli(home, origin, ['master', 'set', '--url', b, '--gemini-5h', '50']);
  for (const r of requests) {
    assert.ok(r.path.startsWith('/Team/'));
    assert.equal(r.headers['x-admin-key'], 'b-key');
    assert.equal(r.headers.authorization, undefined);
    assert.equal(r.headers['x-view-key'], undefined);
    assert.equal(r.path.includes('view-a'), false);
  }
  await runCli(home, origin, ['status', '--url', a]);
  assert.equal(requests.at(-1).headers.authorization, 'Bearer member-a');
  assert.equal(requests.at(-1).headers['x-view-key'], 'view-a');
  await runCli(home, origin, ['invite', 'New', '--url', other, '--admin-key', 'explicit', '--json']);
  assert.equal(requests.at(-1).headers['x-admin-key'], 'explicit');
  await runCli(home, origin, ['status', '--url', other, '--view-key', 'view-other']);
  assert.equal(requests.at(-1).headers['x-view-key'], 'view-other');
  assert.equal(requests.at(-1).headers.authorization, undefined);
  upsertHostEntry({ id: 'b', url: other }, { home });
  assert.equal(savedBoardCredentials(other, { home }).adminKey, '');
});

test('board API clients disallow redirects on every authenticated request', async () => {
  let calls = 0;
  const fetchFn = async (_url, options) => {
    calls++;
    assert.equal(options.redirect, 'error');
    return Response.json({
      authenticated: true,
      memberId: 'member',
      expectedEmailHash: null,
      ok: true,
      acceptedBuckets: 0,
      ticket: 'agt_0123456789abcdef0123456789abcdef',
    });
  };
  const opts = { url: 'https://board.test/group', token: 'fixture-member', adminKey: 'fixture-admin', fetchFn };
  await adminApiRequest({ ...opts, path: '/api/admin/overview' });
  await pushMasterQuotaToServer({ ...opts, quota: {} });
  await fetchBoardSummary(opts);
  await requestWebLoginTicket(opts);
  await fetchMemberIdentity(opts);
  await fetchMemberLockStatus(opts);
  await pushSyncPayload({ ...opts, payload: { buckets: [] } });
  assert.equal(calls, 7);
});

test('both join commands preserve private offsets, across token rotations and for another member on the same account', async (t) => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'test' });
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.port}`;
  const admin = (path, body) => adminApiRequest({ url: origin, adminKey: 'test', path: `/api/admin/members${path}`, method: 'POST', body });
  const email = 'family@example.test';
  const first = await admin('', { name: 'Alice', email });
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const active = (addr) => writeFileSync(join(home, '.gemini', 'jetski-standalone-oauth-token'), JSON.stringify({ id_token_email: addr }));
  const tsMs = Date.now() - 60_000;
  const db = new DatabaseSync(join(dir, 'usage.db'));
  t.after(() => db.close());
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  const add = (input) => db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs, input }));
  const total = async (id) => (await server.db.get('SELECT SUM(input_tokens) AS n FROM usage_buckets WHERE member_id = ?', [id])).n;
  const joinViaHook = async (invite) => {
    const input = '\uFEFF' + JSON.stringify({ lastUserInput: `/family join ${invite}`, invocationNum: 0 });
    const { stdout } = await runCli(home, origin, ['hook-run', 'pre-invocation'], input);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.terminationBehavior, 'terminate');
    assert.match(parsed.injectSteps[0].errorMessage.userMessage, /已加入家庭组/);
  };
  active(email);
  add(100);
  await runCli(home, origin, ['join', first.inviteUri, '--no-hook']);
  assert.equal(await total(first.member.id), 100);
  active('private@example.test');
  add(200);
  await runCli(home, origin, ['sync', '--no-probe']);
  active(email);
  const rotate = () => admin(`/${first.member.id}/rotate`);
  // Both legacy formats omit the member ID and the bound account hash. A
  // different display name must not affect the persisted attribution ledger.
  const second = await rotate();
  await runCli(home, origin, ['join', origin, second.token, '--no-hook']);
  assert.equal(await total(first.member.id), 100);
  const third = await rotate();
  await joinViaHook(encodeInviteUri({ url: origin, token: third.token, memberName: 'Old name' }));
  assert.equal(await total(first.member.id), 100);
  await assert.rejects(runCli(home, origin, ['join', first.inviteUri, '--no-hook']));
  const cfg = JSON.parse(readFileSync(join(clientConfigDir(home), 'client.json')));
  assert.equal(cfg.token, third.token);
  assert.equal(cfg.expectedEmailHash, hashEmailSha256(email));
  assert.equal(cfg.memberId, first.member.id);
  const different = await admin('', { name: 'Alice', email });
  await joinViaHook(different.inviteUri);
  assert.equal(await total(different.member.id), 100, 'the 200 were on the private account, whoever asks');
  assert.equal(await total(first.member.id), 100);
});

test('legacy board verifies binding with a metadata-only heartbeat before the join scan', async () => {
  const calls = [];
  const expectedEmailHash = hashEmailSha256('family@example.test');
  const identity = await fetchMemberIdentity({ url: 'https://board.test', token: 'fixture', deviceId: 'device', fetchFn: async (url, opts) => {
    calls.push(new URL(url).pathname);
    if (url.endsWith('/me')) return Response.json({ authenticated: true, memberId: 'm', memberName: 'M' });
    const payload = JSON.parse(opts.body);
    assert.match(payload.client.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(payload, { deviceId: 'device', client: { kind: 'cli', version: payload.client.version }, incompleteSync: true, buckets: [] });
    return Response.json({ ok: true, acceptedBuckets: 0, member: { id: 'm', expectedEmailHash } });
  } });
  assert.deepEqual(calls, ['/api/auth/me', '/api/sync']);
  assert.equal(identity.expectedEmailHash, expectedEmailHash);
});

test('batch checkpoints survive a partial sync and retry only outstanding buckets, including snapshot metadata once', async (t) => {
  const home = profile(t);
  const cfg = { url: 'https://board.test', token: 'test' };
  const buckets = Array.from({ length: 1004 }, (_, i) => ({ hourMs: i * HOUR_MS, source: 'cli', model: 'Test', inputTokens: i, steps: 1 }));
  const diff = diffSyncBuckets(buckets);
  const payload = { syncMode: 'full', buckets, client: { kind: 'cli' }, deviceId: 'device', account: { status: 'unbound' },
    odometer: { allTimeSteps: 1004 }, subscriptionQuota: { observedAt: 1 } };
  const sent = [];
  const fetchFn = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push(body);
    if (sent.length === 2) return Response.json({ error: 'untrusted command', minClientVersion: '3.0.0; bad' }, { status: 426 });
    return Response.json({ ok: true, acceptedBuckets: body.buckets.length, integrityBlocked: 1,
      member: { id: 'm', count: sent.length }, masterQuotaUpdated: Boolean(body.subscriptionQuota) });
  };
  const checkpoint = () => JSON.parse(readFileSync(join(clientConfigDir(home), 'synced-hashes.json')));
  await assert.rejects(pushClientSync({ cfg, home, payload, nextSyncedHashes: diff.nextSyncedHashes, fetchFn }), err => {
    assert.equal(err.status, 426);
    assert.match(err.message, /agy-family --version.*agy-family update.*agy-family sync/);
    assert.doesNotMatch(err.message, /bad|untrusted/);
    return true;
  });
  assert.deepEqual(sent.map((b) => b.buckets.length), [1000, 4]);
  assert.deepEqual(checkpoint(), diffSyncBuckets(buckets.slice(0, 1000)).nextSyncedHashes);
  assert.equal(sent[0].odometer, undefined);
  assert.equal(sent[0].subscriptionQuota, undefined);
  const pending = diffSyncBuckets(buckets, checkpoint());
  await pushClientSync({ cfg, home, payload: { ...payload, buckets: pending.buckets, syncMode: 'delta' }, nextSyncedHashes: pending.nextSyncedHashes, fetchFn });
  assert.equal(sent[2].buckets.length, 4);
  assert.deepEqual(sent[2].odometer, payload.odometer);
  assert.deepEqual(sent[2].subscriptionQuota, payload.subscriptionQuota);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  const result = await pushSyncPayload({ ...cfg, payload, fetchFn });
  assert.equal(result.acceptedBuckets, 1004);
  assert.equal(result.integrityBlocked, 2);
  assert.equal(result.masterQuotaUpdated, true);
  assert.equal(result.member.count, sent.length);
  assert.ok(sent.every((body) => body.deviceId === 'device' && body.client.kind === 'cli' && body.account.status === 'unbound'));
  const partial = (reply) => pushClientSync({
    cfg, home, payload: { ...payload, buckets: buckets.slice(0, 2) },
    nextSyncedHashes: diffSyncBuckets(buckets.slice(0, 2)).nextSyncedHashes,
    fetchFn: async () => Response.json({ ok: true, ...reply }),
  });
  assert.equal((await partial({ acceptedBuckets: 0, pausedByAccountMismatch: true })).pausedByAccountMismatch, true);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  await assert.rejects(partial({ acceptedBuckets: 3 }), /acknowledgement/);
  assert.deepEqual(checkpoint(), diff.nextSyncedHashes);
  await partial({ acceptedBuckets: 1 }); // Legacy response identifies no individual bucket.
  assert.deepEqual(checkpoint(), {});
  await partial({ acceptedBuckets: 1, acceptedBucketIndexes: [1] });
  assert.deepEqual(checkpoint(), diffSyncBuckets([buckets[1]]).nextSyncedHashes);
});

test('a 1004-bucket first sync reaches the SQLite board and remains idempotent', async (t) => {
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.port}`;
  const { token } = await adminApiRequest({ url, adminKey: 'fixture', path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Manager', role: 'manager' } });
  const now = Date.now();
  const endHour = Math.floor(now / HOUR_MS) * HOUR_MS;
  const buckets = Array.from({ length: 1004 }, (_, i) => ({
    hourMs: endHour - (250 - Math.floor(i / 4)) * HOUR_MS,
    source: i % 4 < 2 ? 'cli' : 'desktop', model: i % 2 ? 'Claude Sonnet 4.6' : 'Gemini 4 Neon', inputTokens: 100, steps: 1,
  }));
  const opts = { url, token, payload: { deviceId: 'device', buckets, odometer: { allTimeSteps: 1004 },
    subscriptionQuota: { observedAt: now, planTier: 'Google AI Pro', buckets: { 'gemini-weekly': { remainingFraction: 0.8 } } } } };
  for (let pass = 0; pass < 2; pass++) {
    const result = await pushSyncPayload(opts);
    assert.equal(result.acceptedBuckets, 1004);
    assert.equal(result.integrityBlocked, 0);
    assert.equal(result.masterSubscriptionQuota.gemini.weeklyPct, 80);
    assert.equal((await server.db.get('SELECT SUM(steps) AS steps FROM usage_buckets')).steps, 1004);
  }
  let confirmed;
  const mixed = await pushSyncPayload({ url, token, payload: { deviceId: 'device', buckets: [null, buckets[0]] },
    onBatchAccepted: (batch) => { confirmed = batch; } });
  assert.equal(mixed.acceptedBuckets, 1);
  assert.deepEqual(confirmed, [buckets[0]]);
  const heartbeat = await pushSyncPayload({ ...opts, payload: { deviceId: 'device', buckets: [] } });
  assert.equal(heartbeat.acceptedBuckets, 0);
  assert.equal(heartbeat.member.name, 'Manager');
});

test('the attribution ledger goes with the family account: another board keeps it, another account starts afresh', async (t) => {
  const home = profile(t);
  const dir = clientConfigDir(home);
  const ledger = join(dir, 'account-ledger.json');
  const family = hashEmailSha256('family@example.test');
  let expectedEmailHash = family;
  const joinAt = (board) => joinFamilyBoard(encodeInviteUri({ url: board, token: 'fixture' }), { home,
    fetchFn: async () => Response.json({ authenticated: true, memberId: 'm1', memberName: 'Member', expectedEmailHash }) });
  const first = 'https://board.test/team', second = 'https://board.test/Team';
  await joinAt(first);
  writeFileSync(ledger, JSON.stringify({ expectedEmailHash: family, initialized: true }));
  await joinAt(`${first}/`);
  assert.equal(existsSync(ledger), true);
  await joinAt(second);
  assert.equal(existsSync(ledger), true, 'the same Google account: what was private stays private');
  expectedEmailHash = hashEmailSha256('changed@example.test');
  await joinAt(second);
  assert.equal(existsSync(ledger), false);
});

test('CLI and hook confirm binding before first hosted sync, preserve native coverage, and avoid redundant /auth/me once bound', async (t) => {
  const requests = [];
  const expectedEmail = 'fixture@family.example';
  const expectedEmailHash = hashEmailSha256(expectedEmail);
  const makeJwt = (email) =>
    `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url')}.sig`;
  let available = true;
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : null;
    requests.push({ path: req.url, body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/auth/me') {
      res.statusCode = available ? 200 : 503;
      res.end(JSON.stringify({ authenticated: true, memberId: 'fixture', expectedEmailHash }));
    } else {
      res.end(JSON.stringify({ ok: true, acceptedBuckets: body?.buckets?.length || 0 }));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function check(hook, parentAlias) {
    const home = profile(t);
    const cfg = { url: origin, memberId: 'fixture', token: crypto.randomUUID(), expectedEmailHash: '' };
    writeFileSync(join(clientConfigDir(home), 'client.json'), JSON.stringify(cfg));
    // Place a verified native login token so the bound member reaches `verified` status.
    mkdirSync(join(home, '.gemini'), { recursive: true });
    writeFileSync(
      join(home, '.gemini', 'jetski-standalone-oauth-token'),
      JSON.stringify({ id_token: makeJwt(expectedEmail) }),
    );
    const slot = join(home, parentAlias ? 'other-orca-profile' : 'orca', 'agy-sessions', 'c'.repeat(32));
    const hostedDir = join(slot, 'conversations');
    for (const dir of [hostedDir, join(home, '.gemini', 'antigravity', 'conversations')]) {
      mkdirSync(dir, { recursive: true });
      const db = new DatabaseSync(join(dir, 'sample.db'));
      db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const add = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < (dir === hostedDir ? 8 : 1); i++) add.run(makeStepMetadata({ tsMs: Date.now() }));
      db.close();
    }
    const native = join(home, '.gemini', 'antigravity-cli');
    if (parentAlias) {
      symlinkSync(slot, native, 'junction');
    } else {
      mkdirSync(native, { recursive: true });
      symlinkSync(hostedDir, join(native, 'conversations'), 'junction');
    }

    // Fail closed if /api/auth/me is unreachable while client is still unbound with local hosted DBs.
    available = false;
    requests.length = 0;
    await assert.rejects(runCli(home, origin, ['sync', '--no-probe']));
    assert.deepEqual(requests.map((r) => r.path), ['/api/auth/me']);
    available = true;

    // Once /api/auth/me succeeds, client learns the binding before scanning: unverified Orca DB is skipped,
    // native desktop DB + odometer + usageThroughAt still sync cleanly so coverage and drain-pending never stall.
    requests.length = 0;
    const out = hook
      ? await runCli(home, origin, ['hook-run', 'pre-invocation'], JSON.stringify({ lastUserInput: '/family sync', invocationNum: 0 }))
      : await runCli(home, origin, ['sync', '--no-probe']);
    const usage = requests.filter((r) => r.path === '/api/sync');
    assert.equal(requests[0].path, '/api/auth/me');
    assert.equal(usage.length, 1);
    assert.deepEqual(usage[0].body.buckets.map((b) => [b.source, b.steps]), [['desktop', 1]]);
    assert.equal(usage[0].body.odometer.dbFiles, 1);
    assert.equal(usage[0].body.odometer.allTimeSteps, 1);
    assert.equal(typeof usage[0].body.usageThroughAt, 'number');
    if (!hook) assert.match(out.stdout, /Skipped 1 unverified hosted DB\(s\) \(orca\)/);

    // Subsequent syncs on an already-bound client do not waste an extra /api/auth/me round-trip.
    available = false;
    requests.length = 0;
    await runCli(home, origin, ['sync', '--no-probe']);
    assert.deepEqual(requests.map((r) => r.path), ['/api/sync']);
    available = true;
  }
  for (const hook of [false, true]) {
    await check(hook, false);
    await check(hook, true);
  }

  // Verify `trust-hosted` CLI toggle persists cleanly to client.json.
  const toggleHome = profile(t);
  writeFileSync(join(clientConfigDir(toggleHome), 'client.json'), JSON.stringify({ url: origin, token: 't' }));
  const onOut = await runCli(toggleHome, origin, ['trust-hosted', 'on']);
  assert.match(onOut.stdout, /Enabled trustHostedSources/);
  assert.equal(JSON.parse(readFileSync(join(clientConfigDir(toggleHome), 'client.json'), 'utf8')).trustHostedSources, true);
  const offOut = await runCli(toggleHome, origin, ['trust-hosted', 'off']);
  assert.match(offOut.stdout, /Disabled trustHostedSources/);
  assert.equal(JSON.parse(readFileSync(join(clientConfigDir(toggleHome), 'client.json'), 'utf8')).trustHostedSources, false);
});

for (const renamed of [false, true]) {
  test('v3 migration preserves billed steps and session watermark, renamed fork = ' + renamed, async (t) => {
    const home = profile(t);
    const key = crypto.randomUUID();
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: key });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    const member = await adminApiRequest({ url, adminKey: key, path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Fixture' } });
    await joinFamilyBoard(member.inviteUri, { home });
    const cliDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    const orcaDir = join(home, 'orca', 'agy-sessions', 'c'.repeat(32), 'conversations');
    const forkDir = join(home, 'orca', 'agy-sessions', 'd'.repeat(32), 'conversations');
    for (const dir of [cliDir, orcaDir, forkDir]) mkdirSync(dir, { recursive: true });
    const original = join(cliDir, 'original.db');
    const moved = join(orcaDir, 'original.db');
    const fork = join(forkDir, 'fork.db');
    const now = Date.now() - 60_000;
    function append(file, tsMs, repeats = 1) {
      const db = new DatabaseSync(file);
      db.exec('CREATE TABLE IF NOT EXISTS steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      const insert = db.prepare('INSERT INTO steps VALUES (15, 3, ?)');
      for (let i = 0; i < repeats; i++) insert.run(makeStepMetadata({ tsMs, input: 100 }));
      db.close();
    }
    async function syncAndCheck(cliSteps, orcaSteps, flags = []) {
      await runCli(home, url, ['sync', '--no-probe', ...flags]);
      const rows = await server.db.all('SELECT source, SUM(steps) AS steps FROM usage_buckets GROUP BY source');
      const totals = Object.fromEntries(rows.map((row) => [row.source, row.steps]));
      assert.equal(totals.cli, cliSteps);
      assert.equal(totals.orca || 0, orcaSteps);
    }
    append(original, now, 8);
    await syncAndCheck(8, 0);
    const payload = () => JSON.parse(readFileSync(join(clientConfigDir(home), 'last-payload.json'), 'utf8'));
    const baseline = payload().sessionWatermarks[0];
    assert.equal(baseline.steps, 8);

    // Simulate a v3 cache immediately before the move and an explicit full rescan.
    const path = join(clientConfigDir(home), 'scan-cache.json');
    const cache = JSON.parse(readFileSync(path, 'utf8'));
    delete cache[original].fingerprints;
    delete cache[original].session;
    cache[original].v = 3;
    writeFileSync(path, JSON.stringify(cache));
    renameSync(original, moved);
    const survivor = renamed ? join(orcaDir, 'renamed.db') : moved;
    if (renamed) {
      copyFileSync(moved, survivor);
      rmSync(moved);
    }
    append(survivor, now + 1);
    await syncAndCheck(8, 1, ['--full']);

    // A fork has a new DB name and no migration marker. Only its new turn is billable.
    const [continued] = payload().sessionWatermarks;
    assert.equal(continued.id, baseline.id);
    assert.equal(continued.steps, 9);
    copyFileSync(survivor, fork);
    append(fork, now + 2, 8);
    await syncAndCheck(8, 9);
    const forkMark = payload().sessionWatermarks.find((mark) => mark.id !== baseline.id);
    assert.equal(forkMark.steps, 8);

    // Rename the fork while its parent remains active. Only the missing fork can
    // own the new turns; inherited parent steps keep their existing watermark.
    const relocated = join(forkDir, 'relocated.db');
    renameSync(fork, relocated);
    for (const steps of [9, 10]) {
      append(relocated, now + steps);
      await syncAndCheck(8, steps + 1);
      const marks = payload().sessionWatermarks.map(({ id, steps }) => [id, steps]);
      assert.deepEqual(Object.fromEntries(marks), { [baseline.id]: 9, [forkMark.id]: steps });
    }
    rmSync(survivor);
    await syncAndCheck(8, 11, ['--full']);
    await syncAndCheck(8, 11);
    assert.ok(payload().sessionWatermarks.some((mark) => mark.id === baseline.id && mark.steps === 9));
    const events = await server.db.get("SELECT COUNT(*) AS n FROM integrity_events WHERE kind = 'session.wipe'");
    assert.equal(events.n, 0);
  });
}

test('manual CLI preserves an unacknowledged SQLite bucket beyond the next scan window', async t => {
  const home = profile(t);
  const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.port;
  const admin = { url, adminKey: 'fixture' };
  const member = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Fixture' } });
  await joinFamilyBoard(member.inviteUri, { home });
  const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const usage = new DatabaseSync(join(dir, 'fixture.db'));
  usage.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  usage.prepare('INSERT INTO steps VALUES (15,3,?)').run(makeStepMetadata({ tsMs: Date.now() - 30 * 24 * HOUR_MS, input: 100 }));
  usage.close();
  const setFloor = v => adminApiRequest({ ...admin, path: '/api/admin/settings', method: 'PATCH', body: { minClientVersion: v } });
  await setFloor('9.0.0');
  await assert.rejects(runCli(home, url, ['sync', '--no-probe']), /agy-family update/);
  assert.equal((await server.db.get('SELECT COUNT(*) AS n FROM usage_buckets')).n, 0);
  await setFloor('0.1.0');
  await runCli(home, url, ['sync', '--no-probe', '--days', '7']);
  assert.equal((await server.db.get('SELECT SUM(steps) AS n FROM usage_buckets')).n, 1);
  assert.ok(!existsSync(join(clientConfigDir(home), 'pending-buckets.json')));
});

test('saved usage stays scoped to the original binding, member and device', async t => {
  const binding = hashEmailSha256('fixture@example.test');
  const original = { url: 'https://board.test', token: 'fixture', memberId: 'one', expectedEmailHash: binding };
  const deviceId = 'device-one';
  const bucket = { hourMs: 123, model: 'fixture', steps: 1, source: 'cli' };
  const verified = { status: 'verified', emailHash: binding };
  for (const change of ['account', 'device', 'member', 'binding']) {
    const home = profile(t);
    await assert.rejects(pushClientSync({ home, cfg: original, nextSyncedHashes: {}, payload: {
      deviceId, account: verified, buckets: [bucket],
    }, fetchFn: async () => new Response('', { status: 426 }) }));
    const cfg = { ...original };
    const payload = { deviceId, account: verified, buckets: [] };
    if (change === 'device') payload.deviceId = 'device-two';
    if (change === 'member') cfg.memberId = 'two';
    if (change === 'binding') cfg.expectedEmailHash = hashEmailSha256('other@example.test');
    if (change === 'account') payload.account = { status: 'mismatch' };
    const capture = async (_, opts) => {
      const request = JSON.parse(opts.body);
      assert.equal(request.buckets.length, 0);
      if (change === 'account') assert.equal(request.incompleteSync, true);
      return Response.json({ ok: true, acceptedBuckets: 0 });
    };
    await pushClientSync({ home, cfg, payload, nextSyncedHashes: {}, fetchFn: capture });
    if (change === 'account') {
      let sent;
      await pushClientSync({ home, cfg, payload: { ...payload, account: verified }, nextSyncedHashes: {},
        fetchFn: async (_, opts) => {
          sent = JSON.parse(opts.body).buckets;
          return Response.json({ ok: true, acceptedBuckets: sent.length });
        } });
      assert.deepEqual(sent, [bucket]);
    }
  }
});

test('legacy unbound hosted usage cannot replay after binding to the same active email', async t => {
  const home = profile(t);
  const dir = clientConfigDir(home);
  const hash = hashEmailSha256('fixture@family.test');
  const cfg = { url: 'https://board.test', token: 'fixture', memberId: 'one', joinedAt: 1, expectedEmailHash: hash };
  const previous = { deviceId: 'device', syncedAt: 5, account: { status: 'unbound', emailHash: hash },
    buckets: [{ hourMs: Date.now(), source: 'orca', model: 'fixture', inputTokens: 101, steps: 1 }] };
  writeFileSync(join(dir, 'last-payload.json'), JSON.stringify(previous));
  writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ blockedByMinVersion: true, versionBlockedAt: 6 }));
  const payload = { ...previous, account: { status: 'verified', emailHash: hash }, buckets: [] };
  await pushClientSync({ home, cfg, payload, nextSyncedHashes: {}, fetchFn: async (_, opts) => {
    assert.deepEqual(JSON.parse(opts.body).buckets, []);
    return Response.json({ ok: true, acceptedBuckets: 0 });
  } });
});

// The receipts are for a client that no longer knows the steps of a deleted conversation (its scan cache was lost). With
// the cache they stay counted (scanner.mjs, deletedConversations) and nothing has to be pieced together.
for (const variant of ['after recovery', 'before recovery', 'renamed restore', 'dry-run preview', 'legacy lower bound', 'the scan cache kept']) {
  const cacheKept = variant === 'the scan cache kept';
  test('manual replay with ' + variant, async t => {
    const home = profile(t);
    const server = await startNodeServer({ dbPath: ':memory:', port: 0, host: '127.0.0.1', adminKey: 'fixture' });
    t.after(() => server.close());
    const url = 'http://127.0.0.1:' + server.port;
    const admin = { url, adminKey: 'fixture' };
    const member = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Fixture' } });
    await joinFamilyBoard(member.inviteUri, { home });
    const dir = join(home, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(dir, { recursive: true });
    const now = Date.now() - 60000;
    function session(name, rows) {
      const sqlite = new DatabaseSync(join(dir, name));
      sqlite.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
      for (const [tsMs, input] of rows) sqlite.prepare('INSERT INTO steps VALUES (15,3,?)').run(makeStepMetadata({ tsMs, input }));
      sqlite.close();
    }
    session('keep.db', [[now - 401 * 24 * HOUR_MS, 99], [now, 103]]);
    session('pruned.db', [[now, 207]]);
    const floor = v => adminApiRequest({ ...admin, path: '/api/admin/settings', method: 'PATCH', body: { minClientVersion: v } });
    await floor('9.0.0');
    await assert.rejects(runCli(home, url, ['sync', '--no-probe', '--days', '500']), /agy-family update/);
    const state = clientConfigDir(home);
    const basisPath = join(state, 'replay-totals.json');
    const receipts = JSON.parse(readFileSync(basisPath));
    assert.equal(Object.keys(receipts.buckets).length, 1, 'no digests retained for the expired bucket');
    assert.equal(Object.keys(Object.values(receipts.buckets)[0].rows).length, 2);
    if (variant === 'after recovery') {
      // Simulate a previously retained receipt crossing the server's acceptance horizon.
      receipts.buckets[(now - 401 * 24 * HOUR_MS) + '|cli|expired'] = Object.values(receipts.buckets)[0];
      writeFileSync(basisPath, JSON.stringify(receipts));
    }
    renameSync(join(dir, 'pruned.db'), join(home, 'saved.db'));
    if (!cacheKept) rmSync(join(state, 'scan-cache.json'));
    if (variant === 'before recovery' || variant === 'legacy lower bound') session('increment.db', [[now, 5]]);
    if (variant === 'legacy lower bound') rmSync(basisPath); // Aggregate-only interrupted/old client.
    if (variant === 'dry-run preview') {
      const files = () => Object.fromEntries(readdirSync(state).map(name => [name, readFileSync(join(state, name)).toString('base64')]));
      const before = files();
      await runCli(home, url, ['sync', '--dry-run']);
      assert.deepEqual(files(), before);
    }
    await floor('0.1.0');
    const restored = await runCli(home, url, ['sync', '--no-probe']);
    assert.match(restored.stderr, /1 个小时桶.*400 天.*未能补传/);
    assert.deepEqual({ ...await server.db.get('SELECT SUM(input_tokens) AS input, SUM(steps) AS steps FROM usage_buckets') }, variant === 'before recovery' ? { input: 315, steps: 3 } : { input: 310, steps: 2 });
    assert.equal(existsSync(join(state, 'pending-buckets.json')), false);
    const archived = JSON.parse(readFileSync(join(state, 'expired-buckets.json')));
    assert.deepEqual(archived.buckets.map(b => b.inputTokens), [99]);
    await runCli(home, url, ['sync', '--no-probe', '--days', '500']);
    const last = JSON.parse(readFileSync(join(state, 'last-payload.json')));
    assert.ok(last.buckets.every(b => b.hourMs > now - 400 * 24 * HOUR_MS));
    const result = JSON.parse(readFileSync(join(state, 'last-result.json')));
    assert.equal(result.expiredBucketCount, 1);
    assert.equal(result.usageSyncComplete, true);

    // Each command uses a new CLI process. The server already owns 310 while the scan sees 103.
    if (variant === 'legacy lower bound') {
      assert.match(restored.stderr, /只能确认累计用量下限/);
      assert.equal(result.lowerBoundBucketCount, 1);
      assert.equal(Object.values(JSON.parse(readFileSync(basisPath)).buckets)[0].rows, null);
      return;
    }
    assert.equal(result.lowerBoundBucketCount, 0);
    if (cacheKept) assert.equal(existsSync(basisPath), false);
    else assert.equal(Object.keys(JSON.parse(readFileSync(basisPath)).buckets).length, 1);
    if (variant !== 'before recovery') session('increment.db', [[now, 5]]);
    const totals = () => server.db.get('SELECT SUM(input_tokens) AS input, SUM(steps) AS steps FROM usage_buckets');
    const check = async (input, steps, flags = []) => {
      await runCli(home, url, ['sync', '--no-probe', ...flags]);
      assert.deepEqual({ ...await totals() }, { input, steps });
      const ack = JSON.parse(readFileSync(join(state, 'last-result.json')));
      assert.equal(ack.integrityBlocked, 0);
      assert.equal(ack.usageSyncComplete, true);
      assert.equal(existsSync(join(state, 'pending-buckets.json')), false);
    };
    await check(315, 3);
    await check(315, 3, ['--full']);
    const restoredName = variant === 'renamed restore' ? 'renamed.db' : 'pruned.db';
    renameSync(join(home, 'saved.db'), join(dir, restoredName));
    await check(315, 3);
    for (const name of ['keep.db', 'increment.db', restoredName]) rmSync(join(dir, name));
    session('another-hour.db', [[now - 3 * HOUR_MS, 400]]);
    await check(715, 4);
    await check(715, 4, ['--full']);

    // A separate member on this same machine has no claim to the replay adjustment.
    const other = await adminApiRequest({ ...admin, path: '/api/admin/members', method: 'POST', body: { usageFrom: 0, name: 'Other' } });
    await joinFamilyBoard(other.inviteUri, { home });
    assert.equal(existsSync(basisPath), false);
    session('new-member.db', [[now, 5]]);
    await runCli(home, url, ['sync', '--no-probe']);
    const otherHour = await server.db.get('SELECT input_tokens,steps FROM usage_buckets WHERE member_id=? AND bucket_hour_ms=?',
      [other.member.id, Math.floor(now / HOUR_MS) * HOUR_MS]);
    assert.deepEqual({ ...otherHour }, { input_tokens: 5, steps: 1 });
    assert.equal(existsSync(basisPath), false, 'ordinary successful uploads have no recovery digest file');
  });
}

test('unchanged retry removes scoped step evidence after a complete ACK', async t => {
  const home = profile(t);
  const key = 'a'.repeat(22);
  const now = Date.now();
  const hourMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const bucket = { hourMs, source: 'cli', model: 'fixture', steps: 2, inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, estUsd: 0 };
  const cfg = { url: 'https://board.test', token: 'fixture', memberId: 'member' };
  const payload = { buckets: [bucket], deviceId: 'device', account: { status: 'unbound' } };
  const scan = { visitCountedSteps(visit) {
    const entry = { ts: now, model: 'fixture', source: 'cli', input: 10 };
    visit(entry, null, null, key);
    visit(entry, null, null, key);
  } };
  const options = { home, cfg, payload, scan, nextSyncedHashes: diffSyncBuckets([bucket]).nextSyncedHashes };
  const basisPath = join(clientConfigDir(home), 'replay-totals.json');
  await assert.rejects(pushClientSync({ ...options, fetchFn: async () => new Response('', { status: 426 }) }));
  const records = Object.values(JSON.parse(readFileSync(basisPath)).buckets);
  assert.deepEqual(records[0].rows[key], [2, 10, 0, 0, 0]);
  await pushClientSync({ ...options, fetchFn: async () => Response.json({ ok: true, acceptedBuckets: 1 }) });
  assert.equal(existsSync(basisPath), false);
});
