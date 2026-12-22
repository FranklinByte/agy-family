// Device status on the board (family branch): a per-member tag that says whether their devices are on the family
// build, and — for the owner — an overview in the management console with a ready-to-paste reminder.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_DEVICES = `// --- Device status ---
const DEVICE_NL = String.fromCharCode(10);
let deviceReminderText = '';
let diagReportText = '';
const DEVICE_STAGE_ZH = { 'hook-pre': '对话开始时', 'hook-stop': '对话结束时', statusline: '状态栏', sync: '后台同步', update: '自动更新', launcher: '启动', notice: '公告', cli: '命令行', report: '诊断上报' };
function deviceStageName(stage) {
  return lang === 'zh' ? (DEVICE_STAGE_ZH[stage] || stage) : stage;
}
function fmtDiagTime(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, '0');
  return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function deviceStateWord(a) {
  if (a.state === 'idle') return lang === 'zh' ? '久未联络' : 'idle';
  if (a.state === 'old') return lang === 'zh' ? '原版' : 'upstream';
  if (a.behind) return lang === 'zh' ? '待更新' : 'update pending';
  return lang === 'zh' ? '最新' : 'current';
}

// A member's devices rated against the newest stable build. "lead" is the device they used last, the one the device
// row under the name shows; "others" are their other devices seen within the week (idle ones are left out).
function rateClientDevices(m, d) {
  const devices = Array.isArray(m.recentDevices) ? m.recentDevices : [];
  const stable = (d && d.clientBuilds && d.clientBuilds.stable) || '';
  const rated = devices.map((dev) => ({ dev, a: assessClientDevice({ version: dev.clientVersion, lastSeenAt: dev.lastSeenAt }, { stableLabel: stable, lang }) }));
  const byRecent = rated.slice().sort((x, y) => (Number(y.dev.lastSeenAt) || 0) - (Number(x.dev.lastSeenAt) || 0));
  const lead = (m.lastDeviceTag && byRecent.find((r) => r.dev.tag === m.lastDeviceTag)) || byRecent[0] || null;
  const others = byRecent.filter((r) => r !== lead && !r.a.idle);
  return { rated, lead, others, stable };
}

// Next to a member's name on the board, which anyone with the address can open: the version of the device they
// use now, and whether that one is behind, never why (auto-update switched off, stuck for days …). Their other
// devices are named in the device row (renderDeviceLagChip). The owner sees the reasons under 设备状态.
function renderClientStateTag(m, d) {
  const devices = Array.isArray(m.recentDevices) ? m.recentDevices : [];
  if (!devices.length) {
    if (m.lastSeenAt) return '';
    return '<span class="ntag ntag-gray" title="' + esc(lang === 'zh' ? '还没有设备加入：没装客户端，或没执行加入命令' : 'No device has joined yet') + '">' +
      esc(lang === 'zh' ? '未安装客户端' : 'No client yet') + '</span>';
  }
  const { rated, lead, stable } = rateClientDevices(m, d);
  const tip = rated.map((r) => (r.dev.tag ? r.dev.tag + ' ' : '') + 'v' + (r.dev.clientVersion || '?') + '（' + deviceStateWord(r.a) + '）').join(' | ') +
    (stable ? (lang === 'zh' ? ' · 最新版 v' : ' · latest v') + stable : '');
  const ver = 'v' + (lead.dev.clientVersion || '?');
  let cls = 'ver-quiet';
  let text = ver;
  if (!lead.a.family) {
    cls = 'ntag ntag-over';
    text = lang === 'zh' ? '原版 · 需换新版' : 'upstream · switch needed';
  } else if (lead.a.idle) {
    cls = 'ntag ntag-gray';
    text = ver + (lang === 'zh' ? ' · 久未联络' : ' · idle');
  } else if (lead.a.behind) {
    cls = 'ntag ntag-warn';
    text = ver + (lang === 'zh' ? ' · 待更新' : ' · update pending');
  }
  return '<span class="' + cls + ' mono" title="' + esc(tip) + '">' + esc(text) + '</span>';
}

// In the device row: the member's other devices that need something, by name, so a spare machine left on an old
// build does not make the name tag read as if the member were behind. Upstream ones first: those need the member.
function renderDeviceLagChip(m, d) {
  const devices = Array.isArray(m.recentDevices) ? m.recentDevices : [];
  if (!devices.length) return '';
  const { others, stable } = rateClientDevices(m, d);
  const old = others.filter((r) => !r.a.family);
  const behind = others.filter((r) => r.a.family && r.a.behind);
  const names = (list) => list.map((r) => r.dev.tag || '?').join(lang === 'zh' ? '、' : ', ');
  const parts = [];
  if (old.length) {
    const tip = old.map((r) => (r.dev.tag || '?') + (lang === 'zh' ? ' 还在用原版客户端 v' : ' still runs the upstream client v') + (r.dev.clientVersion || '?')).join(' | ');
    parts.push('<span class="ntag ntag-over mono" title="' + esc(tip) + '">' + esc(names(old) + (lang === 'zh' ? ' 是原版 · 需换新版' : ' on upstream · switch needed')) + '</span>');
  }
  if (behind.length) {
    const tip = behind.map((r) => (r.dev.tag || '?') + (lang === 'zh' ? ' 还是 v' : ' is on v') + (r.dev.clientVersion || '?')).join(' | ') +
      (stable ? (lang === 'zh' ? '，最新是 v' : '; latest is v') + stable : '');
    parts.push('<span class="ntag ntag-warn mono" title="' + esc(tip) + '">' + esc(names(behind) + (lang === 'zh' ? ' 待更新' : ' update pending')) + '</span>');
  }
  return parts.join('');
}

// One line at the top of the board, for the owner only: how many devices still need the switch.
function renderDeviceHealthBanner(d) {
  const banner = document.getElementById('deviceHealthBanner');
  if (!banner) return;
  const isAdmin = hasAdminAuth() || Boolean(d && d.viewer && d.viewer.isAdmin);
  let oldDevices = 0;
  let oldMembers = 0;
  let noClient = 0;
  if (isAdmin) {
    for (const m of (d && d.members) || []) {
      const devices = Array.isArray(m.recentDevices) ? m.recentDevices : [];
      if (!devices.length) {
        if (!m.lastSeenAt) noClient += 1;
        continue;
      }
      const n = devices.filter((dev) => {
        const a = assessClientDevice({ version: dev.clientVersion, lastSeenAt: dev.lastSeenAt }, { lang });
        return !a.idle && !a.family;
      }).length;
      if (n) {
        oldDevices += n;
        oldMembers += 1;
      }
    }
  }
  if (!oldDevices && !noClient) {
    banner.className = 'callout';
    banner.innerHTML = '';
    return;
  }
  const parts = [];
  if (oldDevices) parts.push(lang === 'zh' ? oldMembers + ' 位成员的 ' + oldDevices + ' 台设备还在用原版客户端' : oldDevices + ' device(s) of ' + oldMembers + ' member(s) still on the upstream client');
  if (noClient) parts.push(lang === 'zh' ? noClient + ' 位成员还没装客户端' : noClient + ' member(s) without a client');
  banner.className = 'callout show amber-box device-banner';
  banner.innerHTML =
    '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.2L14.2 13.2H1.8L8 2.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6.4V9.5M8 11.4V11.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>' +
    '<div class="notice-banner-text"><span class="callout-strong">' + esc(lang === 'zh' ? '客户端状态：' : 'Clients: ') + '</span>' + esc(parts.join(lang === 'zh' ? '，' : '; ')) + '</div>' +
    '<div class="notice-banner-actions"><button type="button" class="btn btn-sm" data-device-open>' + esc(lang === 'zh' ? '查看并提醒' : 'Review') + '</button></div>';
}

// T3 Code runs Antigravity with a config folder per sign-in; the client copies the guard hook into each (1.0.16 on).
function deviceBadDbNote(diag) {
  const n = Number(diag && diag.badDbs) || 0;
  return n ? '<div class="dh-issue is-note">' + esc(lang === 'zh' ? '跳过 ' + n + ' 个读不出来的对话文件' : n + ' unreadable chat file(s) skipped') + '</div>' : '';
}
function deviceIdeNote(diag) {
  const by = diag && diag.acct && diag.acct.ideBy;
  if (!by) return '';
  return '<div class="dh-issue is-note">' + esc(lang === 'zh'
    ? '桌面端登的是别的号，IDE 登的是家庭号：只算 IDE 的用量' + (by === 'record' ? '（按 IDE 存的登录记录判断；TA 要是说 IDE 早就换了号，以 TA 说的为准）' : '')
    : 'Desktop App on another account, IDE on the family account: only the IDE counts' + (by === 'record' ? ' (from the sign-in the IDE has stored)' : '')) + '</div>';
}
function deviceT3Note(diag) {
  const t3 = diag && diag.t3;
  if (!t3 || !(Number(t3.dirs) > 0)) return '';
  const dirs = Number(t3.dirs);
  const hooked = Number(t3.hooked) || 0;
  if (hooked >= dirs) {
    return '<div class="dh-issue is-note">' + esc(lang === 'zh' ? 'T3 Code：' + dirs + ' 个登录都已装好超额拦截' : 'T3 Code: guard hook in all ' + dirs + ' sign-in(s)') + '</div>';
  }
  return '<div class="dh-issue">' + esc(lang === 'zh'
    ? 'T3 Code：' + (dirs - hooked) + ' 个登录还没装超额拦截（下次同步自动补上）'
    : 'T3 Code: ' + (dirs - hooked) + ' sign-in(s) without the guard hook yet (added at the next sync)') + '</div>';
}

// Management console → members: every device with its version and anything that needs attention.
function renderAdminDeviceHealth(data) {
  const box = document.getElementById('adminDeviceHealth');
  if (!box) return;
  const stable = (data && data.clientBuilds && data.clientBuilds.stable) || '';
  const activeMembers = ((data && data.members) || []).filter((m) => m.active !== 0 && m.active !== false);
  // The owner goes last, as on the board.
  const members = activeMembers.filter((m) => m.role !== 'manager').concat(activeMembers.filter((m) => m.role === 'manager'));
  if (!members.length) {
    box.style.display = 'none';
    box.innerHTML = '';
    deviceReminderText = '';
    return;
  }
  let attention = 0;
  let pendingUpdate = 0;
  const oldByMember = [];
  const otherLines = [];
  const rows = [];
  for (const m of members) {
    const devices = Array.isArray(m.devices) ? m.devices : [];
    const reqAt = Number(m.diagRequestedAt) || 0;
    const answered = reqAt && devices.length && devices.every((dev) => Number(dev.reportAt || 0) >= reqAt);
    const reqState = reqAt && !answered
      ? '<span class="dh-req">' + esc(lang === 'zh' ? '已请求详细诊断（' + fmtAgo(reqAt) + '），对方下次使用反重力后自动上传' : 'Report requested ' + fmtAgo(reqAt) + '; uploads after their next turn') + '</span>'
      : '';
    const head = '<div class="dh-member">' + esc(m.name) +
      (m.role === 'manager' ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '管理员' : 'manager') + '</span>' : '') +
      (devices.length ? '<button type="button" class="btn btn-sm" data-diag-request="' + esc(m.id) + '" title="' + esc(lang === 'zh' ? '让这位成员的设备在后台上传一份详细诊断（不含邮箱、路径、密钥和聊天内容），对方无需任何操作' : 'Ask the devices of this member for a detailed report; no action needed on their side') + '">' + esc(lang === 'zh' ? '请求详细诊断' : 'Request report') + '</button>' : '') +
      reqState + '</div>';
    if (!devices.length) {
      attention += 1;
      otherLines.push('· ' + m.name + (lang === 'zh' ? '：还没有安装客户端并加入' : ': has not installed the client yet'));
      rows.push(head + '<div class="dh-dev is-bad"><span class="dh-ico">!</span><span>' +
        esc(lang === 'zh' ? '还没有任何设备加入（没装客户端，或没执行加入命令）' : 'No device has joined yet') + '</span></div>');
      continue;
    }
    const oldHere = [];
    const lines = devices.map((dev) => {
      const a = assessClientDevice(
        { version: dev.clientVersion, lastSeenAt: dev.lastSeenAt, diag: dev.diag, accountStatus: m.account_status },
        { stableLabel: stable, stableSince: (data && data.clientBuilds && data.clientBuilds.stableSince) || 0, lang },
      );
      const tag = '#' + String(dev.deviceId || '').slice(-4);
      const needs = a.state === 'old' || a.state === 'bad' || a.state === 'warn';
      if (needs) attention += 1;
      if (a.state === 'behind') pendingUpdate += 1;
      if (a.state === 'old') {
        oldHere.push((dev.platform || (lang === 'zh' ? '未知系统' : 'unknown OS')) + (lang === 'zh' ? ' 设备（尾号 ' + tag.slice(1) + '）' : ' device (' + tag + ')'));
      } else if (a.state === 'bad' || a.state === 'warn') {
        otherLines.push('· ' + m.name + '（' + (dev.platform || '?') + ' ' + tag + '）：' +
          a.issues.filter((i) => i.level !== 'note').map((i) => i.text).join(lang === 'zh' ? '；' : '; '));
      }
      const cls = a.state === 'old' || a.state === 'bad' ? 'is-bad' : a.state === 'warn' || a.state === 'behind' ? 'is-warn' : a.state === 'idle' ? 'is-idle' : 'is-ok';
      const ico = cls === 'is-ok' ? '✓' : cls === 'is-idle' ? '–' : '!';
      const errs = dev.diag && Array.isArray(dev.diag.errs) ? dev.diag.errs : [];
      const errHtml = errs.length
        ? '<details class="dh-errs"><summary>' + esc(lang === 'zh' ? '最近错误（' + errs.length + ' 种）' : 'Recent errors (' + errs.length + ')') + '</summary>' +
            errs.map((e) => '<div class="dh-err">' + esc(fmtDiagTime(e.at) + ' · ' + deviceStageName(e.stage) + (e.code ? ' · ' + e.code : '') + ' · ' + e.msg + (Number(e.n) > 1 ? '（×' + e.n + '）' : '')) +
              (Array.isArray(e.st) && e.st.length ? '<div class="dh-err-st mono">' + esc(e.st.join(' ← ')) + '</div>' : '') + '</div>').join('') +
          '</details>'
        : '';
      // Owner only: every address this device synced from (newest first).
      const ips = Array.isArray(dev.ipHistory) ? dev.ipHistory : [];
      const ipHtml = ips.length
        ? '<details class="dh-errs dh-ips"><summary>' + esc(lang === 'zh' ? 'IP 记录（' + ips.length + ' 个）' : 'IP history (' + ips.length + ')') + '</summary>' +
            ips.map((r, i) => '<div class="dh-err"><span class="mono">' + esc(r.ip) + '</span>' +
              (r.country || r.city ? ' <span class="ntag ntag-gray">' + esc([r.city, r.country].filter(Boolean).join(', ')) + '</span>' : '') +
              (i === 0 ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '最近' : 'latest') + '</span>' : '') +
              '<span class="dh-ago"> ' + esc(lang === 'zh'
                ? '首次 ' + fmtDiagTime(r.firstAt) + ' · 最近 ' + fmtDiagTime(r.lastAt) + ' · ' + r.syncs + ' 次同步'
                : 'first ' + fmtDiagTime(r.firstAt) + ' · last ' + fmtDiagTime(r.lastAt) + ' · ' + r.syncs + ' syncs') + '</span></div>').join('') +
          '</details>'
        : '';
      const reportBtn = dev.reportAt
        ? '<button type="button" class="btn btn-sm dh-report-btn" data-device-report="' + esc(m.id + '|' + dev.deviceId) + '" data-device-label="' + esc(m.name + ' · ' + tag + ' ' + (dev.platform || '')) + '">' +
            esc((lang === 'zh' ? '诊断报告 · ' : 'Report · ') + fmtAgo(dev.reportAt)) + '</button>'
        : '';
      return '<div class="dh-dev ' + cls + '"><span class="dh-ico">' + ico + '</span><span>' +
          '<span class="mono">' + esc(tag + ' ' + (dev.platform || '?') + ' · v' + (dev.clientVersion || '?')) + '</span>' +
          (dev.diag && dev.diag.channel === 'canary' ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '先行通道' : 'canary') + '</span>' : '') +
          ' <span class="dh-ago">' + esc((lang === 'zh' ? '最近联络 ' : 'seen ') + fmtAgo(dev.lastSeenAt)) + '</span>' +
          reportBtn +
          (dev.neverSynced ? '<div class="dh-issue">' + esc(lang === 'zh' ? '这台设备还没有成功同步过，只上报了出错信息' : 'Never synced; only error reports arrived') + '</div>' : '') +
          a.issues.map((i) => '<div class="dh-issue' + (i.level === 'note' ? ' is-note' : '') + '">' + esc(i.text) + '</div>').join('') +
          deviceT3Note(dev.diag) +
          deviceBadDbNote(dev.diag) +
          deviceIdeNote(dev.diag) +
          errHtml +
          ipHtml +
        '</span></div>';
    });
    if (oldHere.length) oldByMember.push('· ' + m.name + '：' + oldHere.join(lang === 'zh' ? '、' : ', '));
    rows.push(head + lines.join(''));
  }

  const installCmd = 'npm i -g --allow-remote=all ' + location.origin + '/dl/agy-family.tgz';
  const textParts = [];
  if (oldByMember.length) {
    textParts.push(
      (lang === 'zh'
        ? '【家庭组客户端提醒】以下设备还在用原版客户端，请在对应电脑的终端运行这一条命令（不用重新加入，装一次以后会自动更新）：'
        : 'These devices are still on the upstream client. Please run this once on each of them (no need to rejoin; it updates itself afterwards):') +
      DEVICE_NL + installCmd + DEVICE_NL + DEVICE_NL + oldByMember.join(DEVICE_NL),
    );
  }
  if (otherLines.length) {
    textParts.push((lang === 'zh' ? (oldByMember.length ? '另外需要留意：' : '【家庭组客户端提醒】需要留意：') : 'Also worth a look:') + DEVICE_NL + otherLines.join(DEVICE_NL));
  }
  deviceReminderText = textParts.join(DEVICE_NL + DEVICE_NL);

  const summary = attention
    ? (lang === 'zh' ? '有 ' + attention + ' 处需要处理' : attention + ' item(s) need attention')
    : (lang === 'zh' ? '全部设备正常' : 'All devices are fine');
  const sub = [];
  if (stable) sub.push((lang === 'zh' ? '最新正式版 v' : 'newest stable v') + stable);
  if (pendingUpdate) sub.push(lang === 'zh' ? pendingUpdate + ' 台自动更新中（无需处理）' : pendingUpdate + ' updating by themselves');
  box.style.display = 'block';
  box.innerHTML =
    '<div class="dh-head">' +
      '<div><span class="dh-title">' + esc(lang === 'zh' ? '设备状态' : 'Device status') + '</span>' +
        '<span class="dh-summary ' + (attention ? 'is-bad' : 'is-ok') + '">' + esc(summary) + '</span>' +
        (sub.length ? '<span class="dh-sub mono">' + esc(sub.join(' · ')) + '</span>' : '') + '</div>' +
      (deviceReminderText ? '<button type="button" class="btn btn-sm btn-primary" data-device-copy>' + esc(lang === 'zh' ? '复制提醒文字' : 'Copy reminder') + '</button>' : '') +
    '</div>' +
    '<div class="dh-list">' + rows.join('') + '</div>';
}

function formatDiagReport(label, data) {
  const lines = [];
  lines.push((lang === 'zh' ? '设备：' : 'Device: ') + label);
  if (data.reportAt) lines.push((lang === 'zh' ? '详细诊断上传于：' : 'Report uploaded: ') + new Date(data.reportAt).toLocaleString());
  if (data.diagAt) lines.push((lang === 'zh' ? '自检更新于：' : 'Self-check updated: ') + new Date(data.diagAt).toLocaleString());
  lines.push('');
  lines.push(JSON.stringify({ report: data.report, diag: data.diag }, null, 2));
  return lines.join(DEVICE_NL);
}

document.getElementById('adminDeviceHealth').addEventListener('click', async (e) => {
  const reqBtn = e.target.closest('[data-diag-request]');
  if (reqBtn) {
    await withBtnLoading(reqBtn, async () => {
      try {
        await adminReq('/api/admin/members/' + encodeURIComponent(reqBtn.getAttribute('data-diag-request')) + '/diagnose', { method: 'POST' });
        showToast(lang === 'zh' ? '已请求，对方下次使用反重力后会在后台自动上传' : 'Requested; uploads after their next turn');
        await loadAdmin();
      } catch (err) {
        showToast(err.message || String(err), 'err');
      }
    });
    return;
  }
  const repBtn = e.target.closest('[data-device-report]');
  if (repBtn) {
    const [memberId, deviceId] = String(repBtn.getAttribute('data-device-report')).split('|');
    const label = repBtn.getAttribute('data-device-label') || '';
    try {
      const data = await adminReq('/api/admin/devices/' + encodeURIComponent(memberId) + '/' + encodeURIComponent(deviceId) + '/report');
      diagReportText = formatDiagReport(label, data);
      document.getElementById('diagSub').textContent = lang === 'zh'
        ? label + ' · 不含邮箱、用户名、项目路径、密钥和聊天内容。可以整段复制给 AI 帮忙分析。'
        : label + ' · contains no e-mails, user names, project paths, secrets or chat content.';
      document.getElementById('diagText').textContent = diagReportText;
      document.getElementById('diagOverlay').classList.add('open');
      syncModalScrollLock();
    } catch (err) {
      showToast(err.message || String(err), 'err');
    }
    return;
  }
  if (!e.target.closest('[data-device-copy]') || !deviceReminderText) return;
  try {
    await copyText(deviceReminderText);
    showToast(lang === 'zh' ? '提醒文字已复制，可以直接发到群里' : 'Reminder copied');
  } catch {
    showToast(lang === 'zh' ? '复制失败' : 'Copy failed', 'err');
  }
});
function closeDiagModal() {
  document.getElementById('diagOverlay').classList.remove('open');
  syncModalScrollLock();
}
document.getElementById('closeDiag').addEventListener('click', closeDiagModal);
document.getElementById('diagOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeDiagModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.getElementById('diagOverlay').classList.contains('open')) closeDiagModal();
});
document.getElementById('diagCopyBtn').addEventListener('click', async () => {
  try {
    await copyText(diagReportText);
    showToast(lang === 'zh' ? '诊断报告已复制' : 'Report copied');
  } catch {
    showToast(lang === 'zh' ? '复制失败' : 'Copy failed', 'err');
  }
});
document.getElementById('deviceHealthBanner').addEventListener('click', (e) => {
  if (!e.target.closest('[data-device-open]')) return;
  pendingAdminTab = 'members';
  document.getElementById('adminBtn').click();
  if (hasAdminAuth()) activateAdminTab('members');
});
`;
