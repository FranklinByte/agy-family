#!/usr/bin/env node
// Makes the two keys that sign client releases (see packages/cli/src/release-keys.mjs). Run once, by the owner.
// Prints only the public halves. Never overwrites a key: a lost key cannot be made again, and neither can a replaced one.
//
//   node scripts/release-keygen.mjs --main <file> --spare <file>

import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const args = process.argv.slice(2);
const of = (name) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? resolve(args[i + 1]) : ''; };
const targets = [['main', of('--main')], ['spare', of('--spare')]];
for (const [id, file] of targets) {
  if (!file) { console.error(`✗ --${id} <file> is missing.`); process.exit(1); }
  if (existsSync(file)) { console.error(`✗ ${file} exists already; nothing was changed.`); process.exit(1); }
}
for (const [id, file] of targets) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  console.log(`  { id: '${id}', publicKey: '${publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64')}' },`);
}
