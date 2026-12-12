// Device status on the board (family branch): a per-member tag that says whether their devices are on the family
// build, and — for the owner — an overview in the management console with a ready-to-paste reminder.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_DEVICES = `// --- Device status ---
const DEVICE_NL = String.fromCharCode(10);
let deviceReminderText = '';

function deviceStateWord(a) {
  if (a.state === 'old') return lang === 'zh' ? '原版' : 'upstream';
  if (a.state === 'behind') return lang === 'zh' ? '待自动更新' : 'update pending';
  if (a.state === 'idle') return lang === 'zh' ? '久未联络' : 'idle';
  return lang === 'zh' ? '新版' : 'family build';
}

// Tag next to a member's name on the board. Everyone sees it, so members notice their own outdated device too.
function renderClientStateTag(m, d) {
  const devices = Array.isArray(m.recentDevices) ? m.recentDevices : [];
  if (!devices.length) {
    if (m.lastSeenAt) return '';
    return '<span class="ntag ntag-gray" title="' + esc(lang === 'zh' ? '还没有设备加入：没装客户端，或没执行加入命令' : 'No device has joined yet') + '">' +
      esc(lang === 'zh' ? '未安装客户端' : 'No client yet') + '</span>';
  }
  const stable = (d && d.clientBuilds && d.clientBuilds.stable) || '';
  const rated = devices.map((dev) => ({ dev, a: assessClientDevice({ version: dev.clientVersion, lastSeenAt: dev.lastSeenAt }, { stableLabel: stable, lang }) }));
  const active = rated.filter((r) => !r.a.idle);
  const pool = active.length ? active : rated.slice(0, 1);
  const old = pool.filter((r) => !r.a.family);
  const behind = pool.filter((r) => r.a.family && r.a.behind);
  const tip = rated.map((r) =>
    (r.dev.tag || '') + (r.dev.platform ? ' ' + r.dev.platform : '') + ' · v' + (r.dev.clientVersion || '?') +
    '（' + deviceStateWord(r.a) + '）' + (r.dev.lastSeenAt ? ' · ' + fmtAgo(r.dev.lastSeenAt) : '')
  ).join(' | ');
  const many = pool.length > 1;
  let cls = 'ntag-good';
  let text = '';
  if (old.length) {
    cls = 'ntag-over';
    text = many
      ? (lang === 'zh' ? old.length + '/' + pool.length + ' 台是原版 · 需换新版' : old.length + '/' + pool.length + ' on upstream · switch needed')
      : (lang === 'zh' ? '原版 v' + (old[0].dev.clientVersion || '?') + ' · 需换新版' : 'upstream v' + (old[0].dev.clientVersion || '?') + ' · switch needed');
  } else if (behind.length) {
    cls = 'ntag-warn';
    text = many
      ? (lang === 'zh' ? behind.length + '/' + pool.length + ' 台待自动更新' : behind.length + '/' + pool.length + ' updating')
      : 'v' + behind[0].dev.clientVersion + (lang === 'zh' ? ' · 待自动更新' : ' · update pending');
  } else if (!active.length) {
    cls = 'ntag-gray';
    text = 'v' + (pool[0].dev.clientVersion || '?') + (lang === 'zh' ? ' · 久未联络' : ' · idle');
  } else {
    text = (lang === 'zh' ? '新版 v' : 'v') + (pool[0].dev.clientVersion || '?') + (many ? (lang === 'zh' ? ' · ' + pool.length + ' 台' : ' · ' + pool.length + ' devices') : '');
  }
  return '<span class="ntag ' + cls + ' mono" title="' + esc(tip) + '">' + esc(text) + '</span>';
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

// Management console → members: every device with its version and anything that needs attention.
function renderAdminDeviceHealth(data) {
  const box = document.getElementById('adminDeviceHealth');
  if (!box) return;
  const stable = (data && data.clientBuilds && data.clientBuilds.stable) || '';
  const members = ((data && data.members) || []).filter((m) => m.active !== 0 && m.active !== false);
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
    const head = '<div class="dh-member">' + esc(m.name) +
      (m.role === 'manager' ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '管理员' : 'manager') + '</span>' : '') + '</div>';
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
        { stableLabel: stable, lang },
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
      return '<div class="dh-dev ' + cls + '"><span class="dh-ico">' + ico + '</span><span>' +
          '<span class="mono">' + esc(tag + ' ' + (dev.platform || '?') + ' · v' + (dev.clientVersion || '?')) + '</span>' +
          (dev.diag && dev.diag.channel === 'canary' ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '先行通道' : 'canary') + '</span>' : '') +
          ' <span class="dh-ago">' + esc((lang === 'zh' ? '最近联络 ' : 'seen ') + fmtAgo(dev.lastSeenAt)) + '</span>' +
          a.issues.map((i) => '<div class="dh-issue' + (i.level === 'note' ? ' is-note' : '') + '">' + esc(i.text) + '</div>').join('') +
        '</span></div>';
    });
    if (oldHere.length) oldByMember.push('· ' + m.name + '：' + oldHere.join(lang === 'zh' ? '、' : ', '));
    rows.push(head + lines.join(''));
  }

  const installCmd = 'npm i -g ' + location.origin + '/dl/agy-family.tgz';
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
  if (pendingUpdate) sub.push(lang === 'zh' ? pendingUpdate + ' 台待自动更新（无需处理）' : pendingUpdate + ' updating by themselves');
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

document.getElementById('adminDeviceHealth').addEventListener('click', async (e) => {
  if (!e.target.closest('[data-device-copy]') || !deviceReminderText) return;
  try {
    await copyText(deviceReminderText);
    showToast(lang === 'zh' ? '提醒文字已复制，可以直接发到群里' : 'Reminder copied');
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
