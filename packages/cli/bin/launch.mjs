#!/usr/bin/env node
// Stable entry point for this family's own branch of agy-family.
//
// It exists in two places and behaves the same in both:
//   - as the npm package's `bin` (bootstrap after `npm i -g --allow-remote=all <board>/dl/agy-family.tgz`), and
//   - copied to ~/.config/agy-family/app/launcher.mjs, where Antigravity hooks point.
//
// The real CLI lives in self-managed build directories (~/.config/agy-family/app/builds/<dir>) that the client
// installs and upgrades by itself — no npm, no administrator rights. The launcher picks the newest usable build:
// the managed `current`, then the managed `previous` (automatic rollback if `current` cannot load), then the
// copy bundled next to it in the npm package. When current.json is lost or damaged it takes the newest build on disk. Hook invocations always fail open: whatever goes wrong here,
// Antigravity gets an empty response and the member's turn continues.
//
// Keep this file dependency-free and small: every hook goes through it, and an upgrade puts the new build's copy in place.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const IS_HOOK = process.argv.includes('hook-run');
const IS_STATUSLINE = process.argv.includes('statusline');
// Family build labels: plain `X.Y.Z` (1.0.0 and up), or the first builds' `X.Y.Z-local.N`.
const LABEL_RE = /^(\d+)\.(\d+)\.(\d+)(?:-local\.(\d{1,6}))?$/;
const CLI_REL = ['packages', 'cli', 'bin', 'agy-family.mjs'];

function failOpen(err) {
  if (IS_HOOK) {
    if (!IS_STATUSLINE && !process.stdout.bytesWritten) {
      try {
        process.stdout.write('{}');
      } catch {}
    }
    process.exitCode = 0;
    return;
  }
  console.error(`agy-family: ${err?.message || err}`);
  process.exitCode = 1;
}

if (IS_HOOK) {
  process.on('uncaughtException', failOpen);
  process.on('unhandledRejection', failOpen);
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/** Sortable rank of a build label, or null when it is not one. */
function rank(label) {
  const m = LABEL_RE.exec(String(label || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] || 0)] : null;
}

function isNewer(a, b) {
  const ra = rank(a);
  const rb = rank(b);
  if (!ra) return false;
  if (!rb) return true;
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] !== rb[i]) return ra[i] > rb[i];
  }
  return false;
}

/** Every build on disk, newest first: only for when current.json names none that is there. */
function buildsOnDisk(appDir) {
  try {
    return readdirSync(join(appDir, 'builds'))
      .filter((dir) => /^[A-Za-z0-9._-]{1,80}$/.test(dir) && !/\.tmp\d*$/.test(dir))
      .map((dir) => ({ cli: join(appDir, 'builds', dir, ...CLI_REL), label: String(readJson(join(appDir, 'builds', dir, 'package.json'))?.version || '') }))
      .filter((b) => rank(b.label) && existsSync(b.cli))
      .sort((a, b) => (isNewer(a.label, b.label) ? -1 : 1));
  } catch {
    return [];
  }
}

function candidates() {
  const appDir = join(homedir(), '.config', 'agy-family', 'app');
  const state = readJson(join(appDir, 'current.json')) || {};
  const managed = [];
  for (const slot of [state.current, state.previous]) {
    const dir = slot && typeof slot.dir === 'string' && /^[A-Za-z0-9._-]{1,80}$/.test(slot.dir) ? slot.dir : '';
    if (!dir) continue;
    const cli = join(appDir, 'builds', dir, ...CLI_REL);
    if (existsSync(cli)) managed.push({ cli, label: String(slot.label || '') });
  }

  if (!managed.length) managed.push(...buildsOnDisk(appDir));

  // The copy shipped in the npm package (absent when this file runs from the app directory).
  const bundledCli = join(HERE, 'agy-family.mjs');
  const bundled = existsSync(bundledCli)
    ? { cli: bundledCli, label: String(readJson(join(HERE, '..', '..', '..', 'package.json'))?.version || '') }
    : null;

  // A freshly installed npm package that is newer than the managed build goes first; it then adopts itself
  // into the managed directory on this run.
  if (bundled && (!managed.length || isNewer(bundled.label, managed[0].label))) return [bundled, ...managed];
  return bundled ? [...managed, bundled] : managed;
}

// Leave the reason a build could not be loaded for the client to report (error-log.mjs filters it again).
function rememberLoadFailure(err, label) {
  try {
    const file = join(homedir(), '.config', 'agy-family', 'app', 'launch-error.json');
    const prev = readJson(file) || {};
    const home = homedir();
    const msg = String((err && err.message) || err || '').split(home).join('~').slice(0, 300);
    const code = /^[A-Z][A-Z0-9_]{1,39}$/.test(String((err && err.code) || '')) ? String(err.code) : '';
    const same = prev.msg === msg && prev.label === label;
    writeFileSync(file, JSON.stringify({ at: Date.now(), first: same ? prev.first || prev.at : Date.now(), count: same ? (Number(prev.count) || 1) + 1 : 1, code, msg, label }));
  } catch {}
}

async function main() {
  const list = candidates();
  if (!list.length) throw new Error('no usable build found. Reinstall with the command from your family manager.');
  let lastErr = null;
  for (const c of list) {
    try {
      // The CLI starts itself on import. Only load failures (missing or corrupt files) fall through to the
      // next candidate; anything after that is the CLI's own business.
      await import(pathToFileURL(c.cli).href);
      return;
    } catch (err) {
      lastErr = err;
      rememberLoadFailure(err, c.label);
    }
  }
  throw lastErr || new Error('no build could be loaded.');
}

main().catch(failOpen);
