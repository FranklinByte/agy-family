// Family notices (family branch): short announcements written by the board admin and readable by anyone who
// can open the board. Stored as plain text; the page escapes everything and only turns http(s) URLs into links.
//
// A notice marked `remind` is a must-read: the board pops it up on every visit until the visitor chooses
// "do not show again". Notices are web-only; they are never shown inside Antigravity.
//
// An `expired` notice is kept for the record but no longer asks for attention: it never pops up, never appears in
// the board's banner or unread dot, and is listed last, greyed out. Expiring also unpins it and drops `remind`.
// A notice can also be given an expiry time (`expires_at`): once it has passed, the notice is expired exactly as if
// the admin had marked it (done whenever notices are read, so no timer is needed).
//
// Two things are recorded per member, so the owner can tell who still needs a nudge:
//   notice_views — the notice was displayed to that member (first time, last time, how often);
//   notice_acks  — the member chose "do not show again".
// The member is the signed-in one, or — on a board anyone can open — the name the visitor picked for themselves
// (`resolveNoticeMember`). That self-declared name is as trustworthy as the people who have the board's address.

import { randomId } from './crypto.mjs';

export const NOTICE_TITLE_MAX = 80;
export const NOTICE_BODY_MAX = 4000;
export const NOTICE_LIMIT = 100;
const NOTICE_ID_RE = /^ntc_[0-9a-f]{6,40}$/;
const MAX_ACK_IDS = 50;

export const CREATE_NOTICES_SQL = `CREATE TABLE IF NOT EXISTS notices (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    pinned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    remind INTEGER NOT NULL DEFAULT 1,
    expired INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER
  )`;

/** For boards whose `notices` table was created before must-read notices existed. */
export const ADD_NOTICE_REMIND_COLUMN_SQL = 'ALTER TABLE notices ADD COLUMN remind INTEGER NOT NULL DEFAULT 1';
/** For boards whose `notices` table was created before notices could expire. */
export const ADD_NOTICE_EXPIRED_COLUMN_SQL = 'ALTER TABLE notices ADD COLUMN expired INTEGER NOT NULL DEFAULT 0';
/** For boards whose `notices` table was created before notices could have an expiry time. */
export const ADD_NOTICE_EXPIRES_AT_COLUMN_SQL = 'ALTER TABLE notices ADD COLUMN expires_at INTEGER';

export const CREATE_NOTICE_ACKS_SQL = `CREATE TABLE IF NOT EXISTS notice_acks (
    notice_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    acked_at INTEGER NOT NULL,
    claimed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (notice_id, member_id)
  )`;
/** `claimed` = 1: a visitor without a sign-in said they were this member. For boards from before 2026-12-25. */
export const ADD_NOTICE_CLAIMED_COLUMNS_SQL = [
  'ALTER TABLE notice_acks ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE notice_views ADD COLUMN claimed INTEGER NOT NULL DEFAULT 0',
];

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

export const CREATE_NOTICE_VIEWS_SQL = `CREATE TABLE IF NOT EXISTS notice_views (
    notice_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    views INTEGER NOT NULL DEFAULT 1,
    claimed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (notice_id, member_id)
  )`;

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
  if (partial && raw.expired !== undefined) out.expired = asFlag(raw.expired);
  // When the notice expires by itself: epoch milliseconds or a date-time string; null / '' / 0 clears it.
  if (raw.expiresAt !== undefined) {
    if (raw.expiresAt === null || raw.expiresAt === '' || raw.expiresAt === 0) {
      out.expiresAt = null;
    } else {
      const ms = typeof raw.expiresAt === 'number' ? raw.expiresAt : Date.parse(String(raw.expiresAt));
      if (!Number.isFinite(ms) || ms < 946684800000 || ms > 4102444800000) return { error: '过期时间无效。' };
      out.expiresAt = Math.floor(ms);
    }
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
    remind: Boolean(row.remind ?? 1),
    expired: Boolean(row.expired),
    expiresAt: Number(row.expires_at) || null,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

async function ackedIdsOf(db, memberId) {
  if (!memberId) return new Set();
  // Only what they confirmed while signed in: anybody can open the board and say they are this member, and must not be
  // able to keep a must-read notice from them.
  const rows = await db.all('SELECT notice_id FROM notice_acks WHERE member_id = ? AND claimed = 0', [memberId]);
  return new Set((rows || []).map((r) => r.notice_id));
}

/** Notices whose expiry time has passed become expired, exactly as if the admin had marked them. Never throws. */
export async function expireDueNotices(db, now = Date.now()) {
  try {
    await db.run(
      'UPDATE notices SET expired = 1, pinned = 0, remind = 0 WHERE expired = 0 AND expires_at IS NOT NULL AND expires_at <= ?',
      [now],
    );
  } catch {
    // A board that has not migrated yet has no expiry column.
  }
}

/** Pinned first, then newest first, expired ones last. With `memberId`, each notice also says whether that member confirmed it. */
export async function listNotices(db, { memberId = '', now = Date.now() } = {}) {
  await expireDueNotices(db, now);
  const rows = await db.all(
    'SELECT id, title, body, pinned, remind, expired, expires_at, created_at, updated_at FROM notices ORDER BY expired ASC, pinned DESC, created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  const acked = await ackedIdsOf(db, memberId);
  return (rows || []).map((r) => ({ ...toNotice(r), ...(memberId ? { acked: acked.has(r.id) } : {}) }));
}

/**
 * Admin view: for every notice, who has seen it, who has not, and who chose "do not show again".
 * The audience is the active members other than the owner (role `manager`), who writes the notices.
 */
export async function listNoticesForAdmin(db, { now = Date.now() } = {}) {
  const notices = await listNotices(db, { now });
  const audienceRows = await db.all("SELECT id, name FROM members WHERE active = 1 AND role != 'manager' ORDER BY created_at ASC");
  const audience = (audienceRows || []).map((m) => ({ id: m.id, name: m.name }));
  const names = new Map(audience.map((m) => [m.id, m.name]));
  const group = (rows, toEntry) => {
    const byNotice = new Map();
    for (const r of rows || []) {
      if (!names.has(r.member_id)) continue;
      if (!byNotice.has(r.notice_id)) byNotice.set(r.notice_id, []);
      byNotice.get(r.notice_id).push({ memberId: r.member_id, name: names.get(r.member_id), ...toEntry(r) });
    }
    return byNotice;
  };
  const acks = group(await db.all('SELECT notice_id, member_id, acked_at, claimed FROM notice_acks ORDER BY acked_at ASC'), (r) => ({
    at: Number(r.acked_at) || 0,
    ...(r.claimed ? { claimed: true } : {}),
  }));
  const views = group(await db.all('SELECT notice_id, member_id, first_at, last_at, views, claimed FROM notice_views ORDER BY first_at ASC'), (r) => ({
    at: Number(r.first_at) || 0,
    ...(r.claimed ? { claimed: true } : {}),
    lastAt: Number(r.last_at) || 0,
    views: Number(r.views) || 1,
  }));
  return {
    memberCount: audience.length,
    audience,
    notices: notices.map((n) => {
      const seenBy = views.get(n.id) || [];
      const seenIds = new Set(seenBy.map((v) => v.memberId));
      return {
        ...n,
        seenBy,
        unseen: audience.filter((m) => !seenIds.has(m.id)),
        ackedBy: acks.get(n.id) || [],
      };
    }),
  };
}

/**
 * Small summary attached to every board refresh, so the page can show an unread dot, a one-line banner and the
 * must-read pop-up without downloading the notice bodies. `remind` lists must-read notices the viewer has not
 * confirmed (all of them for an anonymous viewer; the page then subtracts what this browser confirmed).
 */
export async function loadNoticeSummary(db, { memberId = '', now = Date.now() } = {}) {
  await expireDueNotices(db, now);
  const rows = await db.all(
    'SELECT id, title, pinned, remind, created_at, updated_at FROM notices WHERE expired = 0 ORDER BY created_at DESC LIMIT ?',
    [NOTICE_LIMIT],
  );
  // Expired notices ask for no attention, so they are left out here entirely.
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

/**
 * Who a notice request is about: the signed-in member, otherwise the active member the visitor says they are.
 * Returns '' for an unknown or inactive id.
 */
export async function resolveNoticeMember(db, viewerMemberId, claimedId) {
  if (viewerMemberId) return String(viewerMemberId);
  const claimed = typeof claimedId === 'string' ? claimedId.trim() : '';
  if (!claimed || claimed.length > 80) return '';
  const row = await db.get('SELECT id FROM members WHERE id = ? AND active = 1', [claimed]);
  return row?.id || '';
}

async function existingNoticeIds(db, ids) {
  if (!Array.isArray(ids)) return [];
  const wanted = [...new Set(ids.map((id) => String(id || '')).filter((id) => NOTICE_ID_RE.test(id)))].slice(0, MAX_ACK_IDS);
  const found = [];
  for (const id of wanted) {
    if (await db.get('SELECT id FROM notices WHERE id = ?', [id])) found.push(id);
  }
  return found;
}

/** Records that a member chose "do not show again". Unknown or malformed ids are ignored. Returns the ids stored. */
export async function ackNotices(db, memberId, ids, now, { claimed = false } = {}) {
  if (!memberId) return [];
  const stored = await existingNoticeIds(db, ids);
  for (const id of stored) {
    await db.run(
      `INSERT INTO notice_acks (notice_id, member_id, acked_at, claimed) VALUES (?, ?, ?, ?)
       ON CONFLICT (notice_id, member_id) DO UPDATE SET acked_at = excluded.acked_at, claimed = 0 WHERE notice_acks.claimed = 1 AND excluded.claimed = 0`,
      [id, memberId, now, claimed ? 1 : 0],
    );
  }
  // Nobody can dismiss a notice without having had it on screen.
  await recordNoticeViews(db, memberId, stored, now, { claimed });
  return stored;
}

/** Records that these notices were displayed to a member. Returns the ids stored. */
export async function recordNoticeViews(db, memberId, ids, now, { claimed = false } = {}) {
  if (!memberId) return [];
  const stored = await existingNoticeIds(db, ids);
  for (const id of stored) {
    await db.run(
      `INSERT INTO notice_views (notice_id, member_id, first_at, last_at, views, claimed) VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (notice_id, member_id) DO UPDATE SET last_at = excluded.last_at, views = notice_views.views + 1,
         claimed = MIN(notice_views.claimed, excluded.claimed)`,
      [id, memberId, now, now, claimed ? 1 : 0],
    );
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
  await db.run('INSERT INTO notices (id, title, body, pinned, remind, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    id,
    input.title,
    input.body,
    input.pinned,
    remind,
    input.expiresAt ?? null,
    now,
    now,
  ]);
  return {
    notice: toNotice({ id, title: input.title, body: input.body, pinned: input.pinned, remind, expires_at: input.expiresAt ?? null, created_at: now, updated_at: now }),
  };
}

export async function updateNotice(db, id, patch, now) {
  const existing = await db.get('SELECT id, title, body, pinned, remind, expired, expires_at, created_at, updated_at FROM notices WHERE id = ?', [id]);
  if (!existing) return { notFound: true };
  const next = {
    title: patch.title ?? existing.title,
    body: patch.body ?? existing.body,
    pinned: patch.pinned ?? (existing.pinned ? 1 : 0),
    remind: patch.remind ?? ((existing.remind ?? 1) ? 1 : 0),
    expired: patch.expired ?? (existing.expired ? 1 : 0),
    expires_at: patch.expiresAt !== undefined ? patch.expiresAt : Number(existing.expires_at) || null,
  };
  // Restoring a notice whose expiry time has already passed would expire it again at once: the old time goes.
  if (patch.expired === 0 && next.expires_at && next.expires_at <= now) next.expires_at = null;
  // An expired notice asks for nothing: no pinning, no pop-up. Restoring it does not switch those back on.
  if (next.expired) {
    next.pinned = 0;
    next.remind = 0;
  }
  // Only a change of the text counts as an edit (shown as 编辑于 …); pinning, reminders and re-reminding do not.
  const updatedAt = next.title !== existing.title || next.body !== existing.body ? now : Number(existing.updated_at) || now;
  await db.run('UPDATE notices SET title = ?, body = ?, pinned = ?, remind = ?, expired = ?, expires_at = ?, updated_at = ? WHERE id = ?', [
    next.title,
    next.body,
    next.pinned,
    next.remind,
    next.expired,
    next.expires_at,
    updatedAt,
    id,
  ]);
  // "Remind everyone again": forget who dismissed it and who saw it, so the edited notice pops up for all members
  // once more and the owner can tell who has seen the new text.
  if (patch.remindAgain) {
    await db.run('DELETE FROM notice_acks WHERE notice_id = ?', [id]);
    await db.run('DELETE FROM notice_views WHERE notice_id = ?', [id]);
  }
  return { notice: toNotice({ ...existing, ...next, updated_at: updatedAt }) };
}

export async function deleteNotice(db, id) {
  await db.run('DELETE FROM notice_acks WHERE notice_id = ?', [id]);
  await db.run('DELETE FROM notice_views WHERE notice_id = ?', [id]);
  await db.run('DELETE FROM notices WHERE id = ?', [id]);
}
