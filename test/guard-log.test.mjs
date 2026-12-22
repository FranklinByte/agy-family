import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { collectGuardReport, guardSummary, hookTimingStats, readGuardStops, recordGuardStop, recordHookTiming } from '../packages/cli/src/guard-log.mjs';
import { sanitizeDeviceDiag, sanitizeDiagReport } from '../packages/server-core/src/device-diag.mjs';
import { assessClientDevice } from '../packages/core/src/device-health.mjs';

const NOW = Date.UTC(2026, 11, 14, 15, 0, 0);

test('stops and check times are kept locally, summarised for the self-check and detailed for a report', () => {
  const home = mkdtempSync(join(tmpdir(), 'agf-guard-'));
  try {
    recordGuardStop({ home, now: NOW - 8 * 86_400_000, why: 'lock', where: 'turn', pool: 'gemini' });
    recordGuardStop({ home, now: NOW - 60_000, why: 'budget', where: 'mid', pool: 'thirdParty', steps: 5, perStep: 0.14, left: 0.6087 });
    recordGuardStop({ home, now: NOW, why: 'bogus', where: 'nowhere', pool: 'x' });
    const stops = readGuardStops(home, NOW);
    assert.equal(stops.length, 3);
    assert.deepEqual(stops[2], { at: NOW, why: 'lock', where: 'turn', pool: 'all' }, 'unknown values fall back to plain ones');
    assert.deepEqual(guardSummary(home, NOW), { n: 2, last: { at: NOW, why: 'lock', where: 'turn', pool: 'all' } }, 'the 8-day-old stop is not in the 7-day count');

    for (const ms of [150, 160, 170, 2100]) recordHookTiming({ home, now: NOW - 1000, ms });
    recordHookTiming({ home, now: NOW - 2 * 86_400_000, ms: 9999 });
    const t = hookTimingStats(home, NOW);
    assert.equal(t.n, 4);
    assert.equal(t.max, 2100);
    assert.equal(t.slowest[0].ms, 2100);

    const cfgDir = join(home, '.config', 'agy-family');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'lock-state.json'), JSON.stringify({ checkedAt: NOW - 120_000, lock: { locked: false }, budget: { thirdParty: { headroomUsd: 0.6087, headroomPct: 2, usdPerStep: 0.14 } } }));
    writeFileSync(join(cfgDir, 'pool-steps.log'), `${NOW - 120_000}|thirdParty|${NOW - 90_000}\n${NOW - 120_000}|thirdParty|${NOW - 60_000}\n${NOW - 999_999}|thirdParty|${NOW - 900_000}\n`);
    const report = collectGuardReport({ home, now: NOW });
    assert.equal(report.stops.length, 3);
    assert.equal(report.figureAgeMin, 2);
    assert.deepEqual(report.budget.thirdParty, { left: 0.6087, leftPct: 2, perStep: 0.14, stepsSince: 2 });
    assert.equal(report.hookTimes.n, 4);
    // The board's report filter keeps it.
    assert.deepEqual(sanitizeDiagReport({ v: 1, guard: report }).guard.budget.thirdParty.stepsSince, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the board keeps the desktop-account state and the stop summary, and shows them on the device', () => {
  const diag = sanitizeDeviceDiag({
    v: 1, build: '1.0.12', channel: 'stable', managed: true, autoUpdate: true,
    acct: { status: 'verified', primary: 'desktop-app-storage', src: [], hub: 'none', qw: true },
    guard: { n: 3, last: { at: NOW, why: 'budget', where: 'sub', pool: 'thirdParty' } },
  });
  assert.equal(diag.acct.hub, 'none');
  assert.equal(diag.acct.qw, true);
  assert.deepEqual(diag.guard, { n: 3, last: { at: NOW, why: 'budget', where: 'sub', pool: 'thirdParty' } });
  const junk = sanitizeDeviceDiag({ v: 1, build: '1.0.12', acct: { hub: 'weird' }, guard: { n: 'x' } });
  assert.equal(junk.acct.hub, undefined);
  assert.equal(junk.guard, undefined);

  const notes = assessClientDevice({ version: '1.0.12', lastSeenAt: NOW, diag }, { stableLabel: '1.0.12', now: NOW, lang: 'zh' }).issues.map((i) => i.text);
  assert.ok(notes.some((t) => t.startsWith('近 7 天拦截 3 次') && t.includes('子代理') && t.includes('Claude') && t.includes('本机计数用完份额')));
  assert.ok(notes.some((t) => t.includes('没读到正在运行的桌面版')));
});
