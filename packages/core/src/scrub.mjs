// Privacy filter for diagnostic text (family branch): error messages and stack traces that a member's device
// reports to the family board so the owner can find out what went wrong without asking the member.
//
// Used on the device before anything is sent, and again by the board on whatever arrives. It removes:
// - e-mail addresses, member/admin tokens, OAuth tokens and secrets, bearer headers, long opaque strings
//   (which also covers e-mail hashes) and invite links;
// - the user's name in home-directory paths (replaced by `~`), and every path except a short allow-list of
//   agy-family / Antigravity / Node.js locations (replaced by `<path>`), so project and file names never leave;
// - query strings and fragments of web addresses.
// What is left is the error itself: codes, our own file names and line numbers, HTTP statuses, short messages.

const MAX_DEFAULT = 300;

// Kept as-is after home → `~` (compared lower-case, with forward slashes).
const ALLOWED_HOME_PREFIXES = [
  '~/.config/agy-family',
  '~/.gemini',
  '~/appdata/roaming/antigravity',
  '~/appdata/local/programs/antigravity',
  '~/appdata/roaming/npm',
  '~/appdata/local/npm-cache',
  '~/library/application_support/antigravity',
  '~/.config/antigravity',
  '~/.npm',
  '~/.nvm',
  '~/.volta',
  '~/.local/share/fnm',
];
const ALLOWED_SYSTEM_PREFIXES = [
  'c:/program_files/nodejs',
  'c:/program_files/antigravity',
  '/usr/',
  '/opt/',
  '/applications/antigravity',
  '/applications/',
  'node:',
];
// Names that contain a space and would otherwise break a path into two tokens.
const SPACED_NAMES = [
  [/Program Files( \(x86\))?/g, 'Program_Files'],
  [/Application Support/g, 'Application_Support'],
  [/Antigravity IDE/g, 'Antigravity_IDE'],
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function homeVariants(home) {
  const h = String(home || '').replace(/[\\/]+$/, '');
  if (h.length < 3) return [];
  const forward = h.replace(/\\/g, '/');
  const back = forward.replace(/\//g, '\\');
  return [...new Set([h, forward, back, `/${forward}`])].sort((a, b) => b.length - a.length);
}

function scrubPath(token) {
  const p = token.replace(/\\+/g, '/');
  const lower = p.toLowerCase();
  if (p.startsWith('~')) {
    return ALLOWED_HOME_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}_`) || lower.startsWith(`${prefix}-`))
      ? p
      : '~/<path>';
  }
  return ALLOWED_SYSTEM_PREFIXES.some((prefix) => lower.startsWith(prefix)) ? p : '<path>';
}

function scrubUrl(token) {
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#\s]*)([^?#\s]*)/i.exec(token);
  if (!m) return '<url>';
  const scheme = m[1].toLowerCase();
  if (scheme === 'file') return scrubPath(token.replace(/^file:\/\/\/?/i, '').replace(/^([A-Za-z]:)/, '$1'));
  if (scheme === 'agyfam') return 'agyfam://<invite>';
  if (scheme !== 'http' && scheme !== 'https') return `${scheme}://<redacted>`;
  const host = m[2].replace(/^[^@]*@/, '');
  return `${scheme}://${host}${m[3]}`;
}

const PATH_TOKEN_RE = /^(?:~[\\/]|[A-Za-z]:[\\/]|\/[^/\s]|node:)/;
const LEAD_PUNCT = '(["\'<{`';
const TRAIL_PUNCT = ')]"\'>}`,;.';
// The device sends short messages. Anything longer is cut before the filter runs: one request with half a megabyte of
// brackets used to keep the board busy for minutes (2026-12-25).
const RAW_PER_CHAR = 8;
const RAW_MIN = 4000;

/** `(token),` → ['(', 'token', '),']. */
function splitEdges(part) {
  let a = 0;
  let b = part.length;
  while (a < b && LEAD_PUNCT.includes(part[a])) a++;
  while (b > a && TRAIL_PUNCT.includes(part[b - 1])) b--;
  return [part.slice(0, a), part.slice(a, b), part.slice(b)];
}

/** The beginning of a long text, up to its last whole word: half an address would no longer look like one. */
function cutRaw(s, limit) {
  if (s.length <= limit) return s;
  let end = limit;
  while (end > 0 && !/\s/.test(s[end])) end--;
  return end > 0 ? s.slice(0, end) : '<redacted>';
}

/**
 * Return `text` with personal data removed (see the file header). `home` is the device's home directory when
 * known; without it the common home layouts (C:\Users\<name>, /Users/<name>, /home/<name>) are still recognised.
 */
export function scrubDiagnosticText(text, { home = '', max = MAX_DEFAULT } = {}) {
  const raw = String(text ?? '');
  let s = cutRaw(raw, Math.max(RAW_MIN, max * RAW_PER_CHAR));
  if (!s) return '';
  s = s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ' ');

  // 1. The user's name in home paths.
  for (const variant of homeVariants(home)) {
    s = s.replace(new RegExp(escapeRegExp(variant), 'gi'), '~');
  }
  s = s
    .replace(/\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>:|?*]+/gi, '~')
    .replace(/(^|[\s("'=:])\/(?:Users|home)\/[^/\s"'<>]+/g, '$1~')
    .replace(/(^|[\s("'=:])\/root(?=\/|\s|$)/g, '$1~');
  for (const [re, replacement] of SPACED_NAMES) s = s.replace(re, replacement);

  // 2. Every path and web address, token by token (query strings, user info and invite payloads go here).
  s = s
    .split(/([ \t\n]+)/)
    .map((part) => {
      if (!part || /^[ \t\n]+$/.test(part)) return part;
      // Already filtered (the board filters what the device filtered): leave placeholders as they are.
      if (/<(?:path|email|redacted|url|invite)>/.test(part)) return part;
      const [lead, core, trail] = splitEdges(part);
      if (!core) return part;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(core)) return lead + scrubUrl(core) + trail;
      if (PATH_TOKEN_RE.test(core)) return lead + scrubPath(core) + trail;
      return part;
    })
    .join('');

  // 3. Secrets and identities anywhere in what is left.
  s = s
    .replace(/\b(Bearer|Basic)\s+[^\s,;"']+/gi, '$1 <redacted>')
    .replace(/\b(?:agf|adm|ses|tkt)_[A-Za-z0-9_-]{6,}/g, '<redacted>')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '<redacted>')
    .replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '<redacted>')
    .replace(/\bGOCSPX-[A-Za-z0-9_-]+/g, '<redacted>')
    .replace(/\b(?:sk|pk|ghp|gho|github_pat)_[A-Za-z0-9_]{16,}/g, '<redacted>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/((?:token|secret|password|passwd|apikey|api_key|auth)["']?\s*[:=]\s*["']?)[^\s"',;}]+/gi, '$1<redacted>')
    // Long opaque strings: tokens, keys, e-mail hashes. (Paths were handled above; plain words are left alone.)
    .replace(/[A-Za-z0-9+_=-]{32,}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '<redacted>' : m));

  s = s.replace(/[ \t]{2,}/g, ' ').trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}
