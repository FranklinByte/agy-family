// Family notices (family branch): short announcements written by the board admin and readable by anyone who
// can open the board. Stored as plain text; the page escapes everything and only turns http(s) URLs into links.

import { randomId } from './crypto.mjs';

export const NOTICE_TITLE_MAX = 80;
export const NOTICE_BODY_MAX = 4000;
export const NOTICE_LIMIT = 100;

export const CREATE_NOTICES_SQL = `CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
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
    out.pinned = raw.pinned === true || raw.pinned === 1 ? 1 : 0;
  }
  if (partial && !Object.keys(out).length) return { error: '没有需要修改的内容。' };
  return { value: out };
}

function toNotice(row, { withBody = true } = {}) {
  return {
    id: row.id,
    title: row.title,
    ...(withBody ? { body: row.body || '' } : {}),
    pinned: Boolean(row.pinned),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

/** Pinned first, then newest first. */
export async function listNotices(db) {
  const rows = await db.all(
    'SELECT id, title, body, pinned, created_at, updated_at FROM notices ORDER BY pinned DESC, created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  return (rows || []).map((r) => toNotice(r));
}

/**
 * Small summary attached to every board refresh, so the page can show an unread dot and a one-line banner
 * without downloading the notice bodies.
 */
export async function loadNoticeSummary(db) {
  const rows = await db.all(
    'SELECT id, title, pinned, created_at, updated_at FROM notices ORDER BY created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  const list = rows || [];
  if (!list.length) return { count: 0, latestAt: 0, latest: null, pinned: null };
  const pinned = list.find((r) => r.pinned);
  return {
    count: list.length,
    latestAt: Number(list[0].created_at) || 0,
    latest: toNotice(list[0], { withBody: false }),
    pinned: pinned ? toNotice(pinned, { withBody: false }) : null,
  };
}

export async function createNotice(db, input, now) {
  const row = await db.get('SELECT COUNT(*) AS n FROM notices');
  if ((Number(row?.n) || 0) >= NOTICE_LIMIT) {
    return { error: `公告最多保留 ${NOTICE_LIMIT} 条，请先删除旧公告。` };
  }
  const id = randomId('ntc');
  await db.run('INSERT INTO notices (id, title, body, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
    id,
    input.title,
    input.body,
    input.pinned,
    now,
    now,
  ]);
  return { notice: { id, title: input.title, body: input.body, pinned: Boolean(input.pinned), createdAt: now, updatedAt: now } };
}

export async function updateNotice(db, id, patch, now) {
  const existing = await db.get('SELECT id, title, body, pinned, created_at, updated_at FROM notices WHERE id = ?', [id]);
  if (!existing) return { notFound: true };
  const next = {
    title: patch.title ?? existing.title,
    body: patch.body ?? existing.body,
    pinned: patch.pinned ?? (existing.pinned ? 1 : 0),
  };
  await db.run('UPDATE notices SET title = ?, body = ?, pinned = ?, updated_at = ? WHERE id = ?', [
    next.title,
    next.body,
    next.pinned,
    now,
    id,
  ]);
  return { notice: toNotice({ ...existing, ...next, updated_at: now }) };
}

export async function deleteNotice(db, id) {
  await db.run('DELETE FROM notices WHERE id = ?', [id]);
}
