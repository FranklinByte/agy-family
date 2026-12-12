// What the board tells a member's client on every status probe and sync (family branch): must-read notices the
// member has not confirmed, and the labels of the newest client builds. Both are best-effort extras — a failure
// here must never break a status check or a sync.

import { latestClientBuilds } from './client-download.mjs';
import { pendingRemindersForMember } from './notices.mjs';

export async function buildFamilyFeed(db, member, { envDefaults = {}, fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  const feed = { notices: [] };
  try {
    feed.notices = await pendingRemindersForMember(db, member.id);
  } catch {
    feed.notices = [];
  }
  try {
    const build = await latestClientBuilds({ repo: envDefaults.clientReleaseRepo, fetchFn, now });
    if (build) feed.build = build;
  } catch {
    // No build hint this time; the client still runs its own periodic check.
  }
  return feed;
}
