// What the board tells this device with every status probe and sync (family branch):
// - the labels of the newest client builds, so an upgrade starts right after a release;
// - when the owner asked this member's devices for a detailed diagnostic report (see error-log.mjs).
// (Family notices are shown on the board's web page only; the client never displays them.)
//
// Everything from the board is re-validated here.

import { join } from 'node:path';
import { parseLocalVersionLabel } from '../../core/src/local-build.mjs';
import { readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { compareLocalLabels } from './managed-install.mjs';

const feedPath = (dir) => join(dir, 'family-feed.json');

function sanitizeFeed(raw) {
  const feed = { build: { stable: '', canary: '' }, diagRequestedAt: 0 };
  if (!raw || typeof raw !== 'object') return feed;
  const requested = Number(raw.diagRequestedAt);
  if (Number.isFinite(requested) && requested > 0) feed.diagRequestedAt = requested;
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
