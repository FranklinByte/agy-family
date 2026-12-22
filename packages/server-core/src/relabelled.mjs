// Clients 1.0.17 and 1.0.18 learnt the name of Gemini Helium, which older ones had recorded by number, but not that their own
// ledger still had it under the number. What the ledger held as usage on the member's own account no longer matched, and
// was sent as the family's: lastboor, 2026-12-22, five hours of 12-19 (family branch).
//
// Helium of hours before that release is left out when it comes from those two builds. Nothing is lost by it: the build
// before had already sent what was the family's. 1.0.19 renames its ledger and needs none of this.

const BUILDS = new Set(['1.0.17', '1.0.18']);
const UNTIL_MS = Date.UTC(2026, 11, 22, 15, 0, 0);

export function isRelabelledHour(client, bucket) {
  const build = String(client?.diag?.build || client?.version || '');
  return BUILDS.has(build) && bucket?.model === 'Gemini Helium' && Number(bucket.hourMs) < UNTIL_MS;
}
