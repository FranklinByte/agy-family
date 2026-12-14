// Error reporting for the family branch: when something goes wrong on a member's device, the owner can see what
// and where on the board, without asking the member to run anything.
//
// - recordClientError(): every failure the client swallows (so that Antigravity is never disturbed) is written
//   to ~/.config/agy-family/error-log.json — deduplicated, at most 20 entries, nothing older than 7 days.
// - recentErrorsForDiag(): the newest entries ride along in the device self-check of every sync.
// - reportNow(): when the sync itself fails, the self-check goes to the board on its own (throttled), so the
//   owner learns about a device that can no longer sync.
// - maybeSendRequestedReport(): the owner can ask a member's devices for a detailed report from the board; the
//   device collects it in the background after the member's next turn and uploads it once.
//
// Everything that leaves the device passes through scrubDiagnosticText(): no e-mail addresses, tokens, user
// names in paths, project paths, invite links or chat content. The board filters it a second time.

import { existsSync, readdirSync, rmSync } from 'node:fs';
import { arch, homedir, platform, release } from 'node:os';
import { join } from 'node:path';
import { localVersionLabel } from '../../core/src/local-build.mjs';
import { scrubDiagnosticText } from '../../core/src/scrub.mjs';
import { inspectDesktopHub } from '../../core/src/account.mjs';
import { collectAccountEvidence } from './account-evidence.mjs';
import { collectGuardReport } from './guard-log.mjs';
import { clientConfigDir, readJsonSafe, writeJsonAtomic } from './client-state.mjs';
import { readFamilyFeed } from './family-feed.mjs';
import { managedAppDir, managedLauncherPath, readManagedState } from './managed-install.mjs';
import { isAutoUpdateEnabled, readUpdateChannel, readUpdateState } from './self-update.mjs';

export const ERROR_STAGES = ['hook-pre', 'hook-stop', 'statusline', 'sync', 'update', 'launcher', 'cli', 'report'];
const MAX_ENTRIES = 20;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DIAG_ENTRIES = 6;
const DIAG_FRAMES = 3;
const REPORT_FRAMES = 6;
const FAILURE_REPORT_INTERVAL_MS = 10 * 60 * 1000;
const REQUEST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const POST_TIMEOUT_MS = 6000;

const logPath = (home) => join(clientConfigDir(home), 'error-log.json');
const reportStatePath = (home) => join(clientConfigDir(home), 'report-state.json');

function errorCode(err) {
  const code = String(err?.code || '');
  if (/^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
  const status = Number(err?.status || err?.statusCode || 0);
  if (status >= 100 && status <= 599) return `HTTP_${status}`;
  const m = /\((\d{3})\)/.exec(String(err?.message || ''));
  return m ? `HTTP_${m[1]}` : '';
}

function stackFrames(err, home, limit) {
  const lines = String(err?.stack || '').split('\n').slice(1);
  return lines
    .map((l) => scrubDiagnosticText(l.trim(), { home, max: 200 }))
    .filter((l) => l.startsWith('at '))
    .slice(0, limit);
}

function readLog(home) {
  const raw = readJsonSafe(logPath(home));
  return Array.isArray(raw?.entries) ? raw.entries.filter((e) => e && typeof e === 'object') : [];
}

/**
 * Remember a failure. Never throws and never blocks for long: safe to call from hooks right before failing open.
 */
export function recordClientError(stage, err, { home = homedir(), now = Date.now() } = {}) {
  try {
    const cleanStage = ERROR_STAGES.includes(stage) ? stage : 'cli';
    const msg = scrubDiagnosticText(err?.message ?? err, { home, max: 300 }) || 'unknown error';
    const code = errorCode(err);
    const entries = readLog(home).filter((e) => now - Number(e.at || 0) < MAX_AGE_MS && Number(e.at || 0) <= now + 60_000);
    const same = entries.find((e) => e.stage === cleanStage && e.code === code && e.msg === msg);
    if (same) {
      same.count = Math.min(1_000_000, (Number(same.count) || 1) + 1);
      same.at = now;
      same.build = localVersionLabel();
      const frames = stackFrames(err, home, REPORT_FRAMES);
      if (frames.length) same.stack = frames;
    } else {
      entries.push({ at: now, first: now, stage: cleanStage, code, msg, stack: stackFrames(err, home, REPORT_FRAMES), count: 1, build: localVersionLabel() });
    }
    entries.sort((a, b) => b.at - a.at);
    writeJsonAtomic(logPath(home), { entries: entries.slice(0, MAX_ENTRIES) }, 0o600);
  } catch {
    // Losing an error record is better than disturbing the member.
  }
}

/** The launcher (which cannot import anything) leaves its last load failure in app/launch-error.json. */
function launcherError(home) {
  const file = join(managedAppDir(home), 'launch-error.json');
  const raw = readJsonSafe(file);
  if (!raw || !raw.at) return null;
  if (Date.now() - Number(raw.at) > MAX_AGE_MS) {
    rmSync(file, { force: true });
    return null;
  }
  return {
    at: Number(raw.at) || 0,
    first: Number(raw.first || raw.at) || 0,
    stage: 'launcher',
    code: /^[A-Z][A-Z0-9_]{1,39}$/.test(String(raw.code || '')) ? String(raw.code) : '',
    msg: scrubDiagnosticText(raw.msg, { home, max: 300 }) || 'build could not be loaded',
    stack: [],
    count: Math.max(1, Math.min(1_000_000, Number(raw.count) || 1)),
    build: scrubDiagnosticText(raw.label, { home, max: 24 }),
  };
}

export function readClientErrors(home = homedir()) {
  const list = readLog(home);
  const launch = launcherError(home);
  if (launch) list.push(launch);
  return list.sort((a, b) => b.at - a.at);
}

/** Compact form for the self-check sent with every sync. */
export function recentErrorsForDiag(home = homedir()) {
  return readClientErrors(home)
    .slice(0, DIAG_ENTRIES)
    .map((e) => ({
      at: e.at,
      stage: e.stage,
      ...(e.code ? { code: e.code } : {}),
      msg: e.msg,
      n: e.count,
      ...(Array.isArray(e.stack) && e.stack.length ? { st: e.stack.slice(0, DIAG_FRAMES) } : {}),
    }));
}

function countFiles(dir, re) {
  try {
    return readdirSync(dir).filter((n) => re.test(n)).length;
  } catch {
    return -1;
  }
}

function hookTarget(command) {
  const text = String(command || '');
  let target = text;
  const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(text);
  if (b64) {
    try {
      target = Buffer.from(b64[1], 'base64').toString();
    } catch {
      // Keep the raw command.
    }
  }
  if (/[\\/]app[\\/]launcher\.mjs/.test(target)) return 'launcher';
  if (/node_modules[\\/]agy-family/.test(target)) return 'npm-copy';
  return target ? 'other' : 'missing';
}

/**
 * Detailed report the owner can request from the board. Describes the installation, the update and sync state
 * and the full error log — still without personal data.
 */
export function collectDiagReport({ home = homedir(), diag = null, now = Date.now(), env = process.env } = {}) {
  const dir = clientConfigDir(home);
  const managed = readManagedState(home);
  const update = readUpdateState(home);
  const lastRes = readJsonSafe(join(dir, 'last-result.json'));
  const lock = readJsonSafe(join(dir, 'lock-state.json'));
  const hooks = readJsonSafe(join(home, '.gemini', 'config', 'hooks.json'));
  const entry = hooks && typeof hooks === 'object' ? hooks['agy-family'] : null;
  const pendingBuckets = readJsonSafe(join(dir, 'pending-buckets.json'));
  const feed = readFamilyFeed(dir);
  const scrub = (v, max = 120) => scrubDiagnosticText(v, { home, max });
  const appDirs = [
    ['ide', join(home, 'AppData', 'Roaming', 'Antigravity IDE')],
    ['desktop', join(home, 'AppData', 'Roaming', 'Antigravity')],
    ['ide', join(home, 'Library', 'Application Support', 'Antigravity IDE')],
    ['desktop', join(home, 'Library', 'Application Support', 'Antigravity')],
    ['ide', join(home, '.config', 'Antigravity IDE')],
    ['desktop', join(home, '.config', 'Antigravity')],
  ];
  const conv = [
    ['desktop', join(home, '.gemini', 'antigravity', 'conversations')],
    ['ide', join(home, '.gemini', 'antigravity-ide', 'conversations')],
    ['cli', join(home, '.gemini', 'antigravity-cli', 'conversations')],
  ];
  let tz = '';
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    tz = '';
  }
  return {
    v: 1,
    at: now,
    build: localVersionLabel(),
    system: {
      os: platform(),
      release: scrub(release(), 40),
      arch: arch(),
      node: String(process.version || '').slice(0, 16),
      tz: scrub(tz, 40),
      tzOffsetMin: -new Date(now).getTimezoneOffset(),
    },
    install: {
      current: managed.current?.label || '',
      previous: managed.previous?.label || '',
      switchedAt: Number(managed.switchedAt) || 0,
      launcher: existsSync(managedLauncherPath(home)),
    },
    hooks: {
      file: Boolean(hooks),
      entry: Boolean(entry),
      pre: hookTarget(entry?.PreInvocation?.[0]?.command),
      stop: hookTarget(entry?.Stop?.[0]?.command),
      skill: existsSync(join(home, '.gemini', 'config', 'skills', 'family', 'SKILL.md')),
    },
    update: {
      auto: isAutoUpdateEnabled({ home, env }),
      channel: readUpdateChannel(home),
      lastCheckAt: Number(update.lastCheckAt) || 0,
      nextCheckAt: Number(update.nextCheckAt) || 0,
      backoffUntil: Number(update.backoffUntil) || 0,
      lastError: scrub(update.lastError, 200),
      pending: scrub(update.pendingBuild, 24),
      hint: scrub(update.hintLabel, 24),
      installed: scrub(update.installedBuild, 24),
    },
    sync: {
      lastAt: Number(lastRes?.localSavedAt) || 0,
      serverAt: Number(lastRes?.syncedAt) || 0,
      accepted: Number(lastRes?.acceptedBuckets) || 0,
      complete: lastRes?.usageSyncComplete === true,
      accountPaused: lastRes?.pausedByAccountMismatch === true,
      versionBlocked: lastRes?.blockedByMinVersion === true,
      pendingBuckets: Array.isArray(pendingBuckets?.buckets) ? pendingBuckets.buckets.length : 0,
      queue: existsSync(join(dir, 'pending-sync.db')),
    },
    antigravity: {
      apps: appDirs.filter(([, p]) => existsSync(p)).map(([kind]) => kind),
      conversations: Object.fromEntries(conv.map(([kind, p]) => [kind, countFiles(p, /\.db$/i)])),
      geminiConfig: existsSync(join(home, '.gemini', 'config')),
    },
    lock: {
      locked: lock?.lock?.locked === true,
      mode: scrub(lock?.lock?.mode, 24),
      checkedAt: Number(lock?.checkedAt) || 0,
      lastProbeError: Number(lock?.errorAt) || 0,
    },
    feed: {
      stable: feed.build.stable,
      canary: feed.build.canary,
    },
    ...(diag ? { diag } : {}),
    errors: readClientErrors(home).map((e) => ({
      at: e.at,
      first: e.first,
      stage: e.stage,
      code: e.code,
      msg: e.msg,
      n: e.count,
      build: e.build,
      st: Array.isArray(e.stack) ? e.stack.slice(0, REPORT_FRAMES) : [],
    })),
  };
}

async function postReport({ cfg, body, fetchFn }) {
  const res = await fetchFn(`${String(cfg.url).replace(/\/+$/, '')}/api/member/report`, {
    method: 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${String(cfg.token).trim()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? { signal: AbortSignal.timeout(POST_TIMEOUT_MS) } : {}),
  });
  return res;
}

/**
 * The sync just failed: send the self-check (with the error log) on its own, at most every 10 minutes, so the
 * owner sees devices that cannot sync. Never throws.
 */
export async function reportNow({ home = homedir(), cfg, deviceId, diag, fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  try {
    if (!cfg?.url || !cfg?.token || !deviceId || !diag) return { sent: false };
    const state = readJsonSafe(reportStatePath(home)) || {};
    if (now - Number(state.failureSentAt || 0) < FAILURE_REPORT_INTERVAL_MS && Number(state.failureSentAt || 0) <= now) return { sent: false, throttled: true };
    writeJsonAtomic(reportStatePath(home), { ...state, failureSentAt: now }, 0o600);
    const res = await postReport({ cfg, body: { deviceId, diag }, fetchFn });
    return { sent: res.ok, status: res.status };
  } catch {
    return { sent: false };
  }
}

/**
 * The owner asked for a detailed report (the board says when, in the family feed): collect and upload it once
 * per request. Called by the background worker after a sync. Never throws.
 */
export async function maybeSendRequestedReport({ home = homedir(), cfg, deviceId, diag = null, fetchFn = globalThis.fetch, now = Date.now() } = {}) {
  try {
    if (!cfg?.url || !cfg?.token || !deviceId) return { sent: false };
    const requestedAt = Number(readFamilyFeed(clientConfigDir(home)).diagRequestedAt) || 0;
    if (!requestedAt || now - requestedAt > REQUEST_MAX_AGE_MS) return { sent: false };
    const state = readJsonSafe(reportStatePath(home)) || {};
    if (Number(state.answeredRequest || 0) >= requestedAt) return { sent: false, already: true };
    const report = collectDiagReport({ home, diag, now });
    // Why the signed-in account is (not) recognised — so the owner never has to ask the member to check.
    try {
      report.account = await collectAccountEvidence({ home, expectedEmailHash: cfg.expectedEmailHash || '', now });
    } catch {
      // The rest of the report still goes out.
    }
    // What the share guard did here (stops, figures, timing), and whether the Desktop App's live account is readable.
    try {
      report.guard = collectGuardReport({ home, now });
    } catch {
      // Optional part.
    }
    try {
      report.desktopHub = await inspectDesktopHub({ home, expectedEmailHash: cfg.expectedEmailHash || '' });
    } catch {
      // Optional part.
    }
    const res = await postReport({ cfg, body: { deviceId, ...(diag ? { diag } : {}), report }, fetchFn });
    if (res.ok || res.status === 404 || res.status === 413) {
      writeJsonAtomic(reportStatePath(home), { ...(readJsonSafe(reportStatePath(home)) || {}), answeredRequest: requestedAt, reportSentAt: now }, 0o600);
    }
    return { sent: res.ok, status: res.status };
  } catch (err) {
    recordClientError('report', err, { home, now });
    return { sent: false };
  }
}

/** Forget everything recorded so far (after the owner has looked at it, or on uninstall). */
export function clearClientErrors(home = homedir()) {
  rmSync(logPath(home), { force: true });
  rmSync(join(managedAppDir(home), 'launch-error.json'), { force: true });
}
