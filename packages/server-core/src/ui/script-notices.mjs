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
// Who-has-seen-it reporting: ids that were on this visitor's screen / dismissed, waiting to be stored on the board.
let noticeSeenMarked = {};
let noticeSeenQueue = [];
let noticeAckQueue = [];
let noticeReportTimer = 0;
let noticeObserver = null;
let noticeWhoOpen = false;
let noticeWhoDone = false;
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

// Which member this visitor is: signed in, or the name they picked for themselves in this browser.
function noticeIdentity() {
  const members = (lastBoardData && Array.isArray(lastBoardData.members)) ? lastBoardData.members : [];
  const viewer = lastBoardData && lastBoardData.viewer;
  if (viewer && viewer.memberId) {
    const mine = members.find((m) => m.id === viewer.memberId);
    return { id: viewer.memberId, name: mine ? mine.name : (viewer.memberName || ''), signedIn: true };
  }
  const me = myMemberId ? members.find((m) => m.id === myMemberId) : null;
  return me ? { id: me.id, name: me.name, signedIn: false } : null;
}

// Sends what is waiting to the board. Without a known member nothing is sent; it waits until they say who they are.
async function flushNoticeReports() {
  noticeReportTimer = 0;
  const who = noticeIdentity();
  if (!who) return;
  const send = async (path, queue) => {
    if (!queue.length) return;
    const ids = queue.splice(0);
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'agy-family', ...viewHeaders() },
        credentials: 'same-origin',
        redirect: 'error',
        body: JSON.stringify({ ids, me: who.id }),
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
    } catch {
      ids.forEach((id) => queue.push(id));
    }
  };
  await send('/api/notices/seen', noticeSeenQueue);
  await send('/api/notices/ack', noticeAckQueue);
}
function scheduleNoticeReports() {
  if (noticeReportTimer) return;
  noticeReportTimer = setTimeout(flushNoticeReports, 1200);
}
function markNoticeSeen(id) {
  if (!id || noticeSeenMarked[id]) return;
  noticeSeenMarked[id] = true;
  noticeSeenQueue.push(id);
  scheduleNoticeReports();
}
// A notice counts as seen once a good part of it has actually been on screen in a visible tab.
function watchNoticesOnScreen() {
  if (noticeObserver) { noticeObserver.disconnect(); noticeObserver = null; }
  if (!isNoticeModalOpen() || document.visibilityState !== 'visible') return;
  const items = Array.from(document.querySelectorAll('#noticeBody [data-notice-id]'));
  if (!items.length) return;
  if (typeof IntersectionObserver !== 'function') {
    items.forEach((el) => markNoticeSeen(el.getAttribute('data-notice-id')));
    return;
  }
  noticeObserver = new IntersectionObserver((entries) => {
    if (!isNoticeModalOpen() || document.visibilityState !== 'visible') return;
    entries.forEach((en) => {
      if (en.isIntersecting && (en.intersectionRatio >= 0.5 || en.intersectionRect.height >= 120)) {
        markNoticeSeen(en.target.getAttribute('data-notice-id'));
      }
    });
  }, { threshold: [0, 0.25, 0.5, 0.75, 1] });
  items.forEach((el) => noticeObserver.observe(el));
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isNoticeModalOpen() && !noticeWhoOpen) watchNoticesOnScreen();
});

// On a board anyone can open, the only way to know who read a notice is to ask. Asked once per browser, when the
// visitor closes the notices; "not on the list" is remembered for this browser session.
function noticeWhoCandidates() {
  const list = (lastBoardData && Array.isArray(lastBoardData.members)) ? lastBoardData.members : [];
  // The owner goes last, as on the board.
  const isOwner = (m) => Boolean(m && (m.quotaImmune || m.role === 'manager'));
  return list.filter((m) => !isOwner(m)).concat(list.filter(isOwner));
}
function shouldAskNoticeWho() {
  if (noticeWhoDone || viewerIsAdmin() || noticeIdentity()) return false;
  if (!noticeSeenQueue.length && !noticeAckQueue.length) return false;
  try { if (sessionStorage.getItem('agf_notice_who_skip')) return false; } catch {}
  return noticeWhoCandidates().length > 0;
}
function showNoticeWho() {
  noticeWhoOpen = true;
  if (noticeObserver) { noticeObserver.disconnect(); noticeObserver = null; }
  const sub = document.getElementById('noticeSub');
  const foot = document.getElementById('noticeFoot');
  if (sub) sub.textContent = '';
  if (foot) foot.innerHTML = '';
  document.getElementById('noticeBody').innerHTML =
    '<div class="notice-who">' +
      '<div class="notice-who-title">' + esc(lang === 'zh' ? '关闭前，点一下你的名字' : 'Before you go, tap your name') + '</div>' +
      '<div class="notice-who-desc">' + esc(lang === 'zh'
        ? '车主会看到你已经看过公告，就不用再单独来问你。这台设备只需要选这一次。'
        : 'The owner will see that you have read the notices. You only choose once on this device.') + '</div>' +
      '<div class="notice-who-list">' + noticeWhoCandidates().map((m) =>
        '<button type="button" class="btn notice-who-btn" data-notice-who="' + esc(m.id) + '">' +
          '<span class="dot" style="background:' + esc(m.color || 'var(--primary)') + '"></span>' + esc(m.name) + '</button>').join('') + '</div>' +
      '<div class="notice-who-foot"><button type="button" class="notice-quiet-btn" data-notice-who-skip>' +
        esc(lang === 'zh' ? '我不在名单里' : 'I am not on the list') + '</button></div>' +
    '</div>';
}
function finishNoticeWho(memberId) {
  noticeWhoOpen = false;
  noticeWhoDone = true;
  if (memberId) {
    myMemberId = memberId;
    try { localStorage.setItem('agf_me_id', memberId); } catch {}
    const who = noticeIdentity();
    flushNoticeReports();
    if (who) showToast(lang === 'zh' ? '已记下：' + who.name + ' 看过公告了' : 'Noted: ' + who.name + ' has read the notices');
    if (lastBoardData) renderBoard(lastBoardData);
  } else {
    try { sessionStorage.setItem('agf_notice_who_skip', '1'); } catch {}
  }
  closeNoticeModal();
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
      ? (lang === 'zh' ? '有 ' + pending.length + ' 条重要公告' : pending.length + ' important notice(s)')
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
      // A must-read notice cannot be waved away from the banner: it stays until the visitor chooses "do not show again".
      banner.className = 'callout show notice-banner';
      banner.dataset.noticeKey = '';
      banner.innerHTML = NOTICE_ICON_SVG +
        '<div class="notice-banner-text"><span class="callout-strong">' + esc(lang === 'zh' ? '重要公告：' : 'Important: ') + '</span>' +
          esc(pending[0].title) + (pending.length > 1 ? esc(lang === 'zh' ? '　等 ' + pending.length + ' 条' : ' (+' + (pending.length - 1) + ')') : '') + '</div>' +
        '<div class="notice-banner-actions">' +
          '<button type="button" class="btn btn-sm btn-primary" data-notice-open>' + esc(lang === 'zh' ? '查看' : 'Read') + '</button>' +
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
  if (!body || noticeWhoOpen) return;
  // Must-read notices that still pop up come first. Expired ones are kept for the record but folded away below.
  const all = noticeList || [];
  const list = all.filter((n) => !n.expired).sort((a, b) => Number(isNoticePending(b)) - Number(isNoticePending(a)));
  const expiredList = all.filter((n) => n.expired);
  const pendingCount = list.filter(isNoticePending).length;
  if (sub) {
    const who = noticeIdentity();
    const line = !list.length ? ''
      : pendingCount
        ? (lang === 'zh' ? '有 ' + pendingCount + ' 条重要公告，每次打开看板都会再弹出。' : pendingCount + ' important notice(s). They pop up on every visit.')
        : (lang === 'zh' ? '共 ' + list.length + ' 条 · 由车主发布，所有成员可见' : list.length + ' notices · posted by the family owner');
    // Someone who picked their own name can correct a wrong pick.
    sub.innerHTML = esc(line) + (list.length && who && !who.signedIn
      ? ' <span class="notice-who-me">' + esc(lang === 'zh' ? '· 你是 ' + who.name : '· You are ' + who.name) +
        ' <button type="button" class="notice-quiet-btn" data-notice-who-change>' + esc(lang === 'zh' ? '不是我' : 'Not me') + '</button></span>'
      : '');
  }
  const renderItem = (n) => {
      const edited = Number(n.updatedAt) - Number(n.createdAt) > 60000;
      const needsAck = !n.expired && isNoticePending(n);
      return '<article class="notice-item' + (n.pinned ? ' is-pinned' : '') + (needsAck ? ' is-remind' : '') + (n.expired ? ' is-expired' : '') + '" data-notice-id="' + esc(n.id) + '">' +
        '<div class="notice-item-head">' +
          '<h3 class="notice-title">' + esc(n.title) + '</h3>' +
          (needsAck ? '<span class="ntag ntag-over">' + esc(lang === 'zh' ? '重要' : 'Important') + '</span>' : '') +
          (n.pinned ? '<span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') +
          (n.expired ? '<span class="ntag ntag-gray">' + esc(lang === 'zh' ? '已过期' : 'Expired') + '</span>' : '') +
          (!n.expired && Number(n.createdAt) > noticeSeenBefore ? '<span class="ntag ntag-good">' + esc(lang === 'zh' ? '新' : 'New') + '</span>' : '') +
        '</div>' +
        '<div class="notice-meta mono">' + esc(fmtNoticeTime(n.createdAt)) +
          (edited ? ' · ' + esc((lang === 'zh' ? '编辑于 ' : 'edited ') + fmtNoticeTime(n.updatedAt)) : '') +
          (!n.expired && n.expiresAt ? ' · ' + esc((lang === 'zh' ? '有效至 ' : 'until ') + fmtNoticeTime(n.expiresAt).slice(5)) : '') + '</div>' +
        (n.body ? '<div class="notice-body">' + noticeBodyHtml(n.body) + '</div>' : '') +
        // "Close" is the obvious button; "do not show again" is quiet and asks once more before it takes effect.
        (needsAck ? '<div class="notice-ack-row">' +
          '<button type="button" class="notice-quiet-btn" data-notice-ack="' + esc(n.id) + '">' + esc(lang === 'zh' ? '不再显示' : 'Do not show again') + '</button>' +
          '<button type="button" class="btn btn-primary notice-close-btn" data-notice-close>' + esc(lang === 'zh' ? '关闭' : 'Close') + '</button>' +
        '</div>' : '') +
      '</article>';
  };
  const expiredHtml = expiredList.length
    ? '<details class="notice-expired-group"><summary>' + esc(lang === 'zh' ? '已过期的公告（' + expiredList.length + ' 条）' : 'Expired notices (' + expiredList.length + ')') + '</summary>' +
      '<div class="notice-list">' + expiredList.map(renderItem).join('') + '</div></details>'
    : '';
  if (!list.length) {
    body.innerHTML = '<div class="notice-empty">' + esc(lang === 'zh' ? '暂无公告。车主发布后会显示在这里。' : 'No notices yet.') + '</div>' + expiredHtml;
  } else {
    body.innerHTML = '<div class="notice-list">' + list.map(renderItem).join('') + '</div>' + expiredHtml;
  }
  if (foot) {
    foot.innerHTML = viewerIsAdmin()
      ? '<button type="button" class="btn btn-primary" data-notice-manage>' + esc(lang === 'zh' ? '发布 / 管理公告' : 'Post / manage notices') + '</button>'
      : '';
  }
  watchNoticesOnScreen();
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
  noticeWhoOpen = false;
  if (noticeObserver) { noticeObserver.disconnect(); noticeObserver = null; }
  document.getElementById('noticeOverlay').classList.remove('open');
  syncModalScrollLock();
  if (noticeSeenQueue.length || noticeAckQueue.length) flushNoticeReports();
}
// Every way of closing goes through here: an unknown visitor is first asked who they are (once).
function requestCloseNoticeModal() {
  if (noticeWhoOpen) { finishNoticeWho(''); return; }
  if (shouldAskNoticeWho()) { showNoticeWho(); return; }
  closeNoticeModal();
}

document.getElementById('noticeBtn').addEventListener('click', openNoticeModal);
document.getElementById('closeNotice').addEventListener('click', requestCloseNoticeModal);
document.getElementById('noticeOverlay').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) requestCloseNoticeModal();
});
document.getElementById('noticeSub').addEventListener('click', (e) => {
  if (!e.target.closest('[data-notice-who-change]')) return;
  // Forget the picked name and report this visit again under the right one.
  myMemberId = '';
  try { localStorage.removeItem('agf_me_id'); } catch {}
  noticeWhoDone = false;
  Object.keys(noticeSeenMarked).forEach((id) => { if (noticeSeenQueue.indexOf(id) === -1) noticeSeenQueue.push(id); });
  showNoticeWho();
});
document.getElementById('noticeBody').addEventListener('click', async (e) => {
  const whoBtn = e.target.closest('[data-notice-who]');
  if (whoBtn) { finishNoticeWho(whoBtn.getAttribute('data-notice-who')); return; }
  if (e.target.closest('[data-notice-who-skip]')) { finishNoticeWho(''); return; }
  if (e.target.closest('[data-notice-close]')) { requestCloseNoticeModal(); return; }
  const btn = e.target.closest('[data-notice-ack]');
  if (!btn) return;
  const id = btn.getAttribute('data-notice-ack');
  const n = (noticeList || []).find((x) => x.id === id);
  // Deliberate on purpose: a second question, with the safe answer focused.
  const ok = await showConfirmDialog({
    title: lang === 'zh' ? '确定不再显示这条公告？' : 'Stop showing this notice?',
    message: (n ? '「' + n.title + '」' : '') + (lang === 'zh'
      ? '以后不会再自动弹出，只能点右上角的「公告」找到它。如果公告里要你做的事还没做完，请选「继续提醒我」。'
      : ' will no longer pop up; you can still find it under Notices. If you have not done what it asks yet, keep the reminder.'),
    confirmText: lang === 'zh' ? '我已看完，不再显示' : 'I have read it, stop showing',
    cancelText: lang === 'zh' ? '继续提醒我' : 'Keep reminding me',
    focusCancel: true,
  });
  if (!ok) return;
  rememberNoticeAck(id);
  noticeAckQueue.push(id);
  flushNoticeReports();
  renderNoticeList();
  if (noticeSummary) renderNoticeSummary(noticeSummary);
  showToast(lang === 'zh' ? '这条公告不会再自动弹出' : 'This notice will not pop up again');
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
  requestCloseNoticeModal();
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

// datetime-local values are in the browser's own time zone.
function noticeExpiryInputValue(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function noticeExpiryFromInput() {
  const v = document.getElementById('noticeExpiresInput').value;
  if (!v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function resetNoticeForm() {
  editingNoticeId = '';
  document.getElementById('noticeTitleInput').value = '';
  document.getElementById('noticeBodyInput').value = '';
  document.getElementById('noticePinnedInput').checked = false;
  document.getElementById('noticeRemindInput').checked = true;
  document.getElementById('noticeRemindAgainInput').checked = false;
  document.getElementById('noticeExpiresInput').value = '';
  document.getElementById('noticeFormMsg').textContent = '';
  syncNoticeFormUi();
}

// Per notice: who has seen it, who has not (the ones to nudge), and who chose "do not show again".
function adminNoticeStatusHtml(n) {
  const sep = lang === 'zh' ? '、' : ', ';
  const total = adminNoticeMemberCount;
  const seen = n.seenBy || [];
  const unseen = n.unseen || [];
  const acked = n.ackedBy || [];
  const shortTime = (ts) => { const full = fmtNoticeTime(ts); return full ? full.slice(5) : ''; };
  let html = '';
  if (!total) {
    return '<div class="notice-admin-acks">' + esc(lang === 'zh' ? '还没有车友，暂无阅读记录' : 'No members yet') + '</div>';
  }
  html += '<div class="notice-admin-acks' + (unseen.length ? ' is-unseen' : ' is-allseen') + '">' +
    (unseen.length
      ? '<strong>' + esc(lang === 'zh' ? '未看 ' + unseen.length + ' 人' : unseen.length + ' not seen') + '</strong>' + esc((lang === 'zh' ? '：' : ': ') + unseen.map((m) => m.name).join(sep))
      : '<strong>' + esc(lang === 'zh' ? '全部车友都看过了' : 'Everyone has seen it') + '</strong>') +
    '</div>';
  html += '<div class="notice-admin-acks">' + esc(lang === 'zh' ? '已看 ' + seen.length + '/' + total : 'Seen ' + seen.length + '/' + total) +
    (seen.length ? esc((lang === 'zh' ? '：' : ': ') + seen.map((v) => v.name + '（' + shortTime(v.at) + (v.claimed ? (lang === 'zh' ? '，没登录' : ', not signed in') : '') + '）').join(sep)) : '') + '</div>';
  if (n.remind) {
    html += '<div class="notice-admin-acks">' + esc(lang === 'zh' ? '已选「不再显示」 ' + acked.length + '/' + total : 'Dismissed ' + acked.length + '/' + total) +
      (acked.length ? esc((lang === 'zh' ? '：' : ': ') + acked.map((a) => a.name + (a.claimed ? (lang === 'zh' ? '（没登录）' : ' (not signed in)') : '')).join(sep)) : '') + '</div>';
  }
  return html;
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
          (n.pinned ? ' <span class="ntag ntag-notice">' + esc(lang === 'zh' ? '置顶' : 'Pinned') + '</span>' : '') +
          (n.expired ? ' <span class="ntag ntag-gray">' + esc(lang === 'zh' ? '已过期' : 'Expired') + '</span>' : '') +
          (!n.expired && n.expiresAt ? ' <span class="ntag ntag-gray">' + esc((lang === 'zh' ? '将于 ' : 'expires ') + fmtNoticeTime(n.expiresAt).slice(5) + (lang === 'zh' ? ' 过期' : '')) + '</span>' : '') + '</div>' +
        (n.body ? '<div class="notice-admin-preview">' + esc(n.body) + '</div>' : '') +
        '<div style="font-size:11px;color:var(--muted);margin-top:3px" class="mono">' + esc(fmtNoticeTime(n.createdAt)) + '</div>' +
        adminNoticeStatusHtml(n) +
      '</div>' +
      '<div class="notice-admin-actions">' +
        '<button type="button" class="btn btn-sm" data-notice-edit="' + esc(n.id) + '">' + esc(lang === 'zh' ? '编辑' : 'Edit') + '</button>' +
        '<button type="button" class="btn btn-sm" data-notice-expire="' + esc(n.id) + '" data-expired="' + (n.expired ? '1' : '0') + '" title="' + esc(n.expired
          ? (lang === 'zh' ? '重新列为正常公告（不会自动恢复置顶和强制提醒）' : 'List it as a normal notice again')
          : (lang === 'zh' ? '保留这条公告，但不再弹出、不再在顶部提示，列表里置灰排在最后' : 'Keep it, but stop all prompts; listed last, greyed out')) + '">' +
          esc(n.expired ? (lang === 'zh' ? '恢复' : 'Restore') : (lang === 'zh' ? '标为过期' : 'Expire')) + '</button>' +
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
  const expiresAt = noticeExpiryFromInput();
  msg.style.color = 'var(--danger)';
  msg.textContent = '';
  if (!title) {
    msg.textContent = lang === 'zh' ? '请先填写标题' : 'Title is required';
    document.getElementById('noticeTitleInput').focus();
    return;
  }
  if (expiresAt && expiresAt <= Date.now()) {
    msg.textContent = lang === 'zh' ? '过期时间要晚于现在' : 'The expiry time must be in the future';
    return;
  }
  await withBtnLoading(e.currentTarget, async () => {
    try {
      const wasEditing = Boolean(editingNoticeId);
      const saved = await adminReq(wasEditing ? '/api/admin/notices/' + encodeURIComponent(editingNoticeId) : '/api/admin/notices', {
        method: wasEditing ? 'PATCH' : 'POST',
        body: JSON.stringify(wasEditing ? { title, body, pinned, remind, remindAgain, expiresAt } : { title, body, pinned, remind, expiresAt }),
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
  const expireBtn = e.target.closest('[data-notice-expire]');
  if (expireBtn) {
    const id = expireBtn.getAttribute('data-notice-expire');
    const expire = expireBtn.getAttribute('data-expired') !== '1';
    try {
      await adminReq('/api/admin/notices/' + encodeURIComponent(id), { method: 'PATCH', body: JSON.stringify({ expired: expire }) });
      showToast(expire ? (lang === 'zh' ? '已标为过期，不再提醒' : 'Marked expired') : (lang === 'zh' ? '已恢复' : 'Restored'));
      await refreshNoticesEverywhere();
    } catch (err) {
      showToast(err.message || String(err), 'err');
    }
    return;
  }
  if (editBtn) {
    const n = adminNoticeCache.find((x) => x.id === editBtn.getAttribute('data-notice-edit'));
    if (!n) return;
    editingNoticeId = n.id;
    document.getElementById('noticeTitleInput').value = n.title;
    document.getElementById('noticeBodyInput').value = n.body || '';
    document.getElementById('noticePinnedInput').checked = Boolean(n.pinned);
    document.getElementById('noticeRemindInput').checked = Boolean(n.remind);
    document.getElementById('noticeRemindAgainInput').checked = false;
    document.getElementById('noticeExpiresInput').value = n.expired ? '' : noticeExpiryInputValue(n.expiresAt);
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
