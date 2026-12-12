// Family notices: header button + unread dot, one-line banner, reading page, and the admin publishing pane.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_NOTICES = `// --- Family notices ---
let noticeSummary = null;
let noticeList = null;
let noticeSeenBefore = 0;
let noticeAutoOpened = false;
let noticeForcedKey = '';
let editingNoticeId = '';
let adminNoticeCache = [];
let adminNoticeMemberCount = 0;
const NOTICE_ICON_SVG = '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 6.4v3.2h2.2l4.6 2.9V3.5L4.7 6.4H2.5Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M11.6 6.2a2.6 2.6 0 0 1 0 3.6M12.9 4.6a4.9 4.9 0 0 1 0 6.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

function noticeSeenAt() {
  try { return Number(localStorage.getItem('agf_notice_seen_at')) || 0; } catch { return 0; }
}
// Must-read notices this browser has confirmed. A signed-in member's confirmation is also stored on the board.
function noticeLocalAcks() {
  try {
    const list = JSON.parse(localStorage.getItem('agf_notice_acked') || '[]');
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}
function rememberNoticeAck(id) {
  const list = noticeLocalAcks().filter((x) => x !== id);
  list.push(id);
  try { localStorage.setItem('agf_notice_acked', JSON.stringify(list.slice(-300))); } catch {}
}
function pendingReminders() {
  const acked = noticeLocalAcks();
  const list = noticeSummary && Array.isArray(noticeSummary.remind) ? noticeSummary.remind : [];
  return list.filter((r) => r && acked.indexOf(r.id) === -1);
}
function isNoticePending(n) {
  return Boolean(n && n.remind && !n.acked && noticeLocalAcks().indexOf(n.id) === -1);
}
function noticeBannerKey(n) {
  return n ? n.id + ':' + n.updatedAt : '';
}
function fmtNoticeTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function viewerIsAdmin() {
  return hasAdminAuth() || Boolean(lastBoardData && lastBoardData.viewer && lastBoardData.viewer.isAdmin);
}
function isNoticeModalOpen() {
  return document.getElementById('noticeOverlay').classList.contains('open');
}

// Called on every board refresh with the small summary the board payload carries.
function renderNoticeSummary(summary) {
  const prev = noticeSummary;
  noticeSummary = summary && typeof summary === 'object' ? summary : { count: 0, latestAt: 0, latest: null, pinned: null, remind: [] };
  const unread = Number(noticeSummary.latestAt) > noticeSeenAt();
  const pending = pendingReminders();
  const dot = document.getElementById('noticeDot');
  if (dot) dot.hidden = !unread && !pending.length;
  const btn = document.getElementById('noticeBtn');
  if (btn) {
    btn.title = pending.length
      ? (lang === 'zh' ? '有 ' + pending.length + ' 条公告需要确认' : pending.length + ' notice(s) need confirming')
      : unread
      ? (lang === 'zh' ? '有新公告' : 'New notice')
      : (lang === 'zh' ? '查看车主发布的公告' : 'Notices from the family owner');
  }

  const banner = document.getElementById('noticeBanner');
  if (banner) {
    const target = noticeSummary.pinned || (unread ? noticeSummary.latest : null);
    let dismissed = '';
    try { dismissed = localStorage.getItem('agf_notice_dismissed') || ''; } catch {}
    if (pending.length) {
      // A must-read notice cannot be waved away from the banner: it stays until it is confirmed.
      banner.className = 'callout show notice-banner';
      banner.dataset.noticeKey = '';
      banner.innerHTML = NOTICE_ICON_SVG +
        '<div class="notice-banner-text"><span class="callout-strong">' + esc(lang === 'zh' ? '需要确认的公告：' : 'Please confirm: ') + '</span>' +
          esc(pending[0].title) + (pending.length > 1 ? esc(lang === 'zh' ? '　等 ' + pending.length + ' 条' : ' (+' + (pending.length - 1) + ')') : '') + '</div>' +
        '<div class="notice-banner-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-notice-open>' + esc(lang === 'zh' ? '查看并确认' : 'Read') + '</button>' +
        '</div>';
    } else if (target && dismissed !== noticeBannerKey(target)) {
      const label = target.pinned
        ? (lang === 'zh' ? '置顶公告：' : 'Pinned notice: ')
        : (lang === 'zh' ? '新公告：' : 'New notice: ');
      banner.className = 'callout show notice-banner';
      banner.dataset.noticeKey = noticeBannerKey(target);
      banner.innerHTML = NOTICE_ICON_SVG +
        '<div class="notice-banner-text"><span class="callout-strong">' + esc(label) + '</span>' + esc(target.title) + '</div>' +
        '<div class="notice-banner-actions">' +
          '<button type="button" class="btn btn-sm" data-notice-open>' + esc(lang === 'zh' ? '查看' : 'Read') + '</button>' +
          '<button type="button" class="btn btn-ghost btn-icon" data-notice-dismiss title="' + esc(lang === 'zh' ? '不再提示这条' : 'Hide this one') + '" aria-label="' + esc(lang === 'zh' ? '关闭提示' : 'Dismiss') + '">✕</button>' +
        '</div>';
    } else {
      banner.className = 'callout';
      banner.innerHTML = '';
    }
  }

  // Something was published, edited or removed since the list was last fetched.
  const changed = !prev || prev.count !== noticeSummary.count || prev.latestAt !== noticeSummary.latestAt ||
    noticeBannerKey(prev.pinned) !== noticeBannerKey(noticeSummary.pinned);
  if (changed) {
    if (isNoticeModalOpen()) loadNotices();
    else noticeList = null;
  }

  if (!noticeAutoOpened) {
    noticeAutoOpened = true;
    if (location.pathname === '/notices' || (location.hash || '').indexOf('notices') !== -1) openNoticeModal();
  }

  // Must-read notices open by themselves: on every visit, and again when a new one arrives, until confirmed.
  // (Not on top of the management console, where the owner is busy writing them.)
  const forcedKey = pending.map((p) => p.id).join(',');
  if (!forcedKey) {
    noticeForcedKey = '';
  } else if (forcedKey !== noticeForcedKey && !document.getElementById('adminOverlay').classList.contains('open')) {
    noticeForcedKey = forcedKey;
    if (!isNoticeModalOpen()) openNoticeModal();
  }
}

function renderNoticeList() {
  const body = document.getElementById('noticeBody');
  const sub = document.getElementById('noticeSub');
  const foot = document.getElementById('noticeFoot');
  if (!body) return;
  // Notices still waiting for confirmation come first.
  const list = (noticeList || []).slice().sort((a, b) => Number(isNoticePending(b)) - Number(isNoticePending(a)));
  const pendingCount = list.filter(isNoticePending).length;
  if (sub) {
    sub.textContent = !list.length ? ''
      : pendingCount
        ? (lang === 'zh' ? '有 ' + pendingCount + ' 条公告需要你确认。确认之前，每次打开看板和使用反重力时都会再提醒。' : pendingCount + ' notice(s) need your confirmation. Until then you are reminded on every visit and inside Antigravity.')
        : (lang === 'zh' ? '共 ' + list.length + ' 条 · 由车主发布，所有成员可见' : list.length + ' notices · posted by the family owner');
  }
  if (!list.length) {
    body.innerHTML = '<div class="notice-empty">' + esc(lang === 'zh' ? '暂无公告。车主发布后会显示在这里。' : 'No notices yet.') + '</div>';
  } else {
    body.innerHTML = '<div class="notice-list">' + list.map((n) => {
      const edited = Number(n.updatedAt) - Number(n.createdAt) > 60000;
      const needsAck = isNoticePending(n);
      return '<article class="notice-item' + (n.pinned ? ' is-pinned' : '') + (needsAck ? ' is-remind' : '') + '">' +
        '<div class="notice-item-head">' +
          '<h3 class="notice-title">' + esc(n.title) + '</h3>' +
          (needsAck ? '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '需确认' : 'Must read') + '</span>' : '') +
          (n.pinned ? '<span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') +
          (Number(n.createdAt) > noticeSeenBefore ? '<span class="ntag ntag-good">' + esc(lang === 'zh' ? '新' : 'New') + '</span>' : '') +
        '</div>' +
        '<div class="notice-meta mono">' + esc(fmtNoticeTime(n.createdAt)) +
          (edited ? ' · ' + esc((lang === 'zh' ? '编辑于 ' : 'edited ') + fmtNoticeTime(n.updatedAt)) : '') + '</div>' +
        (n.body ? '<div class="notice-body">' + noticeBodyHtml(n.body) + '</div>' : '') +
        (needsAck ? '<div class="notice-ack-row"><button type="button" class="btn btn-primary" data-notice-ack="' + esc(n.id) + '">' +
          esc(lang === 'zh' ? '知道了，本公告不再提醒' : 'Got it, stop reminding me') + '</button></div>' : '') +
      '</article>';
    }).join('') + '</div>';
  }
  if (foot) {
    foot.innerHTML = viewerIsAdmin()
      ? '<button type="button" class="btn btn-primary" data-notice-manage>' + esc(lang === 'zh' ? '发布 / 管理公告' : 'Post / manage notices') + '</button>'
      : '';
  }
}

async function loadNotices() {
  const body = document.getElementById('noticeBody');
  if (!noticeList && body) {
    body.innerHTML = '<div class="notice-empty">' + esc(lang === 'zh' ? '正在加载公告...' : 'Loading notices...') + '</div>';
  }
  try {
    const res = await fetch('/api/notices', {
      headers: viewHeaders(),
      redirect: 'error',
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'HTTP ' + res.status);
    noticeList = Array.isArray(json.notices) ? json.notices : [];
  } catch (err) {
    if (body) {
      body.innerHTML = '<div class="notice-empty">' +
        esc(lang === 'zh' ? '公告加载失败，请稍后再打开一次。' : 'Could not load notices. Please try again.') + '</div>';
    }
    return;
  }
  renderNoticeList();
  // Reading the list clears the unread dot on this browser.
  const newest = noticeList.reduce((mx, n) => Math.max(mx, Number(n.createdAt) || 0), 0);
  if (newest > noticeSeenAt()) {
    try { localStorage.setItem('agf_notice_seen_at', String(newest)); } catch {}
  }
  if (noticeSummary) renderNoticeSummary(noticeSummary);
}

function openNoticeModal() {
  noticeSeenBefore = noticeSeenAt();
  document.getElementById('noticeOverlay').classList.add('open');
  syncModalScrollLock();
  if (noticeList) renderNoticeList();
  loadNotices();
}
function closeNoticeModal() {
  document.getElementById('noticeOverlay').classList.remove('open');
  syncModalScrollLock();
}

document.getElementById('noticeBtn').addEventListener('click', openNoticeModal);
document.getElementById('closeNotice').addEventListener('click', closeNoticeModal);
document.getElementById('noticeOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) closeNoticeModal();
});
document.getElementById('noticeBody').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-notice-ack]');
  if (!btn) return;
  const id = btn.getAttribute('data-notice-ack');
  rememberNoticeAck(id);
  renderNoticeList();
  if (noticeSummary) renderNoticeSummary(noticeSummary);
  showToast(lang === 'zh' ? '已确认，这条公告不再提醒' : 'Confirmed');
  // Signed-in members are also recorded on the board, which stops the reminder inside Antigravity.
  try {
    await fetch('/api/notices/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agy-family', ...viewHeaders() },
      credentials: 'same-origin',
      redirect: 'error',
      body: JSON.stringify({ ids: [id] }),
    });
  } catch {}
});
document.getElementById('noticeFoot').addEventListener('click', (e) => {
  if (!e.target.closest('[data-notice-manage]')) return;
  closeNoticeModal();
  pendingAdminTab = 'notices';
  document.getElementById('adminBtn').click();
  if (hasAdminAuth()) activateAdminTab('notices');
});
document.getElementById('noticeBanner').addEventListener('click', (e) => {
  const banner = e.currentTarget;
  if (e.target.closest('[data-notice-dismiss]')) {
    try { localStorage.setItem('agf_notice_dismissed', banner.dataset.noticeKey || ''); } catch {}
    banner.className = 'callout';
    banner.innerHTML = '';
    return;
  }
  openNoticeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || confirmResolver || !isNoticeModalOpen()) return;
  closeNoticeModal();
});

// --- Admin: publish, edit, delete ---
function syncNoticeFormUi() {
  const head = document.getElementById('noticeFormHead');
  const saveBtn = document.getElementById('noticeSaveBtn');
  const cancelBtn = document.getElementById('noticeCancelEditBtn');
  const counter = document.getElementById('noticeBodyCount');
  const bodyEl = document.getElementById('noticeBodyInput');
  const editing = Boolean(editingNoticeId);
  if (head) head.textContent = editing ? (lang === 'zh' ? '编辑公告' : 'Edit notice') : (lang === 'zh' ? '发布公告' : 'Post a notice');
  if (saveBtn) saveBtn.textContent = editing ? (lang === 'zh' ? '保存修改' : 'Save changes') : (lang === 'zh' ? '发布公告' : 'Post notice');
  if (cancelBtn) {
    cancelBtn.style.display = editing ? 'inline-flex' : 'none';
    cancelBtn.textContent = lang === 'zh' ? '取消编辑' : 'Cancel';
  }
  if (counter && bodyEl) counter.textContent = bodyEl.value.length + ' / 4000';
  const againRow = document.getElementById('noticeRemindAgainRow');
  if (againRow) againRow.style.display = editing ? '' : 'none';
}

function resetNoticeForm() {
  editingNoticeId = '';
  document.getElementById('noticeTitleInput').value = '';
  document.getElementById('noticeBodyInput').value = '';
  document.getElementById('noticePinnedInput').checked = false;
  document.getElementById('noticeRemindInput').checked = true;
  document.getElementById('noticeRemindAgainInput').checked = false;
  document.getElementById('noticeFormMsg').textContent = '';
  syncNoticeFormUi();
}

// Who confirmed a must-read notice, e.g. "已确认 2/5：小明、小红". Only members signed in with their own invite count.
function adminNoticeAckLine(n) {
  const names = (n.ackedBy || []).map((a) => a.name);
  const head = lang === 'zh'
    ? '已确认 ' + names.length + '/' + adminNoticeMemberCount
    : 'Confirmed ' + names.length + '/' + adminNoticeMemberCount;
  return names.length ? head + (lang === 'zh' ? '：' : ': ') + names.join(lang === 'zh' ? '、' : ', ') : head;
}

function renderAdminNotices() {
  const el = document.getElementById('adminNoticeList');
  if (!el) return;
  if (!adminNoticeCache.length) {
    el.innerHTML = '<div style="font-size:12px;color:var(--muted)">' + esc(lang === 'zh' ? '还没有发布过公告' : 'No notices posted yet') + '</div>';
    return;
  }
  el.innerHTML = adminNoticeCache.map((n) =>
    '<div class="log-row notice-admin-row">' +
      '<div>' +
        '<div class="notice-admin-title">' + esc(n.title) +
          (n.remind ? ' <span class="ntag ntag-over">' + esc(lang === 'zh' ? '强制提醒' : 'Must read') + '</span>' : '') +
          (n.pinned ? ' <span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') + '</div>' +
        (n.body ? '<div class="notice-admin-preview">' + esc(n.body) + '</div>' : '') +
        '<div style="font-size:11px;color:var(--muted);margin-top:3px" class="mono">' + esc(fmtNoticeTime(n.createdAt)) + '</div>' +
        (n.remind ? '<div class="notice-admin-acks">' + esc(adminNoticeAckLine(n)) + '</div>' : '') +
      '</div>' +
      '<div class="notice-admin-actions">' +
        '<button type="button" class="btn btn-sm" data-notice-edit="' + esc(n.id) + '">' + esc(lang === 'zh' ? '编辑' : 'Edit') + '</button>' +
        '<button type="button" class="btn btn-sm btn-danger" data-notice-del="' + esc(n.id) + '">' + esc(lang === 'zh' ? '删除' : 'Delete') + '</button>' +
      '</div>' +
    '</div>'
  ).join('');
}

async function loadAdminNotices() {
  const el = document.getElementById('adminNoticeList');
  syncNoticeFormUi();
  try {
    const data = await adminReq('/api/admin/notices');
    adminNoticeCache = Array.isArray(data.notices) ? data.notices : [];
    adminNoticeMemberCount = Number(data.memberCount) || 0;
  } catch (err) {
    if (el) el.innerHTML = '<div style="font-size:12px;color:var(--danger)">' + esc(err.message || String(err)) + '</div>';
    return;
  }
  renderAdminNotices();
}

// After any change: reload the admin list and let the board pick up the new summary.
async function refreshNoticesEverywhere() {
  noticeList = null;
  await loadAdminNotices();
  fetchBoard({ silent: true });
}

document.getElementById('noticeBodyInput').addEventListener('input', syncNoticeFormUi);
document.getElementById('noticeCancelEditBtn').addEventListener('click', resetNoticeForm);
document.getElementById('noticeSaveBtn').addEventListener('click', async (e) => {
  const msg = document.getElementById('noticeFormMsg');
  const title = document.getElementById('noticeTitleInput').value.trim();
  const body = document.getElementById('noticeBodyInput').value;
  const pinned = document.getElementById('noticePinnedInput').checked;
  const remind = document.getElementById('noticeRemindInput').checked;
  const remindAgain = document.getElementById('noticeRemindAgainInput').checked;
  msg.style.color = 'var(--danger)';
  msg.textContent = '';
  if (!title) {
    msg.textContent = lang === 'zh' ? '请先填写标题' : 'Title is required';
    document.getElementById('noticeTitleInput').focus();
    return;
  }
  await withBtnLoading(e.currentTarget, async () => {
    try {
      const wasEditing = Boolean(editingNoticeId);
      const saved = await adminReq(wasEditing ? '/api/admin/notices/' + encodeURIComponent(editingNoticeId) : '/api/admin/notices', {
        method: wasEditing ? 'PATCH' : 'POST',
        body: JSON.stringify(wasEditing ? { title, body, pinned, remind, remindAgain } : { title, body, pinned, remind }),
      });
      // The author has obviously read it: do not pop it up in this browser.
      if (saved && saved.notice && saved.notice.id) rememberNoticeAck(saved.notice.id);
      resetNoticeForm();
      showToast(wasEditing ? (lang === 'zh' ? '公告已更新' : 'Notice updated') : (lang === 'zh' ? '公告已发布' : 'Notice posted'));
      await refreshNoticesEverywhere();
    } catch (err) {
      msg.textContent = err.message || String(err);
    }
  });
});
document.getElementById('adminNoticeList').addEventListener('click', async (e) => {
  const editBtn = e.target.closest('[data-notice-edit]');
  const delBtn = e.target.closest('[data-notice-del]');
  if (editBtn) {
    const n = adminNoticeCache.find((x) => x.id === editBtn.getAttribute('data-notice-edit'));
    if (!n) return;
    editingNoticeId = n.id;
    document.getElementById('noticeTitleInput').value = n.title;
    document.getElementById('noticeBodyInput').value = n.body || '';
    document.getElementById('noticePinnedInput').checked = Boolean(n.pinned);
    document.getElementById('noticeRemindInput').checked = Boolean(n.remind);
    document.getElementById('noticeRemindAgainInput').checked = false;
    document.getElementById('noticeFormMsg').textContent = '';
    syncNoticeFormUi();
    document.getElementById('noticeTitleInput').focus();
    return;
  }
  if (delBtn) {
    const id = delBtn.getAttribute('data-notice-del');
    const n = adminNoticeCache.find((x) => x.id === id);
    const ok = await showConfirmDialog({
      title: lang === 'zh' ? '删除这条公告？' : 'Delete this notice?',
      message: (n ? '「' + n.title + '」' : '') + (lang === 'zh' ? ' 删除后所有成员都看不到，且无法恢复。' : ' It disappears for everyone and cannot be restored.'),
      confirmText: lang === 'zh' ? '删除' : 'Delete',
    });
    if (!ok) return;
    try {
      await adminReq('/api/admin/notices/' + encodeURIComponent(id), { method: 'DELETE' });
      if (editingNoticeId === id) resetNoticeForm();
      showToast(lang === 'zh' ? '公告已删除' : 'Notice deleted');
      await refreshNoticesEverywhere();
    } catch (err) {
      showToast(err.message || String(err), 'err');
    }
  }
});
document.getElementById('langBtn').addEventListener('click', () => {
  setTimeout(() => {
    syncNoticeFormUi();
    renderAdminNotices();
    if (isNoticeModalOpen()) renderNoticeList();
  }, 0);
});
`;
