// Family notices: header button + unread dot, one-line banner, reading page, and the admin publishing pane.
// This is inlined into the page script as text, so it must not contain backticks, dollar-brace or backslashes.

export const SCRIPT_NOTICES = `// --- Family notices ---
let noticeSummary = null;
let noticeList = null;
let noticeSeenBefore = 0;
let noticeAutoOpened = false;
let editingNoticeId = '';
let adminNoticeCache = [];
const NOTICE_ICON_SVG = '<svg class="callout-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 6.4v3.2h2.2l4.6 2.9V3.5L4.7 6.4H2.5Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M11.6 6.2a2.6 2.6 0 0 1 0 3.6M12.9 4.6a4.9 4.9 0 0 1 0 6.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';

function noticeSeenAt() {
  try { return Number(localStorage.getItem('agf_notice_seen_at')) || 0; } catch { return 0; }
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
  noticeSummary = summary && typeof summary === 'object' ? summary : { count: 0, latestAt: 0, latest: null, pinned: null };
  const unread = Number(noticeSummary.latestAt) > noticeSeenAt();
  const dot = document.getElementById('noticeDot');
  if (dot) dot.hidden = !unread;
  const btn = document.getElementById('noticeBtn');
  if (btn) {
    btn.title = unread
      ? (lang === 'zh' ? '有新公告' : 'New notice')
      : (lang === 'zh' ? '查看车主发布的公告' : 'Notices from the family owner');
  }

  const banner = document.getElementById('noticeBanner');
  if (banner) {
    const target = noticeSummary.pinned || (unread ? noticeSummary.latest : null);
    let dismissed = '';
    try { dismissed = localStorage.getItem('agf_notice_dismissed') || ''; } catch {}
    if (target && dismissed !== noticeBannerKey(target)) {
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
}

function renderNoticeList() {
  const body = document.getElementById('noticeBody');
  const sub = document.getElementById('noticeSub');
  const foot = document.getElementById('noticeFoot');
  if (!body) return;
  const list = noticeList || [];
  if (sub) {
    sub.textContent = list.length
      ? (lang === 'zh' ? '共 ' + list.length + ' 条 · 由车主发布，所有成员可见' : list.length + ' notices · posted by the family owner')
      : '';
  }
  if (!list.length) {
    body.innerHTML = '<div class="notice-empty">' + esc(lang === 'zh' ? '暂无公告。车主发布后会显示在这里。' : 'No notices yet.') + '</div>';
  } else {
    body.innerHTML = '<div class="notice-list">' + list.map((n) => {
      const edited = Number(n.updatedAt) - Number(n.createdAt) > 60000;
      return '<article class="notice-item' + (n.pinned ? ' is-pinned' : '') + '">' +
        '<div class="notice-item-head">' +
          '<h3 class="notice-title">' + esc(n.title) + '</h3>' +
          (n.pinned ? '<span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') +
          (Number(n.createdAt) > noticeSeenBefore ? '<span class="ntag ntag-good">' + esc(lang === 'zh' ? '新' : 'New') + '</span>' : '') +
        '</div>' +
        '<div class="notice-meta mono">' + esc(fmtNoticeTime(n.createdAt)) +
          (edited ? ' · ' + esc((lang === 'zh' ? '编辑于 ' : 'edited ') + fmtNoticeTime(n.updatedAt)) : '') + '</div>' +
        (n.body ? '<div class="notice-body">' + noticeBodyHtml(n.body) + '</div>' : '') +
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
}

function resetNoticeForm() {
  editingNoticeId = '';
  document.getElementById('noticeTitleInput').value = '';
  document.getElementById('noticeBodyInput').value = '';
  document.getElementById('noticePinnedInput').checked = false;
  document.getElementById('noticeFormMsg').textContent = '';
  syncNoticeFormUi();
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
          (n.pinned ? ' <span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') + '</div>' +
        (n.body ? '<div class="notice-admin-preview">' + esc(n.body) + '</div>' : '') +
        '<div style="font-size:11px;color:var(--muted);margin-top:3px" class="mono">' + esc(fmtNoticeTime(n.createdAt)) + '</div>' +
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
      await adminReq(wasEditing ? '/api/admin/notices/' + encodeURIComponent(editingNoticeId) : '/api/admin/notices', {
        method: wasEditing ? 'PATCH' : 'POST',
        body: JSON.stringify({ title, body, pinned }),
      });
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
