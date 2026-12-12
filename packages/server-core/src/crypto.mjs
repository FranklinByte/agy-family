// Web Crypto helpers compatible with both Cloudflare Workers and Node.js >= 20.

const encoder = new TextEncoder();

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(String(text || '')));
  return toHex(new Uint8Array(digest));
}

export function randomHex(byteLength = 16) {
  const buf = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(buf);
  return toHex(buf);
}

export function randomToken(prefix = 'agf') {
  return `${prefix}_${randomHex(24)}`;
}

export function randomId(prefix = 'm') {
  return `${prefix}_${randomHex(6)}`;
}

export async function timingSafeEqualStr(a, b) {
  const ha = await sha256Hex(String(a || ''));
  const hb = await sha256Hex(String(b || ''));
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0 && Boolean(a) && Boolean(b);
}
