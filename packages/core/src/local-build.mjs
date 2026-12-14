// This family's own branch of agy-family has its own plain version number, starting at 1.0.0.
// Bump FAMILY_VERSION (and `version` in package.json) for every client release — scripts/release-local.mjs
// refuses to publish otherwise. Members' clients compare it against the board's /dl/manifest.json to upgrade.
//
// Upstream agy-family is at 0.x, so "1.0.0 and up" is how the board tells a family build from an upstream one.
// The first family builds were labelled `0.7.4-local.N`; that form is still understood everywhere (it sorts
// below every 1.x version) so a machine that still has one upgrades cleanly.
export const FAMILY_VERSION = '1.0.12';

const PLAIN_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const LEGACY_RE = /^v?(\d+\.\d+\.\d+)-local\.(\d{1,6})$/i;

/** The label of a family build: the plain version, or the legacy `X.Y.Z-local.N` form when `build` is given. */
export function localVersionLabel(version = FAMILY_VERSION, build = 0) {
  const clean = String(version || '').replace(/^v/i, '');
  return Number(build) > 0 ? `${clean}-local.${build}` : clean;
}

/**
 * Parse a family build label into `{ version, build }`, or null when it is not one. Plain versions count from
 * 1.0.0 up (`build` 0); below that only the legacy `-local.N` form is a family build.
 */
export function parseLocalVersionLabel(label) {
  const text = String(label || '').trim();
  const legacy = LEGACY_RE.exec(text);
  if (legacy) return { version: legacy[1], build: Number(legacy[2]) };
  const plain = PLAIN_RE.exec(text);
  if (plain && Number(plain[1]) >= 1) return { version: `${Number(plain[1])}.${Number(plain[2])}.${Number(plain[3])}`, build: 0 };
  return null;
}
