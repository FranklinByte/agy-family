// Fingerprint of the client code that runs on members' machines (family branch).
//
// The release script stores it in the build's manifest; every client computes it over its installed build and
// sends it with its self-check; the board compares the two. A client whose files were edited (for example to
// switch off the share guard) then no longer matches its release. It only covers packages/cli and packages/core,
// the code a member's machine runs, and only script and JSON files, path by path, so the result is the same for
// the tarball and for the files the installer wrote from it.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CODE_FP_ROOTS = ['packages/cli', 'packages/core'];
const CODE_FILE_RE = /\.(mjs|cjs|js|json)$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export function isFingerprintedPath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  return CODE_FP_ROOTS.some((root) => p.startsWith(root + '/')) && CODE_FILE_RE.test(p);
}

/** `files`: `[{ path, data }]` with paths relative to the package root (as in the npm tarball). */
export function codeFingerprint(files) {
  const lines = (files || [])
    .filter((f) => f && isFingerprintedPath(f.path))
    .map((f) => `${String(f.path).replace(/\\/g, '/')}\0${sha256(f.data)}`)
    .sort();
  if (!lines.length) return '';
  return sha256(lines.join('\n')).slice(0, 16);
}

/** The same fingerprint over an installed build directory. Empty when the directory cannot be read. */
export function fingerprintBuildDir(buildDir) {
  const files = [];
  const walk = (rel) => {
    let entries = [];
    try {
      entries = readdirSync(join(buildDir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel + '/' + e.name;
      if (e.isDirectory()) {
        walk(childRel);
      } else if (e.isFile() && isFingerprintedPath(childRel)) {
        try {
          files.push({ path: childRel, data: readFileSync(join(buildDir, childRel)) });
        } catch {
          // An unreadable file changes the fingerprint, which is what it should do.
          files.push({ path: childRel, data: Buffer.from('unreadable') });
        }
      }
    }
  };
  for (const root of CODE_FP_ROOTS) walk(root);
  return codeFingerprint(files);
}
