#!/usr/bin/env node
// Server-side family quota reader (family branch, 2026-12-19).
//
// Reads one family's quota on the board's own server with the official Antigravity CLI and hands it to that board as
// the master reading. The official `agy`, signed in once (`agy login --no-browser`) to the family's master account
// under its own HOME, reads the quota itself (`agy usage --json`: no prompt, no tokens); this script only relays the
// figures. No Google credential passes through it, which is the point: clients no longer read the quota by calling
// Google's internal endpoints with someone's sign-in.
//
// The master account is the one nobody uses for Antigravity, so its readings are the family pool and nothing else.
// Run every few minutes by a systemd timer (agy-quota-reader@<board>.timer); see LOCAL.md.
//
// Environment:
//   AGY_BIN      official agy binary
//   AGY_HOME     the HOME the master account is signed in under (one per family)
//   AGY_PROXY    optional http proxy for agy (the family's usual egress, e.g. http://127.0.0.1:1091)
//   BOARD_URL    the board, e.g. http://127.0.0.1:18790
//   ADMIN_KEY    the board's admin key
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { hashEmailSha256 } from '../packages/core/src/account.mjs';

const POOLS = ['gemini-weekly', 'gemini-5h', '3p-weekly', '3p-5h'];

/** `agy usage --json` → the board's quota payload buckets. Throws when the output is not usable. */
export function bucketsFromUsage(usage) {
  const groups = usage?.command?.data?.groups;
  if (usage?.status !== 'SUCCESS' || !Array.isArray(groups)) throw new Error('agy usage did not succeed');
  const buckets = {};
  for (const g of groups) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      const frac = Number(b?.remaining_fraction);
      if (!POOLS.includes(b?.id) || !Number.isFinite(frac) || frac < 0 || frac > 1) continue;
      buckets[b.id] = { remainingFraction: frac, ...(b.reset_time ? { resetTime: String(b.reset_time) } : {}) };
    }
  }
  if (!Object.keys(buckets).length) throw new Error('agy usage returned no quota pools');
  return buckets;
}

/** The account `agy login --status` reports ("Signed in as someone@gmail.com (...)"), or ''. */
export function emailFromStatus(text) {
  const m = String(text || '').match(/Signed in as\s+([^\s()]+@[^\s()]+)/i);
  return m ? m[1].replace(/[.,;]+$/, '').toLowerCase() : '';
}

function runAgy(args, { bin, home, proxy }) {
  const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: home, LANG: 'C.UTF-8' };
  if (proxy) Object.assign(env, { HTTPS_PROXY: proxy, HTTP_PROXY: proxy, NO_PROXY: '127.0.0.1,localhost' });
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env, cwd: home, timeout: 120_000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`agy ${args.join(' ')} failed: ${String(stderr || err.message).trim().slice(0, 200)}`));
      else resolve(String(stdout));
    });
  });
}

async function main() {
  const bin = process.env.AGY_BIN;
  const home = process.env.AGY_HOME;
  const boardUrl = String(process.env.BOARD_URL || '').replace(/\/+$/, '');
  const adminKey = process.env.ADMIN_KEY;
  if (!bin || !home || !boardUrl || !adminKey) throw new Error('AGY_BIN, AGY_HOME, BOARD_URL and ADMIN_KEY are required');
  const opts = { bin, home, proxy: process.env.AGY_PROXY || '' };

  const email = emailFromStatus(await runAgy(['login', '--status'], opts));
  if (!email) throw new Error('agy is not signed in');
  const observedAt = Date.now();
  const buckets = bucketsFromUsage(JSON.parse(await runAgy(['usage', '--json'], opts)));
  const payload = { source: 'server-agy', observedAt, emailHash: hashEmailSha256(email), buckets };

  const res = await fetch(`${boardUrl}/api/admin/master-quota`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Key': adminKey },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const pct = (id) => (buckets[id] ? (buckets[id].remainingFraction * 100).toFixed(3) + '%' : '-');
  const line = `gemini-weekly ${pct('gemini-weekly')} gemini-5h ${pct('gemini-5h')} 3p-weekly ${pct('3p-weekly')} 3p-5h ${pct('3p-5h')}`;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`board answered ${res.status}: ${body.slice(0, 200)} (${line})`);
  }
  console.log(`ok ${line}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(String(err?.message || err));
    process.exit(1);
  });
}
