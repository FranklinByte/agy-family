// The strip above the member table in subscription mode: one tank per weekly pool of the master account.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';

import { SCRIPT_BOARD } from '../packages/server-core/src/ui/script-board.mjs';

// Just the tank functions out of the page script, with stand-ins for the page helpers they call.
function loadTanks(lang = 'zh') {
  const pick = (from, to) => SCRIPT_BOARD.slice(SCRIPT_BOARD.indexOf(from), SCRIPT_BOARD.indexOf(to));
  const ctx = vm.createContext({
    lang,
    esc: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    fmtTok: (n) => (Number(n) / 1e6).toFixed(1) + 'M',
    fmtUsd: (n) => '$' + Number(n).toFixed(2),
    fmtResetCountdown: () => '2d12h',
    famLabelHtml: (fam) => '[' + fam + ']',
    window: { addEventListener() {} },
    requestAnimationFrame: () => 0,
  });
  vm.runInContext(pick('function isOwnerRow(', 'function ownerLast(') + pick('const fmtTankPct', 'function getSortedMembers('), ctx);
  return ctx;
}

const pool = (memberPoolPct, consumed, extra = {}) => ({
  available: true, poolConsumedPct: consumed, poolRemainingPct: 100 - consumed, memberPoolPct, memberQuotaPct: 25, status: 'ok', resetInMs: 3600_000, ...extra,
});
const member = (id, name, g, c, extra = {}) => ({ id, name, color: '#123456', role: 'member', subscriptionUsage: { gemini: g, thirdParty: c }, ...extra });

// This week's live numbers (2026-12-17): Gemini 66.6% used, Claude 60% with lastboor over his share and locked.
const live = () => ({
  summary: { quotaMode: 'subscription' },
  members: [
    member('m-tpry', 'tpry344', pool(11.3, 66.6), pool(0, 60)),
    member('m-ergou', 'ergou060606', pool(16.7, 66.6), pool(15.7, 60)),
    member('m-kellan', 'Kellan', pool(0, 66.6, { memberQuotaPct: 0 }), pool(0, 60, { memberQuotaPct: 0 }), { role: 'manager', quotaImmune: true }),
    member('m-last', 'lastboor', pool(21.8, 66.6, { memberUsd: 324.14, memberTokens: 981_330_478, memberSteps: 3652 }), pool(44.3, 60, { status: 'over' }), {
      lock: { locked: true, source: 'auto', lockedPools: ['thirdParty'] },
    }),
    member('m-wyf', 'wyf6492', pool(17, 66.6), pool(0, 60)),
  ],
});

const rowsOf = (html) => html.split('<div class="pool-tank-row">').slice(1);
const segsOf = (row) => [...row.matchAll(/<div class="tank-seg([^"]*)"( data-jump-member="([^"]+)")? style="width:([\d.]+)%[^"]*" title="([^"]*)"><span class="tank-txt tank-full">(.*?)<\/span>/g)]
  .map((x) => ({ cls: x[1].trim(), id: x[3] || '', width: Number(x[4]), tip: x[5], label: x[6] }));

test('pool tank: who used how much of the weekly Gemini pool, the part over the share in red, what is left', () => {
  const ctx = loadTanks();
  const tanks = ctx.renderPoolTanks(live());
  assert.ok(tanks);
  assert.match(tanks.caption, /本周额度去向 · 整条 = 主号这一周的额度，每人份额 25%，超出份额的部分标红/);
  // Gemini only on the board (owner, 2026-12-17); the Claude pool stays in each member's row.
  const rows = rowsOf(tanks.body);
  assert.equal(rows.length, 1);
  const [gem] = rows;
  assert.match(gem, /^<span class="pool-tank-lab">\[Gemini\]/);
  assert.doesNotMatch(tanks.body, /Claude/);

  // Gemini: biggest user first, owner (nothing used) left out, nobody over 25%.
  const g = segsOf(gem);
  assert.deepEqual(g.map((s) => [s.id, s.width, s.label]), [
    ['m-last', 21.8, 'lastboor 21.8%'], ['m-wyf', 17, 'wyf6492 17%'], ['m-ergou', 16.7, 'ergou060606 16.7%'], ['m-tpry', 11.3, 'tpry344 11.3%'],
  ]);
  assert.ok(g.every((s) => s.cls === ''));
  assert.match(g[0].tip, /^lastboor · Gemini 用掉主号周池 21\.8%（份额 25%） · 981\.3M tokens · 3652 轮 · 参考 \$324\.14$/);
  assert.match(gem, /<div class="tank-rest" title="Gemini 本周还剩 33\.4%，2d12h 后重置"><span class="tank-txt tank-full">剩 33\.4%<\/span>/);

  // The row itself works for either pool; Claude has someone over the share: lastboor's 44.3% is one segment, as wide as all he used: his colour up to 25%, red past it, one label
  // across both (two segments read as 44.3% plus another 19.3%), locked.
  const cla = ctx.poolTankRow(live(), 'thirdParty', 'Claude').html;
  const c = segsOf(cla);
  assert.deepEqual(c.map((s) => [s.id, s.cls, s.width]), [['m-last', 'is-over', 44.3], ['m-ergou', '', 15.7]]);
  assert.match(cla, /width:44\.30%;background:linear-gradient\(90deg, #123456 0 56\.43%, var\(--danger\) 56\.43% 100%\)/);
  assert.match(c[0].label, /^<svg class="tank-lock".*<\/svg>lastboor 44\.3% · 超出 19\.3%$/);
  assert.equal(c[0].tip, 'lastboor · Claude 用掉主号周池 44.3%（份额 25%），超出 19.3%，已自动锁定，周额度重置后解除');
  assert.equal(c.reduce((s, x) => s + x.width, 0) + 40, 100, 'segments and what is left add up to the pool');
  assert.match(cla, />剩 40%</);
});

test('pool tanks: the $ ribbon stays outside subscription mode or without a reading', () => {
  const ctx = loadTanks();
  const d = live();
  assert.equal(ctx.renderPoolTanks({ ...d, summary: { quotaMode: 'pool' } }), null);
  for (const m of d.members) m.subscriptionUsage = null;
  assert.equal(ctx.renderPoolTanks(d), null);
});

test('pool tanks: unmatched usage, the owner, a 0% member, usage past the reading', () => {
  const ctx = loadTanks();
  const d = {
    summary: { quotaMode: 'subscription' },
    members: [
      member('a', 'alice', pool(30, 60), pool(70, 50)),
      member('z', 'zero', pool(5, 60, { memberQuotaPct: 0 }), pool(10, 50)),
      member('o', 'owner', pool(10, 60, { memberQuotaPct: 0 }), pool(40, 50), { role: 'manager', quotaImmune: true }),
      member('p', 'pend', pool(0, 60, { status: 'pending' }), null),
    ],
  };
  const tanks = ctx.renderPoolTanks(d);
  const [gem] = rowsOf(tanks.body);
  const cla = ctx.poolTankRow(d, 'thirdParty', 'Claude').html;
  // Gemini: 45% matched of 60% used → 15% waiting to be matched; a 0% member is all red; the owner never is.
  const g = segsOf(gem);
  assert.deepEqual(g.map((s) => [s.id, s.cls, s.width]), [['a', 'is-over', 30], ['z', 'is-over', 5], ['o', '', 10], ['', 'is-unmatched', 15]]);
  assert.equal(g[0].label, 'alice 30% · 超出 5%');
  assert.equal(g[1].label, 'zero 5% · 未分配份额');
  assert.match(gem, /width:5\.00%;background:linear-gradient\(90deg, #123456 0 0\.00%, var\(--danger\) 0\.00% 100%\)/);
  assert.match(g[2].tip, /（主号，不设份额）/);
  assert.match(gem, />剩 40%</);
  assert.match(tanks.caption, / · 1 人待核对<\/span>$/);
  // Claude: members add up to 120% (usage after the reading): widths scaled to fit, labels unchanged, nothing left.
  const c = segsOf(cla);
  assert.equal(Math.round(c.reduce((s, x) => s + x.width, 0)), 100);
  assert.equal(c[0].label, 'alice 70% · 超出 45%');
  assert.doesNotMatch(cla, /tank-rest/);
});

test('pool tanks: English captions', () => {
  const tanks = loadTanks('en').renderPoolTanks(live());
  assert.equal(tanks.caption, '<span>Weekly quota · the bar is one week of the master account, 25% share each; red is over share</span>');
  assert.match(tanks.body, /left 33\.4%/);
});
