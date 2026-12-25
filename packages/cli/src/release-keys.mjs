// Who may release a client build (family branch, from 1.0.20).
//
// The size and SHA-256 in a manifest only prove that the download arrived whole: whoever controls the board's server, the
// GitHub release or the domain can write a manifest to match any package, and every member's computer would install and
// run it within minutes. So the owner signs each release on their own computer, and a client takes only what is signed
// with one of these keys. The private halves are never on the server or on GitHub.
//
// There are two, kept in different places: `main` signs, `spare` is for the day `main` is lost. Without either, members
// would have to reinstall by hand to get another update. To retire a key, ship a build without it.

import { createPublicKey, verify } from 'node:crypto';

export const RELEASE_KEYS = Object.freeze([
  { id: 'main', publicKey: 'ZI9innhg20CEQj1OfEpSbttec1BWJwTDRg/FnxVS9vQ=' },
  { id: 'spare', publicKey: 'lgf+0Ssrh07NOfrFPskjLk2KXrVwt23Sgbc1C1MXwYo=' },
]);

// An Ed25519 public key in DER is this prefix and the 32 bytes of the key.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** What is signed: everything the client goes by when it installs a build. `m` is a manifest as parsed by the client. */
export function releaseMessage(m) {
  return Buffer.from(['agy-family client release', m.version, m.build || 0, m.file, m.size, m.sha256].join('\n'), 'utf8');
}

/** True when `signature` ({ key, value }) is one of `keys` over this manifest. Never throws. */
export function isSignedRelease(manifest, signature, keys = RELEASE_KEYS) {
  try {
    const known = keys.find((k) => k.id === signature?.key);
    if (!known || !manifest || typeof signature.value !== 'string') return false;
    const value = Buffer.from(signature.value, 'base64');
    if (value.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(known.publicKey, 'base64')]), format: 'der', type: 'spki' });
    return verify(null, releaseMessage(manifest), key, value);
  } catch {
    return false;
  }
}
