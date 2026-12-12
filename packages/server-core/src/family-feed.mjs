// What the board tells a member's client on every status probe and sync (family branch): must-read notices the
// member has not confirmed, and the labels of the newest client builds. Both are best-effort extras — a failure
// here must never break or slow down a status check or a sync.

import { latestClientBuilds } from './client-download.mjs';
import { DIAG_REQUEST_MAX_AGE_MS } from './device-diag.mjs';
import { pendingRemindersForMember } from './notices.mjs';

export async function buildFamilyFeed(db, member, { envDefaults = {}, fetchFn = globalThis.fetch, now = Date.now(), defer = null } = {}) {
  const feed = { notices: [] };
  try {
    feed.notices = await pendingRemindersForMember(db, member.id);
  } catch {
    feed.notices = [];
  }
  try {
    // The owner asked this member's devices for a detailed diagnostic report (each device answers once).
    const req = await db.get('SELECT requested_at FROM diag_requests WHERE member_id = ?', [member.id]);
    const at = Number(req?.requested_at) || 0;
    if (at && now - at < DIAG_REQUEST_MAX_AGE_MS) feed.diagRequestedAt = at;
  } catch {
    // Optional.
  }
  try {
    // Answers from cache immediately; an expired cache is refreshed after this response has been sent.
    const build = latestClientBuilds({ repo: envDefaults.clientReleaseRepo, fetchFn, now, defer });
    if (build) feed.build = { stable: build.stable, canary: build.canary };
  } catch {
    // No build hint this time; the client still runs its own periodic check.
  }
  return feed;
}
