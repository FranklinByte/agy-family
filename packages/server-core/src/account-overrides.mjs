// The owner can declare that a device was NOT on the family account from a given time, for example when a member
// switched to their own Google account and the client did not notice. While such an override is open, the device's
// syncs are handled exactly like a non-family account (usage and quota readings are not taken). Usage for any hour
// an override covers is never counted, neither now nor when the client uploads that hour again later, so an hour
// that straddles the switch keeps the value it had when the override began.

export const CREATE_ACCOUNT_OVERRIDES_SQL = `CREATE TABLE IF NOT EXISTS account_overrides (
    member_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    from_at INTEGER NOT NULL,
    until_at INTEGER,
    note TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (member_id, device_id, from_at)
  )`;

const HOUR_MS = 3_600_000;

/** Overrides for one device (`device_id = '*'` covers every device of the member). */
export async function loadAccountOverrides(db, memberId, deviceId) {
  try {
    return (
      (await db.all(
        "SELECT from_at, until_at FROM account_overrides WHERE member_id = ? AND (device_id = ? OR device_id = '*')",
        [memberId, deviceId],
      )) || []
    );
  } catch {
    return [];
  }
}

export function overrideActiveAt(overrides, at) {
  return (overrides || []).some((o) => Number(o.from_at) <= at && (o.until_at == null || at < Number(o.until_at)));
}

/** Whether any part of the usage hour starting at `hourMs` falls inside an override. */
export function hourCoveredByOverride(overrides, hourMs) {
  const start = Math.floor(Number(hourMs) / HOUR_MS) * HOUR_MS;
  const end = start + HOUR_MS;
  return (overrides || []).some((o) => Number(o.from_at) < end && (o.until_at == null || start < Number(o.until_at)));
}
