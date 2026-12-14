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
        "SELECT device_id, from_at, until_at FROM account_overrides WHERE member_id = ? AND (device_id = ? OR device_id = '*')",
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

// From client 1.0.10 on, a device reports the account the Desktop App is actually signed into (its language server's
// answer) or the CLI's own sign-in. Once a device reports through one of those live sources, an override the owner set
// for that device is no longer needed: it ends at that sync, and the client's own report counts from then on. Overrides
// for every device of a member ('*') are the owner's standing decision and stay.
export const LIVE_ACCOUNT_CLIENT_VERSION = '1.0.10';
const LIVE_ACCOUNT_SOURCES = new Set(['desktop-hub', 'desktop-hub-cache', 'cli-token', 'windows-credential', 'system-credential']);

export function reportsLiveAccount(body, compareVersions) {
  const version = String(body?.client?.version || '').trim();
  if (!/^v?\d+\.\d+\.\d+/.test(version) || compareVersions(version, LIVE_ACCOUNT_CLIENT_VERSION) < 0) return false;
  return LIVE_ACCOUNT_SOURCES.has(String(body?.account?.source || '').trim());
}

export async function endDeviceOverrides(db, memberId, deviceId, now, note = '') {
  try {
    const res = await db.run(
      "UPDATE account_overrides SET until_at = ?, note = TRIM(COALESCE(note, '') || ' ' || ?) WHERE member_id = ? AND device_id = ? AND until_at IS NULL AND from_at <= ?",
      [now, note, memberId, deviceId, now],
    );
    return Number(res?.changes ?? res?.meta?.changes ?? 0) || 0;
  } catch {
    return 0;
  }
}
