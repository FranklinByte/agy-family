// The page members land on (family branch, 2026-12-22): what is left for everyone, then every member in a row with their
// figures in plain sight. A click anywhere on a row, or on its 详情 button, shows that member's full details: beside the
// list from 1200px up, right below the row on smaller screens. Whoever has said who they are is listed first, with one
// sentence (can I go on, until when) and their device check. When it was used and on what stands beside the list.
// Two things the owner asked for on the day it went out: nothing about members hidden behind folds, and no long page
// ("内容太长，很多时候要鼠标滚动长"): a large window shows all of it without scrolling.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_HOME = `// --- Home ---
let homeTrendPool = 'gemini';
let homePicking = false;
let homeTab = 'info';
const homeHtml = {};
const homeFolds = {};
const HOME_POOLS = [['gemini', 'Gemini', 'gemini'], ['thirdParty', 'Claude', 'claude']];
const HOME_CHEV = '<svg class="hm-chev" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 6.5L8 10l3.5-3.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// Room for the details beside the list?
const homeSideMq = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(min-width: 1200px)') : null;
const homeBeside = () => Boolean(homeSideMq && homeSideMq.matches);
// Room below the list, too: how it is counted then stands open there instead of leaving the space empty.
const homeRoomy = () => homeBeside() && window.innerHeight >= 900;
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
    if (p && p.available) return { used: Number(p.poolConsumedPct) || 0, left: homeRound(p.poolRemainingPct), resetAt: Number(p.resetAt) || 0, refilledAt: Number(p.refilledAt) || 0, departed: Number(p.departedPct) || 0 };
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
  if (m.quotaImmune) return { tone: 'ok', title: hz('你是主号，不设份额', 'You are the owner, no share'), body: hz('你的用量只作展示。', 'Your use is only shown.') };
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
  return '<details class="hm-fold" data-hm-fold="' + id + '"' + (open ? ' open' : '') + '><summary><span class="hm-fold-head">' + head + '</span><span class="hm-fold-side">' + side + '</span>' + HOME_CHEV + '</summary><div class="hm-fold-body">' + body + '</div></details>';
}

// Asked once, in one line above the list; everybody is listed either way.
function homeWho(d) {
  const members = ownerLast(d.members || []);
  if (!homePicking && members.some((m) => m.id === myMemberId)) return '';
  return '<div class="hm-ask"><b>' + esc(hz('你是哪位？', 'Who are you?')) + '</b>' +
    members.map((m) => '<button type="button" data-hm-me="' + esc(m.id) + '"><span class="dot" style="background:' + esc(m.color) + '"></span>' + esc(m.name) + '</button>').join('') +
    '<span class="hm-note">' + esc(hz('点一次就记住：你会排在最前面，并直接告诉你还够不够用。', 'Pick once: you are then listed first, with whether your share will last.')) + '</span></div>';
}
function homeMine(m, d) {
  const v = homeVerdict(m, d);
  const signedIn = d.viewer && d.viewer.memberId === m.id;
  return '<div class="hm-mine is-' + v.tone + '"><div class="hm-verdict"><b>' + esc(v.title) + '</b><span>' + esc(v.body) + '</span>' +
    (signedIn ? '' : '<button type="button" class="hm-link" data-hm="pick">' + esc(hz('不是你？', 'Not you?')) + '</button>') + '</div>' + homeSelfCheck(m, d) + '</div>';
}

// --- the whole car ---
function homeCarPool(key, name, icon, d) {
  const pool = homePool(d, key);
  if (!pool) return '';
  const members = ownerLast(d.members || []).map((m) => ({ m, used: homeRound(m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].memberPoolPct) })).filter((x) => x.used > 0);
  const total = members.reduce((s, x) => s + x.used, 0) + pool.departed;
  const rest = pool.used - total > 1 ? pool.used - total : 0;
  const scale = total + rest > 100 ? 100 / (total + rest) : 1;
  // Name and figure where they fit, the figure alone where only that does.
  const wide = Number((document.getElementById('home') || {}).clientWidth) || 340;
  const px = (wide - (wide > 620 ? 72 : 44)) / 200;
  const need = (t) => Array.from(String(t)).reduce((n, ch) => n + (ch > '~' ? 12.5 : 6.9), 7);
  const seg = (w, color, tip, label, cls, id) => {
    const txt = [label + ' ' + homePct(w), homePct(w)].find((t) => need(t) <= w * scale * px);
    return '<span class="' + (cls || '') + '"' + (id ? ' data-hm-open="' + esc(id) + '"' : '') + ' style="width:' + (w * scale).toFixed(2) + '%' + (color ? ';background:' + esc(color) : '') + '" title="' + esc(tip) + '">' + (txt ? '<em>' + esc(txt) + '</em>' : '') + '</span>';
  };
  const mq = d.masterSubscriptionQuota && d.masterSubscriptionQuota[key];
  const five = mq && mq.fiveHourPct !== null && mq.fiveHourPct !== undefined ? Number(mq.fiveHourPct) : null;
  const all = d.masterSubscriptionQuota || {};
  const read = Number(all.observedAt || all.updatedAt) || 0;
  const stale = read && Date.now() - read > 25 * 60000;
  return '<div class="hm-car">' +
    '<div class="hm-car-top">' + FAM_ICON_SVG[icon] + '<b>' + name + '</b><span class="hm-car-left' + (pool.left < 20 ? ' is-warn' : '') + '">' + hz('<i>全车</i>还剩 ', '') + '<strong>' + homePct(pool.left) + '</strong>' + hz('', ' left<i> for all</i>') + '</span>' +
      '<span class="hm-car-sub">' + (stale ? '<span class="is-warn">' + esc(hz('读数 ', 'read ') + fmtAgo(read)) + '</span>' : '') +
      (five === null ? '' : '<span class="hm-five' + (five < 25 ? ' is-warn' : '') + '" title="' + esc(hz('Google 另外限制每 5 小时的用量，全车共用', 'Google also limits every five hours, shared by all')) + '">' + esc(hz('5 小时额度剩 ', '5-hour limit ') + homePct(five)) + '</span>') +
      '<span>' + esc(pool.resetAt ? homeWhen(pool.resetAt) + hz(' 重置', ' reset') : hz('还没开始用', 'not used yet')) + '</span></span></div>' +
    '<div class="hm-car-bar" role="img" aria-label="' + esc(name + ' ' + hz('已用 ', 'used ') + homePct(pool.used)) + '">' +
      members.map((x) => seg(x.used, x.m.color, x.m.name + ' ' + homePct(x.used), x.m.name, '', x.m.id)).join('') +
      (pool.departed > 0 ? seg(pool.departed, '', hz('已经下车的成员用的 ', 'used by someone who left ') + homePct(pool.departed), hz('已下车', 'left'), 'is-gone') : '') +
      (rest ? seg(rest, '', hz('没人上报的 ', 'reported by nobody ') + homePct(rest), hz('没人上报', 'unreported'), 'is-gone') : '') +
    '</div>' +
    (pool.refilledAt ? '<p class="hm-note hm-refill">' + esc(hz('Google ' + homeWhen(pool.refilledAt) + ' 提前回满了 ' + name + '，每人的份额和用量从那时重新算。', 'Google filled ' + name + ' up early (' + homeWhen(pool.refilledAt) + '). Shares and usage count from then.')) + '</p>' : '') +
    '</div>';
}
function homeCell(p, m, key) {
  const fam = '<i class="hm-cell-fam">' + FAM_ICON_SVG[key === 'gemini' ? 'gemini' : 'claude'] + '</i>';
  if (!p || !p.available) return '<div class="hm-cell"><div class="hm-cell-top">' + fam + '<small>' + esc(hz('还没有读数', 'no reading yet')) + '</small></div></div>';
  const share = Number(p.memberQuotaPct) || 0;
  const used = homeRound(p.memberPoolPct);
  const immune = m.quotaImmune || !share;
  const locks = homeLocks(m);
  const locked = !locks.manual && locks.pools.includes(key);
  const left = homeRound(share - used);
  const tone = immune ? '' : locked || used > share ? ' is-over' : used / share >= 0.8 ? ' is-warn' : '';
  const side = immune ? '' : locked ? hz('已锁', 'locked') : left > 0 ? hz('剩 ' + left + '%', left + '% left') : left < 0 ? hz('超出 ' + -left + '%', -left + '% over') : hz('用完了', 'used up');
  return '<div class="hm-cell' + tone + '"><div class="hm-cell-top">' + fam + '<b>' + used + '%</b>' + (immune ? '' : '<small>/ ' + homeRound(share) + '%</small>') + '<span>' + esc(side) + '</span></div>' +
    '<div class="hm-bar"><span style="width:' + (immune ? Math.min(100, used) : Math.min(100, (used / share) * 100)).toFixed(1) + '%"></span></div></div>';
}
const homeTry = (f) => { try { return f() || ''; } catch { return ''; } };
function homeTags(m, d) {
  const tag = (cls, txt, tip) => '<span class="ntag ' + cls + '"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' + esc(txt) + '</span>';
  const locks = homeLocks(m);
  const from = Array.isArray(m.seatFrom) && m.seatFrom[0];
  return (m.id === myMemberId ? tag('ntag-me', hz('你', 'you')) : '') + (m.quotaImmune ? tag('ntag-gray', hz('主号', 'owner')) : '') +
    (from ? tag('ntag-gray', hz('接替 ', 'took over from ') + from.name, hz(from.name + ' 本周用掉的额度算在这个车位上', 'what ' + from.name + ' used this week counts against this seat')) : '') +
    (locks.manual ? tag('ntag-over', hz('已暂停', 'paused'), m.lock.reason || '') : '') +
    (m.integrityFlags7d > 0 ? tag('ntag-over', hz('风险 ', 'risk ') + m.integrityFlags7d, hz('近 7 天有异常记录，点开详情看说明', 'see the details')) : '');
}
// One quiet line under the name: seen when, on which account, on what. Region and device tags are in the details.
function homeAbout(m, d) {
  const p = m.presence || (m.online ? 'online' : 'offline');
  const seen = m.lastSeenAt ? (p === 'online' ? hz('在线 ', 'online ') : p === 'idle' ? hz('闲置 ', 'idle ') : hz('离线 ', 'offline ')) + fmtAgo(m.lastSeenAt) : hz('还没连上', 'not connected yet');
  const acct = m.accountStatus === 'verified' ? '<span class="is-good">' + esc(hz('✓ 家庭号', '✓ family')) + '</span>'
    : m.accountStatus === 'mismatch' ? '<span class="is-warn">' + esc(hz('在用自己的号', 'on own account')) + '</span>'
    : m.accountStatus === 'unknown' ? '<span>' + esc(hz('账号待确认', 'account unchecked')) + '</span>' : '';
  const dev = [m.lastPlatform, homeTry(() => regionName(m.lastCountry)), m.lastDeviceTag, m.deviceCount > 1 ? hz('共 ' + m.deviceCount + ' 台', m.deviceCount + ' devices') : ''].filter(Boolean).join(' · ');
  return '<div class="hm-sub"><span class="hm-live is-' + p + '">' + esc(seen) + '</span>' + acct + (m.lastPlatform ? '<span class="hm-os" title="' + esc(dev) + '">' + esc(m.lastPlatform) + '</span>' : '') + homeTry(() => renderClientStateTag(m, d)) + '</div>';
}
// The details' own frame: whose they are, and the two halves of them. What is inside comes from loadMemberDetail.
function homeDetail(m, beside) {
  const tab = (id, txt) => '<button type="button" data-hm-tab="' + id + '"' + (homeTab === id ? ' class="active"' : '') + '>' + esc(txt) + '</button>';
  return '<div class="hm-detail-box is-' + homeTab + '"><div class="hm-detail-bar">' +
    (beside ? '<b>' + esc(m.name) + '</b><span>' + esc(m.id === myMemberId ? hz('你自己的用量', 'your own use') : hz('TA 一个人的用量', 'this member only')) + '</span>' : '') +
    '<div class="seg-group">' + tab('info', hz('用量和设备', 'Use and devices')) + tab('calc', hz('怎么算的', 'How it adds up')) + '</div>' +
    (beside ? '<button type="button" class="btn hm-close" data-hm="close">' + esc(hz('返回全车', 'Back to everyone')) + '</button>' : '') +
    '</div><div class="hm-detail" id="detail-cell-' + esc(m.id) + '"></div></div>';
}
// Whoever is looking first (the owner stays last), then by how much of the share is used.
function homeOrder(d) {
  const score = (m) => (m.quotaImmune ? -1 : m.id === myMemberId ? 1e9 : Math.max(...HOME_POOLS.map(([k]) => { const p = m.subscriptionUsage && m.subscriptionUsage[k]; return p && p.available && p.memberQuotaPct > 0 ? p.memberPoolPct / p.memberQuotaPct : 0; })));
  return ownerLast(d.members || []).map((m, i) => ({ m, i })).sort((a, b) => (score(b.m) - score(a.m)) || (a.i - b.i)).map((x) => x.m);
}
// Above the right column: whose figures stand there now. The whole family, or one member in their own colour.
function homeView(d) {
  const pill = (id, name, color) => {
    const on = (expandedMemberId || '') === id;
    return '<button type="button" data-hm-view="' + esc(id) + '" aria-pressed="' + on + '"' + (color ? ' style="--who:' + esc(color) + '"' : '') + (on ? ' class="on"' : '') + '>' + (color ? '<span class="dot" style="background:' + esc(color) + '"></span>' : '') + esc(name) + '</button>';
  };
  return '<span>' + esc(hz('正在看', 'Showing')) + '</span>' + pill('', hz('全车', 'Everyone'), '') + homeOrder(d).map((m) => pill(m.id, m.name, m.color)).join('');
}
function homePeople(d) {
  const range = homeTry(() => document.getElementById('rangeLabel').textContent);
  const beside = homeBeside();
  const rows = homeOrder(d).map((m) => {
    const open = expandedMemberId === m.id;
    const u = m.subscriptionUsage || {};
    const top = m.topModels && m.topModels[0];
    const from = homeTry(() => sourceParts(m.sources)) || []; // names only; how much of each is in the title
    const parts = from.map((x) => x.slice(0, x.lastIndexOf(' '))).join('/');
    return '<li class="hm-person' + (m.id === myMemberId ? ' is-me' : '') + (open ? ' is-open' : '') + '" style="--who:' + esc(m.color) + '"><div class="hm-person-row" data-member-id="' + esc(m.id) + '">' +
      '<div class="hm-who"><div class="hm-name"><span class="dot" style="background:' + esc(m.color) + '"></span><b>' + esc(m.name) + '</b>' + homeTags(m, d) + homeTry(() => renderDeviceLagChip(m, d)) + '</div>' + homeAbout(m, d) + '</div>' +
      homeCell(u.gemini, m, 'gemini') + homeCell(u.thirdParty, m, 'thirdParty') +
      '<div class="hm-use" title="' + esc(hz('金额按公开单价折算，不用付', 'cost at list prices; nobody pays it')) + '"><b>' + esc(m.usedTokens > 0 ? homeTry(() => fmtTok(m.usedTokens)) : '0') + '</b><small>' + esc((m.steps || 0) + hz(' 轮 · ', ' turns · ') + homeTry(() => fmtUsd(m.usedUsd || 0))) + '</small></div>' +
      '<div class="hm-use is-model" title="' + esc(from.join(' · ')) + '"><b>' + esc(top ? top.model : '—') + '</b><small>' + esc([top && m.topModels.length > 1 && top.sharePct !== undefined ? hz('占 ', '') + top.sharePct + '%' : '', parts].filter(Boolean).join(' · ')) + '</small></div>' +
      '<button type="button" class="btn hm-open" aria-expanded="' + open + '" aria-label="' + esc(m.name + ' ' + hz('详情', 'details')) + '">' + esc(open ? (beside ? hz('正在看', 'Showing') : hz('收起', 'Close')) : hz('详情', 'Details')) + HOME_CHEV + '</button></div>' +
      (m.id === myMemberId && !homePicking ? homeMine(m, d) : '') +
      (open && !beside ? homeDetail(m, false) : '') + '</li>';
  }).join('');
  return '<div class="hm-people-head"><span>' + esc(hz('成员', 'Member')) + '</span><span>' + FAM_ICON_SVG.gemini + esc(hz('Gemini 本周', 'Gemini, week')) + '</span><span>' + FAM_ICON_SVG.claude + esc(hz('Claude 本周', 'Claude, week')) + '</span><span>' +
    esc('Tokens' + (range ? hz('（' + range + '）', ' (' + range + ')') : '')) + '</span><span>' + esc(hz('主要模型', 'Main model')) + '</span><span></span></div><ul>' + rows + '</ul>';
}
// The list, in place of the upstream table. Details that are open keep their element, and with it what they show.
function renderHomePeople(d) {
  const box = document.getElementById('homePeople');
  if (!box || !homeOn(d)) return false;
  homePut('homeStats', homeStats(d));
  homePut('homeView', homeView(d));
  const beside = homeBeside();
  const hint = document.getElementById('rulesLine');
  if (hint) hint.textContent = beside ? hz('点任意一行，右边看详情', 'Click a row for the details') : hz('点任意一行看详情', 'Tap a row for the details');
  const m = expandedMemberId ? d.members.find((x) => x.id === expandedMemberId) : null;
  const html = homePeople(d);
  const side = m && beside ? homeDetail(m, true) : '';
  if (html === homeHtml.people && side === homeHtml.side && box.firstChild) return true;
  const id = m && 'detail-cell-' + m.id;
  const was = id ? document.getElementById(id) : null;
  const act = document.activeElement;
  const row = act && box.contains(act) && act.classList.contains('hm-open') ? act.closest('.hm-person-row').getAttribute('data-member-id') : '';
  if (html !== homeHtml.people || !box.firstChild) box.innerHTML = html;
  const pane = document.getElementById('homeMember');
  if (pane && side !== homeHtml.side) {
    pane.innerHTML = side;
    pane.hidden = !side;
    pane.style?.setProperty('--who', m ? m.color : '');
    document.getElementById('app')?.classList.toggle('has-member', Boolean(side));
  }
  homeHtml.people = html;
  homeHtml.side = side;
  const now = id ? document.getElementById(id) : null;
  if (was && now && was !== now && was.firstChild) now.replaceWith(was);
  if (row) box.querySelector('.hm-person-row[data-member-id="' + row + '"] .hm-open')?.focus({ preventScroll: true });
  return true;
}
// The details beside the list must be in sight after a click further down.
function homeShowSide() {
  const side = document.getElementById('homeSide');
  if (homeBeside() && side && side.getBoundingClientRect().top < 0) side.scrollIntoView({ block: 'start', behavior: 'smooth' });
}
homeSideMq?.addEventListener?.('change', () => { if (lastBoardData) renderHomePeople(lastBoardData); });

// --- when and on what ---
function homeStats(d) {
  const s = d.summary || {};
  const tb = d.tokensBreakdown || {};
  const delta = d.comparison && d.comparison.deltaUsdPct;
  const range = homeTry(() => document.getElementById('rangeLabel').textContent);
  const item = (name, val, sub, tip) => '<div title="' + esc(tip || '') + '"><span>' + esc(name) + '</span><b>' + esc(val) + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</b></div>';
  return '<div class="hm-stats">' +
    item(hz('全车 · ', 'Everyone · ') + range + ' Tokens', fmtTok(s.totalTokens || 0), delta === null || delta === undefined ? '' : (delta > 0 ? '+' : '') + Math.round(delta) + '%', delta === null || delta === undefined ? '' : hz('和上一段相比', 'compared with the period before')) +
    item(hz('对话轮次', 'Turns'), String(s.totalSteps || 0), '', homeTry(() => sourceParts(tb, 'SharePct').join(' · '))) +
    item(hz('参考金额（不用付）', 'Reference cost'), fmtUsd(s.totalUsd || 0), '', hz('按公开单价折算', 'at list prices, nobody pays it')) +
    item(hz('缓存命中', 'Cache hits'), tb.totalTokens > 0 ? (tb.cacheHitPct || 0) + '%' : '—', '', tb.cacheSavedUsd > 0 ? hz('相当于省 ', 'saves ') + fmtUsd(tb.cacheSavedUsd) : '') + '</div>';
}
function homeTrend(d) {
  const key = homeTrendPool;
  const pool = (((d.members || []).find((m) => m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].available) || {}).subscriptionUsage || {})[key];
  const start = Number(pool?.cycleStartMs) || Date.now() - 6 * 864e5;
  const days = [];
  for (let t = start + 3600000; t <= Date.now() + 1000; t += 864e5) days.push(homeDayKey(t, d));
  const today = homeDayKey(Date.now(), d);
  if (days.indexOf(today) === -1) days.push(today);
  const gone = days.length;
  // What is left of the week, up to the day Google resets it (not always seven days: it may have filled up early).
  const end = Number(pool && pool.resetAt) || start + 7 * 864e5;
  for (let t = Date.now() + 864e5; homeDayKey(t, d) <= homeDayKey(end, d); t += 864e5) days.push(homeDayKey(t, d));
  const list = ownerLast(d.members || []).filter((m) => m.subscriptionUsage && m.subscriptionUsage[key] && m.subscriptionUsage[key].daily);
  const of = (m, k) => Number(m.subscriptionUsage[key].daily[k]) || 0;
  const totals = days.map((k) => list.reduce((s, m) => s + of(m, k), 0));
  const max = Math.max(1, ...totals);
  const cols = days.map((k, i) => '<div class="hm-day' + (k === today ? ' is-today' : i >= gone ? ' is-ahead' : '') + '"><span class="hm-day-num">' + (totals[i] > 0 ? homePct(totals[i]) : '') + '</span><div class="hm-day-bar" style="height:' + Math.max(totals[i] > 0 ? 3 : 0, (totals[i] / max) * 100).toFixed(1) + '%">' +
    list.filter((m) => of(m, k) > 0).map((m) => '<span style="flex:' + of(m, k) + ' 0 0;background:' + esc(m.color) + '" title="' + esc(m.name + ' ' + homePct(of(m, k))) + '"></span>').join('') + '</div><span class="hm-day-lbl">' + esc(k === today ? hz('今天', 'today') : k.slice(5).replace('-', '/')) + '</span></div>').join('');
  const tabs = '<div class="seg-group">' + HOME_POOLS.map(([k, n]) => '<button type="button" data-hm-trend="' + k + '"' + (k === key ? ' class="active"' : '') + '>' + n + '</button>').join('') + '</div>';
  const legend = list.filter((m) => days.some((k) => of(m, k) > 0)).map((m) => '<span><i class="dot" style="background:' + esc(m.color) + '"></i>' + esc(m.name) + '</span>').join('');
  return '<div class="panel-card"><div class="panel-head"><h2 class="panel-h2">' + esc(hz('全车每天用掉多少额度', 'Quota everyone used each day')) + '</h2>' + tabs + '</div><div class="panel-body">' +
    (legend ? '<div class="hm-days">' + cols + '</div><div class="hm-legend">' + legend + '</div>' : '<p class="hm-note">' + esc(hz('这周还没人用 ' + homeFam(key) + '。', 'Nobody has used ' + homeFam(key) + ' this week.')) + '</p>') + '</div></div>';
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

// Boards that do not read the owner's quota, and boards without members yet, keep the upstream layout.
const homeOn = (d) => Boolean(d && d.summary && d.summary.quotaMode === 'subscription' && d.members && d.members.length);
function homePut(id, html) {
  const el = document.getElementById(id);
  if (!el || (homeHtml[id] === html && el.firstChild)) return;
  homeHtml[id] = html;
  el.innerHTML = html;
}
function renderHome(d) {
  document.getElementById('app')?.classList.toggle('is-sub', homeOn(d));
  if (!homeOn(d)) return;
  // Only the owner gets these (script-evidence.mjs): the server cannot read the quota, a day that does not add up.
  const notes = ownerNotes(d);
  homePut('home', notes + '<section class="hm-card"><div class="hm-cars">' + HOME_POOLS.map(([k, n, i]) => homeCarPool(k, n, i, d)).join('') + '</div></section>');
  const models = document.querySelector?.('[data-i18n="modelTitle"]');
  if (models) models.textContent = hz('全车用了哪些模型', 'Models everyone used');
  homePut('homeWho', homeWho(d));
  homePut('homeDays', homeTrend(d));
  homePut('homeRules', homeFold('rules', homeRoomy(), esc(hz('额度是怎么算的', 'How it is counted')), '', homeRules(d)));
}
function openHomeMember(id) {
  if (expandedMemberId !== id) toggleMemberExpand(id);
  if (!homeBeside()) document.querySelector('.hm-person-row[data-member-id="' + id + '"]')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

document.getElementById('app')?.addEventListener('toggle', (e) => {
  const id = e.target && e.target.getAttribute && e.target.getAttribute('data-hm-fold');
  if (id) homeFolds[id] = e.target.open;
}, true);
document.getElementById('app')?.addEventListener('click', (e) => {
  const el = e.target.closest('[data-hm],[data-hm-me],[data-hm-copy],[data-hm-trend],[data-hm-open],[data-hm-tab],[data-hm-part],[data-hm-view]');
  if (!el || !lastBoardData) return;
  const at = (n) => el.getAttribute(n);
  if (at('data-hm-me')) {
    myMemberId = at('data-hm-me');
    homePicking = false;
    try { localStorage.setItem('agf_me_id', myMemberId); } catch {}
    renderBoard(lastBoardData);
  } else if (at('data-hm') === 'pick') {
    homePicking = true;
    renderBoard(lastBoardData);
  } else if (at('data-hm') === 'guide') {
    openGuideModal();
  } else if (at('data-hm-copy')) {
    copyText(at('data-hm-copy')).then((ok) => { if (ok !== false) showToast(hz('已复制，到终端里粘贴运行', 'Copied. Paste it in a terminal.')); });
  } else if (at('data-hm-trend')) {
    homeTrendPool = at('data-hm-trend');
    homePut('homeDays', homeTrend(lastBoardData));
  } else if (el.hasAttribute('data-hm-view')) {
    const id = at('data-hm-view') || expandedMemberId;
    if (id && (!at('data-hm-view') || id !== expandedMemberId)) toggleMemberExpand(id);
  } else if (at('data-hm') === 'evidence') {
    openEvidence();
  } else if (at('data-hm') === 'evidence-ack') {
    ackEvidence();
  } else if (at('data-hm') === 'close') {
    if (expandedMemberId) toggleMemberExpand(expandedMemberId);
  } else if (at('data-hm-tab')) {
    homeTab = at('data-hm-tab');
    renderHomePeople(lastBoardData);
  } else if (at('data-hm-part')) {
    document.getElementById('homeSide').setAttribute('data-part', at('data-hm-part'));
    document.querySelectorAll('#homeParts button').forEach((b) => b.classList.toggle('active', b === el));
  } else if (at('data-hm-open')) {
    openHomeMember(at('data-hm-open'));
  }
});
// The menu closes when something else is clicked.
document.addEventListener('click', (e) => {
  const menu = document.getElementById('topMenu');
  if (menu && menu.open && !menu.contains(e.target)) menu.open = false;
});
`;
