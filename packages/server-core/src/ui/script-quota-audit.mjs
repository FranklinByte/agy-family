// Unclaimed quota drops (family branch), in the owner's console under 设备状态: stretches where the family quota fell
// but reported usage cannot account for it, each with the evidence and a ready-to-paste text for the members' group.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_QUOTA_AUDIT = `// --- Unclaimed quota drops ---
const QA_NL = String.fromCharCode(10);
let quotaAuditTexts = [];

function quotaAuditKindClass(kind) {
  if (kind === 'reported' || kind === 'clean') return 'is-ok';
  if (kind === 'pending') return 'is-idle';
  return 'is-warn';
}

function quotaAuditEvidenceText(pool, s) {
  const lines = [];
  lines.push((lang === 'zh' ? '【额度核对】' : '[Quota check] ') + pool.label + (lang === 'zh' ? ' 周额度在 ' : ' weekly quota, ') +
    s.startText + ' – ' + s.endText + (lang === 'zh' ? ' 从 ' : ': ') + s.startPct + '% ' + (lang === 'zh' ? '掉到 ' : '→ ') + s.endPct + '%（-' + s.dropPct + '%）。');
  lines.push(lang === 'zh'
    ? '这段时间大家上报的用量只能解释约 ' + s.claimedPct + '%，约 ' + s.unclaimedPct + '% 没人认领。'
    : 'Reported usage explains about ' + s.claimedPct + '%; about ' + s.unclaimedPct + '% is unclaimed.');
  lines.push(lang === 'zh' ? '各人情况：' : 'Per member:');
  for (const p of s.people) {
    const devs = p.devices.length
      ? p.devices.map((d) => (d.platform || '') + ' ' + d.tag + ' ' + d.text).join('；')
      : (lang === 'zh' ? '没有登记的设备' : 'no registered device');
    lines.push('· ' + p.name + (p.leftAt ? (lang === 'zh' ? '（已下车）' : ' (left)') : '') + '：' + devs);
  }
  if (pool.rate) {
    lines.push(lang === 'zh'
      ? '换算依据：' + (pool.rate.basis === 'median' ? '最近 ' + pool.rate.samples + ' 段有人上报的用量' : '本周期平均') + '，每 $1 约等于 ' + pool.rate.pctPerUsd + '% 额度。'
      : 'Rate: about ' + pool.rate.pctPerUsd + '% per $1 (' + (pool.rate.basis === 'median' ? pool.rate.samples + ' reported stretches' : 'cycle average') + ').');
  }
  if (s.status === 'waiting') {
    lines.push(lang === 'zh' ? '（还有设备没同步到这段之后，结论可能会变）' : '(Some devices have not synced past this stretch yet.)');
  }
  return lines.join(QA_NL);
}

// Across every unclaimed stretch: where each member's devices were. A pattern (always on another account, or out of
// touch, exactly when quota disappears) is what is worth a conversation; the stretches below stay the evidence.
function quotaAuditByMember(data) {
  const rows = (data && Array.isArray(data.members)) ? data.members.filter((m) => m.stretches > 0) : [];
  if (!rows.length) return '';
  const cell = (n, pct) => n ? n + (lang === 'zh' ? ' 段（共 ' : ' (') + pct + '%' + (lang === 'zh' ? '）' : ')') : '–';
  const head = lang === 'zh'
    ? ['成员', '在别的号上', '没联络看板', '有上报用量', '已同步、没用家庭号']
    : ['Member', 'On another account', 'Out of touch', 'Reported usage', 'Synced, no family use'];
  const body = rows.map((m) => {
    const flag = m.otherAccount.n > 0 || m.silent.n > 0;
    return '<tr' + (flag ? ' class="is-flag"' : '') + '><td>' + esc(m.name) + '</td>' +
      '<td class="mono">' + esc(cell(m.otherAccount.n, m.otherAccount.pct)) + '</td>' +
      '<td class="mono">' + esc(cell(m.silent.n, m.silent.pct)) + '</td>' +
      '<td class="mono">' + esc(m.reported ? String(m.reported) : '–') + '</td>' +
      '<td class="mono">' + esc(m.clean ? String(m.clean) : '–') + '</td></tr>';
  }).join('');
  return '<div class="qa-members"><div class="dh-issue is-note">' + esc(lang === 'zh'
      ? '按人汇总：在所有没人认领的掉额时段里，各人的设备当时在做什么。“已同步、没用家庭号”说明那段与他无关；反复“在别的号上”或“没联络看板”的人值得问一问。'
      : 'By member: where the devices of each member were during the unclaimed drops.') + '</div>' +
    '<table class="qa-member-table"><thead><tr>' + head.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

function renderQuotaAudit(data) {
  const box = document.getElementById('adminQuotaAudit');
  if (!box) return;
  const pools = (data && Array.isArray(data.pools)) ? data.pools : [];
  const anyReadings = pools.some((p) => p.readings > 0);
  quotaAuditTexts = [];
  const items = [];
  let unclaimedTotal = 0;
  let waiting = 0;
  for (const pool of pools) {
    for (const s of pool.stretches || []) {
      if (s.status === 'waiting') waiting += 1; else unclaimedTotal += 1;
      const idx = quotaAuditTexts.length;
      quotaAuditTexts.push(quotaAuditEvidenceText(pool, s));
      const people = s.people.map((p) =>
        '<div class="qa-person"><span class="qa-name">' + esc(p.name + (p.leftAt ? (lang === 'zh' ? '（已下车）' : ' (left)') : '')) + '</span>' +
          (p.devices.length
            ? p.devices.map((d) => '<div class="dh-dev ' + quotaAuditKindClass(d.kind) + '"><span class="dh-ico">' +
                (quotaAuditKindClass(d.kind) === 'is-ok' ? '✓' : quotaAuditKindClass(d.kind) === 'is-idle' ? '…' : '!') + '</span><span>' +
                '<span class="mono">' + esc(d.tag + ' ' + (d.platform || '')) + '</span> ' + esc(d.text) + '</span></div>').join('')
            : '<div class="dh-issue is-note">' + esc(lang === 'zh' ? '没有登记的设备' : 'No registered device') + '</div>') +
        '</div>').join('');
      items.push(
        '<details class="qa-item' + (s.status === 'waiting' ? ' is-waiting' : '') + '">' +
          '<summary><span class="mono">' + esc(s.startText + ' – ' + s.endText) + '</span> · ' + esc(pool.label) +
            (lang === 'zh' ? ' 掉了 ' : ' fell ') + '<strong>' + esc(s.dropPct + '%') + '</strong>' +
            esc(lang === 'zh' ? '，约 ' + s.unclaimedPct + '% 没人认领' : ', about ' + s.unclaimedPct + '% unclaimed') +
            (s.status === 'waiting' ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '等待设备同步' : 'waiting for devices') + '</span>' : '') +
          '</summary>' +
          '<div class="qa-body">' +
            '<div class="dh-issue is-note">' + esc(lang === 'zh'
              ? '读数 ' + s.startPct + '% → ' + s.endPct + '%，期间上报 $' + s.claimedUsd + '（约 ' + s.claimedPct + '%）'
              : 'Readings ' + s.startPct + '% → ' + s.endPct + '%, reported $' + s.claimedUsd + ' (about ' + s.claimedPct + '%)') + '</div>' +
            people +
            '<button type="button" class="btn btn-sm btn-primary" data-qa-copy="' + idx + '">' + esc(lang === 'zh' ? '复制证据' : 'Copy evidence') + '</button>' +
          '</div>' +
        '</details>',
      );
    }
  }
  const cycleLines = pools.filter((p) => p.cycle && p.cycle.dropPct > 0).map((p) =>
    p.label + (lang === 'zh' ? ' 本周期掉了 ' : ' this cycle: fell ') + p.cycle.dropPct + '%' +
    (p.cycle.claimedPct != null
      ? (lang === 'zh' ? '，上报能解释约 ' : ', reported explains about ') + p.cycle.claimedPct + '%'
      : (lang === 'zh' ? '（有人上报的样本还不够，暂不做整体比较）' : ' (not enough reported samples to compare yet)')));
  const summary = !anyReadings
    ? (lang === 'zh' ? '正在积累额度读数，有数据后自动核对' : 'Collecting quota readings')
    : unclaimedTotal
      ? (lang === 'zh' ? unclaimedTotal + ' 段额度下降没人认领' : unclaimedTotal + ' unclaimed drop(s)')
      : (lang === 'zh' ? '没有发现没人认领的额度下降' : 'No unclaimed drops');
  box.style.display = 'block';
  box.innerHTML =
    '<div class="dh-head"><div>' +
      '<span class="dh-title">' + esc(lang === 'zh' ? '额度核对' : 'Quota check') + '</span>' +
      '<span class="dh-summary ' + (unclaimedTotal ? 'is-bad' : 'is-ok') + '">' + esc(summary) + '</span>' +
      (waiting ? '<span class="dh-sub">' + esc(lang === 'zh' ? waiting + ' 段等待设备同步' : waiting + ' waiting for devices') + '</span>' : '') +
    '</div>' +
      '<button type="button" class="btn btn-sm" data-qa-export title="' + esc(lang === 'zh' ? '每台设备上报的谷歌额度读数原样存档（保留 400 天），导出近 30 天为表格' : 'Every reading as reported, kept 400 days; exports the last 30 days') + '">' +
        esc(lang === 'zh' ? '导出读数存档' : 'Export readings') + '</button>' +
    '</div>' +
    '<div class="dh-issue is-note">' + esc(lang === 'zh'
      ? 'Google 的额度掉了、但同一段时间没人上报对应用量时列在这里（近 14 天；精确读数小于 ' + (data.minUnclaimedPctFine || 0.05) + '%、旧版客户端的粗略读数小于 ' + (data.minUnclaimedPct || 0.3) + '% 的不算）。点开看每台设备当时的情况，可以复制发到群里一起核对。'
      : 'Stretches where the quota fell but nobody reported matching usage (last 14 days).') + '</div>' +
    (cycleLines.length ? '<div class="dh-issue is-note mono">' + esc(cycleLines.join(' · ')) + '</div>' : '') +
    quotaAuditByMember(data) +
    (items.length ? '<div class="qa-list">' + items.join('') + '</div>' : '');
}

async function loadQuotaAudit() {
  const box = document.getElementById('adminQuotaAudit');
  if (!box) return;
  try {
    renderQuotaAudit(await adminReq('/api/admin/quota-audit?lang=' + (lang === 'zh' ? 'zh' : 'en')));
  } catch {
    box.style.display = 'none';
  }
}

const QA_POOL_NAMES = { 'gemini-weekly': ['Gemini 周', 'Gemini weekly'], 'gemini-5h': ['Gemini 5 小时', 'Gemini 5h'], '3p-weekly': ['Claude 周', 'Claude weekly'], '3p-5h': ['Claude 5 小时', 'Claude 5h'] };
function qaBeijing(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms) + 8 * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
}
function qaCsvCell(v) {
  const t = String(v === null || v === undefined ? '' : v);
  return /[",]/.test(t) || t.indexOf(QA_NL) !== -1 ? '"' + t.split('"').join('""') + '"' : t;
}
async function exportQuotaReadings() {
  const data = await adminReq('/api/admin/quota-readings?days=30');
  const rows = Array.isArray(data.readings) ? data.readings : [];
  const head = lang === 'zh' ? ['读到的时间（北京）', '额度池', '剩余百分比', '下次重置（北京）', '上报成员', '设备', '看板收到的时间（北京）'] : ['Observed (UTC+8)', 'Pool', 'Remaining %', 'Resets (UTC+8)', 'Member', 'Device', 'Received (UTC+8)'];
  const lines = [head.join(',')].concat(rows.map((r) => [
    qaBeijing(r.observedAt), (QA_POOL_NAMES[r.pool] || [r.pool, r.pool])[lang === 'zh' ? 0 : 1], r.remainingPct, qaBeijing(r.resetAt), r.member, r.device, qaBeijing(r.receivedAt),
  ].map(qaCsvCell).join(',')));
  const blob = new Blob([String.fromCharCode(0xFEFF) + lines.join(QA_NL)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'quota-readings-' + qaBeijing(Date.now()).slice(0, 10) + '.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  showToast(lang === 'zh' ? '已导出 ' + rows.length + ' 条读数' : rows.length + ' readings exported');
}

document.getElementById('adminQuotaAudit').addEventListener('click', async (e) => {
  if (e.target.closest('[data-qa-export]')) {
    try {
      await exportQuotaReadings();
    } catch (err) {
      showToast(err.message || String(err), 'err');
    }
    return;
  }
  const btn = e.target.closest('[data-qa-copy]');
  if (!btn) return;
  const text = quotaAuditTexts[Number(btn.getAttribute('data-qa-copy'))];
  if (!text) return;
  try {
    await copyText(text);
    showToast(lang === 'zh' ? '证据已复制，可以直接发到群里' : 'Evidence copied');
  } catch {
    showToast(lang === 'zh' ? '复制失败' : 'Copy failed', 'err');
  }
});
`;
