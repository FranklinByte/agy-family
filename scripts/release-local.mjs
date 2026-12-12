#!/usr/bin/env node
// Build (and optionally publish) this family's own client release.
//
//   node scripts/release-local.mjs              # build dist/ only
//   node scripts/release-local.mjs --publish    # build, then create the GitHub Release the board relays at /dl/*
//
// Output (dist/):
//   agy-family-<X.Y.Z>-local.<N>.tgz   immutable tarball named in the manifest (what auto-update downloads)
//   agy-family.tgz                     same bytes under a stable name (what `npm i -g <board>/dl/agy-family.tgz` fetches)
//   manifest.json                      { name, version, build, file, size, sha256, publishedAt }
//
// The Antigravity installed-app OAuth client is bundled into the tarball as packages/core/src/oauth-client.json.
// It is never committed: provide it via AGY_OAUTH_CLIENT_ID / AGY_OAUTH_CLIENT_SECRET, an existing
// oauth-client.json, or --oauth-from <dir of an installed upstream agy-family package>.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_BUILD, localVersionLabel } from '../packages/core/src/local-build.mjs';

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
const label = localVersionLabel(baseVersion);
if (!/^\d+\.\d+\.\d+$/.test(baseVersion)) fail('Could not read CLI_VERSION from packages/cli/bin/agy-family.mjs.');
if (constOf('packages/cli/src/hook.mjs', 'HOOK_CLIENT_VERSION') !== baseVersion) {
  fail(`HOOK_CLIENT_VERSION in packages/cli/src/hook.mjs must equal CLI_VERSION (${baseVersion}).`);
}
if (pkg.version !== label) fail(`package.json version is ${pkg.version}; expected ${label} (bump LOCAL_BUILD and package.json together).`);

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
const manifest = {
  name: 'agy-family',
  version: baseVersion,
  build: LOCAL_BUILD,
  file,
  size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  publishedAt: new Date().toISOString(),
};
writeFileSync(join(DIST, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
copyFileSync(tarball, join(DIST, 'agy-family.tgz'));
console.log(`✓ Built v${label}: ${file} (${bytes.length} bytes, sha256 ${manifest.sha256.slice(0, 12)}…)`);

// 5. Publish as a GitHub Release (the board relays releases/latest and the versioned tag at /dl/*).
if (args.includes('--publish')) {
  const repo = flag('--repo') || /"CLIENT_RELEASE_REPO":\s*"([^"]+)"/.exec(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'))?.[1] || '';
  if (!repo) fail('No release repo: pass --repo owner/name or set CLIENT_RELEASE_REPO in wrangler.jsonc.');
  const tag = `v${label}`;
  const notes = flag('--notes') || `agy-family ${tag} (family branch build ${LOCAL_BUILD}).`;
  run(
    'gh',
    ['release', 'create', tag, tarball, join(DIST, 'agy-family.tgz'), join(DIST, 'manifest.json'), '--repo', repo, '--title', tag, '--notes', notes, '--latest'],
    { stdio: 'inherit' },
  );
  console.log(`✓ Published ${tag} to ${repo}. Boards pick it up within ~5 minutes (/dl/manifest.json).`);
} else {
  console.log('ℹ Build only. Re-run with --publish to create the GitHub Release.');
}
