// Antigravity App (2.0) + IDE + CLI native integration for agy-family:
// - Global `/family` Skill (~/.gemini/config/skills/family/SKILL.md)
// - PreInvocation hook: intercepts bare `/family` commands with 0 tokens (via errorMessage + terminate,
//   avoiding systemMessage.metadata map fields that trigger Antigravity's proto_utils panic)
//   and optionally injects a throttled non-blocking reminder if over cap or outdated.
// - Stop hook: triggers a detached, throttled background delta sync right after each turn.

import { manualRecoveryGuide } from '../../core/src/version-recovery.mjs';
import { localVersionLabel } from '../../core/src/local-build.mjs';
import { makeClientDiagBuilder } from './diagnostics.mjs';
import { recordClientError } from './error-log.mjs';
import { saveFamilyFeed } from './family-feed.mjs';
import { recordGuardStop } from './guard-log.mjs';
import { t3AgentConfigDirs } from './t3-agent-dirs.mjs';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  buildSyncPayload,
  buildWindowsNodeInvocation,
  detectLocalActiveAccountHash,
  extractEmailFromHookPayload,
  fetchBoardSummary,
  fetchMemberLockStatus,
  getOrCreateSharedDeviceId,
  hashEmailSha256,
  inspectHostedRootAuth,
  inspectStatusLineTap,
  normalizeSha256Hex,
  noteAutoSyncCompleted,
  probeLiveQuotaViaAgyCli,
  readLocalActiveEmailHint,
  readMasterConfig,
  rememberServerSyncInterval,
  requestWebLoginTicket,
  writeActiveAccountCache,
} from '../../core/src/index.mjs';
import { openUrlInSystemBrowser } from './browser.mjs';
import { readHostsRegistry, resolveHostEntry, savedBoardCredentials } from './host.mjs';
import { formatPendingWindow } from '../../core/src/quota-display.mjs';
import { cancelPendingSync, wakePendingSync, withClientSyncLock } from './pending-sync.mjs';
import { rememberAppAccounts, syncAndSettleAccount } from './usage-checkpoint.mjs';
import { assertCurrentClient, clientConfigDir, joinFamilyBoard, maybeRefreshSyncBinding, expiredUsageNotice, recoveryLimitNotice, pushClientSync, readJsonSafe, saveLastResult, saveScanFailures, SCAN_FAILURES_FILE, writeJsonAtomic, writeLockStateFromSyncResult } from './client-state.mjs';
import {
  assessClientVersion,
  checkPreInvocationVersionReminder,
  formatInlineVersionNotice,
  isVersionBlockedError,
  recordVersionBlockResult,
} from './version-notice.mjs';

export { clientConfigDir };

export const FAMILY_HOOK_NAME = 'agy-family';
export const HOOK_CLIENT_VERSION = '0.7.4';
const MANAGED_SKILL_MARKER = '<!-- agy-family: managed skill -->';
const OVER_CAP_REMINDER_COOLDOWN_MS = 30 * 60 * 1000;
const LOCK_CHECK_TTL_UNLOCKED_MS = 60 * 1000;
const LOCK_CHECK_TTL_LOCKED_MS = 15 * 1000;
const LOCK_UNSUPPORTED_TTL_MS = 10 * 60 * 1000;
const LOCK_ERROR_BACKOFF_MS = 30 * 1000;
const LOCK_ERROR_BACKOFF_LOCKED_MS = 10 * 1000;
const LOCK_CHECK_TIMEOUT_UNLOCKED_MS = 1800;
const LOCK_CHECK_TIMEOUT_LOCKED_MS = 3000;
const VALID_PERIODS = new Set(['today', '7d', 'cycle', '30d']);

export const FAMILY_SKILL_MD = `---
name: family
description: Operate agy-family — view Google Family Group Antigravity usage board, agreed quota progress, sync stats, audit payloads, deploy/upgrade boards, invite members, bind master quota, or troubleshoot sync issues. Use when the user runs /family or asks to deploy, join, manage, inspect, or debug agy-family.
---
<!-- agy-family: managed skill -->

# /family — Google Family Group Usage Board (\`agy-family\`)

## Zero-Token Slash Commands (Intercepted by \`PreInvocation\` Hook)

When the \`agy-family\` \`PreInvocation\` hook is active in \`~/.gemini/config/hooks.json\`, bare commands are handled locally before calling the model (**0 tokens**):
- \`/family\` or \`/family today|7d|cycle|30d\` — leaderboard & personal quota progress
- \`/family ls\` — list hosted & joined family groups, URLs, bound accounts & members
- \`/family open [group]\` — passwordless one-time browser login link
- \`/family sync\` or \`/family sync --full\` — trigger immediate delta or full sync
- \`/family audit\` — inspect the exact last uploaded JSON payload
- \`/family join agyfam://join?d=...\` / \`/family leave\`

## When This Skill Reaches the Model

Never print or expose secrets (\`AGY_FAMILY_ADMIN_KEY\`, \`host.json\`/\`hosts.json\` \`adminKey\`, \`client.json\` bearer tokens, or Google OAuth/keychain credentials).

### Common CLI Workflows (Node.js >= 22.13)
- **Check / sync / audit**: \`agy-family status --period 7d\`, \`agy-family sync --refresh-quota\`, \`agy-family audit\`, \`agy-family ls\`, \`agy-family open\`
- **Manager deploy or upgrade (Cloudflare Workers + D1)**:
  \`agy-family deploy\` (interactive ↑/↓ wizard on first run) · \`agy-family update --server\`
- **Bind master quota / invite member / link board**:
  \`agy-family master bind\` · \`agy-family invite "<Name>" --email "<gmail>" --quota 20\` · \`agy-family host link --url <url> --admin-key <key>\`
- **Member join / upgrade / uninstall**:
  \`npm i -g --allow-remote=all <board-url>/dl/agy-family.tgz\` then \`agy-family join "agyfam://join?d=..."\` · \`agy-family update\` · \`agy-family uninstall [--purge-hosts]\`
- **Quick diagnostics**:
  - \`Invalid or revoked member token\`: ask manager for a fresh invite and re-run \`agy-family join "..."\`.
  - Admin console re-prompts after key rotation / \`v0.6.40\` upgrade: run \`agy-family open\` to issue a fresh key-bound \`HttpOnly\` admin session.
  - \`mismatch\` (\`非家庭组号 · 免计\`): active Google account differs from bound family email; non-family usage is safely excluded.
  - Outdated client (\`旧版\`): upgrade with \`agy-family update\`.
`;

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function agyHooksPath(home = homedir()) {
  return join(home, '.gemini', 'config', 'hooks.json');
}

export function agySkillDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'skills', 'family');
}

export function agySkillPath(home = homedir()) {
  return join(agySkillDir(home), 'SKILL.md');
}

export function legacyAgySkillDir(home = homedir()) {
  return join(home, '.gemini', 'skills', 'family');
}

export function legacyAgySkillPath(home = homedir()) {
  return join(legacyAgySkillDir(home), 'SKILL.md');
}

function isManagedSkillDir(dir) {
  const file = join(dir, 'SKILL.md');
  if (!existsSync(file)) return false;
  try {
    return readFileSync(file, 'utf8').includes(MANAGED_SKILL_MARKER);
  } catch {
    return false;
  }
}

const ALLOWED_HOOK_EVENTS = new Set(['pre-invocation', 'stop', 'statusline']);

export function buildHookCommand(executable, cliPath, eventArg, platform = process.platform) {
  if (!ALLOWED_HOOK_EVENTS.has(eventArg)) {
    throw new Error(`Unsupported hook event: ${eventArg}`);
  }
  if (platform === 'win32') {
    const encodedUrl = Buffer.from(pathToFileURL(cliPath).href).toString('base64');
    return buildWindowsNodeInvocation(
      executable,
      `-e "process.argv=['node','agy-family','hook-run','${eventArg}'];import(Buffer.from('${encodedUrl}','base64').toString())"`,
    );
  }
  return `${shQuote(executable)} ${shQuote(cliPath)} hook-run ${eventArg}`;
}

function readHooksFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: {}, error: null };
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: 'hooks.json root must be a JSON object' };
    }
    return { exists: true, data: parsed, error: null };
  } catch (err) {
    return { exists: true, data: null, error: err?.message || 'Failed to parse hooks.json' };
  }
}

export function installAntigravityIntegration({
  home = homedir(),
  executable = process.execPath,
  cliPath,
  platform = process.platform,
} = {}) {
  if (!cliPath) throw new Error('cliPath is required to install Antigravity hook.');

  const skillFile = agySkillPath(home);
  mkdirSync(dirname(skillFile), { recursive: true });
  writeFileSync(skillFile, FAMILY_SKILL_MD, 'utf8');

  const legacyDir = legacyAgySkillDir(home);
  let migratedLegacySkill = false;
  if (legacyDir !== agySkillDir(home) && isManagedSkillDir(legacyDir)) {
    rmSync(legacyDir, { recursive: true, force: true });
    migratedLegacySkill = true;
  }

  const hooksFile = agyHooksPath(home);
  const { data, error } = readHooksFile(hooksFile);
  if (error) {
    throw new Error(`Cannot update ${hooksFile}: ${error}`);
  }

  const nextHooks = {
    ...(data || {}),
    [FAMILY_HOOK_NAME]: {
      PreInvocation: [
        {
          type: 'command',
          command: buildHookCommand(executable, cliPath, 'pre-invocation', platform),
          timeout: 15,
        },
      ],
      Stop: [
        {
          type: 'command',
          command: buildHookCommand(executable, cliPath, 'stop', platform),
          timeout: 5,
        },
      ],
    },
  };
  writeJsonAtomic(hooksFile, nextHooks);
  const hosted = syncHostedHookConfigs({ home });

  return { hooksFile, skillFile, migratedLegacySkill, installed: true, hostedHookFiles: hosted.dirs };
}

export function uninstallAntigravityIntegration({ home = homedir() } = {}) {
  const hooksFile = agyHooksPath(home);
  const skillDir = agySkillDir(home);
  const legacyDir = legacyAgySkillDir(home);

  cancelPendingSync(home);
  let removedHook = false;
  const { exists, data, error } = readHooksFile(hooksFile);
  if (exists && !error && data && Object.prototype.hasOwnProperty.call(data, FAMILY_HOOK_NAME)) {
    const next = { ...data };
    delete next[FAMILY_HOOK_NAME];
    writeJsonAtomic(hooksFile, next);
    removedHook = true;
  }
  // T3 Code's copies go with it.
  try {
    syncHostedHookConfigs({ home });
  } catch {
    // Best effort: a T3 folder we cannot write keeps a hook that finds no client and lets everything through.
  }

  let removedSkill = false;
  if (existsSync(skillDir)) {
    rmSync(skillDir, { recursive: true, force: true });
    removedSkill = true;
  }
  if (legacyDir !== skillDir && isManagedSkillDir(legacyDir)) {
    rmSync(legacyDir, { recursive: true, force: true });
    removedSkill = true;
  }

  return { hooksFile, skillDir, removedHook, removedSkill };
}

// T3 Code runs the official Antigravity agent with a config folder of its own for every sign-in
// (~/.t3/{userdata,dev}/providers/antigravity/<64 hex>/config, or under T3CODE_HOME), and the agent reads hooks.json
// from there, not from ~/.gemini/config: without a copy the guard never ran in T3 Code (checked 2026-12-18 with
// T3 Code 0.1.16 / agy 1.6.0). T3 links our skill folder in but not the hooks. Mirror our entry into each one, and take
// it out when ours is removed, leaving anything else in those files alone. Folders T3 creates later are picked up at
// the next sync.
export { t3AgentConfigDirs };

export function syncHostedHookConfigs({ home = homedir(), env = process.env } = {}) {
  const dirs = t3AgentConfigDirs({ home, env });
  if (!dirs.length) return { dirs: 0, changed: 0 };
  const global = readHooksFile(agyHooksPath(home));
  if (global.error) return { dirs: dirs.length, changed: 0 };
  const entry = global.data?.[FAMILY_HOOK_NAME] || null;
  let changed = 0;
  for (const dir of dirs) {
    const file = join(dir, 'hooks.json');
    const cur = readHooksFile(file);
    if (cur.error) continue; // Never rewrite a file we cannot read.
    const has = Boolean(cur.data && Object.prototype.hasOwnProperty.call(cur.data, FAMILY_HOOK_NAME));
    if (entry) {
      if (has && JSON.stringify(cur.data[FAMILY_HOOK_NAME]) === JSON.stringify(entry)) continue;
      writeJsonAtomic(file, { ...(cur.data || {}), [FAMILY_HOOK_NAME]: entry });
    } else {
      if (!has) continue;
      const next = { ...cur.data };
      delete next[FAMILY_HOOK_NAME];
      writeJsonAtomic(file, next);
    }
    changed += 1;
  }
  return { dirs: dirs.length, changed };
}

export function inspectAntigravityIntegration({ home = homedir() } = {}) {
  const hooksFile = agyHooksPath(home);
  const skillFile = agySkillPath(home);
  const legacySkillFile = legacyAgySkillPath(home);
  const { data, error } = readHooksFile(hooksFile);
  const entry = !error && data ? data[FAMILY_HOOK_NAME] : null;
  const hookInstalled = Boolean(entry && typeof entry === 'object');
  const hookEnabled = hookInstalled && entry.enabled !== false;
  const skillInstalled = existsSync(skillFile);
  const legacySkillInstalled = existsSync(legacySkillFile);
  return {
    hooksFile,
    skillFile,
    legacySkillFile,
    hookInstalled,
    hookEnabled,
    skillInstalled,
    legacySkillInstalled,
    parseError: error,
  };
}

// --- Zero-Token `/family` Slash Command Parser & Renderer ---

function tokenize(input) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

export function parseFamilySlashCommand(rawInput) {
  const trimmed = String(rawInput || '').replace(/[\uFEFF\u200B-\u200D]/g, '').trim();
  if (!trimmed) return null;
  const tokens = tokenize(trimmed);
  if (!tokens || tokens.length === 0) return null;
  const head = tokens[0].toLowerCase();
  if (head !== '/family' && head !== '/agy-family') return null;

  const rest = tokens.slice(1);
  if (rest.length === 0) return { kind: 'status', period: 'today' };

  const sub = rest[0].toLowerCase();
  if (VALID_PERIODS.has(sub) && rest.length === 1) {
    return { kind: 'status', period: sub };
  }
  if ((sub === 'status' || sub === 'board') && rest.length <= 2) {
    const p = (rest[1] || 'today').toLowerCase();
    if (!VALID_PERIODS.has(p)) return null;
    return { kind: 'status', period: p };
  }
  if (sub === 'sync' && rest.length <= 2) {
    const flag = rest[1]?.toLowerCase();
    if (flag && flag !== '--full' && flag !== 'full') return null;
    return { kind: 'sync', fullSync: Boolean(flag) };
  }
  if ((sub === 'ls' || sub === 'list' || sub === 'info' || sub === 'groups') && rest.length === 1) {
    return { kind: 'ls' };
  }
  if (sub === 'open' && rest.length <= 2) {
    const arg = rest[1] || '';
    const low = arg.toLowerCase();
    if (!arg || low === '--link' || low === 'link') {
      return { kind: 'open', linkOnly: Boolean(arg), group: '', joined: false };
    }
    if (low === '--joined' || low === 'joined') {
      return { kind: 'open', linkOnly: false, group: '', joined: true };
    }
    return { kind: 'open', linkOnly: false, group: arg, joined: false };
  }
  if (sub === 'audit' && rest.length === 1) {
    return { kind: 'audit' };
  }
  if (sub === 'join' && rest.length === 2) {
    return { kind: 'join', invite: rest[1] };
  }
  if (sub === 'leave' && rest.length === 1) {
    return { kind: 'leave' };
  }
  if ((sub === 'help' || sub === '-h' || sub === '--help') && rest.length === 1) {
    return { kind: 'help' };
  }

  // Anything else (e.g. "/family why did cost spike today?") falls through to the AI model via SKILL.md.
  return null;
}

function fmtUsd(n) {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

function numSafe(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.round(n * 10) / 10 : fallback;
}

function makeBar(pct, width = 10) {
  const filled = Math.max(0, Math.min(width, Math.round(((Number(pct) || 0) / 100) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function sanitizePlainInline(val, maxLen = 160) {
  return String(val ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function buildLockBlockedResponse(plainMessage) {
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: plainMessage,
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

// The agent's app-data folder when it runs as an ACP agent (T3 Code, standalone ACP): its sign-in file says which account
// this conversation uses, whatever the machine's other Antigravity sign-ins are.
export function hostedAppDataDirFromPayload(payload) {
  for (const raw of [payload?.transcriptPath, payload?.artifactDirectoryPath]) {
    const m = String(raw || '').match(/^(.*[\\/]antigravity-acp)(?:[\\/]|$)/i);
    if (m) return m[1];
  }
  return '';
}

/** Which app this call comes from: `desktop` (Desktop App), `ide` (standalone IDE) or `cli`. */
export function detectHookSurface(payload) {
  const hint = `${String(payload?.transcriptPath || '')} ${String(payload?.artifactDirectoryPath || '')}`.toLowerCase();
  // ACP agents (T3 Code keeps them under providers/antigravity/, which the desktop rule below would match).
  if (/[\\/]antigravity-acp[\\/]/.test(hint)) return 'cli';
  if (/[\\/]antigravity-ide[\\/]/.test(hint)) return 'ide';
  if (/[\\/]antigravity-cli[\\/]/.test(hint)) return 'cli';
  if (/[\\/]antigravity[\\/]/.test(hint)) return 'desktop';
  return 'cli';
}

async function isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now }) {
  const expected = normalizeSha256Hex(cfg?.expectedEmailHash || '');
  if (!expected) return false;
  if (hookEmailHash) return hookEmailHash !== expected;
  const hostedDir = hostedAppDataDirFromPayload(payload);
  if (hostedDir) {
    const auth = inspectHostedRootAuth(join(hostedDir, 'conversations'));
    if (auth.kind === 'oauth' && auth.emailHash) return auth.emailHash !== expected;
    // An API key / Agent Platform profile never draws on the family subscription.
    if (auth.kind === 'non-oauth') return true;
    // No readable sign-in in that folder: the CLI's account speaks for it only where the member said so (trust-hosted).
    if (!cfg?.trustHostedSources) return false;
  }
  const surface = detectHookSurface(payload);
  try {
    const detected = await detectLocalActiveAccountHash({
      home,
      clientKind: surface === 'cli' ? 'cli' : 'extension',
      expectedEmailHash: expected,
      now,
      // Ask only what tells about this app: each of these can take seconds, and the member is waiting.
      ...(surface === 'desktop' ? {} : { desktopHub: false }),
      ...(surface === 'ide' ? { ideHub: true } : {}),
      ...(surface === 'cli' ? {} : { readSystemCredential: false }),
    });
    const slotHash = normalizeSha256Hex(detected?.strictBySource?.[surface] || '');
    return Boolean(slotHash && slotHash !== expected);
  } catch {
    return false;
  }
}

export function classifyHookModelPool(modelName) {
  const s = String(modelName || '').trim().toLowerCase();
  if (!s || s === 'auto' || s === 'default') return '';
  if (/claude|opus|sonnet|haiku|fable|gpt/.test(s)) return 'thirdParty';
  if (s.includes('gemini')) return 'gemini';
  return '';
}

function isEffectiveLockActive(lock, now) {
  if (!lock || lock.locked !== true) return false;
  const until = Number(lock.until) || 0;
  if (until > 0 && until <= now) return false;
  return true;
}

export function doesLockApplyToModel(lock, modelName, now = Date.now()) {
  if (!isEffectiveLockActive(lock, now)) return false;
  const scopedPools = Array.isArray(lock.lockedPools)
    ? lock.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
    : [];
  if (scopedPools.length === 0) return true;
  const modelPool = classifyHookModelPool(modelName);
  // Fail-closed when modelName is empty or "auto" (could route into the locked pool);
  // explicitly selecting the remaining healthy pool (e.g. Gemini when Claude is locked) passes through!
  if (!modelPool) return true;
  return scopedPools.includes(modelPool);
}

// --- Spending what is left between syncs ---
// The board tells each member, per weekly pool, how much of their share is left (reference dollars) and what one
// step costs. Every model call on this device (subagents included) is one step; once the steps since that figure
// would use it up, the pool is stopped here at once instead of when the next figure arrives. Parallel hook
// processes append one line each, so none of them can lose another's step.
const POOL_STEP_LOG = 'pool-steps.log';
const POOL_STEP_LOG_MAX_BYTES = 64 * 1024;

function poolStepBase(lockSnap) {
  return String(Number(lockSnap?.checkedAt || lockSnap?.syncedAt || 0) || 0);
}

export function readPoolSteps(home, lockSnap) {
  const out = { gemini: 0, thirdParty: 0, bytes: 0 };
  let text = '';
  try {
    text = readFileSync(join(clientConfigDir(home), POOL_STEP_LOG), 'utf8');
  } catch {
    return out;
  }
  out.bytes = text.length;
  const prefix = poolStepBase(lockSnap) + '|';
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue;
    const pool = line.slice(prefix.length).split('|')[0];
    if (pool === 'gemini' || pool === 'thirdParty') out[pool]++;
  }
  return out;
}

export function notePoolStep(home, lockSnap, pool, now = Date.now(), knownBytes = 0) {
  if (pool !== 'gemini' && pool !== 'thirdParty') return;
  const file = join(clientConfigDir(home), POOL_STEP_LOG);
  const base = poolStepBase(lockSnap);
  try {
    if (knownBytes > POOL_STEP_LOG_MAX_BYTES) {
      const keep = readFileSync(file, 'utf8').split('\n').filter((l) => l.startsWith(base + '|'));
      writeFileSync(file, keep.length ? keep.join('\n') + '\n' : '', { mode: 0o600 });
    }
    appendFileSync(file, `${base}|${pool}|${now}\n`, { mode: 0o600 });
  } catch {
    // Counting is best effort; the next figure from the board catches up anyway.
  }
}

/**
 * A lock for the pools whose remaining share this device's steps since the last figure have used up.
 * Only a positive figure can be used up here: when the board says nothing is left it also decides whether to lock
 * (it may hold off while other members' figures are missing), and its own lock then applies.
 */
export function budgetLockFor(lockSnap, steps) {
  const budget = lockSnap?.budget;
  if (!budget || typeof budget !== 'object') return null;
  const pools = [];
  for (const pool of ['gemini', 'thirdParty']) {
    const b = budget[pool];
    if (!b) continue;
    const left = Number(b.headroomUsd);
    const perStep = Number(b.usdPerStep);
    if (!(left > 0) || !(perStep > 0)) continue;
    if ((Number(steps?.[pool]) || 0) * perStep >= left) pools.push(pool);
  }
  if (!pools.length) return null;
  return { locked: true, source: 'auto-quota', mode: 'auto', reason: '', lockedPools: pools, until: Number(lockSnap?.resetAt) || null, local: true };
}

export function combineLocks(serverLock, localLock, now = Date.now()) {
  if (!localLock) return serverLock;
  if (!isEffectiveLockActive(serverLock, now)) return localLock;
  const serverPools = Array.isArray(serverLock.lockedPools) ? serverLock.lockedPools.filter((x) => x === 'gemini' || x === 'thirdParty') : [];
  if (!serverPools.length) return serverLock;
  return { ...serverLock, lockedPools: [...new Set([...serverPools, ...localLock.lockedPools])] };
}

function formatLockBlockedMessage({ lock, statusSnapshot, cfg, now, midTurn = false }) {
  const parts = [];
  if (midTurn) parts.push('这一轮对话（包括它派出的子代理）已被停止。');
  const src = String(lock?.source || 'manual');
  const reason = sanitizePlainInline(lock?.reason || '', 160);
  const scopedPools = Array.isArray(lock?.lockedPools)
    ? lock.lockedPools.filter((p) => p === 'gemini' || p === 'thirdParty')
    : [];
  const singleLockedPool = src === 'auto-quota' && scopedPools.length === 1 ? scopedPools[0] : '';
  if (src === 'manual') {
    parts.push(`家庭组管理员已手动锁定当前成员${reason ? `（原因：${reason}）` : ''}。`);
  } else if (src === 'auto-quota') {
    const qUsed = statusSnapshot?.quotaUsedPct;
    const pUsed = statusSnapshot?.poolUsedPct;
    const qPct = statusSnapshot?.quotaPct;
    const isZeroQ = qPct !== null && qPct !== undefined && Number(qPct) === 0;
    const detail = isZeroQ
      ? (pUsed != null ? `（当前分配份额为 0%，已消耗共享池 ${numSafe(pUsed)}%）` : '（当前分配份额为 0%）')
      : qUsed != null && pUsed != null && qPct != null
        ? `（已用个人限额 ${numSafe(qUsed)}%，占共享池 ${numSafe(pUsed)}% / 分配份额 ${numSafe(qPct)}%）`
        : '';
    if (lock?.local) {
      // Stopped by this device's own count since the board's last figure, which may still read under 100%.
      const names = scopedPools.map((x) => (x === 'thirdParty' ? 'Claude' : 'Gemini')).join(' 和 ');
      parts.push(`按这台电脑刚刚的用量估算，你本周的 ${names} 份额已经用完，已自动暂停 ${names} 模型。`);
    } else if (singleLockedPool) {
      const lockedName = singleLockedPool === 'thirdParty' ? 'Claude' : 'Gemini';
      parts.push(`本轮家庭组 ${lockedName} 共享额度已超出约定上限${detail}，已按管理员策略自动暂停 ${lockedName} 模型。`);
    } else if (isZeroQ) {
      parts.push(`当前成员未分配 Antigravity 额度${detail}，已按管理员策略自动暂停使用。`);
    } else {
      parts.push(`本轮家庭组共享额度已达到约定上限${detail}，已按管理员策略自动暂停使用。`);
    }
  } else if (src === 'auto-cap') {
    parts.push('已达到家庭组管理员设置的消费上限，已按策略自动暂停使用。');
  } else {
    parts.push('当前成员已被家庭组管理员暂停使用。');
  }
  const until = Number(lock?.until || statusSnapshot?.resetAt || 0);
  if (until > now) {
    parts.push(`预计 ${fmtResetCdShort(until - now)} 后自动恢复。`);
  }
  if (src === 'auto-quota' && lock?.provisional) {
    const pending = Array.isArray(lock.pendingMembers)
      ? lock.pendingMembers.map((n) => sanitizePlainInline(n, 24)).filter(Boolean).slice(0, 3)
      : [];
    parts.push(
      pending.length
        ? `当前按已上报消耗触发，待 ${pending.join('、')} 同步后若核实未超额将自动解除。`
        : '当前按已上报消耗触发，待其他成员同步后若核实未超额将自动解除。',
    );
  }
  const link = boardLinkFromConfig(cfg);
  if (singleLockedPool) {
    const altName = singleLockedPool === 'thirdParty' ? 'Gemini' : 'Claude';
    parts.push(
      `当前 ${altName} 池仍有可用额度，请显式切换为 ${altName} 模型即可继续使用（或切换到非家庭组 Google 账号，输入 /family 查看详情${link ? `：${link}` : ''}）。`,
    );
  } else {
    parts.push(
      `如需继续使用，请切换到自己的非家庭组 Google 账号（切号后自动放行），或联系管理员在后台解锁；输入 /family 可查看详情${link ? `（${link}）` : ''}。`,
    );
  }
  return `🔒 agy-family 已拦截本次请求：${parts.join(' ')}`;
}

function resolveCurrentVersionState({ localVersion = HOOK_CLIENT_VERSION, lockSnap = null, lastRes = null } = {}) {
  const lockHasMinVer = Boolean(lockSnap && typeof lockSnap.minClientVersion === 'string');
  const lockServerAt = Number(lockSnap?.serverSyncedAt || 0);
  const lastResServerAt = Math.max(Number(lastRes?.syncedAt || 0), Number(lastRes?.versionBlockedAt || 0));
  const lockLocalAt = Number(lockSnap?.checkedAt || 0);
  const lastResLocalAt = Number(lastRes?.localSavedAt || 0);
  const lockIsFresher =
    lockHasMinVer &&
    (lockServerAt > 0 && lastResServerAt > 0
      ? lockServerAt >= lastResServerAt
      : lockLocalAt > 0 && lastResLocalAt > 0
        ? lockLocalAt >= lastResLocalAt
        : lockLocalAt >= lastResServerAt);
  if (lockIsFresher) {
    return assessClientVersion({
      localVersion,
      serverVersion: lockSnap.serverVersion || lastRes?.serverVersion || '',
      minClientVersion: lockSnap.minClientVersion,
      blockedByMinVersion: false,
    });
  }
  return assessClientVersion({
    localVersion,
    serverVersion: lastRes?.serverVersion || lockSnap?.serverVersion || '',
    minClientVersion: lastRes?.minClientVersion || (lockHasMinVer ? lockSnap.minClientVersion : ''),
    blockedByMinVersion: Boolean(lastRes?.blockedByMinVersion),
  });
}

function isManagerRole({ lockSnap = null, lastRes = null, cfg = null } = {}) {
  const role = String(lockSnap?.role || lastRes?.member?.role || cfg?.role || '').trim().toLowerCase();
  return role === 'manager';
}

function formatVersionBlockedMessage({ versionInfo, cfg } = {}) {
  const target = versionInfo?.target ? `v${versionInfo.target}` : '家庭组要求版本';
  const local = versionInfo?.local ? `v${versionInfo.local}` : `v${HOOK_CLIENT_VERSION}`;
  const link = boardLinkFromConfig(cfg);
  return (
    `🔒 agy-family 已拦截本次请求：当前客户端版本 ${local} 低于家庭组最低版本门禁 ${target}，用量同步已暂停。` +
    `请先在终端运行 agy-family update && agy-family sync 升级并恢复同步后继续使用` +
    `（或切换到自己的非家庭组 Google 账号，切号后自动放行；输入 /family 查看详情${link ? `：${link}` : ''}）。`
  );
}

// Saving what the board answered is only for the next check. If it cannot be saved, this check still goes by the
// answer: a failed save used to end the hook with an error, and a hook that fails lets the prompt through.
function saveLockState(lockStatePath, snap) {
  try {
    writeJsonAtomic(lockStatePath, snap, 0o600);
  } catch {
    // The next check asks the board again.
  }
}

async function resolveCurrentLockSnapshot({ cfg, lastRes, lockStatePath, fetchFn, now, allowNetwork = true }) {
  if (!cfg?.url || !cfg?.token) return null;
  const cached = readJsonSafe(lockStatePath);
  const cachedMatches =
    cached &&
    cached.url === cfg.url &&
    (!cfg.memberId || !cached.memberId || cached.memberId === cfg.memberId);
  const cachedSnap = cachedMatches ? cached : null;
  const cachedLocalAt = Number(cachedSnap?.checkedAt || 0);
  const cachedServerAt = Number(cachedSnap?.serverSyncedAt || 0);
  const cachedLegacySyncedAt = Number(cachedSnap?.syncedAt || 0);
  const lastResLocalAt = Number(lastRes?.localSavedAt || 0);
  const lastResServerAt = Number(lastRes?.syncedAt || 0);
  const lastResLock = lastRes?.member?.lock && typeof lastRes.member.lock === 'object' ? lastRes.member.lock : null;

  // Compare server timestamps against server timestamps (or local against local) so PC clock skew
  // never lets an older cached lock override a newer unlock returned by /api/sync.
  const isLastResNewer = Boolean(
    lastResLock &&
      (!cachedSnap ||
        (lastResServerAt > 0 && cachedServerAt > 0
          ? lastResServerAt >= cachedServerAt
          : lastResLocalAt > 0 && cachedLocalAt > 0
            ? lastResLocalAt >= cachedLocalAt
            : lastResServerAt >= cachedLegacySyncedAt)),
  );

  let activeSnap = cachedSnap;
  if (isLastResNewer) {
    const mergedLocalAt = Math.max(cachedLocalAt, lastResLocalAt);
    activeSnap = {
      ...(cachedSnap || {}),
      url: cfg.url,
      syncedAt: mergedLocalAt || lastResServerAt,
      checkedAt: mergedLocalAt || lastResServerAt,
      serverSyncedAt: Math.max(cachedServerAt, lastResServerAt),
      lock: lastResLock,
      role: lastRes.member.role || cachedSnap?.role || null,
      serverVersion: lastRes.serverVersion || cachedSnap?.serverVersion || '',
      ...(typeof lastRes.minClientVersion === 'string' ? { minClientVersion: lastRes.minClientVersion } : {}),
      quotaMode: lastRes.member.quotaMode,
      quotaStatus: lastRes.member.quotaStatus,
      quotaUsedPct: lastRes.member.quotaUsedPct,
      poolUsedPct: lastRes.member.poolUsedPct,
      quotaPct: lastRes.member.quotaPct,
      resetAt: lastRes.member.resetAt || lastRes.member.lock?.until || null,
      capStatus: lastRes.member.capStatus,
      capReason: lastRes.member.capReason,
      budget: lastRes.member.budget ?? null,
    };
  }

  const currentlyVersionBlocked =
    resolveCurrentVersionState({ localVersion: HOOK_CLIENT_VERSION, lockSnap: activeSnap, lastRes }).level === 'blocked';
  const currentlyLocked = isEffectiveLockActive(activeSnap?.lock, now) || currentlyVersionBlocked;
  const unsupportedAt = Number(cachedSnap?.unsupportedAt || 0);
  const errorAt = Number(cachedSnap?.errorAt || 0);
  const ttlMs = currentlyLocked ? LOCK_CHECK_TTL_LOCKED_MS : LOCK_CHECK_TTL_UNLOCKED_MS;
  const errBackoffMs = currentlyLocked ? LOCK_ERROR_BACKOFF_LOCKED_MS : LOCK_ERROR_BACKOFF_MS;
  // Use strictly local timestamps for TTL checks (and treat negative age from backward clock jumps as expired).
  const latestLocalCheckAt =
    Math.max(cachedLocalAt, lastResLocalAt) ||
    (lastResServerAt > 0 && lastResServerAt <= now + 60_000 ? lastResServerAt : 0);
  const localAgeMs = latestLocalCheckAt > 0 ? now - latestLocalCheckAt : Infinity;
  const ttlExpired = localAgeMs < 0 || localAgeMs >= ttlMs;
  const unsupportedExpired = !unsupportedAt || now < unsupportedAt || now - unsupportedAt >= LOCK_UNSUPPORTED_TTL_MS;
  const errorExpired = !errorAt || now < errorAt || now - errorAt >= errBackoffMs;
  const shouldRefresh = allowNetwork && ttlExpired && unsupportedExpired && errorExpired;

  if (shouldRefresh) {
    const res = await fetchMemberLockStatus({
      url: cfg.url,
      token: cfg.token,
      fetchFn,
      timeoutMs: currentlyLocked ? LOCK_CHECK_TIMEOUT_LOCKED_MS : LOCK_CHECK_TIMEOUT_UNLOCKED_MS,
    });
    if (res.ok && res.data?.lock) {
      saveFamilyFeed(dirname(lockStatePath), res.data.family, now);
      const nextSnap = {
        url: cfg.url,
        memberId: res.data.memberId || cfg.memberId || null,
        role: res.data.role || cachedSnap?.role || null,
        checkedAt: now,
        syncedAt: now,
        serverSyncedAt: Number(res.data.checkedAt) || 0,
        lock: res.data.lock,
        serverVersion: typeof res.data.serverVersion === 'string' ? res.data.serverVersion : '',
        minClientVersion: typeof res.data.minClientVersion === 'string' ? res.data.minClientVersion : '',
        quotaMode: res.data.quotaMode,
        quotaStatus: res.data.quotaStatus,
        quotaUsedPct: res.data.quotaUsedPct,
        poolUsedPct: res.data.poolUsedPct,
        quotaPct: res.data.quotaPct,
        resetAt: res.data.resetAt || res.data.lock?.until || null,
        capStatus: res.data.capStatus,
        capReason: res.data.capReason,
        budget: res.data.budget ?? null,
      };
      saveLockState(lockStatePath, nextSnap);
      return nextSnap;
    }
    if (res.unsupported) {
      saveLockState(lockStatePath, { ...(activeSnap || {}), url: cfg.url, checkedAt: now, unsupportedAt: now });
    } else {
      saveLockState(lockStatePath, { ...(activeSnap || {}), url: cfg.url, errorAt: now });
    }
  }

  return activeSnap;
}

function buildZeroTokenResponse(text) {
  // Use errorMessage + terminate (with NO systemMessage.metadata map):
  // - Antigravity's proto walker panics on non-empty systemMessage.metadata maps and fails open.
  // - errorMessage.userMessage is displayed directly to the user without entering LLM context
  //   (preventing indirect prompt injection from remote board titles/member names) and uses 0 tokens.
  return {
    injectSteps: [
      {
        errorMessage: {
          userMessage: String(text || '').trim(),
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}

function buildGentleReminderResponse(text) {
  // Omit systemMessage.metadata (non-empty map triggers Antigravity's proto_utils panic)
  // and avoid errorMessage here so non-blocking reminders never fail non-interactive `-p` runs.
  const clean = sanitizePlainInline(text, 400);
  if (!clean) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: clean,
        },
      },
    ],
    terminationBehavior: '',
  };
}

function boardLinkFromConfig(cfg) {
  if (!cfg?.url) return '';
  let target = cfg.url;
  if (cfg.viewKey) {
    const sep = target.includes('?') ? '&' : '?';
    target += `${sep}key=${encodeURIComponent(cfg.viewKey)}`;
  }
  if (cfg.memberId) {
    target += `#me=${encodeURIComponent(cfg.memberId)}`;
  }
  return target;
}

function fmtResetCdShort(ms) {
  if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '';
  const mins = Math.ceil(Number(ms) / 60_000);
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const remM = mins % 60;
  if (h < 24) return remM > 0 ? `${h}h${remM}m` : `${h}h`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH > 0 ? `${d}d${remH}h` : `${d}d`;
}

function formatStatusText(board, cfg) {
  const periodLabel = { today: '今日', '7d': '近 7 天', cycle: '本周期', '30d': '近 30 天' }[board.period] || sanitizePlainInline(board.period, 20);
  const s = board.summary || {};
  const mq = board.masterSubscriptionQuota;
  const masterLine = mq && mq.configured
    ? (() => {
        const g = mq.gemini || {};
        const tp = mq.thirdParty || {};
        const fmtP = (pct, ms) => (pct !== null && pct !== undefined ? `${numSafe(pct)}%${ms ? ` (${fmtResetCdShort(ms)})` : ''}` : '—');
        const tier = mq.planTier ? ` (${sanitizePlainInline(mq.planTier, 40)})` : '';
        return `主号订阅额度${tier}：Gemini 5h ${fmtP(g.fiveHourPct, g.fiveHourResetInMs)} · 周 ${fmtP(g.weeklyPct, g.weeklyResetInMs)} | Claude 5h ${fmtP(tp.fiveHourPct, tp.fiveHourResetInMs)} · 周 ${fmtP(tp.weeklyPct, tp.weeklyResetInMs)}`;
      })()
    : '';
  const summaryLine = `家庭组总览：在线 ${numSafe(s.onlineCount)}/${numSafe(s.memberCount)}（上限 ${numSafe(s.maxMembers || 6)} 人） · 按百分比份额核算（折算参考 ${fmtUsd(s.totalUsd)}）`;

  const pendingNotices = (s.quotaWindows || [])
    .filter((w) => w.status === 'pending' && (w.reason === 'no-matching-usage' || String(w.pool || '').endsWith('weekly')))
    .map((w) => {
      const hasUsage = (Number(w.tokens) || 0) > 0 || (Number(w.steps) || 0) > 0;
      return w.reason === 'coverage' && hasUsage
        ? `ℹ️ 额度估算中（待核对） · ${formatPendingWindow(w)}`
        : `⚠️ 家庭额度待核对 · ${formatPendingWindow(w)}`;
    });

  const lines = [
    `${sanitizePlainInline(board.boardTitle, 60) || 'Google 家庭组透明看板'} · ${periodLabel}`,
    '',
    ...(masterLine ? [masterLine] : []),
    summaryLine,
    ...pendingNotices,
    '',
    '家庭成员：',
  ];

  for (const m of board.members || []) {
    const badges = [];
    if (m.role === 'manager') badges.push('主号');
    if (cfg?.memberId && m.id === cfg.memberId) badges.push('我');
    const safeName = sanitizePlainInline(m.name, 40) || 'member';
    const nameStr = badges.length ? `${safeName} (${badges.join('·')})` : safeName;
    const qPct = numSafe(m.quotaPct ?? (s.memberCount > 0 ? Math.round((100 / s.memberCount) * 10) / 10 : 100));
    const qUsed = numSafe(m.quotaUsedPct ?? (qPct > 0 ? Math.round(((Number(m.sharePct) || 0) / qPct) * 1000) / 10 : 0));
    const qStatus = m.quotaStatus || 'ok';
    const acctBadge =
      m.accountStatus === 'mismatch'
        ? ' · ⏸非家庭号免计'
        : m.accountStatus === 'verified'
          ? ' · ✓家庭组号'
          : '';
    const lockScopedPool = Array.isArray(m.lock?.lockedPools) && m.lock.lockedPools.length === 1 ? m.lock.lockedPools[0] : '';
    const lockPending = Array.isArray(m.lock?.pendingMembers)
      ? m.lock.pendingMembers.map((n) => sanitizePlainInline(n, 20)).filter(Boolean).slice(0, 2)
      : [];
    const lockBadge = m.lock?.locked
      ? lockScopedPool === 'thirdParty'
        ? ' · 🔒Claude已锁'
        : lockScopedPool === 'gemini'
          ? ' · 🔒Gemini已锁'
          : ' · 🔒已锁定'
      : m.lock?.deferred
        ? (lockPending.length ? ` · ⏳暂缓锁(待${lockPending.join('、')}同步)` : ' · ⏳暂缓自动锁')
        : '';
    const isZeroQ = m.quotaPct === 0 && !m.isAutoQuota;
    const statusStr =
      (qStatus === 'over' ? '🔴 超份额' : qStatus === 'warn' ? '🟡 偏高' : m.online ? '🟢 在线' : isZeroQ && !m.lastSeenAt ? '⚪ 0%未接入' : '⚪ 离线') + lockBadge + acctBadge;
    const progress = qStatus === 'pending'
      ? `待核对（分配 ${qPct}%）`
      : isZeroQ
        ? (qStatus === 'over' ? `已耗 ${numSafe(m.poolUsedPct ?? m.sharePct)}% / 限额 0%` : '不分配 (0%·仅网页端)')
        : `${makeBar(Math.min(100, qUsed))} 份额 ${qPct}%`;
    lines.push(`- ${nameStr} | ${statusStr} | ${progress} | 占比 ${numSafe(m.sharePct)}% | ${numSafe(m.usedTokens)} / ${numSafe(m.steps)}`);
  }

  const deviceLines = [];
  for (const m of board.members || []) {
    for (const dev of m.recentDevices || []) {
      deviceLines.push(`- ${sanitizePlainInline(m.name, 40)} ${sanitizePlainInline(dev.tag, 12)} · 用量同步至 ${dev.usageThroughAt ? new Date(dev.usageThroughAt).toLocaleString() : '未知'}`);
    }
  }
  if (deviceLines.length > 0) {
    lines.push('', '设备同步：', ...deviceLines);
  }
  const link = boardLinkFromConfig(cfg);
  if (link) {
    lines.push('', `🔗 看板地址：${link}`);
  }
  const verNotice = formatInlineVersionNotice({
    localVersion: HOOK_CLIENT_VERSION,
    serverVersion: board?.serverVersion || '',
    minClientVersion: cfg?._lastRes?.minClientVersion || '',
    blockedByMinVersion: Boolean(cfg?._lastRes?.blockedByMinVersion),
  });
  if (verNotice) {
    lines.push('', verNotice);
  }
  lines.push('', '命令：/family [today|7d|cycle|30d] · /family ls · /family open · /family sync · /family audit');
  return lines.join('\n');
}

// The lock that applies to this model call: the board's, plus any pool whose remaining share this device has used up
// since the board's last figure. A call that goes ahead is counted as one step of its pool.
function effectiveLockForCall({ home, lockSnap, modelName, now }) {
  const serverLock = lockSnap?.lock || null;
  const steps = readPoolSteps(home, lockSnap);
  const lock = combineLocks(serverLock, budgetLockFor(lockSnap, steps), now);
  if (!doesLockApplyToModel(lock, modelName, now)) {
    const pool = classifyHookModelPool(modelName);
    if (pool && lockSnap?.budget) notePoolStep(home, lockSnap, pool, now, steps.bytes);
  }
  return lock;
}

// Keep a record of a stopped call for the owner (what decided it and the figures used).
function noteGuardStop({ home, now, lock, lockSnap, modelName, where }) {
  const pool = classifyHookModelPool(modelName) || 'all';
  const src = String(lock?.source || '');
  const why = lock?.local ? 'budget' : src === 'manual' ? 'manual' : src === 'auto-cap' ? 'cap' : 'lock';
  const b = pool !== 'all' ? lockSnap?.budget?.[pool] : null;
  const steps = pool !== 'all' && lockSnap?.budget ? readPoolSteps(home, lockSnap)[pool] : undefined;
  recordGuardStop({ home, now, why, where, pool, steps, perStep: b?.usdPerStep, left: b?.headroomUsd });
}

export async function handlePreInvocation(
  payload,
  {
    home = homedir(),
    fetchFn = globalThis.fetch,
    now = Date.now(),
    syncRunner = null,
    openBrowser = openUrlInSystemBrowser,
  } = {},
) {
  if (!payload || typeof payload !== 'object') return {};

  const surface = detectHookSurface(payload);
  const hookEmail = extractEmailFromHookPayload(payload);
  const hookEmailHash = hookEmail ? hashEmailSha256(hookEmail) : '';
  if (hookEmailHash) {
    writeActiveAccountCache(hookEmailHash, { home, slot: surface, source: 'hook', now });
  }

  const cfgPath = join(clientConfigDir(home), 'client.json');
  const lastResPath = join(clientConfigDir(home), 'last-result.json');
  const lastPayloadPath = join(clientConfigDir(home), 'last-payload.json');
  const reminderPath = join(clientConfigDir(home), 'last-reminder.json');
  const lockStatePath = join(clientConfigDir(home), 'lock-state.json');

  // Every model call passes through here: the first of a turn (`invocationNum === 0`), each follow-up after tool
  // results, and every call a subagent makes (its conversation has a different id from the root one). Reminders,
  // the version gate and /family commands belong to the start of a user's turn only; a used-up share stops any call,
  // so a running session or its subagents cannot carry on past it.
  const isSubagent = Boolean(payload.rootConversationId && payload.conversationId && payload.rootConversationId !== payload.conversationId);
  const midTurn = (typeof payload.invocationNum === 'number' && payload.invocationNum !== 0) || isSubagent;
  if (midTurn) {
    const cfg = readJsonSafe(cfgPath);
    if (!cfg?.url) return {};
    const lastRes = readJsonSafe(lastResPath);
    // No network here: these calls come many times a minute, and waiting on the board would slow every step. The
    // lock state is refreshed at the start of each turn and by every background sync; what stops a runaway session
    // is this device's own count against the share left, which needs nothing from the board.
    const lockSnap = await resolveCurrentLockSnapshot({ cfg, lastRes, lockStatePath, fetchFn, now, allowNetwork: false });
    const lock = effectiveLockForCall({ home, lockSnap, modelName: payload.modelName, now });
    if (doesLockApplyToModel(lock, payload.modelName, now)) {
      const personal = await isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now });
      if (!personal) {
        noteGuardStop({ home, now, lock, lockSnap, modelName: payload.modelName, where: isSubagent ? 'sub' : 'mid' });
        return buildLockBlockedResponse(formatLockBlockedMessage({ lock, statusSnapshot: lockSnap, cfg, now, midTurn: true }));
      }
    }
    return {};
  }

  const cmd = parseFamilySlashCommand(payload.lastUserInput);

  // Normal prompt (not a bare /family slash command): enforce active locks & minimum version gate (0 tokens), or inject a non-blocking gentle reminder.
  if (!cmd) {
    const cfg = readJsonSafe(cfgPath);
    const lastRes = readJsonSafe(lastResPath);
    if (!cfg?.url) return {};

    const lockSnap = await resolveCurrentLockSnapshot({ cfg, lastRes, lockStatePath, fetchFn, now, allowNetwork: true });
    const turnLock = effectiveLockForCall({ home, lockSnap, modelName: payload.modelName, now });
    if (doesLockApplyToModel(turnLock, payload.modelName, now)) {
      const personal = await isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now });
      if (!personal) {
        noteGuardStop({ home, now, lock: turnLock, lockSnap, modelName: payload.modelName, where: 'turn' });
        return buildLockBlockedResponse(formatLockBlockedMessage({ lock: turnLock, statusSnapshot: lockSnap, cfg, now }));
      }
      return {};
    }

    const verInfo = resolveCurrentVersionState({ localVersion: HOOK_CLIENT_VERSION, lockSnap, lastRes });
    if (verInfo.level === 'blocked' && !isManagerRole({ lockSnap, lastRes, cfg })) {
      const personal = await isSurfaceOnPersonalAccount({ cfg, payload, hookEmailHash, home, now });
      if (!personal) {
        recordGuardStop({ home, now, why: 'version', where: 'turn', pool: classifyHookModelPool(payload.modelName) || 'all' });
        return buildLockBlockedResponse(formatVersionBlockedMessage({ versionInfo: verInfo, cfg }));
      }
      return {};
    }

    if (!lastRes) return {};

    const effectiveLastResForReminder =
      verInfo.level === 'ok'
        ? { ...lastRes, blockedByMinVersion: false, minClientVersion: verInfo.minClientVersion }
        : {
            ...lastRes,
            serverVersion: verInfo.serverVersion || lastRes.serverVersion,
            minClientVersion: verInfo.minClientVersion || lastRes.minClientVersion,
            blockedByMinVersion: verInfo.level === 'blocked',
          };
    const tryVersionReminder = () => {
      const verNotice = checkPreInvocationVersionReminder({
        localVersion: HOOK_CLIENT_VERSION,
        lastRes: effectiveLastResForReminder,
        home,
        now,
      });
      return verNotice ? buildGentleReminderResponse(verNotice) : {};
    };

    let member = lastRes?.member;
    const isQuotaOver = member?.quotaStatus === 'over';
    const isLegacyCapOver = !member?.quotaStatus && member?.capStatus === 'over';
    if (!member || (!isQuotaOver && !isLegacyCapOver)) {
      return tryVersionReminder();
    }
    const prevRem = readJsonSafe(reminderPath);
    if (prevRem && now - Number(prevRem.sentAt || 0) < OVER_CAP_REMINDER_COOLDOWN_MS) {
      return tryVersionReminder();
    }
    if (member.quotaMode === 'subscription') {
      // Another device can put the family back into reconciliation since our last sync.
      try {
        const fresh = await fetchBoardSummary({ ...cfg, period: 'today', fetchFn, timeoutMs: 1500 });
        const current = fresh.members?.find((m) => m.id === member.id);
        if (fresh.summary?.quotaMode !== 'subscription' || current?.quotaStatus !== 'over') {
          return tryVersionReminder();
        }
        member = { ...member, ...current };
      } catch {
        return tryVersionReminder();
      }
    }
    writeJsonAtomic(reminderPath, { sentAt: now }, 0o600);
    const link = boardLinkFromConfig(cfg);
    if (isQuotaOver) {
      const detail =
        member.quotaPct === 0
          ? `你当前分配份额为 0%（未分配 Antigravity 额度），但已消耗 ${member.quotaMode === 'subscription' ? `周池 ${numSafe(member.poolUsedPct)}%` : `占比 ${numSafe(member.sharePct)}%`}`
          : member.quotaMode === 'subscription'
            ? `本轮周额度已用个人限额 ${numSafe(member.quotaUsedPct)}%（占总池 ${numSafe(member.poolUsedPct)}% / 分配份额 ${numSafe(member.quotaPct)}%）`
            : member.quotaMode === 'pool'
              ? `个人池份额已用 ${numSafe(member.quotaUsedPct)}%（分配份额 ${numSafe(member.quotaPct)}%）`
              : `今日组内占比 ${numSafe(member.sharePct)}%（分配份额 ${numSafe(member.quotaPct)}%）`;
      return buildGentleReminderResponse(
        `agy-family 提醒：你的家庭组配额已超出约定比例（${detail}），建议错峰或节流以照顾家庭组共享额度。输入 /family 查看详情${link ? ` · ${link}` : ''}。`,
      );
    }
    const reasonMap = { daily: '今日', weekly: '近 7 天', cycle: '本周期' };
    const scope = reasonMap[member.capReason] || '当前窗口';
    const used =
      member.capReason === 'weekly'
        ? member.weeklyUsedUsd
        : member.capReason === 'cycle'
          ? member.cycleUsedUsd
          : member.dailyUsedUsd;
    const cap =
      member.capReason === 'weekly'
        ? member.weeklyCapUsd
        : member.capReason === 'cycle'
          ? member.cycleCapUsd
          : member.dailyCapUsd;
    const pct =
      member.capReason === 'weekly'
        ? member.weeklyPct
        : member.capReason === 'cycle'
          ? member.cyclePct
          : member.dailyPct;
    return buildGentleReminderResponse(
      `agy-family 提醒：你已达到${scope}约定上限（${fmtUsd(used)} / ${fmtUsd(cap)}，${numSafe(pct)}%），建议错峰或节流以照顾家庭组共享额度。输入 /family 查看详情${link ? ` · ${link}` : ''}。`,
    );
  }

  if (cmd.kind === 'help') {
    return buildZeroTokenResponse(
      [
        '/family 指令速查',
        '',
        '- /family 或 /family 7d / /family cycle / /family 30d — 查看家庭组用量排行与主号订阅余量',
        '- /family ls — 一览本机管理与加入的所有家庭组（网址、主号、成员与当前账号）',
        '- /family open [组名或序号] — 生成一次性免密登录链接打开网页看板（无需密码）',
        '- /family sync 或 /family sync --full — 立即增量/全量同步本机 IDE + CLI 用量',
        '- /family audit — 查看最近一次上报的脱敏 JSON（隐私审计）',
        '- /family join agyfam://join?d=... — 粘贴邀请码加入或切换家庭组',
        '- /family leave — 退出家庭组并删除本地凭证',
      ].join('\n'),
    );
  }

  if (cmd.kind === 'ls') {
    const reg = readHostsRegistry({ home });
    const cfgLocal = readJsonSafe(cfgPath);
    const localAcct = readLocalActiveEmailHint({ home });
    const mCfg = readMasterConfig({ home });
    const tapSt = inspectStatusLineTap({ home });

    const lines = ['agy-family 家庭组与账号总览', ''];
    lines.push(
      `本机当前 Antigravity 账号：${localAcct ? `${localAcct.maskedEmail} (${localAcct.source})` : '未检测到本地登录'}`,
    );
    lines.push('');

    lines.push(`🏠 我管理的家庭组（${reg.hosts.length}）`);
    if (reg.hosts.length === 0) {
      lines.push('- 暂无（终端运行 agy-family deploy --self 可一键免费部署家庭组看板）');
    } else {
      reg.hosts.forEach((h, idx) => {
        const activeBadge = h.id === reg.active ? ' [当前默认]' : '';
        lines.push(
          `- [${idx + 1}] ${sanitizePlainInline(h.id, 40)}（${sanitizePlainInline(h.boardTitle || 'Antigravity 家庭组', 60)}）${activeBadge} — ${h.url || '(未知)'}`,
        );
      });
    }
    lines.push('');

    lines.push('👥 我加入的家庭组');
    if (!cfgLocal?.url) {
      lines.push('- 暂未加入（执行 /family join agyfam://join?d=... 加入家庭组）');
    } else {
      const joinedUrl = String(cfgLocal.url).replace(/\/+$/, '');
      const sameIdx = reg.hosts.findIndex((h) => h.url === joinedUrl);
      const sameNote = sameIdx >= 0 ? ` (同我管理的家庭组 [${sameIdx + 1}] ${sanitizePlainInline(reg.hosts[sameIdx].id, 40)})` : '';
      let acctNote = '';
      if (cfgLocal.expectedEmailHash) {
        if (localAcct?.emailHash) {
          acctNote =
            localAcct.emailHash === cfgLocal.expectedEmailHash
              ? ' · ✓ 账号匹配'
              : ' · ⚠ 账号不匹配（暂停上报）';
        } else {
          acctNote = ' · 已绑定 SHA-256 邮箱';
        }
      }
      lines.push(
        `- ${sanitizePlainInline(cfgLocal.boardTitle || joinedUrl, 80)}${sameNote} — ${joinedUrl}`,
      );
      lines.push(`  成员：${sanitizePlainInline(cfgLocal.memberName || '(已绑定)', 40)}${acctNote}`);
    }
    lines.push('');

    lines.push(
      `主号余量采集：${mCfg ? `${mCfg.maskedEmail || '已绑定'}（${tapSt.installed ? (tapSt.chained ? '已激活 · 链式共存' : '已激活 · 独立') : '未安装 statusLine'}）` : '未绑定'}`,
    );
    lines.push('', '终端完整实时详情：agy-family ls · 切换默认家庭组：agy-family host use <组名或序号>');
    return buildZeroTokenResponse(lines.join('\n'));
  }

  if (cmd.kind === 'join') {
    try {
      const nextCfg = await joinFamilyBoard(cmd.invite, { home, now, fetchFn });
      const syncOut = syncRunner
        ? await syncRunner({ cfg: nextCfg, fullSync: true, home })
        : await runHeadlessSync({ cfg: nextCfg, fullSync: true, home, fetchFn });
      return buildZeroTokenResponse(
        `✅ 已加入家庭组 ${sanitizePlainInline(nextCfg.boardTitle || nextCfg.url, 80)}（成员：${sanitizePlainInline(nextCfg.memberName || '已绑定', 40)}），并完成首次同步（${syncOut?.acceptedBuckets ?? 0} 个小时桶）。\n\n输入 /family 查看家庭组实时看板。`,
      );
    } catch (err) {
      return buildZeroTokenResponse(`❌ 加入失败：${sanitizePlainInline(err?.message || err, 200)}`);
    }
  }

  if (cmd.kind === 'leave') {
    cancelPendingSync(home);
    if (existsSync(cfgPath)) rmSync(cfgPath, { force: true });
    if (existsSync(lastResPath)) rmSync(lastResPath, { force: true });
    if (existsSync(lockStatePath)) rmSync(lockStatePath, { force: true });
    rmSync(join(clientConfigDir(home), 'family-quota-auth.json'), { force: true });
    rmSync(join(clientConfigDir(home), 'account-ledger.json'), { force: true });
    return buildZeroTokenResponse('✅ 已退出家庭组并清除本地邀请 Token（~/.config/agy-family/client.json）。');
  }

  if (cmd.kind === 'audit') {
    const last = readJsonSafe(lastPayloadPath);
    if (!last) {
      return buildZeroTokenResponse('尚未同步过数据。先执行 /family sync 后即可查看最近一次上报的脱敏 JSON。');
    }
    const preview = JSON.stringify(last, null, 2);
    const trimmed = preview.length > 3500 ? `${preview.slice(0, 3500)}\n... (已截断，完整内容请运行 agy-family audit)` : preview;
    return buildZeroTokenResponse(
      `最近一次上报原始 JSON（隐私审计）：\n\n${trimmed}`,
    );
  }

  const cfg = readJsonSafe(cfgPath);
  const hostCfg = resolveHostEntry('', { home });

  if (cmd.kind === 'open') {
    let targetHost = null;
    if (cmd.group) {
      targetHost = resolveHostEntry(cmd.group, { home });
      if (!targetHost) {
        return buildZeroTokenResponse(
          `❌ 未找到名为 ${sanitizePlainInline(cmd.group, 40)} 的家庭组。输入 /family ls 查看所有已记录的家庭组。`,
        );
      }
    } else if (!cmd.joined) {
      targetHost = hostCfg;
    }

    const openUrl = (cmd.joined ? cfg?.url : targetHost?.url || cfg?.url) || '';
    const saved = savedBoardCredentials(openUrl, { client: cfg, host: targetHost, home });
    const openAdminKey = cmd.joined ? '' : saved.adminKey;
    const openToken = saved.token;

    if (!openUrl || (!openToken && !openAdminKey)) {
      return buildZeroTokenResponse(
        '尚未加入家庭组。请粘贴家庭组管理员发来的邀请码执行：\n\n/family join agyfam://join?d=...',
      );
    }
    try {
      const ticketRes = await requestWebLoginTicket({
        url: openUrl,
        token: openToken,
        adminKey: openAdminKey,
        readonly: Boolean(cmd.joined),
        ttlSec: 120,
        fetchFn,
      });
      let opened = false;
      if (!cmd.linkOnly && typeof openBrowser === 'function') {
        try {
          opened = Boolean(openBrowser(ticketRes.enterUrl));
        } catch {
          opened = false;
        }
      }
      const roleNote = ticketRes.scope === 'admin' ? '管理员免密会话' : '成员免密会话';
      if (opened) {
        return buildZeroTokenResponse(
          `✅ 已在默认浏览器打开家庭组看板（${roleNote}）：${openUrl}\n\n若浏览器未自动弹出，可复制下方一次性登录链接（${ticketRes.expiresInSec}s 单次有效，已被浏览器打开则自动失效）：\n${ticketRes.enterUrl}`,
        );
      }
      return buildZeroTokenResponse(
        `一次性免密登录链接（${roleNote} · ${ticketRes.expiresInSec}s 单次有效）：\n\n${ticketRes.enterUrl}\n\n也可在终端直接运行 agy-family open${cmd.group ? ` ${sanitizePlainInline(cmd.group, 40)}` : ''} 自动拉起浏览器。`,
      );
    } catch (err) {
      return buildZeroTokenResponse(`❌ 无法签发一次性登录票据：${sanitizePlainInline(err?.message || err, 200)}`);
    }
  }

  const effectiveUrl = cfg?.url || hostCfg?.url || '';
  const { adminKey: effectiveAdminKey } = savedBoardCredentials(effectiveUrl, { host: hostCfg, home });

  if (!cfg?.url || !cfg?.token) {
    if (effectiveUrl && effectiveAdminKey && cmd.kind === 'status') {
      try {
        const board = await fetchBoardSummary({
          url: effectiveUrl,
          period: cmd.period,
          adminKey: effectiveAdminKey,
          fetchFn,
        });
        return buildZeroTokenResponse(formatStatusText(board, { url: effectiveUrl }));
      } catch (err) {
        return buildZeroTokenResponse(`❌ 无法拉取家庭组看板（${effectiveUrl}）：${sanitizePlainInline(err?.message || err, 200)}`);
      }
    }
    return buildZeroTokenResponse(
      '尚未加入家庭组。请粘贴家庭组管理员发来的邀请码执行：\n\n/family join agyfam://join?d=...',
    );
  }

  if (cmd.kind === 'sync') {
    try {
      const res = syncRunner
        ? await syncRunner({ cfg, fullSync: cmd.fullSync, home })
        : await runHeadlessSync({ cfg, fullSync: cmd.fullSync, home, fetchFn });
      const m = res?.member || {};
      const verNotice = formatInlineVersionNotice({
        localVersion: HOOK_CLIENT_VERSION,
        serverVersion: res?.serverVersion || '',
        minClientVersion: res?.minClientVersion || '',
      });
      const verSuffix = verNotice ? `\n\n${verNotice}` : '';
      if (res?.pausedByAccountMismatch || m.accountStatus === 'mismatch') {
        return buildZeroTokenResponse(
          `⏸ 已切换至非家庭组 Google 账号：本轮对话增量已自动排除免计，不会计入家庭组看板（切回家庭组绑定账号后自动恢复同步）。${verSuffix}`,
        );
      }
      const acctSuffix = m.accountStatus === 'verified' ? ' · ✓ 家庭组号' : '';
      const quotaDetail = m.quotaStatus === 'pending' ? '个人份额待核对' :
        m.quotaPct === 0
          ? (m.quotaMode === 'subscription'
              ? `分配份额 0%（未分配 · 本轮已耗周池 ${numSafe(m.poolUsedPct)}% · 今日参考 ${fmtUsd(m.dailyUsedUsd)}）`
              : `分配份额 0%（未分配 · 今日占比 ${numSafe(m.sharePct)}% · 参考 ${fmtUsd(m.dailyUsedUsd)}）`)
          : m.quotaMode === 'subscription'
            ? `本轮周限额估算已用 ${numSafe(m.quotaUsedPct)}%（占总池 ${numSafe(m.poolUsedPct)}% / 分配份额 ${numSafe(m.quotaPct ?? 100)}% · 今日参考 ${fmtUsd(m.dailyUsedUsd)}）`
            : `今日占比 ${numSafe(m.sharePct)}%（分配份额 ${numSafe(m.quotaPct ?? 100)}% · 参考 ${fmtUsd(m.dailyUsedUsd)}）`;
      const scopedPool = Array.isArray(m.lock?.lockedPools) && m.lock.lockedPools.length === 1 ? m.lock.lockedPools[0] : '';
      const syncPending = Array.isArray(m.lock?.pendingMembers)
        ? m.lock.pendingMembers.map((n) => sanitizePlainInline(n, 20)).filter(Boolean).slice(0, 3)
        : [];
      const lockSuffix = isEffectiveLockActive(m.lock, now)
        ? `\n\n🔒 客户端锁定生效中：${
            m.lock.source === 'manual'
              ? '管理员已手动锁定'
              : scopedPool === 'thirdParty'
                ? 'Claude 池已触发超额自动锁定（切回 Gemini 模型仍可继续使用）'
                : scopedPool === 'gemini'
                  ? 'Gemini 池已触发超额自动锁定（切回 Claude 模型仍可继续使用）'
                  : '已触发超额自动锁定'
          }${m.lock.reason ? `（${sanitizePlainInline(m.lock.reason, 120)}）` : ''}${
            m.lock.provisional
              ? `（当前按已上报消耗触发，待 ${syncPending.length ? syncPending.join('、') : '其他成员'} 同步后若核实未超额将自动解除）`
              : ''
          }。`
        : m.lock?.deferred
          ? `\n\n⏳ 超额自动锁定已暂缓：本轮已上报消耗较少，等待 ${syncPending.length ? syncPending.join('、') : '其他成员'} 同步核实。`
          : '';
      return buildZeroTokenResponse(
        `✅ 同步完成（${cmd.fullSync ? '全量' : '增量'} ${numSafe(res?.acceptedBuckets)} 桶）· ${sanitizePlainInline(m.name || cfg.memberName || '本人', 40)}${acctSuffix} ${quotaDetail}${lockSuffix}${verSuffix}${res?.expiredBucketCount ? '\n\n' + expiredUsageNotice(res.expiredBucketCount) : ''}${res?.lowerBoundBucketCount ? '\n\n' + recoveryLimitNotice(res.lowerBoundBucketCount) : ''}`,
      );
    } catch (err) {
      if (isVersionBlockedError(err)) {
        return buildZeroTokenResponse(manualRecoveryGuide(err.minClientVersion));
      }
      return buildZeroTokenResponse(`❌ 同步失败：${sanitizePlainInline(err?.message || err, 200)}`);
    }
  }

  // Default: /family [today|7d|cycle|30d]
  try {
    const board = await fetchBoardSummary({
      url: cfg.url,
      period: cmd.period,
      viewKey: cfg.viewKey || '',
      token: cfg.token || '',
      adminKey: effectiveAdminKey,
      fetchFn,
    });
    const lastRes = readJsonSafe(lastResPath);
    return buildZeroTokenResponse(formatStatusText(board, { ...cfg, _lastRes: lastRes }));
  } catch (err) {
    return buildZeroTokenResponse(`❌ 无法拉取家庭组看板（${cfg.url}）：${sanitizePlainInline(err?.message || err, 200)}`);
  }
}

export function runHeadlessSync(options) {
  return withClientSyncLock(options.home || homedir(), () => syncAndSettleAccount(() => uploadHeadless(options)));
}

async function uploadHeadless({ cfg, fullSync = false, home = homedir(), fetchFn = globalThis.fetch, lookbackDays = 31 } = {}) {
  try {
    syncHostedHookConfigs({ home });
  } catch {
    // Never in the way of a sync.
  }
  const dir = clientConfigDir(home);
  const cfgPath = join(dir, 'client.json');
  const scanCachePath = join(dir, 'scan-cache.json');
  const scanFailuresPath = join(dir, SCAN_FAILURES_FILE);
  const syncedHashesPath = join(dir, 'synced-hashes.json');
  const accountLedgerPath = join(dir, 'account-ledger.json');
  const lastResPath = join(dir, 'last-result.json');

  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: cfg.deviceId });
  await maybeRefreshSyncBinding(cfg, home, deviceId, fetchFn);
  // The quota, after a turn, through the official agy only: a startup probe that sends no prompt, at most every
  // 15 minutes, with its own back-off (it used to be a Cloud Code call with the local sign-in; see buildSyncPayload).
  try {
    await probeLiveQuotaViaAgyCli({ home, expectedEmailHash: cfg.expectedEmailHash || '' });
  } catch {
    // The usage sync goes on from the cached quota.
  }
  const cache = readJsonSafe(scanCachePath);
  const prevHashes = readJsonSafe(syncedHashesPath);
  const prevLedger = readJsonSafe(accountLedgerPath);

  const { payload, scan, nextSyncedHashes, attributedHashes, nextAccountLedger, detectedAccount, stats } = await buildSyncPayload({
    deviceId,
    clientKind: 'cli',
    clientVersion: localVersionLabel(),
    buildClientDiag: makeClientDiagBuilder({ home, baseVersion: HOOK_CLIENT_VERSION, hookEnabled: inspectAntigravityIntegration({ home }).hookEnabled }),
    home,
    fileCache: cache,
    scanFailures: readJsonSafe(scanFailuresPath),
    syncedHashes: prevHashes,
    expectedEmailHash: cfg.expectedEmailHash || '',
    accountLedger: prevLedger,
    trustHostedSources: Boolean(cfg.trustHostedSources),
    fullSync,
    lookbackDays,
    forcePersonalQuota: true,
  });
  if (!scan.supported) {
    throw new Error('Local SQLite reader unavailable (requires Node.js >= 22.13).');
  }
  assertCurrentClient(cfg, home);
  saveScanFailures(home, scan.nextFailures);
  if (scan.readFailed) throw new Error('对话数据库未完整读取，等待重试。');
  writeJsonAtomic(scanCachePath, scan.nextCache, 0o600);
  if (nextAccountLedger) {
    writeJsonAtomic(accountLedgerPath, nextAccountLedger, 0o600);
  }
  rememberAppAccounts(home, detectedAccount, cfg.expectedEmailHash);

  let res;
  try {
    res = await pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes, scan, home, fetchFn, assertCurrent: () => assertCurrentClient(cfg, home) });
  } catch (err) {
    if (isVersionBlockedError(err)) {
      recordVersionBlockResult({ home, err });
    }
    throw err;
  }
  assertCurrentClient(cfg, home);
  const localSavedAt = Date.now();
  saveLastResult(home, { ...res, localSavedAt });
  writeLockStateFromSyncResult(res, { cfg, home, now: localSavedAt });
  saveFamilyFeed(dir, res?.family, localSavedAt);
  rememberServerSyncInterval({ home, intervalSeconds: res?.syncIntervalSeconds });
  if (res.usageSyncComplete) noteAutoSyncCompleted({ home });

  if (res?.member) {
    const existing = readJsonSafe(cfgPath) || cfg;
    const prevExpected = normalizeSha256Hex(existing.expectedEmailHash || cfg.expectedEmailHash || '');
    const serverExpected = normalizeSha256Hex(res.member.expectedEmailHash || '');
    // Refuse silent downgrade from an already-bound family account to unbound (`""`).
    // Unbinding requires an explicit `agy-family join` with a new invite.
    const nextExpected = serverExpected || prevExpected;
    const bindingChanged = Boolean(serverExpected && prevExpected && serverExpected !== prevExpected);
    if (
      (res.member.id && cfg.memberId !== res.member.id) ||
      nextExpected !== prevExpected
    ) {
      if (bindingChanged) {
        rmSync(accountLedgerPath, { force: true });
        rmSync(syncedHashesPath, { force: true });
      }
      writeJsonAtomic(
        cfgPath,
        {
          ...existing,
          deviceId,
          memberId: res.member.id || existing.memberId,
          memberName: res.member.name || existing.memberName || '',
          expectedEmailHash: nextExpected,
        },
        0o600,
      );
    }
  }
  return stats.earlierFamilyUsage ? { ...res, earlierFamilyUsage: true } : res;
}

export function handleStop({ home = homedir(), executable = process.execPath, cliPath, spawnFn = spawn } = {}) {
  try {
    const cfg = readJsonSafe(join(clientConfigDir(home), 'client.json'));
    if (!cfg?.url || !cfg?.token || !cliPath) return {};

    if (inspectAntigravityIntegration({ home }).hookEnabled) {
      wakePendingSync({ home, cfg, cliPath, executable, spawnFn, enqueue: true });
    }
  } catch {
    // Always fail open so Stop hooks never disrupt the user's conversation.
  }
  return {};
}
