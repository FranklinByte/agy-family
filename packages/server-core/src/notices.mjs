// Family notices (family branch): short announcements written by the board admin and readable by anyone who
// can open the board. Stored as plain text; the page escapes everything and only turns http(s) URLs into links.
//
// A notice marked `remind` is a must-read: the board pops it up on every visit and the client interrupts a turn
// inside Antigravity to show it, repeatedly, until the member confirms it. Confirmations are kept per member in
// `notice_acks`, so confirming on one device (or on the board while signed in) silences every device.

import { randomId } from './crypto.mjs';

export const NOTICE_TITLE_MAX = 80;
export const NOTICE_BODY_MAX = 4000;
export const NOTICE_LIMIT = 100;
/** How many unconfirmed must-read notices one client response carries, and how much of each body. */
export const NOTICE_FEED_LIMIT = 5;
export const NOTICE_FEED_BODY_MAX = 1200;
const NOTICE_ID_RE = /^ntc_[0-9a-f]{6,40}$/;
const MAX_ACK_IDS = 50;

export const CREATE_NOTICES_SQL = `CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    remind INTEGER NOT NULL DEFAULT 1
  )`;

/** For boards whose `notices` table was created before must-read notices existed. */
export const ADD_NOTICE_REMIND_COLUMN_SQL = 'ALTER TABLE notices ADD COLUMN remind INTEGER NOT NULL DEFAULT 1';

export const CREATE_NOTICE_ACKS_SQL = `CREATE TABLE IF NOT EXISTS notice_acks (
    notice_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    acked_at INTEGER NOT NULL,
    PRIMARY KEY (notice_id, member_id)
  )`;

function cleanLine(value) {
  // Single line: control characters and line breaks collapse to spaces.
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanBody(value) {
  // Multi-line text: keep line breaks and tabs, drop other control characters.
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

const asFlag = (value) => (value === true || value === 1 ? 1 : 0);

/** Validates admin input. `partial` (edit) only checks the fields that were sent. */
export function sanitizeNoticeInput(raw, { partial = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '请求内容无效。' };
  const out = {};
  if (!partial || raw.title !== undefined) {
    const title = cleanLine(raw.title);
    if (!title) return { error: '公告标题不能为空。' };
    if (title.length > NOTICE_TITLE_MAX) return { error: `公告标题不能超过 ${NOTICE_TITLE_MAX} 个字。` };
    out.title = title;
  }
  if (!partial || raw.body !== undefined) {
    const body = cleanBody(raw.body);
    if (body.length > NOTICE_BODY_MAX) return { error: `公告正文不能超过 ${NOTICE_BODY_MAX} 个字。` };
    out.body = body;
  }
  if (!partial || raw.pinned !== undefined) {
    out.pinned = asFlag(raw.pinned);
  }
  if (raw.remind !== undefined) {
    out.remind = asFlag(raw.remind);
  } else if (!partial) {
    // A new notice is a must-read unless the admin says otherwise.
    out.remind = 1;
  }
  if (partial && raw.remindAgain === true) out.remindAgain = true;
  if (partial && !Object.keys(out).length) return { error: '没有需要修改的内容。' };
  return { value: out };
}

function toNotice(row, { withBody = true } = {}) {
  return {
    id: row.id,
    title: row.title,
    ...(withBody ? { body: row.body || '' } : {}),
    pinned: Boolean(row.pinned),
    remind: Boolean(row.remind ?? 1),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

async function ackedIdsOf(db, memberId) {
  if (!memberId) return new Set();
  const rows = await db.all('SELECT notice_id FROM notice_acks WHERE member_id = ?', [memberId]);
  return new Set((rows || []).map((r) => r.notice_id));
}

/** Pinned first, then newest first. With `memberId`, each notice also says whether that member confirmed it. */
export async function listNotices(db, { memberId = '' } = {}) {
  const rows = await db.all(
    'SELECT id, title, body, pinned, remind, created_at, updated_at FROM notices ORDER BY pinned DESC, created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  const acked = await ackedIdsOf(db, memberId);
  return (rows || []).map((r) => ({ ...toNotice(r), ...(memberId ? { acked: acked.has(r.id) } : {}) }));
}

/** Admin view: every notice with the members who confirmed it. */
export async function listNoticesForAdmin(db) {
  const notices = await listNotices(db);
  const acks = await db.all(
    `SELECT a.notice_id, a.acked_at, m.id AS member_id, m.name
       FROM notice_acks a JOIN members m ON m.id = a.member_id
      WHERE m.active = 1 ORDER BY a.acked_at ASC`,
  );
  const members = await db.get('SELECT COUNT(*) AS n FROM members WHERE active = 1');
  const byNotice = new Map();
  for (const a of acks || []) {
    if (!byNotice.has(a.notice_id)) byNotice.set(a.notice_id, []);
    byNotice.get(a.notice_id).push({ memberId: a.member_id, name: a.name, at: Number(a.acked_at) || 0 });
  }
  return {
    memberCount: Number(members?.n) || 0,
    notices: notices.map((n) => ({ ...n, ackedBy: byNotice.get(n.id) || [] })),
  };
}

/**
 * Small summary attached to every board refresh, so the page can show an unread dot, a one-line banner and the
 * must-read pop-up without downloading the notice bodies. `remind` lists must-read notices the viewer has not
 * confirmed (all of them for an anonymous viewer; the page then subtracts what this browser confirmed).
 */
export async function loadNoticeSummary(db, { memberId = '' } = {}) {
  const rows = await db.all(
    'SELECT id, title, pinned, remind, created_at, updated_at FROM notices ORDER BY created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  const list = rows || [];
  if (!list.length) return { count: 0, latestAt: 0, latest: null, pinned: null, remind: [] };
  const pinned = list.find((r) => r.pinned);
  const acked = await ackedIdsOf(db, memberId);
  return {
    count: list.length,
    latestAt: Number(list[0].created_at) || 0,
    latest: toNotice(list[0], { withBody: false }),
    pinned: pinned ? toNotice(pinned, { withBody: false }) : null,
    remind: list.filter((r) => (r.remind ?? 1) && !acked.has(r.id)).map((r) => ({ id: r.id, title: r.title })),
  };
}

/** Must-read notices this member has not confirmed, oldest first: what the client shows inside Antigravity. */
export async function pendingRemindersForMember(db, memberId) {
  if (!memberId) return [];
  const rows = await db.all(
    `SELECT n.id, n.title, n.body, n.created_at FROM notices n
      WHERE n.remind = 1
        AND NOT EXISTS (SELECT 1 FROM notice_acks a WHERE a.notice_id = n.id AND a.member_id = ?)
      ORDER BY n.created_at ASC LIMIT ?`,
    [memberId, NOTICE_FEED_LIMIT],
  );
  return (rows || []).map((r) => {
    const body = String(r.body || '');
    return {
      id: r.id,
      title: r.title,
      body: body.length > NOTICE_FEED_BODY_MAX ? body.slice(0, NOTICE_FEED_BODY_MAX) : body,
      ...(body.length > NOTICE_FEED_BODY_MAX ? { truncated: true } : {}),
      createdAt: Number(r.created_at) || 0,
    };
  });
}

/** Records that a member confirmed these notices. Unknown or malformed ids are ignored. Returns the ids stored. */
export async function ackNotices(db, memberId, ids, now) {
  if (!memberId || !Array.isArray(ids)) return [];
  const wanted = [...new Set(ids.map((id) => String(id || '')).filter((id) => NOTICE_ID_RE.test(id)))].slice(0, MAX_ACK_IDS);
  const stored = [];
  for (const id of wanted) {
    const exists = await db.get('SELECT id FROM notices WHERE id = ?', [id]);
    if (!exists) continue;
    await db.run('INSERT OR IGNORE INTO notice_acks (notice_id, member_id, acked_at) VALUES (?, ?, ?)', [id, memberId, now]);
    stored.push(id);
  }
  return stored;
}

export async function createNotice(db, input, now) {
  const row = await db.get('SELECT COUNT(*) AS n FROM notices');
  if ((Number(row?.n) || 0) >= NOTICE_LIMIT) {
    return { error: `公告最多保留 ${NOTICE_LIMIT} 条，请先删除旧公告。` };
  }
  const id = randomId('ntc');
  const remind = input.remind === 0 ? 0 : 1;
  await db.run('INSERT INTO notices (id, title, body, pinned, remind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
    id,
    input.title,
    input.body,
    input.pinned,
    remind,
    now,
    now,
  ]);
  return {
    notice: toNotice({ id, title: input.title, body: input.body, pinned: input.pinned, remind, created_at: now, updated_at: now }),
  };
}

export async function updateNotice(db, id, patch, now) {
  const existing = await db.get('SELECT id, title, body, pinned, remind, created_at, updated_at FROM notices WHERE id = ?', [id]);
  if (!existing) return { notFound: true };
  const next = {
    title: patch.title ?? existing.title,
    body: patch.body ?? existing.body,
    pinned: patch.pinned ?? (existing.pinned ? 1 : 0),
    remind: patch.remind ?? ((existing.remind ?? 1) ? 1 : 0),
  };
  // Only a change of the text counts as an edit (shown as 编辑于 …); pinning, reminders and re-reminding do not.
  const updatedAt = next.title !== existing.title || next.body !== existing.body ? now : Number(existing.updated_at) || now;
  await db.run('UPDATE notices SET title = ?, body = ?, pinned = ?, remind = ?, updated_at = ? WHERE id = ?', [
    next.title,
    next.body,
    next.pinned,
    next.remind,
    updatedAt,
    id,
  ]);
  // "Remind everyone again": forget who confirmed it, so the edited notice is shown to all members once more.
  if (patch.remindAgain) await db.run('DELETE FROM notice_acks WHERE notice_id = ?', [id]);
  return { notice: toNotice({ ...existing, ...next, updated_at: updatedAt }) };
}

export async function deleteNotice(db, id) {
  await db.run('DELETE FROM notice_acks WHERE notice_id = ?', [id]);
  await db.run('DELETE FROM notices WHERE id = ?', [id]);
}
