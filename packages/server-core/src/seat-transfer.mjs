// Seat transfer (车位转让, owner 2026-12-18): a member leaves mid-week and hands their seat to a friend, who comes
// with another Gmail and other computers.
//
// The friend is a new member: own invite, own Gmail for the family-account check, own devices, own history (what
// they used before joining goes to the pre-join archive as for anyone who joins). The one leaving is marked as left
// (`active = 0`, `left_at`, `successor_id`) and keeps their own history; the board no longer lists them.
//
// The week's quota goes with the seat. The departed member's usage stays in the family totals (it is in the master
// account's reading, so leaving it out would spread it over everyone else) and counts against the seat: for the
// weekly pool split their hours are credited to whoever holds the seat now. Next week the new member simply has
// their own share.
//
// Usage from before the hand-over that had not synced yet can still come in for a day (`SEAT_SYNC_GRACE_MS`), from
// the departed member's known devices and only for hours up to the hand-over.

const HOUR_MS = 3_600_000;
export const SEAT_SYNC_GRACE_MS = 24 * HOUR_MS;
// How long the board names the predecessor next to the member who took the seat.
export const SEAT_NOTE_MS = 8 * 24 * HOUR_MS;

export const ADD_SEAT_COLUMNS_SQL = [
  'ALTER TABLE members ADD COLUMN left_at INTEGER',
  'ALTER TABLE members ADD COLUMN successor_id TEXT',
];

/** Members who left and handed their seat on. */
export async function loadDepartedMembers(db) {
  try {
    return (await db.all(
      'SELECT id, name, successor_id, left_at FROM members WHERE active = 0 AND left_at IS NOT NULL AND successor_id IS NOT NULL',
    )) || [];
  } catch {
    // A database from before seat transfers: nobody has left.
    return [];
  }
}

/** departed member id → the member holding that seat now (a seat may have been passed on more than once). */
export function seatHolderMap(departed = []) {
  const next = new Map(departed.map((r) => [r.id, r.successor_id]));
  const out = new Map();
  for (const r of departed) {
    let cur = r.successor_id;
    for (let i = 0; i < 8 && next.has(cur); i++) cur = next.get(cur);
    if (cur && cur !== r.id) out.set(r.id, cur);
  }
  return out;
}

/**
 * Buckets for the weekly pool split: a departed member's hours credited to the seat's holder. The device is
 * dropped: the departed member's machines are not the holder's, and must not hold back the check that every device
 * of a member has synced past the master's reading. `carriedFrom` names who used it, for the board.
 */
export function carryBucketsToSeatHolders(buckets = [], departed = []) {
  if (!departed.length) return buckets;
  const holder = seatHolderMap(departed);
  if (!holder.size) return buckets;
  const names = new Map(departed.map((r) => [r.id, String(r.name || '')]));
  return buckets.map((b) => {
    const to = holder.get(b.member_id);
    return to ? { ...b, member_id: to, device_id: '', carriedFrom: names.get(b.member_id) || '' } : b;
  });
}

/** For the board: holder id → [{ name, leftAt }] of members who handed them the seat recently, newest first. */
export function recentPredecessors(departed = [], now = Date.now()) {
  const out = new Map();
  for (const r of departed) {
    const leftAt = Number(r.left_at) || 0;
    if (!leftAt || now - leftAt > SEAT_NOTE_MS) continue;
    const list = out.get(r.successor_id) || [];
    list.push({ name: String(r.name || ''), leftAt });
    out.set(r.successor_id, list);
  }
  for (const list of out.values()) list.sort((a, b) => b.leftAt - a.leftAt);
  return out;
}

/**
 * A member token at /api/sync: active members as ever; a member who handed their seat on only within the grace
 * period, and then only for hours up to the hand-over. Paused members (active 0 without `left_at`) stay refused.
 */
export function departedSyncState(member, now = Date.now()) {
  const leftAt = Number(member?.left_at) || 0;
  if (!member || member.active || !leftAt) return { departed: false, open: Boolean(member?.active) };
  return {
    departed: true,
    open: now - leftAt <= SEAT_SYNC_GRACE_MS,
    // The hour the hand-over fell in still counts: hours are the smallest unit a client reports.
    lastHourMs: Math.floor(leftAt / HOUR_MS) * HOUR_MS,
  };
}

/**
 * Anyone but the owner sees no trace of a hand-over (owner, 2026-12-18: there is no need for others to know, the
 * board should look as before): no predecessor next to the name, no split of what the seat used this week. The
 * figures themselves stay as they are.
 */
export function hideSeatHandOver(value, depth = 0) {
  if (depth > 12 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => hideSeatHandOver(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'seatFrom' || k === 'inherited') continue;
    out[k] = hideSeatHandOver(v, depth + 1);
  }
  return out;
}
