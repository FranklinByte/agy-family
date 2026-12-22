// When a member's client was first told that it is locked (family branch, 2026-12-22).
//
// The board works a lock out from figures that move without the member: the server reads the quota every ten minutes, so
// it often knows before the member's client does. A turn that was already running then reports usage "while locked"
// although nobody had told that client yet (tpry344, 12-19 01:21). Only usage well after it was told says something.

export const CREATE_LOCK_TOLD_SQL = `CREATE TABLE IF NOT EXISTS member_lock_told (
  member_id TEXT PRIMARY KEY,
  told_at INTEGER NOT NULL
)`;

/** Notes what this reply tells the member: the first "locked" is kept until a reply says "unlocked". */
export async function noteLockTold(db, memberId, locked, now = Date.now()) {
  try {
    if (locked) await db.run('INSERT OR IGNORE INTO member_lock_told (member_id, told_at) VALUES (?, ?)', [memberId, now]);
    else await db.run('DELETE FROM member_lock_told WHERE member_id = ?', [memberId]);
  } catch {
    // Without the table (an older database) nothing is noted, and nobody is accused.
  }
}

export async function lockToldAt(db, memberId) {
  try {
    return Number((await db.get('SELECT told_at FROM member_lock_told WHERE member_id = ?', [memberId]))?.told_at) || 0;
  } catch {
    return 0;
  }
}
