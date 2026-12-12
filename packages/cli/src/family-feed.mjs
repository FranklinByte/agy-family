// What the board tells this device with every status probe and sync (family branch):
// - must-read notices the member has not confirmed yet, shown inside Antigravity until confirmed;
// - the labels of the newest client builds, so an upgrade starts right after a release.
//
// Everything from the board is re-validated here and only ever displayed as plain text. Confirmations are
// remembered locally first (so the reminder stops at once, even offline) and then reported to the board.

import { join } from 'node:path';
import { parseLocalVersionLabel } from '../../core/src/local-build.mjs';
import { readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { compareLocalLabels } from './managed-install.mjs';

/** An unconfirmed must-read notice is shown again after this long. */
export const NOTICE_REMIND_INTERVAL_MS = 2 * 60 * 60 * 1000;
const NOTICE_ID_RE = /^ntc_[0-9a-f]{6,40}$/;
const MAX_FEED_NOTICES = 5;
const MAX_TITLE = 80;
const MAX_BODY = 1200;
const MAX_REMEMBERED_ACKS = 300;
const ACK_TIMEOUT_MS = 2500;

const feedPath = (dir) => join(dir, 'family-feed.json');
const statePath = (dir) => join(dir, 'notice-state.json');

function cleanText(value, max, { multiline = false } = {}) {
  let text = String(value ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\r\n?/g, '\n');
  text = multiline
    ? text.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, ' ').replace(/\n{3,}/g, '\n\n')
    : text.replace(/[\x00-\x1f\x7f]+/g, ' ');
  return text.trim().slice(0, max);
}

function sanitizeFeed(raw) {
  const feed = { notices: [], build: { stable: '', canary: '' }, diagRequestedAt: 0 };
  if (!raw || typeof raw !== 'object') return feed;
  // When the owner asked this member's devices for a detailed diagnostic report (see error-log.mjs).
  const requested = Number(raw.diagRequestedAt);
  if (Number.isFinite(requested) && requested > 0) feed.diagRequestedAt = requested;
  for (const n of Array.isArray(raw.notices) ? raw.notices.slice(0, MAX_FEED_NOTICES) : []) {
    const id = String(n?.id || '');
    const title = cleanText(n?.title, MAX_TITLE);
    if (!NOTICE_ID_RE.test(id) || !title) continue;
    feed.notices.push({
      id,
      title,
      body: cleanText(n?.body, MAX_BODY, { multiline: true }),
      truncated: n?.truncated === true,
      createdAt: Number(n?.createdAt) || 0,
    });
  }
  for (const channel of ['stable', 'canary']) {
    const label = String(raw.build?.[channel] || '');
    if (parseLocalVersionLabel(label)) feed.build[channel] = label;
  }
  return feed;
}

/** Remember what the board just said. Ignores responses from boards that do not send a feed. */
export function saveFamilyFeed(dir, raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return false;
  try {
    writeJsonAtomic(feedPath(dir), { ...sanitizeFeed(raw), savedAt: now }, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function readFamilyFeed(dir) {
  return sanitizeFeed(readJsonSafe(feedPath(dir)));
}

function readNoticeState(dir) {
  const state = readJsonSafe(statePath(dir));
  return {
    acked: state?.acked && typeof state.acked === 'object' ? state.acked : {},
    shownAt: state?.shownAt && typeof state.shownAt === 'object' ? state.shownAt : {},
  };
}

function writeNoticeState(dir, state) {
  // Keep the file small: only the most recent confirmations, and "shown" marks for notices still pending.
  const ackedEntries = Object.entries(state.acked).sort((a, b) => (a[1]?.at || 0) - (b[1]?.at || 0)).slice(-MAX_REMEMBERED_ACKS);
  writeJsonAtomic(statePath(dir), { acked: Object.fromEntries(ackedEntries), shownAt: state.shownAt }, 0o600);
}

/** Must-read notices not yet confirmed on this device. */
export function pendingNotices(dir) {
  const { acked } = readNoticeState(dir);
  return readFamilyFeed(dir).notices.filter((n) => !acked[n.id]);
}

/**
 * The notices to show right now: every pending one, if at least one of them has never been shown here or was
 * last shown `intervalMs` ago. Empty when nothing is due.
 */
export function dueNoticeReminder(dir, now = Date.now(), intervalMs = NOTICE_REMIND_INTERVAL_MS) {
  const pending = pendingNotices(dir);
  if (!pending.length) return [];
  const { shownAt } = readNoticeState(dir);
  const due = pending.some((n) => {
    const last = Number(shownAt[n.id]) || 0;
    return !last || last > now || now - last >= intervalMs;
  });
  return due ? pending : [];
}

export function markNoticesShown(dir, ids, now = Date.now()) {
  try {
    const state = readNoticeState(dir);
    const pendingIds = new Set(pendingNotices(dir).map((n) => n.id));
    const shownAt = {};
    for (const [id, at] of Object.entries(state.shownAt)) if (pendingIds.has(id)) shownAt[id] = at;
    for (const id of ids) shownAt[id] = now;
    writeNoticeState(dir, { acked: state.acked, shownAt });
  } catch {
    // Worst case the reminder is shown once more.
  }
}

/** Stop reminding about these notices on this device. Returns how many were newly confirmed. */
export function ackNoticesLocally(dir, ids, now = Date.now()) {
  const state = readNoticeState(dir);
  let added = 0;
  for (const id of ids) {
    if (!NOTICE_ID_RE.test(String(id)) || state.acked[id]) continue;
    state.acked[id] = { at: now, synced: false };
    delete state.shownAt[id];
    added += 1;
  }
  if (added) writeNoticeState(dir, state);
  return added;
}

/**
 * Report local confirmations to the board, so the member's other devices stop reminding too and the owner can
 * see who has read what. Safe to call often: does nothing when there is nothing to report.
 */
export async function flushNoticeAcks({ dir, cfg, fetchFn = globalThis.fetch, timeoutMs = ACK_TIMEOUT_MS } = {}) {
  if (!cfg?.url || !cfg?.token) return { sent: 0 };
  const state = readNoticeState(dir);
  const ids = Object.entries(state.acked).filter(([, v]) => v && v.synced !== true).map(([id]) => id);
  if (!ids.length) return { sent: 0 };
  try {
    const res = await fetchFn(`${String(cfg.url).replace(/\/+$/, '')}/api/member/notices/ack`, {
      method: 'POST',
      redirect: 'error',
      headers: { Authorization: `Bearer ${String(cfg.token).trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    // 404 = a board without notices: nothing to report to, stop retrying.
    if (!res.ok && res.status !== 404) return { sent: 0, error: `HTTP ${res.status}` };
    const fresh = readNoticeState(dir);
    for (const id of ids) if (fresh.acked[id]) fresh.acked[id] = { ...fresh.acked[id], synced: true };
    writeNoticeState(dir, fresh);
    return { sent: ids.length };
  } catch (err) {
    return { sent: 0, error: err?.message || 'network error' };
  }
}

function fmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Plain text for one or more notices, as shown inside Antigravity and by `agy-family notices`. */
export function formatNotices(notices, { boardUrl = '' } = {}) {
  const base = String(boardUrl || '').replace(/\/+$/, '');
  const blocks = notices.map((n, i) => {
    const head = `${notices.length > 1 ? `${i + 1}. ` : ''}【${n.title}】${n.createdAt ? `（${fmtDate(n.createdAt)}）` : ''}`;
    const more = n.truncated && base ? `\n……全文见 ${base}/notices` : '';
    return n.body ? `${head}\n${n.body}${more}` : head;
  });
  return blocks.join('\n\n');
}

/** The message that interrupts a turn to show unconfirmed must-read notices. */
export function formatNoticeReminder(notices, { boardUrl = '' } = {}) {
  return [
    `📢 家庭组公告（车主发布，${notices.length > 1 ? `共 ${notices.length} 条，` : ''}需要你确认）`,
    '',
    formatNotices(notices, { boardUrl }),
    '',
    '—',
    '发送 /family ok 表示已读，之后不再提醒；不确认的话每隔 2 小时会再提醒一次。',
    '你刚才那条消息没有发出去，请重新发送一次。本次提醒不消耗额度。',
  ].join('\n');
}

/**
 * The build the board says is newest for this device's channel (canary takes whichever is newer), or '' when
 * the board has not said or it is not newer than `currentLabel`.
 */
export function hintedNewerBuild(dir, { channel = 'stable', currentLabel = '' } = {}) {
  const { build } = readFamilyFeed(dir);
  let label = build.stable;
  if (channel === 'canary' && build.canary && (!label || compareLocalLabels(build.canary, label) > 0)) label = build.canary;
  if (!label || !parseLocalVersionLabel(currentLabel)) return '';
  return compareLocalLabels(label, currentLabel) > 0 ? label : '';
}
