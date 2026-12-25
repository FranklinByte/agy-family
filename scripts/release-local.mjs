#!/usr/bin/env node
// Build (and optionally publish) this family's own client release.
//
//   node scripts/release-local.mjs              # build and sign dist/ only
//   node scripts/release-local.mjs --publish    # build, then publish to the canary channel (pre-release + canary manifest)
//   node scripts/release-local.mjs --promote    # make the current build the stable one every member's client follows
//
// Output (dist/):
//   agy-family-<X.Y.Z>.tgz             immutable tarball named in the manifest (what auto-update downloads)
//   agy-family.tgz                     same bytes under a stable name (what `npm i -g --allow-remote=all <board>/dl/agy-family.tgz` fetches)
//   manifest.json                      { name, version, file, size, sha256, codeFp, publishedAt, signature }
//
// The manifest is signed with the owner's release key (made by scripts/release-keygen.mjs, checked by every client from
// 1.0.20 on): ~/.config/agy-family-release/signing-key.pem, or --key <file> for the spare one. Keep both off GitHub and off
// the board's server. --publish wants a clean, pushed tree and runs scripts/upgrade-check.mjs over the older releases first.
//
// The Antigravity installed-app OAuth client is bundled into the tarball as packages/core/src/oauth-client.json.
// It is never committed: provide it via AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET, an existing
// oauth-client.json, or --oauth-from <dir of an installed upstream agy-family package>.

import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAMILY_VERSION } from '../packages/core/src/local-build.mjs';
import { codeFingerprint, isFingerprintedPath } from '../packages/core/src/code-fingerprint.mjs';
import { readNpmTarball } from '../packages/cli/src/managed-install.mjs';
import { RELEASE_KEYS, isSignedRelease, releaseMessage } from '../packages/cli/src/release-keys.mjs';
import { parseClientManifest } from '../packages/cli/src/self-update.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const OAUTH_JSON = join(ROOT, 'packages', 'core', 'src', 'oauth-client.json');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] || '' : '';
};
const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};
const isWin = process.platform === 'win32';
const run = (cmd, cmdArgs, opts = {}) =>
  execFileSync(cmd, cmdArgs, { cwd: ROOT, encoding: 'utf8', shell: isWin && cmd === 'npm', ...opts });

// 1. Version consistency across the places that carry it.
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const constOf = (file, name) => {
  const m = new RegExp(`${name}\\s*=\\s*'([^']+)'`).exec(readFileSync(join(ROOT, file), 'utf8'));
  return m ? m[1] : '';
};
const baseVersion = constOf('packages/cli/bin/agy-family.mjs', 'const CLI_VERSION');
const label = FAMILY_VERSION;
if (!/^[1-9]\d*\.\d+\.\d+$/.test(label)) fail(`FAMILY_VERSION must be a plain version from 1.0.0 up; got ${label}.`);
if (!/^\d+\.\d+\.\d+$/.test(baseVersion)) fail('Could not read CLI_VERSION from packages/cli/bin/agy-family.mjs.');
if (constOf('packages/cli/src/hook.mjs', 'HOOK_CLIENT_VERSION') !== baseVersion) {
  fail(`HOOK_CLIENT_VERSION in packages/cli/src/hook.mjs must equal CLI_VERSION (${baseVersion}).`);
}
if (pkg.version !== label) fail(`package.json version is ${pkg.version}; expected ${label} (bump FAMILY_VERSION and package.json together).`);

// What goes out must be what the repository has: otherwise nobody can tell later what members are running.
if (args.includes('--publish')) {
  const git = (...a) => run('git', a).trim();
  if (git('status', '--porcelain')) fail('There are uncommitted changes. Commit them first.');
  if (!git('branch', '-r', '--contains', 'HEAD')) fail('This commit has not been pushed yet.');
}

// The release key. Its public half has to be one the clients know.
const keyFile = resolve(flag('--key') || process.env.AGY_RELEASE_KEY || join(homedir(), '.config', 'agy-family-release', 'signing-key.pem'));
if (!existsSync(keyFile)) fail(`No release key at ${keyFile}. Use --key <file> (the spare one), or see scripts/release-keygen.mjs.`);
const releaseKey = createPrivateKey(readFileSync(keyFile));
const publicKey = createPublicKey(releaseKey).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const keyId = RELEASE_KEYS.find((k) => k.publicKey === publicKey)?.id;
if (!keyId) fail(`${keyFile} is not one of the keys in packages/cli/src/release-keys.mjs: no client would take this build.`);

// 2. Bundle the OAuth client (never printed, never committed).
function resolveOauthClient() {
  const envId = String(process.env.AGY_OAUTH_CLIENT_ID || '').trim();
  const envSecret = String(process.env.AGY_OAUTH_CLIENT_SECRET || '').trim();
  if (envId && envSecret) return { clientId: envId, clientSecret: envSecret };
  if (existsSync(OAUTH_JSON)) {
    const cur = JSON.parse(readFileSync(OAUTH_JSON, 'utf8'));
    if (cur?.clientId && cur?.clientSecret) return cur;
  }
  const from = flag('--oauth-from');
  if (from) {
    const srcFile = join(resolve(from), 'packages', 'core', 'src', 'cloud-quota.mjs');
    if (!existsSync(srcFile)) fail(`--oauth-from: ${srcFile} not found.`);
    const src = readFileSync(srcFile, 'utf8');
    const clientId = /ANTIGRAVITY_OAUTH_CLIENT_ID\s*=\s*'([^']+)'/.exec(src)?.[1] || '';
    const clientSecret = /ANTIGRAVITY_OAUTH_CLIENT_SECRET\s*=\s*'([^']+)'/.exec(src)?.[1] || '';
    if (clientId && clientSecret) return { clientId, clientSecret };
    fail('--oauth-from: that package does not carry the OAuth client constants.');
  }
  return null;
}
const oauth = resolveOauthClient();
if (!oauth) {
  fail('No OAuth client available. Set AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET, or pass --oauth-from <installed upstream agy-family dir>.');
}
writeFileSync(OAUTH_JSON, `${JSON.stringify({ clientId: oauth.clientId, clientSecret: oauth.clientSecret }, null, 2)}\n`, { mode: 0o600 });

// 3. Pack.
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
const packed = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', DIST]))[0];
const file = `agy-family-${label}.tgz`;
const tarball = join(DIST, file);
if (!existsSync(tarball)) fail(`npm pack did not produce ${file}.`);
const packedPaths = new Set((packed?.files || []).map((f) => f.path));
for (const required of ['packages/core/src/oauth-client.json', 'packages/cli/src/self-update.mjs', 'packages/core/src/local-build.mjs']) {
  if (!packedPaths.has(required)) fail(`Tarball is missing ${required}.`);
}

// 4. Manifest + stable-name copy.
const bytes = readFileSync(tarball);
const packedFiles = readNpmTarball(bytes);
// npm rewrites a CRLF after a bin file's `#!` line on install, so the installed code would not match codeFp and the
// board would report an untouched client as modified (1.0.17 to 1.0.19). .gitattributes keeps this tree on LF.
const withCrlf = packedFiles.filter((f) => isFingerprintedPath(f.path) && f.data.includes('\r\n')).map((f) => f.path);
if (withCrlf.length) fail(`${withCrlf.length} packed file(s) have Windows line endings (${withCrlf.slice(0, 3).join(', ')}). Convert them to LF and build again.`);
const manifest = {
  name: 'agy-family',
  version: label,
  file,
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  // Fingerprint of the client code in this build; members' clients report theirs and the board compares them.
  codeFp: codeFingerprint(packedFiles),
  publishedAt: new Date().toISOString(),
};
if (!/^[a-f0-9]{16}$/.test(manifest.codeFp)) fail('Could not fingerprint the client code in the tarball.');
manifest.signature = { key: keyId, value: sign(null, releaseMessage(manifest), releaseKey).toString('base64') };
// Seen with the clients' own eyes: a manifest they refuse would leave everybody on the old version, without a word.
if (!parseClientManifest(manifest)) fail('The clients would not accept this manifest (see parseClientManifest).');
if (!isSignedRelease(parseClientManifest(manifest), JSON.parse(JSON.stringify(manifest)).signature)) fail('The signature does not check out.');
writeFileSync(join(DIST, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
copyFileSync(tarball, join(DIST, 'agy-family.tgz'));
console.log(`✓ Built v${label}: ${file} (${bytes.length} bytes, sha256 ${manifest.sha256.slice(0, 12)}…, signed with "${keyId}")`);

if (args.includes('--publish') || args.includes('--check-upgrades')) {
  console.log('… updating from the older releases in throwaway homes');
  try {
    run(process.execPath, [join(ROOT, 'scripts', 'upgrade-check.mjs'), '--new', tarball, ...(flag('--from') ? ['--from', flag('--from')] : [])], { stdio: 'inherit' });
  } catch {
    fail('A member updating from an older version would get wrong figures (above). Not published.');
  }
}

// 5. Publish. A new build first goes to the canary channel only: its own (pre-release) tag plus the manifest
//    of the fixed `canary` release. Stable members keep following `releases/latest` until --promote.
const repo = flag('--repo') || /"CLIENT_RELEASE_REPO":\s*"([^"]+)"/.exec(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'))?.[1] || '';
const tag = `v${label}`;
const gh = (ghArgs, opts = {}) => run('gh', [...ghArgs, '--repo', repo], opts);
const releaseExists = (name) => {
  try {
    gh(['release', 'view', name, '--json', 'tagName'], { stdio: ['ignore', 'pipe', 'ignore'] });
    return true;
  } catch {
    return false;
  }
};

if (args.includes('--publish')) {
  if (!repo) fail('No release repo: pass --repo owner/name or set CLIENT_RELEASE_REPO in wrangler.jsonc.');
  if (releaseExists(tag)) fail(`Release ${tag} already exists. Bump FAMILY_VERSION and package.json for a new build.`);
  const notes = flag('--notes') || `agy-family ${tag} (family branch).`;
  gh(
    ['release', 'create', tag, tarball, join(DIST, 'agy-family.tgz'), join(DIST, 'manifest.json'), '--title', tag, '--notes', notes, '--prerelease'],
    { stdio: 'inherit' },
  );
  if (!releaseExists('canary')) {
    gh(
      ['release', 'create', 'canary', join(DIST, 'manifest.json'), '--title', 'canary', '--notes', 'Manifest of the newest build on the canary channel (machines that opted in with "agy-family autoupdate channel canary").', '--prerelease'],
      { stdio: 'inherit' },
    );
  } else {
    gh(['release', 'upload', 'canary', join(DIST, 'manifest.json'), '--clobber'], { stdio: 'inherit' });
  }
  console.log(`✓ Published ${tag} to the canary channel of ${repo}. Verify it on a canary machine, then run: node scripts/release-local.mjs --promote`);
} else if (!args.includes('--promote')) {
  console.log('ℹ Build only. Re-run with --publish (canary channel), then --promote (everyone).');
}

// 6. Promote the build to stable: it becomes `releases/latest`, which every member's client follows.
if (args.includes('--promote')) {
  if (!repo) fail('No release repo: pass --repo owner/name or set CLIENT_RELEASE_REPO in wrangler.jsonc.');
  if (!releaseExists(tag)) fail(`Release ${tag} does not exist yet. Run --publish first.`);
  gh(['release', 'edit', tag, '--prerelease=false', '--latest'], { stdio: 'inherit' });
  console.log(`✓ Promoted ${tag} to stable. Boards serve it within ~5 minutes; clients pick it up on their next background check.`);
}
