// 证据与对账 in the owner's console (family branch, 2026-12-22): what happened before the master account stopped
// answering, the daily reconciliation of the Gemini pool, and what is kept of members who were deleted. Also the notes about
// them on the owner's own page (script-home.mjs puts them on top).
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_EVIDENCE = `// --- Evidence ---
let evidenceData = null;
const EV_NL = String.fromCharCode(10);
const EV_KINDS = {
  tos: ['违规封停', 'blocked for terms of service'], verify: ['要求验证身份', 'asked to verify the account'], ineligible: ['提示没有使用资格', 'not eligible'],
  denied: ['拒绝访问（403）', 'access denied (403)'], signin: ['登录失效', 'signed out'], network: ['网络不通', 'network'], other: ['原因不明', 'unknown'], manual: ['手动存证', 'kept by hand'],
};
const EV_BLOCKED = ['tos', 'verify', 'ineligible', 'denied'];
const evKind = (k) => (EV_KINDS[k] || EV_KINDS.other)[lang === 'zh' ? 0 : 1];
// Beijing time, like all evidence.
function evTime(ms) {
  if (!ms) return '—';
  const d = new Date(Number(ms) + 8 * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
}
const evSpan = (a, b) => evTime(a) + '–' + (evTime(a).slice(0, 5) === evTime(b).slice(0, 5) ? evTime(b).slice(6) : evTime(b));
function evUse(u) {
  const parts = [];
  if (u.gemini > 0) parts.push('Gemini $' + u.gemini);
  if (u.claude > 0) parts.push('Claude $' + u.claude);
  return u.name + (parts.length ? hz('（', ' (') + parts.join(hz('，', ', ')) + hz('）', ')') : '');
}
function evAccount(s) {
  return s === 'verified' ? hz('家庭号', 'family account') : s === 'mismatch' ? hz('别的号', 'another account') : hz('没认出来', 'not recognised');
}
const EV_CAUTION = () => hz('先后顺序只说明谁最后用过，不等于是 TA 弄封的：Google 可能过几天才处理。更有分量的是改过客户端、关过拦截、无人认领的用量。',
  'The order only shows who used it last, not who caused it: Google may act days later. Tampering and unclaimed usage weigh more.');
function evOddities(e) {
  const out = [];
  for (const x of e.events || []) out.push(evTime(x.at) + ' ' + x.name + ' ' + x.device + hz('：', ': ') + x.text);
  for (const x of e.unclaimed || []) out.push(evSpan(x.start, x.end) + ' ' + (x.label || '') + hz(' 掉了 ', ' fell ') + x.dropPct + hz('%，没人上报', '%, reported by nobody'));
  for (const x of e.suspectDays || []) out.push(x.day + hz(' 对账多出 ', ' reconciliation: ') + (Math.round((x.drop - x.expected) * 10) / 10) + hz(' 点', ' points too many'));
  return out;
}
// The text to paste somewhere (short, no addresses) or to file (everything).
function evidenceText(x, full) {
  const e = x.evidence || {};
  const lines = [];
  lines.push(hz('【账号存证】', '[Account record] ') + evKind(x.kind) + hz('，时间都是北京时间', ', times in UTC+8'));
  if (x.kind !== 'manual') {
    lines.push(hz('最后一次正常读到额度：', 'Last good reading: ') + evTime(x.lastOkAt) + hz('；从 ', '; failing since ') + evTime(x.startedAt) + hz(' 起读不到', '') + (x.endedAt ? hz('，', ', back at ') + evTime(x.endedAt) + hz(' 恢复', '') : ''));
  } else lines.push(hz('存证时间：', 'Kept at: ') + evTime(x.startedAt));
  for (const m of x.errors || []) lines.push((m.kind === 'note' ? hz('备注：', 'Note: ') : hz('Google 的原话：', 'In its own words: ')) + m.text);
  lines.push('', hz('最后使用的顺序（最晚的在前）：', 'Last use, latest first:'));
  (e.lastUsers || []).forEach((u, i) => lines.push((i + 1) + '. ' + u.name + '  ' + evSpan(u.from, u.to) + (u.exact ? '' : hz('（只精确到小时）', ' (to the hour)')) + '  ' + u.devices.join(' ') + '  ' + u.models.join(hz('、', ', '))));
  if (!(e.lastUsers || []).length) lines.push(hz('前 72 小时没有人上报用量', 'Nobody reported any usage in the 72 hours before'));
  const segs = (e.segments || []).slice().reverse();
  lines.push('', hz('谁在用（10 分钟一格，最晚的在前）：', 'Who was using it, latest first:'));
  for (const s of full ? segs : segs.slice(0, 15)) lines.push(evSpan(s.from, s.to) + '  ' + s.users.map(evUse).join(hz('、', ', ')));
  if (!segs.length) lines.push(hz('（没有 10 分钟记录，看下面的每小时明细）', '(no ten-minute records)'));
  else if (!full && segs.length > 15) lines.push(hz('……更早的还有 ' + (segs.length - 15) + ' 段', '… and ' + (segs.length - 15) + ' earlier'));
  const odd = evOddities(e);
  lines.push('', hz('异常记录：', 'Out of the ordinary:'));
  lines.push(...(odd.length ? odd : [hz('没有（没人改客户端、关拦截，也没有无人认领的用量）', 'none')]));
  if (full) {
    lines.push('', hz('每个人的设备：', 'Devices:'));
    for (const p of e.people || []) {
      lines.push('· ' + p.name + (p.devices.length ? '' : hz('：没有登记的设备', ': no device')));
      for (const d of p.devices) {
        lines.push('    ' + d.tag + ' ' + d.platform + ' ' + d.client + hz('，最后联络 ', ', last seen ') + evTime(d.lastSeen) + (d.note ? hz('；', '; ') + d.note : ''));
        for (const a of d.accounts) lines.push('      ' + evSpan(a.from, a.to) + hz(' 登的是', ' ') + evAccount(a.status));
        for (const a of d.addresses) lines.push('      IP ' + a.ip + ' ' + [a.country, a.city].filter(Boolean).join(' ') + '  ' + evSpan(a.from, a.to));
      }
    }
    lines.push('', hz('每小时明细：', 'By hour:'), [hz('小时', 'hour'), hz('成员', 'member'), hz('设备', 'device'), hz('来源', 'source'), hz('模型', 'model'), hz('轮次', 'turns'), 'tokens', '$'].join('\\u0009'));
    for (const h of e.hours || []) lines.push([evTime(h.hour), h.name, h.device, h.source, h.model, h.steps, h.tokens, h.usd].join('\\u0009'));
  }
  lines.push('', EV_CAUTION(), hz('看板 ', 'Kept by the board at ') + evTime(e.builtAt) + hz(' 自动记录，永久保留。', '.'));
  return lines.join(EV_NL);
}
function removedText(r) {
  const tag = (id) => '#' + String(id || '').slice(-4);
  const m = r.member || {};
  const lines = [hz('【已删除成员的存档】', '[Removed member] ') + r.name, hz('加入 ', 'joined ') + evTime(m.joinedAt) + hz('，删除 ', ', removed ') + evTime(r.removedAt) + hz('，最后联络 ', ', last seen ') + evTime(m.lastSeenAt), '', hz('设备：', 'Devices:')];
  for (const d of r.devices || []) lines.push(tag(d.device_id) + ' ' + (d.platform || '') + ' ' + (d.client_kind || '') + ' ' + (d.client_version || '') + '  ' + evSpan(d.first_seen_at, d.last_seen_at));
  lines.push('', hz('登录账号：', 'Accounts:'));
  for (const a of r.accounts || []) lines.push(tag(a.device_id) + '  ' + evSpan(a.first_at, a.last_at) + '  ' + evAccount(a.status));
  lines.push('', 'IP' + hz('：', ':'));
  for (const a of r.addresses || []) lines.push(tag(a.device_id) + '  ' + a.ip + ' ' + [a.country, a.city].filter(Boolean).join(' ') + '  ' + evSpan(a.first_at, a.last_at));
  lines.push('', hz('异常记录：', 'Events:'));
  for (const x of r.events || []) lines.push(evTime(x.detected_at) + '  ' + tag(x.device_id) + '  ' + x.summary);
  lines.push('', hz('每小时明细：', 'By hour:'));
  for (const h of r.hours || []) lines.push([evTime(h.hour), tag(h.device_id), h.source, h.model, h.steps, h.tokens, h.usd].join('\\u0009'));
  return lines.join(EV_NL);
}
function saveText(name, text) {
  const url = URL.createObjectURL(new Blob([String.fromCharCode(0xFEFF) + text], { type: 'text/plain;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function incidentItem(x, idx) {
  const e = x.evidence;
  const bad = EV_BLOCKED.indexOf(x.kind) !== -1;
  const title = x.kind === 'manual' ? evTime(x.startedAt) + ' ' + evKind(x.kind)
    : evTime(x.startedAt) + hz(' 起读不到额度：', ' quota unreadable: ') + evKind(x.kind) + (x.endedAt ? hz('，' + evTime(x.endedAt) + ' 恢复', ', back at ' + evTime(x.endedAt)) : hz('，还没恢复', ', still going on'));
  const quotes = (x.errors || []).map((m) => '<div class="ev-quote mono">' + esc(m.text) + '</div>').join('');
  if (!e) return '<details class="ev-item"><summary>' + esc(title) + '</summary>' + quotes + '</details>';
  const odd = evOddities(e);
  const users = (e.lastUsers || []).map((u, i) => '<tr><td>' + (i + 1) + '</td><td><b>' + esc(u.name) + '</b></td><td class="mono">' + esc(evSpan(u.from, u.to)) + (u.exact ? '' : esc(hz('（到小时）', ' (hour)'))) + '</td><td class="mono">' + esc(u.devices.join(' ')) + '</td><td>' + esc(u.models.join(hz('、', ', '))) + '</td></tr>').join('');
  const segs = (e.segments || []).slice().reverse().map((s) => '<tr><td class="mono">' + esc(evSpan(s.from, s.to)) + '</td><td>' + esc(s.users.map(evUse).join(hz('、', ', '))) + '</td></tr>').join('');
  const people = (e.people || []).map((p) => '<tr><td><b>' + esc(p.name) + '</b></td><td>' + (p.devices.length ? p.devices.map((d) => '<div><span class="mono">' + esc(d.tag + ' ' + d.platform + ' ' + d.client) + '</span>' + esc(d.note ? hz('：', ': ') + d.note : '') +
    (d.addresses.length ? '<br><span class="ev-ip mono">' + esc(d.addresses.slice(0, 4).map((a) => a.ip + ' ' + [a.country, a.city].filter(Boolean).join(' ')).join(hz('；', '; '))) + '</span>' : '') + '</div>').join('') : esc(hz('没有登记的设备', 'no device'))) + '</td></tr>').join('');
  return '<details class="ev-item' + (bad ? ' is-bad' : '') + '"' + (bad && !x.ackedAt ? ' open' : '') + '><summary>' + esc(title) + '</summary>' +
    (quotes ? '<h5>' + esc(x.kind === 'manual' ? hz('备注', 'Note') : hz('Google 的原话', 'In its own words')) + '</h5>' + quotes : '') +
    (x.lastOkAt ? '<div class="ev-text">' + esc(hz('最后一次正常读到额度是 ', 'Last good reading: ') + evTime(x.lastOkAt)) + '</div>' : '') +
    '<h5>' + esc(hz('最后使用的顺序（最晚的在前）', 'Last use, latest first')) + '</h5>' +
    (users ? '<table><thead><tr><th></th><th>' + esc(hz('成员', 'Member')) + '</th><th>' + esc(hz('最后使用', 'Last use')) + '</th><th>' + esc(hz('设备', 'Device')) + '</th><th>' + esc(hz('模型', 'Model')) + '</th></tr></thead><tbody>' + users + '</tbody></table>' : '<div class="ev-text">' + esc(hz('前 72 小时没有人上报用量。', 'Nobody reported any usage in the 72 hours before.')) + '</div>') +
    '<h5>' + esc(hz('前 72 小时谁在用（10 分钟一格）', 'Who was using it, by ten minutes')) + '</h5>' +
    (segs ? '<div class="ev-scroll"><table><tbody>' + segs + '</tbody></table></div>' : '<div class="ev-text">' + esc(hz('这段时间没有 10 分钟记录，导出里有每小时明细。', 'No ten-minute records; the export has the hours.')) + '</div>') +
    '<h5>' + esc(hz('异常记录', 'Out of the ordinary')) + '</h5><div class="ev-text' + (odd.length ? ' is-warn' : '') + '">' + (odd.length ? odd.map(esc).join('<br>') : esc(hz('没有。没人改客户端、关拦截，也没有无人认领的用量。', 'None.'))) + '</div>' +
    '<h5>' + esc(hz('每个人的设备', 'Devices')) + '</h5><table><tbody>' + people + '</tbody></table>' +
    '<div class="ev-text">' + esc(EV_CAUTION()) + '</div>' +
    '<div class="ev-actions"><button type="button" class="btn btn-sm btn-primary" data-ev-copy="' + idx + '">' + esc(hz('复制证据（不含 IP）', 'Copy (without addresses)')) + '</button><button type="button" class="btn btn-sm" data-ev-save="' + idx + '">' + esc(hz('导出全部明细', 'Export everything')) + '</button></div></details>';
}
function dailyRows(list) {
  const why = (u) => u.name + (u.tag ? ' ' + u.tag : '') + (u.kind === 'no-device' ? hz('（没装客户端）', ' (no client)') : u.kind === 'other-account' ? hz('（登的是别的号）', ' (another account)') : u.kind === 'unsynced' ? hz('（那天的用量一直没传上来）', ' (never sent that day)') : hz('（没联络看板）', ' (out of touch)'));
  return list.map((d) => {
    const extra = d.drop === null ? null : Math.round((d.drop - d.expected) * 10) / 10;
    const word = { ok: hz('对得上', 'adds up'), suspect: hz('可疑', 'suspicious'), wait: hz('偏多，等设备同步', 'too much; waiting for devices'), gaps: hz('读数不全，不判', 'readings missing') }[d.status] || d.status;
    return '<tr' + (d.status === 'suspect' ? ' class="is-flag"' : '') + '><td class="mono">' + esc(d.day.slice(5)) + '</td><td class="mono">' + (d.drop === null ? '—' : d.drop + '%') + '</td><td class="mono" title="' + esc((d.used || []).map((u) => u.name + ' ' + u.pct + '%').join(' · ')) + '">' + d.expected + '%</td><td class="mono">' + (extra === null ? '—' : (extra > 0 ? '+' : '') + extra) + '</td><td>' + esc(word) +
      (d.status === 'suspect' ? '<br>' + esc((d.unaccounted || []).length ? hz('不能排除：', 'Cannot be ruled out: ') + d.unaccounted.map(why).join(hz('、', ', ')) : hz('在册的设备都同步过，更像是没登记的设备在用', 'Every known device synced: more like one the board does not know')) : '') + '</td></tr>';
  }).join('');
}
function renderEvidence() {
  const box = document.getElementById('adminEvidence');
  const gone = document.getElementById('adminRemoved');
  if (!box || !evidenceData) return;
  const list = evidenceData.incidents || [];
  const day = evidenceData.daily || { days: [] };
  const w = day.week;
  const quiet = hz('主号一直正常。', 'The master account has been fine.') + (evidenceData.blips ? hz('近 30 天有 ' + evidenceData.blips + ' 次短暂读不到，都自己恢复了。', ' ' + evidenceData.blips + ' short interruptions in 30 days.') : '');
  box.innerHTML = '<div class="device-health-box"><div class="dh-head"><div><span class="dh-title">' + esc(hz('账号存证', 'Account record')) + '</span></div><button type="button" class="btn btn-sm" data-ev-now>' + esc(hz('现在存证一份', 'Keep a record now')) + '</button></div>' +
      '<div class="ev-text">' + esc(hz('服务器读不到主号额度时，会记下 Google 的原话；像是封号就自动保存前 72 小时谁在用。车友自己的号出事，也可以手动存一份。', 'When the quota cannot be read, the reason is noted; if it looks like a block, the 72 hours before are kept.')) + '</div>' +
      (list.some((x) => x.kind !== 'manual') ? '' : '<div class="ev-text">' + esc(quiet) + '</div>') + list.map(incidentItem).join('') + '</div>' +
    '<div class="device-health-box"><div class="dh-head"><div><span class="dh-title">' + esc(hz('每日对账（Gemini）', 'Daily reconciliation (Gemini)')) + '</span>' +
      (w ? '<span class="dh-summary ' + (w.suspect ? 'is-bad' : 'is-ok') + '">' + esc(hz('近 ' + w.days + ' 天：掉了 ' + w.drop + '%，按上报该掉 ' + w.expected + '%', w.days + ' days: lost ' + w.drop + '%, expected ' + w.expected + '%') + (w.suspect ? hz('，累计可疑', ', suspicious') : hz('，对得上', ', adds up'))) + '</span>' : '') + '</div></div>' +
      '<div class="ev-text">' + esc(hz('比较每天实际掉的额度，和按大家上报的用量该掉多少。一天多掉 ' + day.minPct + ' 点且超过三成就标可疑，可能有人没装客户端在用。只是嫌疑，不算进任何人的份额；Claude 样本太少，不对账。', 'What the pool lost each day against what the reported usage should have cost. A suspicion only; nobody is charged.')) + '</div>' +
      (day.everyDay ? '<div class="ev-text is-warn">' + esc(hz('最近几乎每天都多掉，更可能是 Google 调整了额度，而不是有人偷用。', 'Nearly every day is over: more likely Google changed the quota.')) + '</div>' : '') +
      (day.days.length ? '<table><thead><tr><th>' + esc(hz('日期', 'Day')) + '</th><th>' + esc(hz('实际掉', 'Lost')) + '</th><th>' + esc(hz('按上报该掉', 'Expected')) + '</th><th>' + esc(hz('多出', 'Extra')) + '</th><th>' + esc(hz('结论', 'Verdict')) + '</th></tr></thead><tbody>' + dailyRows(day.days.slice(0, 14)) + '</tbody></table>' : '<div class="ev-text">' + esc(hz('还没有完整的一天，明天开始有结果。', 'No full day yet.')) + '</div>') + '</div>';
  const removed = evidenceData.removed || [];
  if (gone) gone.innerHTML = '<div class="device-health-box"><div class="dh-head"><div><span class="dh-title">' + esc(hz('已删除成员的存档', 'Removed members')) + '</span></div></div>' +
    (removed.length ? '<table><tbody>' + removed.map((r) => '<tr><td><b>' + esc(r.name) + '</b></td><td class="mono">' + esc(evTime(r.removedAt) + hz(' 删除', ' removed')) + '</td><td><button type="button" class="btn btn-sm" data-ev-removed="' + esc(r.id) + '">' + esc(hz('导出', 'Export')) + '</button></td></tr>').join('') + '</tbody></table>'
      : '<div class="ev-text">' + esc(hz('还没有。以后删除成员前会先存档，保留 400 天。', 'None. Members are filed before they are deleted and kept 400 days.')) + '</div>') + '</div>';
}
async function loadEvidence() {
  try {
    evidenceData = await adminReq('/api/admin/evidence');
    renderEvidence();
  } catch { /* the rest of the console works without it */ }
}
document.getElementById('pane-evidence').addEventListener('click', async (e) => {
  const el = e.target.closest('[data-ev-now],[data-ev-copy],[data-ev-save],[data-ev-removed]');
  if (!el) return;
  try {
    if (el.hasAttribute('data-ev-now')) {
      await withBtnLoading(el, async () => { await adminReq('/api/admin/evidence', { method: 'POST', body: '{}' }); await loadEvidence(); });
      showToast(hz('已保存前 72 小时的记录', 'Kept the last 72 hours'));
    } else if (el.hasAttribute('data-ev-removed')) {
      const r = await adminReq('/api/admin/removed-members/' + encodeURIComponent(el.getAttribute('data-ev-removed')));
      saveText('removed-' + r.name + '.txt', removedText(r));
    } else {
      const save = el.hasAttribute('data-ev-save');
      const x = evidenceData.incidents[Number(el.getAttribute(save ? 'data-ev-save' : 'data-ev-copy'))];
      if (save) saveText('account-record-' + evTime(x.startedAt).replace(' ', '-').replace(':', '') + '.txt', evidenceText(x, true));
      else { await copyText(evidenceText(x, false)); showToast(hz('证据已复制', 'Copied')); }
    }
  } catch (err) {
    showToast(err.message || String(err), 'err');
  }
});

// --- The owner's own page: only what needs a look ---
function ownerNotes(d) {
  const x = d.accountIncident;
  const s = d.dailySuspect;
  const reader = Number(d.serverReaderAt) || 0;
  const act = '<span class="hm-alert-act"><button type="button" class="btn btn-sm btn-primary" data-hm="evidence">' + esc(hz('看记录', 'Open')) + '</button><button type="button" class="btn btn-sm" data-hm="evidence-ack">' + esc(hz('知道了', 'Dismiss')) + '</button></span>';
  const note = (cls, title, body, more) => '<div class="hm-alert' + cls + '"><b>' + esc(title) + '</b><span>' + esc(body) + '</span>' + (more || '') + '</div>';
  let out = '';
  if (x && !(x.acked && x.endedAt)) {
    const since = evTime(x.startedAt) + hz(' 起读不到额度。', ' on. ');
    const said = x.error ? hz('Google 的原话：', 'It said: ') + x.error.slice(0, 200) + (x.error.length > 200 ? '…' : '') + ' ' : '';
    if (EV_BLOCKED.indexOf(x.kind) !== -1) out += note(' is-bad', x.endedAt ? hz('主号被 Google 拒绝过，现在恢复了', 'Google had turned the master account away; it is back') : hz('主号的 Antigravity 可能被停用了：', 'The master account may be blocked: ') + evKind(x.kind), since + said + hz('前 72 小时谁在用已经存证。', 'The 72 hours before are on record.'), act);
    else if (x.endedAt) out += note('', hz('主号有一阵读不到额度，现在恢复了', 'The master account could not be read for a while; it is back'), since + hz('当时的使用情况已经存证。', 'What happened before is on record.'), act);
    else if (x.kind === 'signin') out += note('', hz('主号在服务器上的登录失效了', 'The master account is signed out on the server'), since + hz('重新登录一次就好；要是登不上，可能是号被封了，前 72 小时谁在用已经存证。', 'Sign in again; if that fails it may be blocked.'), act);
    else out += note('', x.kind === 'network' ? hz('服务器连不上 Google', 'The server cannot reach Google') : hz('服务器读不到额度', 'The server cannot read the quota'), since + said + hz('份额先按车友设备的读数算，会粗一些。', 'Shares go by the devices of members meanwhile.'), x.kept ? act : '');
  } else if (!x && reader && Date.now() - reader > 35 * 60000) {
    out += note('', hz('服务器从 ' + homeWhen(reader) + ' 起没读到额度', 'The server has not read the quota since ' + homeWhen(reader)), hz('份额先按车友设备的读数算，会粗一些。读取程序可能没在运行。', 'Shares go by the devices of members meanwhile. The reader may not be running.'));
  }
  if (s) {
    const when = s.day ? s.day.slice(5) : hz('近 ' + s.days + ' 天', 'the last ' + s.days + ' days');
    out += note('', hz('对账：' + when + ' Gemini 多掉了 ', 'Reconciliation: ' + when + ', Gemini lost ') + (Math.round((s.drop - s.expected) * 10) / 10) + hz(' 点', ' points too many'),
      hz('实际掉了 ' + s.drop + '%，按大家上报的该掉 ' + s.expected + '%。' + (s.everyDay ? '几乎每天都多，更可能是 Google 调整了额度。' : '可能有人没装客户端在用，只是嫌疑，没算到任何人头上。'), 'Lost ' + s.drop + '%, expected ' + s.expected + '%. A suspicion only.'), act);
  }
  return out;
}
async function openEvidence() {
  pendingAdminTab = 'evidence';
  document.getElementById('adminBtn').click();
  if (hasAdminAuth()) activateAdminTab('evidence');
}
async function ackEvidence() {
  try {
    await adminReq('/api/admin/evidence/ack', { method: 'POST', body: '{}' });
    await fetchBoard({ silent: true });
    showToast(hz('提醒已收起，记录还在', 'Dismissed; the records stay'));
  } catch (err) {
    showToast(err.message || String(err), 'err');
  }
}
`;
