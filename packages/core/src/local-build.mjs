// This family's own branch of agy-family: a build counter on top of the upstream base version.
// Bump LOCAL_BUILD for every client release (scripts/release-local.mjs refuses to publish otherwise);
// members' clients compare it against the board's /dl/manifest.json to upgrade themselves.
export const LOCAL_BUILD = 6;

const LOCAL_LABEL_RE = /^v?(\d+\.\d+\.\d+)-local\.(\d{1,6})$/i;

export function localVersionLabel(baseVersion, build = LOCAL_BUILD) {
  return `${String(baseVersion || '').replace(/^v/i, '')}-local.${build}`;
}

/** Parse `X.Y.Z-local.N` into `{ version, build }`, or null. */
export function parseLocalVersionLabel(label) {
  const m = LOCAL_LABEL_RE.exec(String(label || '').trim());
  return m ? { version: m[1], build: Number(m[2]) } : null;
}
