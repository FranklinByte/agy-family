// Unclaimed quota drops (family branch), in the owner's console under 家庭成员: stretches where the family quota fell
// while nobody reported any usage, each written down for good with its evidence and a ready-to-paste text for the
// members' group; and the banner on the owner's board when a new one turns up.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_QUOTA_AUDIT = `// --- Unclaimed quota drops ---
const QA_NL = String.fromCharCode(10);
let quotaAuditTexts = [];
let quotaAuditFocusPending = false;

function quotaAuditKindClass(kind) {
  if (kind === 'clean' || kind === 'other-account') return 'is-ok';
  if (kind === 'pending') return 'is-idle';
  return 'is-warn';
}

function qaPersonName(p) {
  return p.name + (p.leftAt ? (lang === 'zh' ? '（已下车）' : ' (left)') : '');
}

function qaReadingsLine(s) {
  const list = Array.isArray(s.readings) ? s.readings : [];
  return list.map((r) => r.text + ' ' + r.pct + '%' + (r.by ? (lang === 'zh' ? '（' + r.by + ' 的设备读到）' : ' (read by ' + r.by + ')') : '')).join(' → ');
}

function qaUnaccountedLine(s) {
  const list = Array.isArray(s.unaccounted) ? s.unaccounted : [];
  if (!list.length) {
    return lang === 'zh'
      ? '所有车友的设备都同步过这段时间，都没有用家庭组账号的记录。'
      : 'Every member device synced past this stretch with no family-account usage.';
  }
  const why = (u) => {
    if (u.kind === 'no-device') return lang === 'zh' ? '（没装客户端）' : ' (no client installed)';
    if (u.kind === 'silent') return lang === 'zh' ? '（当时没联络看板）' : ' (out of touch at the time)';
    return lang === 'zh' ? '（一直没同步过这段时间）' : ' (never synced past it)';
  };
  const names = list.map((u) => (u.tag ? u.name + (lang === 'zh' ? ' 的 ' : ' ') + u.tag : u.name) + why(u));
  return lang === 'zh'
    ? '还不能完全排除：' + names.join('、') + '。'
    : 'Cannot be ruled out yet: ' + names.join(', ') + '.';
}

function quotaAuditEvidenceText(s, rec) {
  const lines = [];
  lines.push((lang === 'zh' ? '【额度核对】' : '[Quota check] ') + s.label + (lang === 'zh' ? ' 周额度 ' : ' weekly quota, ') +
    s.startText + ' – ' + s.endText + (lang === 'zh' ? ' 从 ' : ': ') + s.startPct + '% ' + (lang === 'zh' ? '掉到 ' : '→ ') + s.endPct + '%（-' + s.dropPct + '%）。');
  lines.push(lang === 'zh'
    ? '从 ' + s.windowText + '，所有车友都没有上报任何 ' + s.label + ' 用量。'
    : 'From ' + s.windowText + ' nobody reported any ' + s.label + ' usage.');
  const readings = qaReadingsLine(s);
  if (readings) lines.push((lang === 'zh' ? '读数：' : 'Readings: ') + readings);
  lines.push(lang === 'zh' ? '各人设备：' : 'Per member:');
  for (const p of s.people || []) {
    const devs = p.devices.length
      ? p.devices.map((d) => (d.platform ? d.platform + ' ' : '') + d.tag + ' ' + d.text).join('；')
      : (lang === 'zh' ? '没有登记的设备' : 'no registered device');
    lines.push('· ' + qaPersonName(p) + '：' + devs);
  }
  lines.push(qaUnaccountedLine(s));
  if (rec && rec.clearedAt) {
    lines.push(lang === 'zh' ? '（看板 ' + rec.recordedText + ' 存证，后来已排除：有设备补传了这段时间的用量）' : '(Recorded ' + rec.recordedText + ', later cleared: usage for it was uploaded late)');
  } else if (rec) {
    lines.push(lang === 'zh' ? '（看板 ' + rec.recordedText + ' 自动存证）' : '(Recorded by the board at ' + rec.recordedText + ')');
  } else if (s.status === 'waiting') {
    lines.push(lang === 'zh' ? '（还有设备没同步过这段时间，结论可能会变）' : '(Some devices have not synced past this stretch yet.)');
  }
  return lines.join(QA_NL);
}

// Across every standing record: where each member's devices were. A pattern (always on another account, or out of
// touch, exactly when quota disappears) is what is worth a conversation; the records below stay the evidence.
function quotaAuditByMember(data) {
  const rows = (data && Array.isArray(data.members)) ? data.members.filter((m) => m.stretches > 0) : [];
  if (!rows.length) return '';
  const cell = (n, pct) => n ? n + (lang === 'zh' ? ' 段（共 ' : ' (') + pct + '%' + (lang === 'zh' ? '）' : ')') : '–';
  const head = lang === 'zh'
    ? ['成员', '在别的号上', '没联络看板', '已同步、没用家庭号']
    : ['Member', 'On another account', 'Out of touch', 'Synced, no family use'];
  const body = rows.map((m) => {
    const flag = m.otherAccount.n > 0 || m.silent.n > 0;
    return '<tr' + (flag ? ' class="is-flag"' : '') + '><td>' + esc(m.name) + '</td>' +
      '<td class="mono">' + esc(cell(m.otherAccount.n, m.otherAccount.pct)) + '</td>' +
      '<td class="mono">' + esc(cell(m.silent.n, m.silent.pct)) + '</td>' +
      '<td class="mono">' + esc(m.clean ? String(m.clean) : '–') + '</td></tr>';
  }).join('');
  return '<div class="qa-members"><div class="dh-issue is-note">' + esc(lang === 'zh'
      ? '按人汇总：每段没人认领的掉额里，各人的设备当时在做什么。“已同步、没用家庭号”说明那段与他无关；反复“没联络看板”的人值得问一问。'
      : 'By member: where the devices of each member were during the unclaimed drops.') + '</div>' +
    '<table class="qa-member-table"><thead><tr>' + head.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

function quotaAuditItem(s, rec) {
  const idx = quotaAuditTexts.length;
  quotaAuditTexts.push(quotaAuditEvidenceText(s, rec));
  const cleared = Boolean(rec && rec.clearedAt);
  const people = (s.people || []).map((p) =>
    '<div class="qa-person"><span class="qa-name">' + esc(qaPersonName(p)) + '</span>' +
      (p.devices.length
        ? p.devices.map((d) => '<div class="dh-dev ' + quotaAuditKindClass(d.kind) + '"><span class="dh-ico">' +
            (quotaAuditKindClass(d.kind) === 'is-ok' ? '✓' : quotaAuditKindClass(d.kind) === 'is-idle' ? '…' : '!') + '</span><span>' +
            '<span class="mono">' + esc(d.tag + ' ' + (d.platform || '')) + '</span> ' + esc(d.text) + '</span></div>').join('')
        : '<div class="dh-issue is-note">' + esc(lang === 'zh' ? '没有登记的设备' : 'No registered device') + '</div>') +
    '</div>').join('');
  let tag = '';
  if (cleared) tag = ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '已排除' : 'Cleared') + '</span>';
  else if (rec) tag = ' <span class="ntag ntag-over">' + esc(lang === 'zh' ? '已存证' : 'Recorded') + '</span>';
  else tag = ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '等待设备同步' : 'Waiting for devices') + '</span>';
  const readings = qaReadingsLine(s);
  const unaccounted = Array.isArray(s.unaccounted) ? s.unaccounted : [];
  return '<details class="qa-item' + (rec ? '' : ' is-waiting') + (cleared ? ' is-cleared' : '') + '" data-qa-id="' + esc(s.id || '') + '">' +
    '<summary><span class="mono">' + esc(s.startText + ' – ' + s.endText) + '</span> · ' + esc(s.label) +
      (lang === 'zh' ? ' 掉了 ' : ' fell ') + '<strong>' + esc(s.dropPct + '%') + '</strong>' +
      esc(lang === 'zh' ? '，没人上报用量' : ', nobody reported usage') + tag +
    '</summary>' +
    '<div class="qa-body">' +
      (cleared ? '<div class="dh-issue">' + esc(lang === 'zh'
        ? '已排除（' + fmtAgo(rec.clearedAt) + '）：重新核对时这段已经对得上了，多半是有设备后来补传了这段时间的用量。'
        : 'Cleared: usage for this stretch was uploaded later.') + '</div>' : '') +
      '<div class="dh-issue">' + esc(lang === 'zh'
        ? '从 ' + s.windowText + '，所有车友都没有上报任何 ' + s.label + ' 用量。'
        : 'From ' + s.windowText + ' nobody reported any ' + s.label + ' usage.') + '</div>' +
      (readings ? '<div class="dh-issue is-note mono">' + esc((lang === 'zh' ? '读数：' : 'Readings: ') + readings) + '</div>' : '') +
      people +
      '<div class="dh-issue ' + (unaccounted.length ? 'qa-open' : 'qa-solid') + '">' + esc(qaUnaccountedLine(s)) + '</div>' +
      (rec ? '<div class="dh-issue is-note">' + esc(lang === 'zh' ? '看板 ' + rec.recordedText + ' 自动存证，永久保留' : 'Recorded ' + rec.recordedText + ', kept for good') + '</div>' : '') +
      '<button type="button" class="btn btn-sm btn-primary" data-qa-copy="' + idx + '">' + esc(lang === 'zh' ? '复制证据' : 'Copy evidence') + '</button>' +
    '</div>' +
  '</details>';
}

function renderQuotaAudit(data) {
  const box = document.getElementById('adminQuotaAudit');
  if (!box) return;
  const pools = (data && Array.isArray(data.pools)) ? data.pools : [];
  const records = (data && Array.isArray(data.evidence)) ? data.evidence : [];
  const rule = (data && data.rule) || {};
  const anyReadings = pools.some((p) => p.readings > 0);
  quotaAuditTexts = [];
  const recorded = new Set(records.map((r) => r.id));
  const items = [];
  let waiting = 0;
  for (const pool of pools) {
    for (const s of pool.stretches || []) {
      if (s.status !== 'waiting' || recorded.has(s.id)) continue;
      waiting += 1;
      items.push(quotaAuditItem(s, null));
    }
  }
  const standing = records.filter((r) => !r.clearedAt);
  for (const r of standing) items.push(quotaAuditItem(r.evidence, r));
  const cleared = records.filter((r) => r.clearedAt);
  for (const r of cleared) items.push(quotaAuditItem(r.evidence, r));
  const summary = standing.length
    ? (lang === 'zh' ? standing.length + ' 段没人认领的额度下降（已存证）' : standing.length + ' unclaimed drop(s), recorded')
    : !anyReadings
      ? (lang === 'zh' ? '正在积累额度读数，有数据后自动核对' : 'Collecting quota readings')
      : (lang === 'zh' ? '没有发现没人认领的额度下降' : 'No unclaimed drops');
  box.style.display = 'block';
  box.innerHTML =
    '<div class="dh-head"><div>' +
      '<span class="dh-title">' + esc(lang === 'zh' ? '额度核对' : 'Quota check') + '</span>' +
      '<span class="dh-summary ' + (standing.length ? 'is-bad' : 'is-ok') + '">' + esc(summary) + '</span>' +
      (waiting ? '<span class="dh-sub">' + esc(lang === 'zh' ? waiting + ' 段等待设备同步' : waiting + ' waiting for devices') + '</span>' : '') +
    '</div>' +
      '<button type="button" class="btn btn-sm" data-qa-export title="' + esc(lang === 'zh' ? '每台设备上报的谷歌额度读数原样存档（保留 400 天），导出近 30 天为表格' : 'Every reading as reported, kept 400 days; exports the last 30 days') + '">' +
        esc(lang === 'zh' ? '导出读数存档' : 'Export readings') + '</button>' +
    '</div>' +
    '<div class="dh-issue is-note">' + esc(lang === 'zh'
      ? '判定标准：Google 额度创了新低，而从掉之前 ' + Math.round((rule.lookbackMin || 120) / 60) + ' 小时到读数后 ' + (rule.slackMin || 15) +
        ' 分钟，所有车友都没有上报任何用量。有人在用的时间段一律不判（分不清是谁的）。每一段都会自动永久存证；精确读数小于 ' +
        (data.minUnclaimedPctFine || 0.05) + '%、粗略读数小于 ' + (data.minUnclaimedPct || 0.3) + '% 的不算。'
      : 'A drop counts only when the quota hit a new low while nobody reported any usage from ' + Math.round((rule.lookbackMin || 120) / 60) +
        ' h before it to ' + (rule.slackMin || 15) + ' min after the reading. Each one is recorded for good.') + '</div>' +
    quotaAuditByMember(data) +
    (items.length ? '<div class="qa-list">' + items.join('') + '</div>' : '');
  if (quotaAuditFocusPending) {
    quotaAuditFocusPending = false;
    const first = box.querySelector('.qa-item:not(.is-cleared)');
    if (first) first.open = true;
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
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

// The owner's board: a new unclaimed drop was written down. Visitors never get the data for it.
function renderQuotaEvidenceBanner(d) {
  const banner = document.getElementById('quotaEvidenceBanner');
  if (!banner) return;
  const q = d && d.quotaEvidence;
  if (!q || !q.open) {
    banner.className = 'callout';
    banner.innerHTML = '';
    return;
  }
  const l = q.latest || {};
  const text = lang === 'zh'
    ? '发现 ' + q.open + ' 段没人认领的额度下降' + (l.label ? '（最近一段：' + l.label + ' ' + l.startText + ' – ' + l.endText + ' 掉了 ' + l.dropPct + '%）' : '') + '，已自动存证'
    : q.open + ' unclaimed quota drop(s)' + (l.label ? ' (latest: ' + l.label + ' ' + l.startText + ' – ' + l.endText + ', -' + l.dropPct + '%)' : '') + ', recorded';
  banner.className = 'callout show warn-box';
  banner.innerHTML =
    '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.4V9.5M8 11.4V11.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>' +
    '<div class="notice-banner-text"><span class="callout-strong">' + esc(lang === 'zh' ? '额度核对：' : 'Quota check: ') + '</span>' + esc(text) + '</div>' +
    '<div class="notice-banner-actions">' +
      '<button type="button" class="btn btn-sm btn-primary" data-qa-open>' + esc(lang === 'zh' ? '查看证据' : 'View evidence') + '</button>' +
      '<button type="button" class="btn btn-sm" data-qa-ack>' + esc(lang === 'zh' ? '知道了' : 'Dismiss') + '</button>' +
    '</div>';
}

document.getElementById('quotaEvidenceBanner').addEventListener('click', async (e) => {
  if (e.target.closest('[data-qa-open]')) {
    // Opening the console loads the audit, which then scrolls to it and opens the newest record.
    quotaAuditFocusPending = true;
    pendingAdminTab = 'members';
    document.getElementById('adminBtn').click();
    if (hasAdminAuth()) activateAdminTab('members');
    return;
  }
  if (!e.target.closest('[data-qa-ack]')) return;
  try {
    await adminReq('/api/admin/quota-evidence/ack', { method: 'POST', body: '{}' });
    if (lastBoardData) lastBoardData.quotaEvidence = { open: 0, latest: null };
    renderQuotaEvidenceBanner(lastBoardData);
    showToast(lang === 'zh' ? '提醒已收起，证据仍保留在家庭组管理里' : 'Dismissed; the records stay');
  } catch (err) {
    showToast(err.message || String(err), 'err');
  }
});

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
