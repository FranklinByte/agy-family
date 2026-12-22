// The count of model calls between syncs runs from the last upload, not from the last time the board was asked (1.0.17).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { hashEmailSha256 } from '../packages/core/src/index.mjs';
import { handlePreInvocation, readPoolSteps, runHeadlessSync } from '../packages/cli/src/hook.mjs';
import { writeLockStateFromSyncResult } from '../packages/cli/src/client-state.mjs';
import { notePoolStep } from '../packages/cli/src/pool-steps.mjs';
import { rememberAppAccounts } from '../packages/cli/src/usage-checkpoint.mjs';
import { makeStepMetadata } from './fixtures/usage.mjs';

const FAMILY = hashEmailSha256('fam@example.com');
const OWN = hashEmailSha256('me@example.com');
const budgetOf = (steps) => ({ thirdParty: { headroomUsd: steps * 0.08, usdPerStep: 0.08 }, gemini: null });

function member(t, { budget = budgetOf(100), last = {}, start = Date.UTC(2026, 11, 22, 10) } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agf-steps-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.config', 'agy-family');
  mkdirSync(dir, { recursive: true });
  const cfg = { url: 'https://steps.example.com', token: 'agf_t', memberId: 'm1', expectedEmailHash: FAMILY, joinedAt: 1 };
  writeFileSync(join(dir, 'client.json'), JSON.stringify(cfg));
  const clock = { now: start };
  writeFileSync(join(dir, 'last-result.json'), JSON.stringify({ syncedAt: clock.now, localSavedAt: clock.now, member: { id: 'm1', lock: { locked: false }, quotaStatus: 'ok', budget }, ...last }));
  let probes = 0;
  // The board answers with what it knows: the figure from before these steps.
  const fetchFn = async () => { probes++; return Response.json({ ok: true, checkedAt: clock.now, memberId: 'm1', lock: { locked: false }, quotaStatus: 'ok', budget }); };
  return {
    home, dir, cfg, clock,
    probes: () => probes,
    async call(conversationId, invocationNum, extra = {}) {
      const r = await handlePreInvocation(
        { conversationId, rootConversationId: conversationId, invocationNum, modelName: 'Claude Opus 5.5', lastUserInput: 'hi', transcriptPath: join(home, '.gemini', 'antigravity-cli', 'brain', conversationId, 't'), ...extra },
        { home, fetchFn, now: clock.now },
      );
      return r.terminationBehavior === 'terminate' ? 'stopped' : 'passed';
    },
  };
}

test('new prompts in between do not give a long turn its allowance back', async (t) => {
  const m = member(t);
  let passed = 0;
  let stopped = false;
  for (let i = 0; i < 400 && !stopped; i++) {
    m.clock.now += 5_000;
    if ((await m.call('long', i + 1)) === 'stopped') stopped = true;
    else passed++;
    if (!stopped && i % 48 === 47) {
      m.clock.now += 100;
      if ((await m.call('other', 0)) === 'passed') passed++;
    }
  }
  assert.ok(m.probes() >= 1, 'the board was asked in between');
  assert.equal(stopped, true);
  assert.equal(passed, 100, 'exactly what the board said was left');
  // The next prompt asks the board again, and is still told the old figure: still used up.
  m.clock.now += 120_000;
  assert.equal(await m.call('next', 0), 'stopped');
});

test('an upload starts the count again from its scan, and a step made while it was running stays counted', async (t) => {
  const m = member(t, { start: Date.now() - 3_600_000 }); // the upload runs on the real clock
  const cli = join(m.home, '.gemini', 'antigravity-cli');
  mkdirSync(join(cli, 'conversations'), { recursive: true });
  writeFileSync(join(cli, 'antigravity-oauth-token'), JSON.stringify({ email: 'fam@example.com' }));
  const db = new DatabaseSync(join(cli, 'conversations', 'a.db'));
  db.exec('CREATE TABLE steps (step_type INTEGER, status INTEGER, metadata BLOB)');
  db.prepare('INSERT INTO steps VALUES (15, 3, ?)').run(makeStepMetadata({ tsMs: Date.now() - 60_000 }));
  db.close();
  m.clock.now = Date.now() - 5_000;
  for (let i = 1; i <= 3; i++) assert.equal(await m.call('c', i), 'passed');
  const lockFile = join(m.dir, 'lock-state.json');
  const upload = (acceptedOf) => runHeadlessSync({
    cfg: m.cfg,
    home: m.home,
    fetchFn: async (_url, init) => {
      if (!init.body) return Response.json({ authenticated: true, memberId: 'm1', memberName: 'Bob', expectedEmailHash: FAMILY }); // asked before a retry
      const body = JSON.parse(init.body);
      await new Promise((r) => setTimeout(r, 20));
      m.clock.now = Date.now();
      await m.call('c', 9); // a step while the upload is on its way
      return Response.json({ ok: true, acceptedBuckets: acceptedOf(body), syncedAt: Date.now(), usageThroughAt: body.usageThroughAt, member: { id: 'm1', lock: { locked: false }, budget: budgetOf(50) } });
    },
  });
  // Taken only in part: the board's figure lacks some of it, so everything since the last full upload still counts.
  await upload(() => 0);
  assert.equal(readPoolSteps(m.home, JSON.parse(readFileSync(lockFile, 'utf8'))).thirdParty, 4);
  await upload((body) => body.buckets.length);
  const snap = JSON.parse(readFileSync(lockFile, 'utf8'));
  assert.equal(readPoolSteps(m.home, snap).thirdParty, 1, 'only the step after this scan');
  assert.deepEqual(snap.budget, budgetOf(50), 'the figure is kept with the lock state too');
});

test('calls on a personal account are not counted', async (t) => {
  const m = member(t);
  const count = () => readPoolSteps(m.home, { usageAt: 1 }, m.clock.now).thirdParty;
  await m.call('c', 1, { userEmail: 'me@example.com' });
  assert.equal(count(), 0, 'the payload says so');

  const t3 = join(m.home, '.t3', 'userdata', 'providers', 'antigravity', 'c'.repeat(64), 'antigravity-acp');
  mkdirSync(t3, { recursive: true });
  writeFileSync(join(t3, 'antigravity-oauth-token'), JSON.stringify({ email: 'me@example.com' }));
  await m.call('c', 1, { transcriptPath: join(t3, 'brain', 'c', 't') });
  assert.equal(count(), 0, 'the T3 folder says so');

  rememberAppAccounts(m.home, { strictBySource: { desktop: OWN, ide: null, cli: FAMILY } }, FAMILY);
  const inApp = (app) => ({ transcriptPath: join(m.home, '.gemini', app, 'brain', 'c', 't') });
  await m.call('c', 1, inApp('antigravity'));
  assert.equal(count(), 0, 'the last sync saw the Desktop App on another account');
  await m.call('c', 1, inApp('antigravity-cli'));
  await m.call('c', 1, inApp('antigravity-ide'));
  assert.equal(count(), 2, 'on the family account, and where nothing is known');
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(m.dir, 'app-accounts.json'), 'utf8'))).sort(), ['at', 'cli', 'desktop', 'ide'], 'no address, no hash');
});

test('state left by 1.0.16, and a clock that was set back', async (t) => {
  const m = member(t, { budget: budgetOf(3) });
  const t0 = m.clock.now;
  writeFileSync(join(m.dir, 'pool-steps.log'), [`${t0 - 900_000}|thirdParty|${t0 - 800_000}`, `${t0}|thirdParty|${t0 + 1_000}`, ''].join('\n'));
  m.clock.now += 2_000;
  assert.equal(await m.call('c', 1), 'passed');
  assert.equal(await m.call('c', 2), 'passed');
  assert.equal(await m.call('c', 3), 'stopped', 'one step from the old log since the last sync, two new ones');

  const back = member(t, { budget: budgetOf(2), last: { usageScannedAt: Date.UTC(2027, 0, 1) } });
  assert.equal(await back.call('c', 1), 'passed');
  assert.equal(await back.call('c', 2), 'passed');
  assert.equal(await back.call('c', 3), 'stopped');
});

test('an older lock state never brings its time back after a sync, and the log is kept short', (t) => {
  const m = member(t);
  writeFileSync(join(m.dir, 'lock-state.json'), JSON.stringify({ url: m.cfg.url, memberId: 'm1', usageAt: 5_000 }));
  writeLockStateFromSyncResult({ syncedAt: 1, usageScannedAt: 9_000, member: { id: 'm1', lock: { locked: false } } }, { cfg: m.cfg, home: m.home, now: 10_000 });
  assert.equal(JSON.parse(readFileSync(join(m.dir, 'lock-state.json'), 'utf8')).usageAt, 9_000);
  const log = join(m.dir, 'pool-steps.log');
  writeFileSync(log, `1|gemini|2000\n`.repeat(6000) + `1|gemini|9500\n`.repeat(3));
  notePoolStep(m.home, { usageAt: 9_000 }, 'gemini', 9_800, statSync(log).size);
  assert.deepEqual(readPoolSteps(m.home, { usageAt: 9_000 }, 10_000), { gemini: 4, thirdParty: 0, bytes: statSync(log).size });
  assert.ok(statSync(log).size < 200);
});
