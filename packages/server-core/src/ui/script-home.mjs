// The page members land on (family branch, 2026-12-22). Most visits last half a minute, so it answers, in this order: can I
// go on using it (and until when), is my device set up right, how much is left for everyone, who used what. Everything else
// is folded: each day, how shares are worked out, models and prices, and the full dashboard as it was.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_HOME = `// --- Home ---
let homeOpenId = '';
let homeTrendPool = 'gemini';
let homePicking = false;
let homeLastHtml = '';
const homeFolds = {};
const HOME_POOLS = [['gemini', 'Gemini', 'gemini'], ['thirdParty', 'Claude', 'claude']];
const hz = (zh, en) => (lang === 'zh' ? zh : en);
const homeRound = (v) => Math.round((Number(v) || 0) * 10) / 10;
const homePct = (v) => homeRound(v) + '%';

// 今天 14:59 · 明天 14:59 · 周六 14:59 · 12-26 14:59
function homeWhen(ms) {
  const t = new Date(Number(ms));
  if (!Number(ms) || Number.isNaN(t.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  const day0 = new Date(); day0.setHours(0, 0, 0, 0);
  const days = Math.floor((t.getTime() - day0.getTime()) / 864e5);
  const time = p(t.getHours()) + ':' + p(t.getMinutes());
  if (days === 0) return hz('今天 ', 'today ') + time;
  if (days === 1) return hz('明天 ', 'tomorrow ') + time;
  if (days > 1 && days < 7) return hz('周' + '日一二三四五六'[t.getDay()] + ' ', ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.getDay()] + ' ') + time;
  return p(t.getMonth() + 1) + '-' + p(t.getDate()) + ' ' + time;
}
function homeDayKey(ms, d) {
  const off = Number(d.rules && d.rules.timezoneOffsetMin);
  return new Date(ms + (Number.isFinite(off) ? off : 480) * 60000).toISOString().slice(0, 10);
}
// Percent of the pool a day, over the last three days (today counts as the part of it that has passed).
function homePace(p, d) {
  if (!p || !p.available || !p.daily) return 0;
  const now = Date.now();
  let sum = 0;
  for (let i = 0; i < 3; i++) sum += Number(p.daily[homeDayKey(now - i * 864e5, d)]) || 0;
  const off = (Number(d.rules && d.rules.timezoneOffsetMin) || 480) * 60000;
  const today = ((now + off) % 864e5) / 864e5;
  const since = (now - (Number(p.cycleStartMs) || 0)) / 864e5;
  return sum / Math.max(0.5, Math.min(2 + today, since));
}
function homeLeft(p) {
  return Math.max(0, homeRound((Number(p.memberQuotaPct) || 0) - (Number(p.memberPoolPct) || 0)));
}
function homeLocks(m) {
  const l = m && m.lock;
  if (!l || !l.locked) return { any: false, all: false, pools: [] };
  const pools = Array.isArray(l.lockedPools) && l.lockedPools.length ? l.lockedPools : ['gemini', 'thirdParty'];
  return { any: true, all: pools.length > 1, pools, manual: l.source === 'manual' };
}
const homeFam = (key) => (key === 'thirdParty' ? 'Claude' : 'Gemini');
// The pool itself, whoever used it: what is left for everyone.
function homePool(d, key) {
  for (const m of d.members || []) {
    const p = m.subscriptionUsage && m.subscriptionUsage[key];
    if (p && p.available) return { used: Number(p.poolConsumedPct) || 0, left: homeRound(p.poolRemainingPct), resetAt: Number(p.resetAt) || 0, departed: Number(p.departedPct) || 0 };
  }
  return null;
}

// --- the answer ---
function homeVerdict(m, d) {
  const locks = homeLocks(m);
  const pools = HOME_POOLS.map(([key]) => [key, m.subscriptionUsage && m.subscriptionUsage[key]]).filter(([, p]) => p && p.available);
  const until = homeWhen(m.lock && m.lock.until);
  if (locks.manual) {
    return { tone: 'over', title: hz('管理员暂停了你的使用', 'Paused by the owner'), body: (m.lock.reason ? m.lock.reason + hz('。', '. ') : '') + (until ? hz(until + ' 恢复。', 'Resumes ' + until + '.') : hz('恢复前可以先用自己的账号。', 'Your own account keeps working.')) };
  }
  if (locks.any) {
    const other = locks.all ? '' : homeFam(locks.pools[0] === 'gemini' ? 'thirdParty' : 'gemini');
    const name = locks.all ? hz('两边的额度', 'Both pools') : homeFam(locks.pools[0]);
    return { tone: 'over', title: hz('你这周的 ' + name + ' 用完了', 'Your ' + name + ' is used up'), body: (until ? hz(until + ' 自动恢复。', 'Back ' + until + '. ') : '') + (other ? hz(other + ' 还能接着用。', other + ' still works.') : hz('在这之前可以先用自己的账号。', 'Your own account keeps working.')) };
  }
  if (m.quotaImmune) return { tone: 'ok', title: hz('你是主号，不设份额', 'You are the owner, no share'), body: hz('下面是全车的情况。', 'The whole family is below.') };
  if (!pools.length) return { tone: 'ok', title: hz('还没有额度读数', 'No quota reading yet'), body: hz('服务器每 10 分钟读一次，稍等就有。', 'The server reads it every 10 minutes.') };
  if (m.quotaPct === 0) return { tone: 'ok', title: hz('你没有分到 Antigravity 额度', 'You have no Antigravity share'), body: hz('网页版 Gemini 不受影响。', 'Gemini on the web is not affected.') };
  let near = null;
  let short = null;
  let dry = null;
  for (const [key, p] of pools) {
    const share = Number(p.memberQuotaPct) || 0;
    const left = homeLeft(p);
    if (share > 0 && left / share <= 0.2 && (!near || left / share < near.left / near.share)) near = { key, left, share, p };
    const pace = homePace(p, d);
    const endAt = pace > 0.05 ? Date.now() + (left / pace) * 864e5 : 0;
    if (endAt && p.resetAt && endAt < p.resetAt && (!short || endAt < short.endAt)) short = { key, endAt, p };
    const pool = homePool(d, key);
    if (pool && pool.left < 8 && left > pool.left && (!dry || pool.left < dry.left)) dry = { key, left: pool.left, resetAt: pool.resetAt };
  }
  if (dry) return { tone: 'warn', title: hz('全车的 ' + homeFam(dry.key) + ' 快见底了', homeFam(dry.key) + ' is nearly gone for everyone'), body: hz('整个家庭组只剩 ' + homePct(dry.left) + '，你的份额没用完也可能用不了。' + homeWhen(dry.resetAt) + ' 重置。', 'Only ' + homePct(dry.left) + ' is left for the whole family. Resets ' + homeWhen(dry.resetAt) + '.') };
  if (near) return { tone: 'warn', title: hz('你的 ' + homeFam(near.key) + ' 快用完了', 'Your ' + homeFam(near.key) + ' is nearly used up'), body: hz('还能用 ' + homePct(near.left) + '，用完会自动暂停，' + homeWhen(near.p.resetAt) + ' 恢复。', homePct(near.left) + ' left; it pauses when used up and is back ' + homeWhen(near.p.resetAt) + '.') };
  if (short) return { tone: 'warn', title: hz('照这几天的用法，' + homeFam(short.key) + ' 撑不到重置', homeFam(short.key) + ' will not last at this pace'), body: hz('大约' + homeWhen(short.endAt).split(' ')[0] + '用完，' + homeWhen(short.p.resetAt) + ' 才重置。', 'Used up around ' + homeWhen(short.endAt).split(' ')[0] + ', resets ' + homeWhen(short.p.resetAt) + '.') };
  const resetAt = Math.min(...pools.map(([, p]) => Number(p.resetAt) || Infinity));
  return { tone: 'ok', title: hz('放心用', 'You are fine'), body: Number.isFinite(resetAt) ? hz('照这几天的用法，够用到' + homeWhen(resetAt) + ' 重置。', 'At this pace it lasts until the reset ' + homeWhen(resetAt) + '.') : '' };
}
function homeMyPool(key, name, icon, m, d) {
  const p = m.subscriptionUsage && m.subscriptionUsage[key];
  if (!p || !p.available) return '';
  const share = Number(p.memberQuotaPct) || 0;
  const used = homeRound(p.memberPoolPct);
  const locked = homeLocks(m).pools.includes(key);
  const left = homeLeft(p);
  const over = used > share && share > 0;
  const tone = locked || over ? 'over' : share > 0 && left / share <= 0.2 ? 'warn' : 'ok';
  const w = share > 0 ? Math.min(100, (used / share) * 100) : used > 0 ? 100 : 0;
  const inh = p.inherited && Number(p.inherited.pct) > 0 ? hz('，其中 ' + (p.inherited.from || []).join('、') + ' 用了 ' + homePct(p.inherited.pct), ', ' + homePct(p.inherited.pct) + ' of it by ' + (p.inherited.from || []).join(', ')) : '';
  return '<div class="hm-mine is-' + tone + '">' +
    '<div class="hm-mine-name">' + FAM_ICON_SVG[icon] + '<span>' + name + '</span></div>' +
    '<div class="hm-mine-left"><span>' + (over ? hz('超出', 'over by') : hz('还能用', 'left')) + '</span><b>' + (over ? homeRound(used - share) : left) + '</b><i>%</i></div>' +
    '<div class="hm-bar"><span style="width:' + w.toFixed(1) + '%"></span></div>' +
    '<div class="hm-mine-sub">' + esc(hz('用了 ' + homePct(used) + '，份额 ' + homePct(share) + inh, 'used ' + homePct(used) + ' of a ' + homePct(share) + ' share' + inh)) + '</div>' +
  '</div>';
}

// --- 自检 ---
const HOME_FIX = {
  guard: () => [hz('额度用完时的拦截没装好', 'The guard is not in place'), hz('超额后不会自动停，可能被算成绕过。运行一次就能修好：', 'It would not stop when your share is used up. Run once:'), 'agy-family hook on'],
  'update-by-hand': (x) => [hz('客户端是 ' + x.version + '，不是最新版', 'Client ' + x.version + ' is out of date'), hz('这台关掉了自动更新，手动更新一次：', 'Automatic updates are off here. Update once:'), 'agy-family update'],
  update: (x) => [hz('客户端是 ' + x.version + '，等着自动更新', 'Client ' + x.version + ' will update itself'), hz('下次在这台电脑上用反重力时会自己更新，不用管。', 'It updates the next time you use Antigravity there.'), ''],
  t3: () => [hz('T3 Code 里有登录还没装上拦截', 'A T3 Code sign-in has no guard yet'), hz('下次在 T3 Code 里发消息时会自动装上，不用管。', 'It is added with your next message there.'), ''],
  sync: () => [hz('最近一次上报没成功', 'The last report did not get through'), hz('会自动重试，用量不会丢。一直这样就检查一下网络。', 'It retries by itself; nothing is lost.'), ''],
};
function homeChecks(m, d) {
  const own = d.selfChecks && d.selfChecks[m.id];
  const stable = d.clientBuilds && d.clientBuilds.stable;
  const now = Date.now();
  const list = own || (m.recentDevices || []).map((x) => {
    const resting = now - (Number(x.lastSeenAt) || 0) > 7 * 864e5;
    return { tag: x.tag, platform: x.platform, version: x.clientVersion, lastSeenAt: x.lastSeenAt, account: 'unknown', guard: null, resting, unreadable: 0, todo: !resting && stable && x.clientVersion && compareSemver(x.clientVersion, stable) < 0 ? ['update'] : [] };
  });
  return { list, full: Boolean(own) };
}
function homeSelfCheck(m, d) {
  const { list, full } = homeChecks(m, d);
  if (!list.length) {
    return homeFold('check', false, '<span class="hm-dot is-warn"></span>' + esc(hz('还没有连上任何设备', 'No device connected yet')), '',
      '<p class="hm-note">' + esc(hz('装好客户端，在反重力里发一条消息，这里就会出现你的设备。', 'Install the client and send a message in Antigravity.')) + '</p><button type="button" class="btn" data-hm="guide">' + esc(hz('看加入步骤', 'How to join')) + '</button>');
  }
  const act = list.filter((x) => x.todo.some((k) => k === 'guard' || k === 'update-by-hand'));
  const away = m.accountStatus === 'mismatch';
  const last = Math.max(...list.map((x) => Number(x.lastSeenAt) || 0));
  const head = act.length
    ? '<span class="hm-dot is-warn"></span>' + esc(hz('有 ' + act.length + ' 台设备要处理一下', act.length + ' device(s) need a hand'))
    : away ? '<span class="hm-dot is-idle"></span>' + esc(hz('现在登的不是家庭号，用量不算在这里', 'Not on the family account now; usage does not count here'))
    : '<span class="hm-dot is-ok"></span>' + esc(hz(full ? '设备都正常' : '设备上报正常', full ? 'Your devices are fine' : 'Your devices report normally'));
  const rows = list.map((x) => {
    const facts = [];
    if (x.resting) facts.push(['idle', hz('很久没用了', 'not used lately')]);
    else {
      const old = x.todo.some((k) => k.indexOf('update') === 0);
      facts.push([x.todo.includes('update-by-hand') ? 'warn' : old ? 'idle' : 'ok', hz('客户端 ', 'client ') + (x.version || '?') + (old ? '' : hz('，最新', ', newest'))]);
      if (x.guard !== null) facts.push([x.guard ? 'ok' : 'warn', x.guard ? hz('超额拦截已装好', 'guard in place') : hz('超额拦截没装好', 'no guard')]);
      if (x.account !== 'unknown') facts.push([x.account === 'family' ? 'ok' : 'idle', x.account === 'family' ? hz('登的是家庭号', 'family account') : hz('登的是别的号', 'another account')]);
      if (x.unreadable) facts.push(['idle', hz('有 ' + x.unreadable + ' 个对话文件坏了，已跳过', x.unreadable + ' unreadable chat file(s) skipped')]);
    }
    const fixes = x.todo.map((k) => {
      const f = HOME_FIX[k] && HOME_FIX[k](x);
      return f ? '<div class="hm-fix' + (f[2] ? '' : ' is-info') + '"><b>' + esc(f[0]) + '</b><span>' + esc(f[1]) + '</span>' + (f[2] ? '<button type="button" class="hm-cmd mono" data-hm-copy="' + esc(f[2]) + '" title="' + esc(hz('点一下复制', 'Copy')) + '">' + esc(f[2]) + '</button>' : '') + '</div>' : '';
    }).join('');
    return '<li class="hm-dev"><div class="hm-dev-top"><b>' + esc(x.platform || hz('设备', 'Device')) + '</b><span class="mono">' + esc(x.tag || '') + '</span><span class="hm-dev-seen">' + esc(fmtAgo(x.lastSeenAt)) + hz('上报', '') + '</span></div>' +
      '<div class="hm-facts">' + facts.map(([k, txt]) => '<span class="is-' + k + '">' + esc(txt) + '</span>').join('') + '</div>' + fixes + '</li>';
  }).join('');
  const more = full ? '' : '<p class="hm-note">' + esc(hz('在反重力里输入 /family open 打开这个页面，还能看到超额拦截、登录账号是不是正常。', 'Open this page with /family open in Antigravity to also check the guard and the account.')) + '</p>';
  return homeFold('check', act.length > 0, head, esc(hz(list.length + ' 台，' + fmtAgo(last) + '上报', list.length + ' device(s), ' + fmtAgo(last))), '<ul class="hm-devs">' + rows + '</ul>' + more);
}

// Folds keep the state the visitor gave them across refreshes.
function homeFold(id, openByDefault, head, side, body) {
  const open = homeFolds[id] === undefined ? openByDefault : homeFolds[id];
  return '<details class="hm-fold" data-hm-fold="' + id + '"' + (open ? ' open' : '') + '><summary><span class="hm-fold-head">' + head + '</span><span class="hm-fold-side">' + side + '</span><svg class="hm-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></summary><div class="hm-fold-body">' + body + '</div></details>';
}

function homeMe(d) {
  const members = ownerLast(d.members || []);
  const me = !homePicking && myMemberId ? members.find((m) => m.id === myMemberId) : null;
  if (!me) {
    if (!members.length) return '';
    return '<section class="hm-me is-pick"><h2>' + esc(hz('你是哪位？', 'Who are you?')) + '</h2><p>' + esc(hz('选一下，以后打开就直接看到你自己的额度。', 'Pick yourself once; this page then opens with your own quota.')) + '</p><div class="hm-picks">' +
      members.map((m) => '<button type="button" data-hm-me="' + esc(m.id) + '"><span class="dot" style="background:' + esc(m.color) + '"></span>' + esc(m.name) + '</button>').join('') + '</div></section>';
  }
  const v = homeVerdict(me, d);
  const signedIn = d.viewer && d.viewer.memberId === me.id;
  return '<section class="hm-me is-' + v.tone + '">' +
    '<div class="hm-me-who"><span class="dot" style="background:' + esc(me.color) + '"></span><span>' + esc(me.name) + '</span>' + (signedIn ? '' : '<button type="button" class="hm-link" data-hm="pick">' + esc(hz('不是你？', 'Not you?')) + '</button>') + '</div>' +
    '<h2>' + esc(v.title) + '</h2><p>' + esc(v.body) + '</p>' +
    (me.quotaImmune ? '' : '<div class="hm-mines">' + HOME_POOLS.map(([k, n, i]) => homeMyPool(k, n, i, me, d)).join('') + '</div>') +
    homeSelfCheck(me, d) + '</section>';
}

// --- the whole car ---
function homeCarPool(key, name, icon, d) {
  const pool = homePool(d, key);
  if (!pool) return '';
  const members = ownerLast(d.members || []).map((m) => ({ m, used: homeRound(m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].memberPoolPct) })).filter((x) => x.used > 0);
  const total = members.reduce((s, x) => s + x.used, 0) + pool.departed;
  const rest = pool.used - total > 1 ? pool.used - total : 0;
  const scale = total + rest > 100 ? 100 / (total + rest) : 1;
  const seg = (w, color, tip, label, cls) => '<span class="' + (cls || '') + '" style="width:' + (w * scale).toFixed(2) + '%' + (color ? ';background:' + esc(color) : '') + '" title="' + esc(tip) + '">' + (w * scale >= (String(label).length * (/[^ -~]/.test(label) ? 12 : 7) + 16) / 3.2 ? '<em>' + esc(label) + '</em>' : '') + '</span>';
  const mq = d.masterSubscriptionQuota && d.masterSubscriptionQuota[key];
  const five = mq && mq.fiveHourPct !== null && mq.fiveHourPct !== undefined ? Number(mq.fiveHourPct) : null;
  return '<div class="hm-car">' +
    '<div class="hm-car-top">' + FAM_ICON_SVG[icon] + '<b>' + name + '</b><span class="hm-car-left' + (pool.left < 20 ? ' is-warn' : '') + '">' + esc(hz('还剩 ', '')) + '<strong>' + homePct(pool.left) + '</strong>' + esc(hz('', ' left')) + '</span></div>' +
    '<div class="hm-car-bar" role="img" aria-label="' + esc(name + ' ' + hz('已用 ', 'used ') + homePct(pool.used)) + '">' +
      members.map((x) => seg(x.used, x.m.color, x.m.name + ' ' + homePct(x.used), x.m.name)).join('') +
      (pool.departed > 0 ? seg(pool.departed, '', hz('已经下车的成员用的 ', 'used by someone who left ') + homePct(pool.departed), hz('已下车', 'left'), 'is-gone') : '') +
      (rest ? seg(rest, '', hz('没人上报的 ', 'reported by nobody ') + homePct(rest), hz('没人上报', 'unreported'), 'is-gone') : '') +
    '</div>' +
    '<div class="hm-car-sub"><span>' + esc(pool.resetAt ? homeWhen(pool.resetAt) + hz(' 重置', ' reset') : hz('还没开始用', 'not used yet')) + '</span>' +
      (five === null ? '' : '<span class="' + (five < 25 ? 'is-warn' : '') + '" title="' + esc(hz('Google 另外限制每 5 小时的用量，全车共用', 'Google also limits every five hours, shared by all')) + '">' + esc(hz('5 小时额度剩 ', '5-hour limit ') + homePct(five)) + '</span>') + '</div>' +
  '</div>';
}
function homeCell(p, m, key) {
  if (!p || !p.available) return '<span class="hm-cell">—</span>';
  const share = Number(p.memberQuotaPct) || 0;
  const used = homeRound(p.memberPoolPct);
  const immune = m.quotaImmune || !share;
  const tone = immune ? '' : used > share ? ' is-over' : used / share >= 0.8 ? ' is-warn' : '';
  return '<span class="hm-cell' + tone + '"><i class="hm-cell-fam">' + FAM_ICON_SVG[key === 'gemini' ? 'gemini' : 'claude'] + '</i><b>' + used + '</b>' + (immune ? '' : '<small>/ ' + homeRound(share) + '</small>') +
    '<span class="hm-bar"><span style="width:' + (immune ? Math.min(100, used) : Math.min(100, (used / share) * 100)).toFixed(1) + '%"></span></span></span>';
}
function homeStatus(m) {
  const locks = homeLocks(m);
  if (locks.manual) return ['over', hz('已暂停', 'paused')];
  if (locks.any) return ['over', locks.all ? hz('已锁', 'locked') : homeFam(locks.pools[0]) + hz(' 已锁', ' locked')];
  if (m.accountStatus === 'mismatch') return ['idle', hz('在用自己的号', 'on own account')];
  if (m.presence === 'online' || m.online) return ['ok', hz('在用', 'active')];
  return ['', m.lastSeenAt ? fmtAgo(m.lastSeenAt) : hz('没连上', 'not connected')];
}
function homePerson(m, d) {
  const u = m.subscriptionUsage || {};
  const parts = [];
  for (const [key, name] of HOME_POOLS) {
    const p = u[key];
    if (!p || !p.available || !(Number(p.memberPoolPct) > 0)) continue;
    const a = p.audit || {};
    const bits = [];
    if (a.soloPct > 0) bits.push(hz('只有 TA 在用时掉的 ', 'while only they used it ') + homePct(a.soloPct));
    if (a.sharedPct > 0) bits.push(hz('和别人同时用时分到 ', 'their part while others used it too ') + homePct(a.sharedPct));
    if (a.afterPct > 0) bits.push(hz('刚用、读数还没显示的 ', 'just used, not in the figure yet ') + homePct(a.afterPct));
    if (a.method === 'timeline' && bits.length) parts.push('<p><b>' + name + ' ' + homePct(p.memberPoolPct) + '</b>' + esc(hz('：', ': ') + bits.join(hz('，', ', '))) + '</p>');
  }
  const daily = (u.gemini && u.gemini.daily) || {};
  const models = (m.topModels || []).slice(0, 3).map((x) => x.model || x.name).filter(Boolean).join(hz('、', ', '));
  const devs = (m.recentDevices || []).map((x) => (x.platform || '') + ' ' + (x.tag || '')).join(hz('、', ', '));
  return '<div class="hm-person-more">' + (parts.join('') || '<p>' + esc(hz('这周还没用。', 'Nothing used this week.')) + '</p>') +
    (Object.keys(daily).length ? '<p>' + esc(hz('每天的 Gemini：', 'Gemini by day: ') + Object.keys(daily).sort().map((k) => k.slice(5).replace('-', '/') + ' ' + homePct(daily[k])).join(hz('，', ', '))) + '</p>' : '') +
    (models ? '<p>' + esc(hz('主要用 ', 'Mostly ') + models) + '</p>' : '') + (devs ? '<p>' + esc(hz('设备 ', 'Devices ') + devs) + '</p>' : '') +
    '<button type="button" class="hm-link" data-hm-full="' + esc(m.id) + '">' + esc(hz('看 TA 的完整明细', 'Full details')) + '</button></div>';
}
function homePeople(d) {
  const members = ownerLast(d.members || []);
  const score = (m) => (m.quotaImmune ? -1 : Math.max(...HOME_POOLS.map(([k]) => { const p = m.subscriptionUsage && m.subscriptionUsage[k]; return p && p.available && p.memberQuotaPct > 0 ? p.memberPoolPct / p.memberQuotaPct : 0; })));
  const rows = members.map((m, i) => ({ m, i })).sort((a, b) => (score(b.m) - score(a.m)) || (a.i - b.i)).map(({ m }) => {
    const [tone, txt] = homeStatus(m);
    const open = homeOpenId === m.id;
    return '<li class="hm-person' + (m.id === myMemberId ? ' is-me' : '') + '"><button type="button" class="hm-person-row" data-hm-person="' + esc(m.id) + '" aria-expanded="' + open + '">' +
      '<span class="hm-name"><span class="dot" style="background:' + esc(m.color) + '"></span><b>' + esc(m.name) + '</b>' + (m.id === myMemberId ? '<small>' + esc(hz('你', 'you')) + '</small>' : '') + (m.quotaImmune ? '<small>' + esc(hz('主号', 'owner')) + '</small>' : '') + '</span>' +
      homeCell(m.subscriptionUsage && m.subscriptionUsage.gemini, m, 'gemini') + homeCell(m.subscriptionUsage && m.subscriptionUsage.thirdParty, m, 'thirdParty') +
      '<span class="hm-status is-' + tone + '">' + esc(txt) + '</span></button>' + (open ? homePerson(m, d) : '') + '</li>';
  }).join('');
  return '<div class="hm-people"><div class="hm-people-head"><span>' + esc(hz('每个人用了多少（%）', 'Who used what (%)')) + '</span><span>Gemini</span><span>Claude</span><span></span></div><ul>' + rows + '</ul></div>';
}

// --- folded ---
function homeTrend(d) {
  const key = homeTrendPool;
  const start = Number((((d.members || []).find((m) => m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].available) || {}).subscriptionUsage || {})[key]?.cycleStartMs) || Date.now() - 6 * 864e5;
  const days = [];
  for (let t = start + 3600000; t <= Date.now() + 1000; t += 864e5) days.push(homeDayKey(t, d));
  const today = homeDayKey(Date.now(), d);
  if (days.indexOf(today) === -1) days.push(today);
  const list = ownerLast(d.members || []).filter((m) => m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].daily);
  const of = (m, k) => Number(m.subscriptionUsage[key].daily[k]) || 0;
  const totals = days.map((k) => list.reduce((s, m) => s + of(m, k), 0));
  const max = Math.max(1, ...totals);
  const cols = days.map((k, i) => '<div class="hm-day' + (k === today ? ' is-today' : '') + '"><span class="hm-day-num">' + (totals[i] > 0 ? homePct(totals[i]) : '') + '</span><div class="hm-day-bar" style="height:' + Math.max(totals[i] > 0 ? 3 : 0, (totals[i] / max) * 100).toFixed(1) + '%">' +
    list.filter((m) => of(m, k) > 0).map((m) => '<span style="flex:' + of(m, k) + ' 0 0;background:' + esc(m.color) + '" title="' + esc(m.name + ' ' + homePct(of(m, k))) + '"></span>').join('') + '</div><span class="hm-day-lbl">' + esc(k === today ? hz('今天', 'today') : k.slice(5).replace('-', '/')) + '</span></div>').join('');
  const tabs = '<div class="hm-tabs">' + HOME_POOLS.map(([k, n]) => '<button type="button" data-hm-trend="' + k + '"' + (k === key ? ' class="on"' : '') + '>' + n + '</button>').join('') + '</div>';
  const legend = '<div class="hm-legend">' + list.filter((m) => days.some((k) => of(m, k) > 0)).map((m) => '<span><i class="dot" style="background:' + esc(m.color) + '"></i>' + esc(m.name) + '</span>').join('') + '</div>';
  return { side: totals.length ? hz('今天 ', 'today ') + homePct(totals[totals.length - 1]) : '', body: tabs + '<div class="hm-days">' + cols + '</div>' + legend + '<p class="hm-note">' + esc(hz('柱子是当天用掉的整周额度，按人分色。', 'Each bar is the part of the week used that day, by person.')) + '</p>' };
}
function homeRules(d) {
  const w = (d.rules && d.rules.quotaWeights) || null;
  const heavy = w && Array.isArray(w.models) && w.models.length ? w.models.map((x) => x.name + hz(' 按 ', ' counts ') + x.weight + hz(' 倍算', 'x')).join(hz('，', ', ')) : '';
  const items = [
    [hz('额度怎么分', 'Shares'), hz('全车共用主号一周的额度，每人一份。Gemini 和 Claude 分开算，一边用完不影响另一边。', 'Everyone shares the owner\\u0027s weekly quota. Gemini and Claude are counted apart.')],
    [hz('怎么算到每个人头上', 'Who it is charged to'), hz('服务器每 10 分钟读一次 Google 的剩余额度。每掉一段，就算给那段时间里在用的人；几个人同时用，按各自用量分。你没在用的时候，数字不会涨。', 'The server reads Google\\u0027s figure every 10 minutes. Each drop goes to whoever was using it then, by their usage. It does not go up while you are idle.')],
    [hz('用完了会怎样', 'When it is used up'), hz('自动暂停那一边，到每周重置时恢复。切到自己的账号随时能用，也不会算进来。', 'That side pauses until the weekly reset. Your own account keeps working and is not counted.')],
  ];
  if (heavy) items.push([hz('哪些模型更费额度', 'Costlier models'), heavy + hz('，实测 Google 就是这么扣的。', ', as Google charges it.') + (w.active ? '' : hz('从' + (w.from ? homeWhen(w.from) + ' ' : '下次') + '重置后开始这样算。', ' From the next reset on.'))]);
  items.push([hz('会上传什么', 'What is uploaded'), hz('只有每小时的用量数字和客户端状态。对话内容、代码、文件路径和账号密码都不会传。', 'Only hourly usage figures and the client\\u0027s state. No chats, code, paths or sign-in details.')]);
  return '<dl class="hm-rules">' + items.map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd>').join('') + '</dl>';
}

function renderHome(d) {
  const box = document.getElementById('home');
  if (!box) return;
  const sub = d.summary && d.summary.quotaMode === 'subscription';
  const full = document.getElementById('fullBoard');
  // Boards without quota readings keep the dashboard as it was.
  if (!sub) {
    box.innerHTML = '';
    if (full) full.open = true;
    return;
  }
  const trend = homeTrend(d);
  // For the owner: three readings missed in a row. Members see figures from each other's devices meanwhile.
  const reader = Number(d.serverReaderAt) || 0;
  const stopped = reader && Date.now() - reader > 35 * 60000
    ? '<div class="hm-alert"><b>' + esc(hz('服务器从 ' + homeWhen(reader) + ' 起没读到额度', 'The server has not read the quota since ' + homeWhen(reader))) + '</b><span>' + esc(hz('份额先按车友设备的读数算，会粗一些。多半是主号在服务器上的登录过期了，重新登录一次就好。', 'Shares go by members\\u0027 devices meanwhile. Most likely the sign-in on the server has expired.')) + '</span></div>' : '';
  const html = stopped + '<div class="hm-grid"><div class="hm-side">' + homeMe(d) + '</div><div class="hm-main"><section class="hm-card">' +
      '<div class="hm-cars">' + HOME_POOLS.map(([k, n, i]) => homeCarPool(k, n, i, d)).join('') + '</div>' + homePeople(d) + '</section>' +
      homeFold('trend', false, esc(hz('每天用了多少', 'Day by day')), esc(trend.side), trend.body) +
      homeFold('rules', false, esc(hz('额度是怎么算的', 'How it is counted')), '', homeRules(d)) +
    '</div></div>';
  if (html === homeLastHtml && box.firstChild) return;
  homeLastHtml = html;
  const focus = document.activeElement && box.contains(document.activeElement) ? document.activeElement.getAttribute('data-hm-person') : null;
  box.innerHTML = html;
  if (focus) box.querySelector('[data-hm-person="' + focus + '"]')?.focus();
}

document.getElementById('home')?.addEventListener('toggle', (e) => {
  const id = e.target && e.target.getAttribute && e.target.getAttribute('data-hm-fold');
  if (id) homeFolds[id] = e.target.open;
}, true);
document.getElementById('home')?.addEventListener('click', (e) => {
  const el = e.target.closest('[data-hm],[data-hm-me],[data-hm-person],[data-hm-copy],[data-hm-trend],[data-hm-full]');
  if (!el || !lastBoardData) return;
  const at = (n) => el.getAttribute(n);
  if (at('data-hm-me')) {
    myMemberId = at('data-hm-me');
    homePicking = false;
    try { localStorage.setItem('agf_me_id', myMemberId); } catch {}
    renderBoard(lastBoardData);
  } else if (at('data-hm') === 'pick') {
    homePicking = true;
    renderHome(lastBoardData);
  } else if (at('data-hm') === 'guide') {
    openGuideModal();
  } else if (at('data-hm-copy')) {
    copyText(at('data-hm-copy')).then((ok) => { if (ok !== false) showToast(hz('已复制，到终端里粘贴运行', 'Copied. Paste it in a terminal.')); });
  } else if (at('data-hm-trend')) {
    homeTrendPool = at('data-hm-trend');
    renderHome(lastBoardData);
  } else if (at('data-hm-full')) {
    const full = document.getElementById('fullBoard');
    if (full) full.open = true;
    expandedMemberId = at('data-hm-full');
    renderBoard(lastBoardData);
    loadMemberDetail(expandedMemberId);
    document.querySelector('tr.member-row[data-member-id="' + expandedMemberId + '"]')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  } else if (at('data-hm-person')) {
    homeOpenId = homeOpenId === at('data-hm-person') ? '' : at('data-hm-person');
    renderHome(lastBoardData);
  }
});
// The full dashboard measures itself, which it cannot do while folded away.
document.getElementById('fullBoard')?.addEventListener('toggle', (e) => {
  if (e.target.open && lastBoardData) renderBoard(lastBoardData);
});
// The menu closes when something else is clicked.
document.addEventListener('click', (e) => {
  const menu = document.getElementById('topMenu');
  if (menu && menu.open && !menu.contains(e.target)) menu.open = false;
});
`;
