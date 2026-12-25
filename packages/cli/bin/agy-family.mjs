#!/usr/bin/env node
// Zero-dependency unified CLI client, Antigravity /family Hook host, and self-host launcher for agy-family.

import '../../core/src/quiet-sqlite-warning.mjs';
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSyncPayload,
  claimAutoSyncSlot,
  extractEmailFromHookPayload,
  keepAccountCachesAsTheyAre,
  extractLocalSubscriptionQuota,
  fetchBoardSummary,
  formatCompactStatusLineOutput,
  formatResetCountdown,
  getOrCreateSharedDeviceId,
  hashEmailSha256,
  ingestStatusLineQuotaPayload,
  inspectStatusLineTap,
  installStatusLineTap,
  isManagedStatusLineCommand,
  maskEmailHint,
  masterConfigPath,
  normalizePlanTier,
  normalizeSha256Hex,
  probeLiveQuotaViaAgyCli,
  pushMasterQuotaToServer,
  noteAutoSyncCompleted,
  readLocalActiveEmailHint,
  rememberServerSyncInterval,
  resolveSyncIntervalSeconds,
  readLocalPricingSources,
  readMasterConfig,
  removeMasterConfig,
  requestWebLoginTicket,
  statusLineChainPath,
  syncLocalPricingCache,
  uninstallStatusLineTap,
  writeActiveAccountCache,
  writeMasterConfig,
} from '../../core/src/index.mjs';
import { openUrlInSystemBrowser } from '../src/browser.mjs';
import { cancelPendingSync, drainPendingSync, wakePendingSync, withClientSyncLock } from '../src/pending-sync.mjs';
import { refreshOwnHooks, stableNodePath } from '../src/hook-upkeep.mjs';
import { APP_ACCOUNTS_FILE, checkpointUsage, rememberAppAccounts, syncAndSettleAccount } from '../src/usage-checkpoint.mjs';
import { formatPendingWindow } from '../../core/src/quota-display.mjs';
import { assertCurrentClient, clientConfigDir as configBaseDir, joinFamilyBoard, maybeRefreshSyncBinding, expiredUsageNotice, recoveryLimitNotice, pushClientSync, readJsonSafe, saveLastResult, saveScanFailures, SCAN_FAILURES_FILE, writeJsonAtomic, writeLockStateFromSyncResult } from '../src/client-state.mjs';
import { formatCliVersionNotice, isVersionBlockedError, recordVersionBlockResult } from '../src/version-notice.mjs';
import { localVersionLabel, parseLocalVersionLabel } from '../../core/src/local-build.mjs';
import { diagForReport, makeClientDiagBuilder } from '../src/diagnostics.mjs';
import { assessClientDevice } from '../../core/src/device-health.mjs';
import { maybeSendRequestedReport, readClientErrors, recordClientError, reportNow } from '../src/error-log.mjs';
import { recordHookTiming } from '../src/guard-log.mjs';
import { hintedNewerBuild, saveFamilyFeed } from '../src/family-feed.mjs';
import {
  isAutoUpdateEnabled,
  maybeAutoUpdate,
  normalizeUpdateBaseUrl,
  readUpdateChannel,
  readUpdateState,
  runSelfUpdate,
  setAutoUpdateEnabled,
  setUpdateChannel,
} from '../src/self-update.mjs';
import {
  ensureManagedInstall,
  isManagedPath,
  managedLauncherPath,
  readManagedState,
  removeManagedInstall,
  repairManagedState,
} from '../src/managed-install.mjs';
import {
  agyHooksPath,
  buildHookCommand,
  detectHookSurface,
  handlePreInvocation,
  handleStop,
  inspectAntigravityIntegration,
  installAntigravityIntegration,
  uninstallAntigravityIntegration,
} from '../src/hook.mjs';
import {
  adminApiRequest,
  createMemberInvite,
  deployToCloudflare,
  deriveHostEntryId,
  hostConfigPath,
  hostsRegistryPath,
  readHostConfig,
  readHostsRegistry,
  removeHostEntry,
  resolveHostEntry,
  savedBoardCredentials,
  sanitizeWorkerName,
  setActiveHost,
  upsertHostEntry,
} from '../src/host.mjs';
import {
  discoverLocalAccountCandidates,
  pickAccountInteractive,
  promptText,
} from '../src/prompt.mjs';

const CLI_VERSION = '0.7.4';
// Upstream base version plus this family's own build counter, e.g. `0.7.4-local.1`.
// What this build calls itself everywhere a person or the board sees it. (CLI_VERSION above is the upstream
// base this branch grew from; it only matters for upstream-compatible checks.)
const CLI_VERSION_LABEL = localVersionLabel();
const THIS_CLI_PATH = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(THIS_CLI_PATH), '..', '..', '..');

function clientConfigPath(home = homedir()) {
  return join(configBaseDir(home), 'client.json');
}

function lastPayloadPath(home = homedir()) {
  return join(configBaseDir(home), 'last-payload.json');
}

function lastResultPath(home = homedir()) {
  return join(configBaseDir(home), 'last-result.json');
}

function scanCachePath(home = homedir()) {
  return join(configBaseDir(home), 'scan-cache.json');
}

function syncedHashesPath(home = homedir()) {
  return join(configBaseDir(home), 'synced-hashes.json');
}

function accountLedgerPath(home = homedir()) {
  return join(configBaseDir(home), 'account-ledger.json');
}

function writePrivateJson(filePath, obj) {
  writeJsonAtomic(filePath, obj, 0o600);
}

function getOrCreateClientConfig(home = homedir()) {
  const existing = readJsonSafe(clientConfigPath(home));
  const sharedDeviceId = getOrCreateSharedDeviceId({ home, fallbackId: existing?.deviceId || '' });
  if (existing && typeof existing === 'object') {
    return { ...existing, deviceId: sharedDeviceId };
  }
  return { deviceId: sharedDeviceId };
}

function readFlag(args, name) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) {
      const next = args[i + 1];
      return next !== undefined && !next.startsWith('--') ? next : '';
    }
    if (a.startsWith(`${name}=`)) {
      return a.slice(name.length + 1);
    }
  }
  return '';
}

function printHelp() {
  console.log(`agy-family v${CLI_VERSION_LABEL} — Google Family Group Transparent Usage Board & /family Hook CLI
One CLI for both joining a Google Family Group and hosting your own family group board.

Overview & Quick Access:
  agy-family ls [--offline] [--json]            List all hosted & joined family groups, active Google account, members & hook status
  agy-family open [group] [--joined] [--link] [--readonly] [--ttl 60]
                                                Open a family group board in your browser passwordlessly via a one-time CLI ticket

Join a Family Group (Member):
  agy-family join <agyfam://join?...> [--no-hook]
                                                Join a Google Family Group board & enable /family in IDE + CLI
  agy-family sync [--dry-run] [--watch] [--full] [--refresh-quota] [--no-probe] [--trust-hosted] [--quiet]
                                                Sync local usage and upload personal 5h/weekly quota (Cloud Code, same calls as Cockpit Tools)
  agy-family trust-hosted [on|off|status]       Allow/disallow unverified Keychain-backed Orca/T3/ACP stores under bound-account mode
  agy-family status [--period today|7d|cycle|30d] [--group <name|index>] [--url <url>] [--view-key <key>]
                                                View your quota progress and family leaderboard
  agy-family audit                              Inspect the exact last transmitted JSON payload
  agy-family pricing [sync]                     View or sync 3-tier model pricing cache (models.dev / litellm)
  agy-family hook [on|off|status]               Manage Antigravity IDE + CLI /family command & Stop auto-sync hook
  agy-family update [--from <board-url>]        Upgrade agy-family from your family board (verified download) & refresh hooks/skill
  agy-family autoupdate [on|off|status]         Background self-upgrade from your family board after each turn (default: on)
  agy-family devices                            (manager) Every member device: build, last contact, problems
  agy-family diagnose <name> [--request]        (manager) A member's recent errors and detailed report; --request asks for a fresh one
  agy-family devices                            (Manager) Health of every member device: build, last contact, anything needing attention
  agy-family leave                              Disconnect this device and delete local invite token
  agy-family uninstall                          Remove hook, /family skill, and local credentials

Host Your Own Board (Family Manager — supports multiple family groups):
  agy-family deploy [--name agy-family] [--title "..."] [--admin-key <key>] [--self|--no-self] [--member <name>] [--email <gmail>] [--wizard]
                                                Interactive first-time wizard or one-command upgrade on Cloudflare Workers + D1 (free tier)
  agy-family host [show|ls|use <group>|link|unlink [group]]
                                                List, switch, link, or unlink hosted family group boards on this machine
  agy-family master [bind|sync|set|status|unlink] [--group <group>] [--email <gmail>] [--refresh]
                                                Bind master account & auto-refresh live 5h / weekly quota on each sync (0 tokens, zero secrets)
  agy-family invite <name> [--group <group>] [--email <gmail>] [--quota <pct>] [--role member|manager]
                                                Create a member and print their ready-to-paste one-line join command
  agy-family serve [--port 8787] [--db path] [--admin-key <key>] [--title "..."]
                                                Start a self-hosted Node.js + SQLite board server locally or on a VPS

Privacy guarantee:
  Only read-only numeric SQLite metadata (hour bucket, model, token counts, est. USD) is scanned.
  Prompts, replies, code, file paths, and Google credentials are never uploaded to the board.`);
}

function sanitizeCliText(val, maxLen = 120) {
  return String(val ?? '')
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function redactAdminKeyDisplay(key, reveal = false) {
  const s = String(key || '').trim();
  if (!s) return '(not saved)';
  if (reveal) return s;
  if (s.length <= 10) return '**** (use --reveal-key to show)';
  return `${s.slice(0, 6)}…${s.slice(-4)} (use --reveal-key to show)`;
}

function redactHostForJson(host, reveal = false) {
  if (!host || typeof host !== 'object') return host;
  if (reveal) return host;
  const { adminKey, ...rest } = host;
  return {
    ...rest,
    hasAdminKey: Boolean(adminKey),
    ...(adminKey ? { adminKey: '<redacted>' } : {}),
  };
}

// Board this client upgrades itself from: an explicit --from, else the joined board, else the hosted one.
function selfUpdateBaseUrl(explicit = '') {
  return normalizeUpdateBaseUrl(explicit || readJsonSafe(clientConfigPath())?.url || readHostConfig()?.url || '');
}

// Path written into Antigravity hooks and used to spawn background work: the stable launcher once the
// self-managed install exists (so upgrades never have to touch hooks.json), else this very file.
function hookCliPath() {
  const launcher = managedLauncherPath();
  return existsSync(launcher) ? launcher : THIS_CLI_PATH;
}

// The npm-installed copy is only a bootstrap: on first run it adopts itself into the self-managed install
// (~/.config/agy-family/app) and repoints existing hooks at the stable launcher. Development checkouts
// (anything outside node_modules) are left alone.
function adoptIntoManagedInstall() {
  try {
    if (isManagedPath(THIS_CLI_PATH) || !PACKAGE_ROOT.split(/[\\/]/).includes('node_modules')) return;
    const res = ensureManagedInstall({ packageRoot: PACKAGE_ROOT, label: CLI_VERSION_LABEL });
    if (res.changed && !['hook-run', 'drain-pending', '--version', '-v'].includes(process.argv[2])) {
      console.error(`ℹ agy-family v${CLI_VERSION_LABEL} 已就绪：之后会从家庭组看板自动更新，无需再手动安装（关闭：agy-family autoupdate off）。`);
    }
    if (res.changed && inspectAntigravityIntegration().hookEnabled) {
      installAntigravityIntegration({ executable: process.execPath, cliPath: hookCliPath() });
      if (inspectStatusLineTap().installed) {
        installStatusLineTap({ executable: stableNodePath(process.execPath), cliPath: hookCliPath() });
      }
    }
  } catch {
    // The bootstrap copy keeps working as-is if adoption fails.
  }
}

function formatMasterQuotaLine(mq) {
  if (!mq || !mq.configured) return '';
  const fmtSlot = (pct, resetAt) => {
    if (pct === null || pct === undefined) return '—';
    const cd = formatResetCountdown(resetAt);
    return `${pct}%${cd ? ` (${cd})` : ''}`;
  };
  const tier = mq.planTier ? ` (${mq.planTier})` : '';
  const g = mq.gemini || {};
  const tp = mq.thirdParty || {};
  return `Master${tier}: Gemini 5h ${fmtSlot(g.fiveHourPct, g.fiveHourResetAt)} · wk ${fmtSlot(g.weeklyPct, g.weeklyResetAt)} | Claude 5h ${fmtSlot(tp.fiveHourPct, tp.fiveHourResetAt)} · wk ${fmtSlot(tp.weeklyPct, tp.weeklyResetAt)}`;
}

async function runMasterQuotaSync({
  home = homedir(),
  quiet = false,
  urlOverride = '',
  adminKeyOverride = '',
  refresh = false,
  noProbe = false,
} = {}) {
  const mCfg = readMasterConfig({ home });
  const host = readHostConfig({ home });
  const targetUrl = urlOverride || host?.url || '';
  const targetKey = adminKeyOverride || savedBoardCredentials(targetUrl, { host, home }).adminKey;
  if (!mCfg || !targetUrl || !targetKey) return null;

  // Through the official agy only (see buildSyncPayload): no Cloud Code calls with the local sign-in.
  if (!noProbe) {
    {
      try {
        const probeRes = await probeLiveQuotaViaAgyCli({
          home,
          expectedEmailHash: mCfg.emailHash || '',
          minAgeMs: Math.max(60_000, resolveSyncIntervalSeconds({ home }) * 1000),
          force: refresh,
        });
        if (!quiet && refresh && probeRes.probed) {
          if (probeRes.captured) {
            console.log('✓ Probed live master subscription quota via agy CLI.');
          } else {
            console.warn(`! Live quota probe did not return data (${probeRes.reason}); using cached value if available.`);
          }
        }
      } catch {}
    }
  }

  const quota = extractLocalSubscriptionQuota({ home, masterConfig: mCfg });
  if (!quota) {
    if (!quiet) {
      console.warn(
        '! No captured master subscription quota yet. Sign into the master account in Antigravity IDE or `agy` CLI and run "agy-family sync --refresh-quota".',
      );
    }
    return null;
  }

  const res = await pushMasterQuotaToServer({
    url: targetUrl,
    adminKey: targetKey,
    quota,
  });
  if (!quiet && res?.masterSubscriptionQuota) {
    console.log(`✓ Synced master subscription quota -> ${formatMasterQuotaLine(res.masterSubscriptionQuota)}`);
  }
  return res;
}

function runSyncOnce(options) {
  if (options.dryRun) return uploadUsage(options);
  return withClientSyncLock(options.home || homedir(), () => syncAndSettleAccount(() => uploadUsage(options)));
}

async function uploadUsage({
  cfg,
  dryRun = false,
  fullSync = false,
  quiet = false,
  lookbackDays = 31,
  home = homedir(),
  forceQuota = false,
  trustHosted = false,
  assertCurrent,
} = {}) {
  const checkSession = () => {
    if (!dryRun && cfg?.token) assertCurrentClient(cfg, home);
    assertCurrent?.();
  };
  checkSession();
  if (quiet && !dryRun && !assertCurrent) {
    const slot = claimAutoSyncSlot({
      home,
      alreadyClaimed: process.env.AGY_FAMILY_SYNC_CLAIMED === '1',
    });
    if (!slot.claimed) return null;
  }
  const deviceId = getOrCreateSharedDeviceId({ home, fallbackId: cfg.deviceId || '', persist: !dryRun });
  if (!dryRun && cfg.url && cfg.token) await maybeRefreshSyncBinding(cfg, home, deviceId);
  // A member's device does not read the quota (1.0.17): the family's server does, every 10 minutes
  // (scripts/server-quota-reader.mjs). Starting agy for it held up every upload by up to 18 seconds. Figures that agy
  // hands to the status line anyway still go along, for when the server's reader is down.
  if (forceQuota && !quiet && !dryRun && !readMasterConfig({ home })) {
    console.log('ℹ The family server reads the quota every 10 minutes; this device no longer does.');
  }

  const cache = readJsonSafe(scanCachePath(home));
  const prevHashes = dryRun ? null : readJsonSafe(syncedHashesPath(home));
  const prevLedger = readJsonSafe(accountLedgerPath(home));

  if (dryRun) keepAccountCachesAsTheyAre();
  const buildClientDiag = makeClientDiagBuilder({ home, baseVersion: CLI_VERSION, hookEnabled: inspectAntigravityIntegration({ home }).hookEnabled, dryRun });
  const { payload, scan, nextSyncedHashes, attributedHashes, nextAccountLedger, detectedAccount, stats } = await buildSyncPayload({
    deviceId,
    clientKind: 'cli',
    clientVersion: CLI_VERSION_LABEL,
    buildClientDiag,
    home,
    fileCache: cache,
    scanFailures: readJsonSafe(join(configBaseDir(home), SCAN_FAILURES_FILE)),
    syncedHashes: prevHashes,
    expectedEmailHash: cfg.expectedEmailHash || '',
    accountLedger: prevLedger,
    trustHostedSources: Boolean(trustHosted || cfg.trustHostedSources),
    fullSync: dryRun || fullSync,
    lookbackDays,
    refreshPersonalQuota: false,
    freshSystemCredential: dryRun || !quiet,
  });

  if (!scan.supported) {
    throw new Error('Local SQLite reader unavailable. Please use Node.js >= 22.13.');
  }

  checkSession();
  if (!dryRun) saveScanFailures(home, scan.nextFailures);
  if (scan.readFailed) throw new Error('Conversation scan incomplete. Usage will be retried.');
  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2));
    console.error(
      `\n[dry-run] Scanned ${scan.scannedDbs} updated + ${scan.cachedDbs} cached DBs -> ${payload.buckets.length} hourly buckets (account: ${stats.accountStatus}, nothing sent).`,
    );
    if (stats.skippedHostedDbs > 0) {
      const srcList = stats.skippedHostedSources.join(', ') || 'hosted';
      console.error(
        `ℹ Skipped ${stats.skippedHostedDbs} unverified hosted DB(s) (${srcList}) under bound-account mode. If you use your family account there, run "agy-family trust-hosted on".`,
      );
    }
    return null;
  }

  writePrivateJson(scanCachePath(home), scan.nextCache);
  if (!cfg.url || !cfg.token) {
    throw new Error('Not joined to any family group yet. Run: agy-family join <agyfam://join?...>');
  }

  if (nextAccountLedger) {
    writeJsonAtomic(accountLedgerPath(home), nextAccountLedger, 0o600, { durable: true });
  }
  rememberAppAccounts(home, detectedAccount, cfg.expectedEmailHash);
  let res;
  try {
    res = await pushClientSync({ cfg, payload, nextSyncedHashes, attributedHashes, scan, home, assertCurrent: checkSession });
  } catch (err) {
    if (isVersionBlockedError(err)) {
      recordVersionBlockResult({ home, err });
    }
    throw err;
  }
  checkSession();
  const localSavedAt = Date.now();
  buildClientDiag.sent();
  const savedResult = saveLastResult(home, { ...res, localSavedAt });
  writeLockStateFromSyncResult(savedResult, { cfg, home, now: localSavedAt });
  saveFamilyFeed(configBaseDir(home), res?.family, localSavedAt);
  rememberServerSyncInterval({ home, intervalSeconds: res?.syncIntervalSeconds });
  if (res.usageSyncComplete) noteAutoSyncCompleted({ home });
  syncLocalPricingCache({ home, force: false }).catch(() => {});

  if (res?.member) {
    const prevExpected = normalizeSha256Hex(cfg.expectedEmailHash || '');
    const serverExpected = normalizeSha256Hex(res.member.expectedEmailHash || '');
    // Refuse silent downgrade from a bound family account to unbound (`""`); require explicit `agy-family join`.
    const nextExpected = serverExpected || prevExpected;
    const bindingChanged = Boolean(serverExpected && prevExpected && serverExpected !== prevExpected);
    if (
      (res.member.id && cfg.memberId !== res.member.id) ||
      nextExpected !== prevExpected
    ) {
      if (bindingChanged) {
        rmSync(accountLedgerPath(home), { force: true });
        rmSync(syncedHashesPath(home), { force: true });
      }
      const updatedCfg = {
        ...cfg,
        deviceId,
        memberId: res.member.id || cfg.memberId,
        memberName: res.member.name || cfg.memberName || '',
        expectedEmailHash: nextExpected,
      };
      writePrivateJson(clientConfigPath(home), updatedCfg);
      cfg.memberId = updatedCfg.memberId;
      cfg.memberName = updatedCfg.memberName;
      cfg.expectedEmailHash = updatedCfg.expectedEmailHash;
    }
  }

  if (!quiet) {
    if (res.lowerBoundBucketCount) console.warn(recoveryLimitNotice(res.lowerBoundBucketCount));
    if (res.expiredBucketCount) console.warn(expiredUsageNotice(res.expiredBucketCount));
    const m = res.member || {};
    const verNotice = formatCliVersionNotice({
      localVersion: CLI_VERSION_LABEL,
      serverVersion: res.serverVersion || '',
      minClientVersion: res.minClientVersion || '',
    });
    if (res.pausedByAccountMismatch || m.accountStatus === 'mismatch') {
      console.log(
        `⏸ Paused sync as "${m.name || cfg.memberName || 'member'}": active Google account does not match your bound family email (non-family usage excluded).`,
      );
      if (verNotice) console.warn(verNotice);
      return res;
    }
    const acctNote = m.accountStatus === 'verified' ? ' [✓ family account]' : '';
    const isZeroQuota = m.quotaPct === 0;
    const quotaSummary = m.quotaStatus === 'pending' ? 'Personal share pending reconciliation' :
      isZeroQuota
        ? (m.quotaMode === 'subscription'
            ? `0% quota share (web-only) · consumed ${m.poolUsedPct ?? 0}% of pool (ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`
            : `0% quota share (web-only) · share ${m.sharePct ?? 0}% (ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`)
        : m.quotaMode === 'subscription'
          ? `Estimated weekly limit used ${m.quotaUsedPct ?? 0}% (pool ${m.poolUsedPct ?? 0}% / quota ${m.quotaPct ?? 100}% · today ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`
          : `Today share ${m.sharePct ?? 0}% (quota ${m.quotaPct ?? 100}% · ref $${Number(m.dailyUsedUsd || 0).toFixed(2)})`;
    console.log(
      `✓ Synced ${res.acceptedBuckets}/${stats.totalBuckets} buckets (${payload.syncMode}) as "${m.name || cfg.memberName || 'member'}"${acctNote} · ${quotaSummary}`,
    );
    if (stats.skippedHostedDbs > 0) {
      const srcList = stats.skippedHostedSources.join(', ') || 'hosted';
      console.log(
        `ℹ Skipped ${stats.skippedHostedDbs} unverified hosted DB(s) (${srcList}) under bound-account mode. If you use your family account there, run "agy-family trust-hosted on".`,
      );
    }
    if (m.quotaStatus === 'over') {
      const msg = isZeroQuota
        ? `⚠ Your quota share is set to 0% (web-only / no Antigravity pool share), but Antigravity usage (${m.quotaMode === 'subscription' ? `pool ${m.poolUsedPct ?? 0}%` : `share ${m.sharePct ?? 0}%`}) was detected.`
        : m.quotaMode === 'subscription'
          ? `⚠ Weekly subscription limit (${m.quotaUsedPct ?? 0}% of your ${m.quotaPct ?? 100}% share) is over quota.`
          : `⚠ Usage share (${m.sharePct ?? 0}%) is above allocated family quota (${m.quotaPct ?? 100}%).`;
      console.warn(msg);
    } else if (m.quotaStatus === 'warn') {
      const msg =
        m.quotaMode === 'subscription'
          ? `! Weekly subscription limit (${m.quotaUsedPct ?? 0}% of your ${m.quotaPct ?? 100}% share) is approaching quota.`
          : `! Usage share (${m.sharePct ?? 0}%) is approaching/exceeding allocated family quota (${m.quotaPct ?? 100}%).`;
      console.warn(msg);
    }
    if (verNotice) console.warn(verNotice);
  }
  return stats.earlierFamilyUsage ? { ...res, earlierFamilyUsage: true } : res;
}

// A PreInvocation check slower than this is recorded as an error (it delays the member's model call).
const SLOW_HOOK_MS = 4000;

async function runHookCommand(eventArg) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
    }
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    let payload = {};
    if (trimmed) {
      try {
        payload = JSON.parse(trimmed);
      } catch {
        payload = {};
      }
    }

    if (eventArg === 'pre-invocation') {
      const response = await handlePreInvocation(payload, { home: homedir() });
      process.stdout.write(JSON.stringify(response || {}));
      // How long Antigravity waited for this check (process start to answer). A slow one is also an error the
      // board shows, so a device that makes every step wait is noticed without asking the member.
      try {
        const ms = Math.round(process.uptime() * 1000);
        recordHookTiming({ home: homedir(), ms });
        if (ms >= SLOW_HOOK_MS) {
          recordClientError('hook-pre', Object.assign(new Error(`PreInvocation check took ${ms} ms`), { code: 'HOOK_SLOW' }));
        }
      } catch {
        // Timing is best effort.
      }
      return;
    }
    if (eventArg === 'statusline') {
      const slDepth = Number(process.env.AGY_FAMILY_STATUSLINE_DEPTH || 0) || 0;
      if (slDepth >= 2) return;
      const home = homedir();
      let capturedRes = { captured: false, matchedMaster: false, quota: null };
      try {
        capturedRes = ingestStatusLineQuotaPayload(payload, { home });
      } catch {}
      // The status line is how the CLI tells us who is signed in: on macOS/Linux a current `agy` keeps its
      // sign-in where no other program can read it. Record the account even when the payload carries no quota
      // figures (family branch) — otherwise a switch to another account would go unnoticed and that account's
      // usage would keep being counted for the family until the remembered one expired.
      let statusLineEmailHash = capturedRes.emailHash || '';
      if (!statusLineEmailHash) {
        try {
          statusLineEmailHash = hashEmailSha256(extractEmailFromHookPayload(payload)) || '';
        } catch {}
      }
      if (statusLineEmailHash) {
        try {
          writeActiveAccountCache(statusLineEmailHash, { home, slot: 'cli', source: 'statusline' });
        } catch {}
      }

      const statusLinePushIntervalMs = Math.max(15_000, resolveSyncIntervalSeconds({ home }) * 1000);
      const idleCoverageHeartbeatMs = Math.max(10 * 60_000, statusLinePushIntervalMs);
      if (capturedRes.matchedMaster) {
        try {
          const throttlePath = join(configBaseDir(home), 'last-master-push.json');
          const prev = readJsonSafe(throttlePath);
          const now = Date.now();
          if (!prev?.ts || now - Number(prev.ts) >= statusLinePushIntervalMs) {
            writePrivateJson(throttlePath, { ts: now });
            const child = spawn(process.execPath, [THIS_CLI_PATH, 'master', 'sync', '--quiet', '--no-probe'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
            });
            child.unref();
          }
        } catch {}
      }
      // Keep enrolled devices' coverage timestamp (`usageThroughAt`) fresh even while idle
      // (including the family manager when also joined as a member, so active laptops don't stall reconciliation).
      try {
        const clientCfg = readJsonSafe(clientConfigPath(home));
        const expectedHash = String(clientCfg?.expectedEmailHash || '').trim().toLowerCase();
        const capturedHash = String(capturedRes.emailHash || '').trim().toLowerCase();
        const memberMatches = Boolean(
          clientCfg?.url &&
            clientCfg?.token &&
            (!expectedHash || !capturedHash || capturedHash === expectedHash),
        );
        if (memberMatches) {
          const hasFreshMemberQuota = Boolean(
            capturedRes.captured &&
              !capturedRes.matchedMaster &&
              (!expectedHash || (capturedHash && capturedHash === expectedHash)),
          );
          const throttlePath = join(
            configBaseDir(home),
            hasFreshMemberQuota ? 'last-member-quota-push.json' : 'last-idle-coverage-push.json',
          );
          const minGapMs = hasFreshMemberQuota ? statusLinePushIntervalMs : idleCoverageHeartbeatMs;
          const prev = readJsonSafe(throttlePath);
          const now = Date.now();
          if (!prev?.ts || now - Number(prev.ts) >= minGapMs) {
            writePrivateJson(throttlePath, { ts: now });
            const child = spawn(process.execPath, [THIS_CLI_PATH, 'sync', '--quiet', '--no-probe'], {
              detached: true,
              stdio: 'ignore',
              windowsHide: true,
              env: { ...process.env, AGY_FAMILY_SYNC_CLAIMED: '1' },
            });
            child.unref();
          }
        }
      } catch {}

      const chain = readJsonSafe(statusLineChainPath(home));
      if (chain?.command && !isManagedStatusLineCommand(chain.command)) {
        try {
          const out = execSync(chain.command, {
            input: raw,
            encoding: 'utf8',
            timeout: 8_000,
            stdio: ['pipe', 'pipe', 'ignore'],
            env: { ...process.env, AGY_FAMILY_STATUSLINE_DEPTH: String(slDepth + 1) },
          });
          if (out) process.stdout.write(out);
          return;
        } catch {
          return;
        }
      }

      if (capturedRes.quota) {
        const compact = formatCompactStatusLineOutput(capturedRes.quota);
        if (compact) process.stdout.write(compact);
      }
      return;
    }
    if (eventArg === 'stop') {
      const hookEmail = extractEmailFromHookPayload(payload);
      if (hookEmail) {
        const h = hashEmailSha256(hookEmail);
        if (h) writeActiveAccountCache(h, { home: homedir(), slot: detectHookSurface(payload), source: 'hook' });
      }
      const response = handleStop({
        home: homedir(),
        executable: process.execPath,
        cliPath: hookCliPath(),
      });
      process.stdout.write(JSON.stringify(response || {}));
      return;
    }
    process.stdout.write('{}');
  } catch (err) {
    // Always fail open so hook glitches never block Antigravity IDE or CLI turns — but remember what happened.
    recordClientError(eventArg === 'pre-invocation' ? 'hook-pre' : eventArg === 'stop' ? 'hook-stop' : 'statusline', err);
    if (eventArg !== 'statusline') process.stdout.write('{}');
  }
}

async function performJoin({ rawInvite, noHook = false }) {
  const next = await joinFamilyBoard(rawInvite);
  console.log(`✓ Saved invite for "${next.memberName || 'member'}" -> ${next.url}`);

  if (!noHook) {
    const info = installAntigravityIntegration({
      executable: process.execPath,
      cliPath: hookCliPath(),
    });
    console.log(`✓ Installed /family zero-token command & auto-sync hook (${info.hooksFile})`);
    const tap = installStatusLineTap({
      executable: stableNodePath(process.execPath),
      cliPath: hookCliPath(),
    });
    console.log(
      tap.skipped
        ? `ℹ Left the statusLine alone: ${tap.settingsFile} could not be read.`
        : `✓ Enabled zero-secret statusLine quota capture (${tap.chained ? 'chained seamlessly with your existing statusLine' : 'standalone'})`,
    );
  }

  await runSyncOnce({ cfg: next, dryRun: false, fullSync: true });
  if (!noHook) {
    console.log('Tip: Type "/family" inside Antigravity IDE or agy CLI anytime.');
  }
  return next;
}

async function bindMasterAccountLocally({
  emailAddress = '',
  emailHash = '',
  maskedEmail = '',
  boundSource = '',
  boardMgr = null,
  targetUrl = '',
  targetKey = '',
  probeLive = true,
} = {}) {
  const cleanAddr = String(emailAddress || '').trim().toLowerCase();
  const resolvedHash = String(emailHash || (cleanAddr ? hashEmailSha256(cleanAddr) : '')).trim().toLowerCase();
  const resolvedMask = String(maskedEmail || (cleanAddr ? maskEmailHint(cleanAddr) : '')).trim();

  const saved = {
    emailHash: resolvedHash,
    ...(cleanAddr ? { emailAddress: cleanAddr } : {}),
    maskedEmail: resolvedMask,
    boundAt: Date.now(),
  };
  const cfgFile = writeMasterConfig(saved);
  const tap = installStatusLineTap({
    executable: stableNodePath(process.execPath),
    cliPath: hookCliPath(),
  });

  const displayAcct = cleanAddr || resolvedMask || '(will lock onto active agy account)';
  const srcNote = boundSource === 'board-manager' ? ` (aligned with board manager "${boardMgr?.name || 'Master'}")` : '';
  console.log(`✓ Bound Master Subscription Account: ${displayAcct}${srcNote}`);
  console.log(`  Master Config : ${cfgFile} (zero Google tokens stored)`);
  console.log(
    `  Quota Capture : installed built-in statusLine tap (${tap.chained ? 'chained seamlessly with your existing statusLine' : 'standalone'})`,
  );

  if (boardMgr?.expected_email_hash && resolvedHash && boardMgr.expected_email_hash !== resolvedHash) {
    console.warn(
      `⚠ Warning: Board manager "${boardMgr.name}" is bound to ${boardMgr.email_address || boardMgr.email_hint}, which differs from ${displayAcct}. Server will reject mismatched quota updates until they match.`,
    );
  }

  const localNow = readLocalActiveEmailHint();
  if (localNow?.emailHash && resolvedHash && localNow.emailHash !== resolvedHash) {
    console.log(
      `ℹ Note: Local Antigravity is currently signed into ${localNow.email || localNow.maskedEmail} (not Master ${displayAcct}).`,
    );
    console.log(
      `  ${localNow.email || localNow.maskedEmail} will NEVER overwrite Master quota; quota auto-syncs whenever ${displayAcct} or any verified family member is online.`,
    );
  }

  if (!probeLive) return saved;
  const existingQ = extractLocalSubscriptionQuota({ masterConfig: saved });
  if (targetUrl && targetKey) {
    if (existingQ) {
      await runMasterQuotaSync({ quiet: false, urlOverride: targetUrl, adminKeyOverride: targetKey });
    } else if (!localNow?.emailHash || !resolvedHash || localNow.emailHash === resolvedHash) {
      console.log('ℹ Probing live master subscription quota via agy CLI...');
      const syncRes = await runMasterQuotaSync({ quiet: false, urlOverride: targetUrl, adminKeyOverride: targetKey, refresh: true });
      if (!syncRes) {
        console.log('ℹ Quota auto-refreshes whenever the bound master account is active, or refresh immediately with `agy-family sync --refresh-quota`.');
      }
    } else {
      console.log('ℹ Quota auto-refreshes whenever the bound master account is signed in (or via any verified family member), or refresh with `agy-family sync --refresh-quota`.');
    }
  } else {
    console.log('ℹ No hosted board linked yet — run "agy-family deploy" or "agy-family host link".');
  }
  return saved;
}

async function main() {
  // The status line command that clients up to 1.0.19 wrote on Windows starts us with `node -e`, where there is no script
  // name in between: "statusline" was taken for the command and answered with the help text. Those settings stay as they
  // are on members' computers, so the call is understood here.
  if (process.argv[1] === 'hook-run') process.argv.splice(1, 0, 'agy-family');
  const args = process.argv.slice(2);
  const cmd = args[0] || 'help';

  // Probe used before a freshly unpacked build is activated: report the label and touch nothing else.
  if (process.env.AGY_FAMILY_SELF_TEST === '1') {
    if (cmd === '--version' || cmd === '-v') console.log(CLI_VERSION_LABEL);
    return;
  }
  adoptIntoManagedInstall();

  if (cmd === 'drain-pending') {
    // Upgrade check first, and independent of the sync below: if a build ever ships with a broken sync,
    // it must still be able to replace itself. Throttled and opt-out aware; never throws.
    // The board names its newest build in every status probe and sync; when that is newer than this one, the
    // check runs right away instead of waiting for the periodic one, so a release reaches an active member
    // within a turn or two.
    // A busy member keeps this worker alive for as long as turns keep coming, so the check also runs after every
    // sync below. Once a new build is installed, this (old) process hands the queue to a worker running it.
    let upgraded = false;
    const checkForUpgrade = async () => {
      try {
        const upd = await maybeAutoUpdate({
          baseUrl: selfUpdateBaseUrl(),
          currentVersion: CLI_VERSION_LABEL,
          hintLabel: hintedNewerBuild(configBaseDir(), { channel: readUpdateChannel(), currentLabel: CLI_VERSION_LABEL }),
        });
        if (upd?.status === 'updated') upgraded = true;
        if (upd?.status === 'failed') recordClientError('update', new Error(upd.error || 'update failed'));
      } catch (err) {
        // Never let an update problem disturb background syncing.
        recordClientError('update', err);
      }
    };
    const handOff = () => {
      try {
        wakePendingSync({ home: homedir(), cfg: readJsonSafe(clientConfigPath()), cliPath: hookCliPath() });
      } catch {
        // The next turn starts a worker anyway.
      }
    };
    // Things the board may have asked for in the response it just sent: a newer build, a detailed diagnostic report.
    const afterBoardContact = async () => {
      await checkForUpgrade();
      const contactCfg = readJsonSafe(clientConfigPath());
      if (!contactCfg?.url) return;
      await maybeSendRequestedReport({
        cfg: contactCfg,
        deviceId: getOrCreateSharedDeviceId({ fallbackId: contactCfg.deviceId }),
        diag: diagForReport({ hookEnabled: inspectAntigravityIntegration().hookEnabled }),
      });
    };
    await checkForUpgrade();
    if (upgraded) {
      handOff();
      return;
    }
    // This build is the installed one: see that our hook entry is what it would write (T3 Code's copies follow in the sync).
    if (isManagedPath(THIS_CLI_PATH)) {
      try {
        repairManagedState();
      } catch {
        // The launcher finds the build without it.
      }
      refreshOwnHooks({ hooksFile: agyHooksPath(), launcher: managedLauncherPath(), buildCommand: buildHookCommand });
    }
    const drained = await drainPendingSync({
      worker: args[1],
      shouldExit: () => upgraded,
      getConfig: () => inspectAntigravityIntegration().hookEnabled && readJsonSafe(clientConfigPath()),
      checkpoint: (cfg) => checkpointUsage({ home: homedir(), cfg }),
      sync: async (cfg, assertCurrent) => {
        assertCurrent();
        let syncResult;
        // Usage first; the manager's own quota reading (which starts agy) must not hold it up.
        const pushMasterQuota = async () => {
          if (readMasterConfig() && readHostConfig()?.adminKey) await runMasterQuotaSync({ quiet: true }).catch(() => {});
        };
        try {
          syncResult = await runSyncOnce({ cfg, quiet: true, assertCurrent });
        } catch (err) {
          // The board cannot learn about this through the sync, so the error goes there on its own.
          if (!/cancelled|superseded|not current/i.test(String(err?.message || ''))) {
            recordClientError('sync', err);
            await reportNow({ cfg, deviceId: getOrCreateSharedDeviceId({ fallbackId: cfg.deviceId }), diag: diagForReport({ hookEnabled: true }) });
          }
          await pushMasterQuota();
          throw err;
        }
        await pushMasterQuota();
        await afterBoardContact();
        return syncResult;
      },
    });
    if (drained === 'handoff' || upgraded) {
      handOff();
      return;
    }
    await afterBoardContact();
    if (upgraded) handOff();
    return;
  }
  // The OS may have stopped the detached worker (for example during reboot).
  // The first hook or CLI invocation can resume its saved work, even without a new Stop.
  if (!(cmd === 'sync' && args.includes('--dry-run')) && !['join', 'leave', 'uninstall', 'hook'].includes(cmd) && !(cmd === 'hook-run' && args[1] === 'stop')) {
    try {
      if (existsSync(join(configBaseDir(), 'pending-sync.db')) && inspectAntigravityIntegration().hookEnabled) {
        wakePendingSync({ home: homedir(), cfg: readJsonSafe(clientConfigPath()), cliPath: hookCliPath() });
      }
    } catch { /* Recovery must not interrupt the foreground command. */ }
  }
  if (cmd === 'hook-run') {
    await runHookCommand(args[1] || '');
    return;
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === '--version' || cmd === '-v') {
    console.log(CLI_VERSION_LABEL);
    return;
  }

  if (cmd === 'join') {
    const noHook = args.includes('--no-hook');
    const inviteParts = args.slice(1).filter((a) => !a.startsWith('--'));
    const raw = inviteParts.join(' ').trim();
    if (!raw) {
      console.error('Usage: agy-family join <agyfam://join?...> [--no-hook]');
      process.exit(1);
    }
    await performJoin({ rawInvite: raw, noHook });
    return;
  }

  if (cmd === 'trust-hosted') {
    const action = (args[1] || 'status').toLowerCase();
    const cfg = getOrCreateClientConfig();
    if (action === 'on' || action === 'enable' || action === 'true') {
      const next = { ...cfg, trustHostedSources: true };
      writePrivateJson(clientConfigPath(), next);
      console.log('✓ Enabled trustHostedSources: Keychain-backed Orca/T3/ACP stores will follow your active account attribution ledger.');
      return;
    }
    if (action === 'off' || action === 'disable' || action === 'false') {
      const next = { ...cfg, trustHostedSources: false };
      writePrivateJson(clientConfigPath(), next);
      console.log('✓ Disabled trustHostedSources: only token-verified hosted stores will be included under bound-account mode.');
      return;
    }
    console.log(`trustHostedSources: ${cfg.trustHostedSources ? 'on' : 'off'}`);
    return;
  }

  if (cmd === 'sync') {
    const dryRun = args.includes('--dry-run');
    const watch = args.includes('--watch');
    const fullSync = args.includes('--full');
    const quiet = args.includes('--quiet');
    const refreshQuota = args.includes('--refresh-quota') || args.includes('--refresh');
    const noProbe = args.includes('--no-probe');
    const trustHosted = args.includes('--trust-hosted');
    const daysIdx = args.indexOf('--days');
    const lookbackDays = daysIdx >= 0 ? Number(args[daysIdx + 1]) || 31 : 31;
    if (args.includes('--interval') && !quiet) {
      console.log('Sync interval is set on the family board. Local --interval is ignored.');
    }

    const cfg = dryRun ? readJsonSafe(clientConfigPath()) || {} : getOrCreateClientConfig();
    const hasMasterHost = Boolean(readMasterConfig() && readHostConfig()?.url && readHostConfig()?.adminKey);
    const hasMemberClient = Boolean(cfg.url && cfg.token);

    const runTick = async (isFirst) => {
      const forceProbeNow = Boolean(isFirst && refreshQuota);
      if (!dryRun && hasMasterHost) {
        try {
          await runMasterQuotaSync({ quiet, refresh: forceProbeNow, noProbe });
        } catch (err) {
          if (!quiet) console.error(`Master quota sync error: ${err.message}`);
        }
      }
      if (dryRun || hasMemberClient || !hasMasterHost) {
        try {
          await runSyncOnce({
            cfg,
            dryRun,
            fullSync: isFirst && fullSync,
            quiet,
            lookbackDays,
            forceQuota: forceProbeNow,
            trustHosted,
          });
        } catch (err) {
          // If this machine is also syncing master quota, don't fail the whole tick on a revoked member token.
          if (hasMasterHost && quiet) return;
          throw err;
        }
      }
    };

    await runTick(true);
    if (watch && !dryRun) {
      let announced = 0;
      const armWatch = () => {
        const sec = resolveSyncIntervalSeconds();
        if (!quiet && sec !== announced) {
          announced = sec;
          console.log(`Watching local usage every ${sec}s with delta sync (Ctrl+C to stop)...`);
        }
        setTimeout(() => {
          runTick(false)
            .catch((err) => {
              if (!quiet) console.error(`Sync error: ${err.message}`);
            })
            .finally(armWatch);
        }, sec * 1000);
      };
      armWatch();
    }
    return;
  }

  if (cmd === 'hook') {
    const action = (args[1] || 'status').toLowerCase();
    if (action === 'on' || action === 'install') {
      const info = installAntigravityIntegration({
        executable: process.execPath,
        cliPath: hookCliPath(),
      });
      const tap = installStatusLineTap({
        executable: stableNodePath(process.execPath),
        cliPath: hookCliPath(),
      });
      console.log(
        `✓ Enabled /family slash command, Stop auto-sync & zero-secret statusLine quota capture:\n  Skill      : ${info.skillFile}\n  Hooks      : ${info.hooksFile}\n  statusLine : ${tap.skipped ? 'left alone (' + tap.settingsFile + ' could not be read)' : 'active (' + (tap.chained ? 'chained with existing statusLine' : 'standalone') + ')'}`,
      );
      return;
    }
    if (action === 'off' || action === 'uninstall' || action === 'remove') {
      const info = uninstallAntigravityIntegration();
      const sl = !readMasterConfig() ? uninstallStatusLineTap() : { restored: false };
      console.log(
        `✓ Removed agy-family hook (${info.removedHook ? 'deleted' : 'not present'}) and /family skill (${info.removedSkill ? 'deleted' : 'not present'})${sl.restored ? '; restored previous statusLine' : ''}.`,
      );
      return;
    }
    const status = inspectAntigravityIntegration();
    const tapStatus = inspectStatusLineTap();
    console.log(`Antigravity /family Integration:`);
    console.log(`  Hook       : ${status.hookInstalled ? (status.hookEnabled ? 'enabled' : 'disabled') : 'not installed'} (${status.hooksFile})`);
    const skillLabel = status.skillInstalled
      ? `installed (${status.skillFile})`
      : status.legacySkillInstalled
        ? `legacy path only (${status.legacySkillFile}) — run "agy-family hook on" to migrate to ${status.skillFile}`
        : `not installed (${status.skillFile})`;
    console.log(`  Skill      : ${skillLabel}`);
    console.log(
      `  statusLine : ${tapStatus.installed ? `active (${tapStatus.chained ? 'chained' : 'standalone'})` : 'not installed'}`,
    );
    return;
  }

  if (cmd === 'audit') {
    const last = readJsonSafe(lastPayloadPath());
    if (!last) {
      console.log('No payload has been synced from this device yet. Run "agy-family sync --dry-run" to preview.');
      return;
    }
    console.log(JSON.stringify(last, null, 2));
    return;
  }

  if (cmd === 'pricing') {
    const action = (args[1] || 'status').toLowerCase();
    const srcIdx = args.indexOf('--source');
    const source = srcIdx >= 0 ? args[srcIdx + 1] || 'auto' : 'auto';
    if (action === 'sync') {
      const res = await syncLocalPricingCache({ source, force: true });
      if (!res.ok) {
        console.error(`Pricing sync failed (${res.error || 'unknown error'}); falling back to ${res.source}.`);
        process.exit(1);
      }
      console.log(`✓ Synced ${res.count} model rates from ${res.source} -> ${res.cachePath}`);
      return;
    }
    const { customPricing, pricingCache } = readLocalPricingSources();
    const customCount = customPricing ? Object.keys(customPricing).length : 0;
    const cacheCount = pricingCache?.rates ? Object.keys(pricingCache.rates).length : 0;
    console.log('3-Tier Pricing Engine Status:');
    console.log(`  Tier 1 (Custom overrides) : ${customCount > 0 ? `${customCount} model(s)` : 'none'}`);
    console.log(
      `  Tier 2 (Live cache)       : ${cacheCount > 0 ? `${cacheCount} models (${pricingCache.source || 'models.dev'}, updated ${new Date(pricingCache.fetchedAt || 0).toISOString()})` : 'not synced yet (run "agy-family pricing sync")'}`,
    );
    console.log('  Tier 3 (Built-in table)   : active (calibrated from models.dev)');
    return;
  }

  if (cmd === 'ls' || cmd === 'list' || cmd === 'info' || cmd === 'groups') {
    const offline = args.includes('--offline') || args.includes('--no-net');
    const asJson = args.includes('--json');

    const reg = readHostsRegistry();
    const clientCfg = readJsonSafe(clientConfigPath());
    const localAcct = readLocalActiveEmailHint();
    const mCfg = readMasterConfig();
    const hookSt = inspectAntigravityIntegration();
    const tapSt = inspectStatusLineTap();

    const hostInfos = await Promise.all(
      reg.hosts.map(async (h, idx) => {
        const isActive = h.id === reg.active;
        let overview = null;
        let fetchError = null;
        if (!offline && h.url && h.adminKey) {
          try {
            overview = await adminApiRequest({
              url: h.url,
              adminKey: h.adminKey,
              path: '/api/admin/overview',
              timeoutMs: 6_000,
            });
          } catch (err) {
            fetchError = err?.message || 'unreachable';
          }
        }
        const activeMembers = (overview?.members || []).filter((m) => m.active);
        const nowMs = Date.now();
        const onlineWindowMs = 15 * 60 * 1000;
        return {
          index: idx + 1,
          id: h.id,
          name: h.name || h.workerName || h.id,
          active: isActive,
          url: h.url || '',
          provider: h.provider || 'cloudflare',
          workerName: h.workerName || '',
          databaseName: h.databaseName || '',
          boardTitle: overview?.settings?.boardTitle || h.boardTitle || 'Antigravity 家庭组',
          accessMode: overview?.settings?.boardAccessMode || '',
          memberCount: overview ? activeMembers.length : null,
          members: activeMembers.map((m) => {
            const lastSeenAt = Number(m.last_seen_at ?? m.lastSeenAt ?? 0) || 0;
            const isOnline =
              typeof m.online === 'boolean'
                ? m.online
                : Boolean(lastSeenAt && nowMs - lastSeenAt <= onlineWindowMs);
            return {
              id: m.id,
              name: m.name,
              role: m.role || 'member',
              emailHint: overview?.settings?.maskPublicEmail
                ? (m.email_hint || m.emailHint || '')
                : (m.email_address || m.email_hint || m.emailHint || ''),
              online: isOnline,
              lastSeenAt: lastSeenAt || null,
              quotaPct: m.effective_quota_pct ?? m.quotaPct ?? null,
              accountStatus: m.account_status || m.accountStatus || 'unbound',
            };
          }),
          masterSubscriptionQuota: overview?.masterSubscriptionQuota || null,
          fetchError,
        };
      }),
    );

    const joinedUrl = String(clientCfg?.url || '').replace(/\/+$/, '');
    const matchedHosted = joinedUrl ? hostInfos.find((h) => h.url === joinedUrl) || null : null;
    let joinedBoard = null;
    let joinedFetchError = null;
    if (!offline && joinedUrl && clientCfg?.token && !matchedHosted) {
      try {
        joinedBoard = await fetchBoardSummary({
          url: joinedUrl,
          token: clientCfg.token,
          viewKey: clientCfg.viewKey || '',
          period: 'today',
          timeoutMs: 6_000,
        });
      } catch (err) {
        joinedFetchError = err?.message || 'unreachable';
      }
    }

    const joinedMemberLive =
      matchedHosted?.members?.find((m) => (clientCfg?.memberId && m.id === clientCfg.memberId) || (clientCfg?.memberName && m.name === clientCfg.memberName)) ||
      joinedBoard?.members?.find((m) => (clientCfg?.memberId && m.id === clientCfg.memberId) || (clientCfg?.memberName && m.name === clientCfg.memberName)) ||
      null;

    let joinedAccountMatch = 'unbound';
    if (clientCfg?.expectedEmailHash) {
      if (!localAcct?.emailHash) joinedAccountMatch = 'unknown';
      else joinedAccountMatch = localAcct.emailHash === clientCfg.expectedEmailHash ? 'matched' : 'mismatch';
    }

    const joinedInfo = clientCfg?.url
      ? {
          url: joinedUrl,
          boardTitle: matchedHosted?.boardTitle || joinedBoard?.boardTitle || clientCfg.boardTitle || '',
          sameAsHostedIndex: matchedHosted?.index || null,
          sameAsHostedId: matchedHosted?.id || null,
          memberId: clientCfg.memberId || '',
          memberName: joinedMemberLive?.name || clientCfg.memberName || '',
          role: joinedMemberLive?.role || '',
          emailHint: joinedMemberLive?.emailHint || '',
          online: joinedMemberLive ? Boolean(joinedMemberLive.online) : null,
          accountMatch: joinedAccountMatch,
          hasExpectedEmailHash: Boolean(clientCfg.expectedEmailHash),
          deviceId: clientCfg.deviceId || '',
          fetchError: joinedFetchError,
        }
      : null;

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            version: CLI_VERSION,
            localAccount: localAcct
              ? { maskedEmail: localAcct.maskedEmail, source: localAcct.source }
              : null,
            hosted: hostInfos,
            joined: joinedInfo,
            masterBinding: mCfg
              ? { maskedEmail: mCfg.maskedEmail || '', tapInstalled: tapSt.installed, tapChained: tapSt.chained }
              : null,
            integrations: {
              hookEnabled: Boolean(hookSt.hookInstalled && hookSt.hookEnabled),
              skillInstalled: Boolean(hookSt.skillInstalled),
            },
          },
          null,
          2,
        ),
      );
      return;
    }

    const accessModeLabel = (mode) => {
      if (mode === 'cli-only') return 'cli-only (仅 CLI 免密登录)';
      if (mode === 'view-key') return 'view-key (访问口令)';
      if (mode === 'public') return 'public (公开只读)';
      return mode || '';
    };

    console.log(`agy-family v${CLI_VERSION_LABEL} — 家庭组与账号总览\n`);

    console.log('👤 本机当前 Antigravity 账号:');
    if (localAcct) {
      console.log(`   ${localAcct.email || localAcct.maskedEmail}  (来源: ${localAcct.source})`);
    } else {
      console.log('   (未检测到本地已登录的 Antigravity 账号)');
    }

    console.log(`\n🏠 我管理的家庭组 (Hosted Groups — ${hostInfos.length}):`);
    if (hostInfos.length === 0) {
      console.log('   (暂无 — 运行 "agy-family deploy --self" 免费一键部署家庭组看板)');
    } else {
      for (const h of hostInfos) {
        const star = h.active ? '★ ' : '  ';
        const activeTag = h.active ? ' [当前默认]' : '';
        console.log(`   [${h.index}] ${star}${h.id}  (${h.boardTitle})${activeTag}`);
        console.log(`       网址   : ${h.url || '(未知)'}`);
        const infra = [
          h.provider,
          h.workerName ? `Worker: ${h.workerName}` : '',
          h.databaseName ? `D1: ${h.databaseName}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        if (infra) console.log(`       部署   : ${infra}`);
        if (h.accessMode) console.log(`       权限   : ${accessModeLabel(h.accessMode)}`);
        const mqLine = formatMasterQuotaLine(h.masterSubscriptionQuota);
        if (mqLine) {
          const acctSuffix = h.masterSubscriptionQuota?.accountLabel
            ? ` (${h.masterSubscriptionQuota.accountLabel})`
            : '';
          console.log(`       主号   : ${mqLine}${acctSuffix}`);
        }
        if (h.fetchError) {
          console.log(`       状态   : 离线或无法连接 (${h.fetchError})`);
        } else if (offline) {
          console.log('       成员   : (已跳过联网查询，去掉 --offline 查看实时成员)');
        } else {
          console.log(`       成员   : ${h.memberCount}/6`);
          for (const m of h.members) {
            const roleTag = m.role === 'manager' ? '[主号]' : '[成员]';
            const emailStr = m.emailHint ? `  ${m.emailHint}` : '';
            const quotaStr = m.quotaPct != null ? ` · 份额 ${m.quotaPct}%` : '';
            const stateStr = m.online ? 'online' : 'offline';
            console.log(`         • ${m.name} ${roleTag}${emailStr}${quotaStr} · ${stateStr}`);
          }
        }
      }
    }

    console.log('\n👥 我加入的家庭组 (Joined Group):');
    if (!joinedInfo) {
      console.log('   (暂未加入 — 运行 "agy-family join <邀请码>" 加入家庭组)');
    } else {
      const sameTag = joinedInfo.sameAsHostedIndex
        ? `  (同我管理的家庭组 [${joinedInfo.sameAsHostedIndex}] ${joinedInfo.sameAsHostedId})`
        : '';
      console.log(`   网址   : ${joinedInfo.url}${sameTag}`);
      if (joinedInfo.boardTitle) console.log(`   看板   : ${joinedInfo.boardTitle}`);
      const roleTag = joinedInfo.role === 'manager' ? ' [主号]' : joinedInfo.role ? ' [成员]' : '';
      const onlineTag = joinedInfo.online === true ? ' · online' : joinedInfo.online === false ? ' · offline' : '';
      console.log(`   成员   : ${joinedInfo.memberName || '(已绑定)'}${roleTag}${onlineTag}`);
      if (joinedInfo.emailHint || joinedInfo.hasExpectedEmailHash) {
        const matchLabel =
          joinedInfo.accountMatch === 'matched'
            ? '✓ 与本机当前账号匹配'
            : joinedInfo.accountMatch === 'mismatch'
              ? `⚠ 与本机当前账号(${localAcct?.email || localAcct?.maskedEmail || '未知'})不匹配，已暂停上报`
              : '已绑定 SHA-256 邮箱';
        console.log(`   绑定号 : ${joinedInfo.emailHint ? `${joinedInfo.emailHint} · ` : ''}${matchLabel}`);
      }
      if (joinedInfo.deviceId) console.log(`   设备ID : ${joinedInfo.deviceId}`);
      if (joinedInfo.fetchError) console.log(`   状态   : 无法连接 (${joinedInfo.fetchError})`);
    }

    console.log('\n⚙ 本地自动化:');
    console.log(`   /family 钩子 : ${hookSt.hookInstalled && hookSt.hookEnabled ? '已启用' : '未启用'}`);
    const masterDisplay = mCfg?.emailAddress || mCfg?.maskedEmail || '已绑定';
    const masterMatchNote =
      mCfg?.emailHash && localAcct?.emailHash && mCfg.emailHash !== localAcct.emailHash
        ? ` · 当前本机为 ${localAcct.email || localAcct.maskedEmail}（已隔离保护，不覆盖主号）`
        : '';
    console.log(
      `   主号余量采集 : ${mCfg ? `${masterDisplay} · ${tapSt.installed ? (tapSt.chained ? '已激活 (与原状态栏链式共存)' : '已激活 (独立)') : '未安装 statusLine 钩子'}${masterMatchNote}` : '未绑定'}`,
    );

    console.log('\n快捷命令:');
    if (hostInfos.length > 1) {
      console.log('   切换默认家庭组 : agy-family host use <组名或序号>');
      console.log('   打开指定家庭组 : agy-family open <组名或序号>  |  agy-family open --joined');
      console.log('   邀请家庭成员   : agy-family invite "名字" --group <组名或序号> --email "xxx@gmail.com"');
    } else {
      console.log('   免密打开看板 : agy-family open');
      if (hostInfos.length === 1 && joinedInfo && !joinedInfo.sameAsHostedIndex) {
        console.log('   打开加入的组 : agy-family open --joined');
      }
      if (hostInfos.length === 1) {
        console.log('   新建家庭组   : agy-family deploy --name <组名> --title "<看板标题>"');
      }
    }
    return;
  }

  if (cmd === 'open') {
    const printLinkOnly = args.includes('--link') || args.includes('--print-link') || args.includes('--url-only');
    const readonly = args.includes('--readonly') || args.includes('--member');
    const openJoined = args.includes('--joined');
    const ttlFlag = readFlag(args, '--ttl');
    const ttlSec = ttlFlag ? Number(ttlFlag) || 60 : printLinkOnly ? 300 : 60;
    const urlOverride = readFlag(args, '--url');
    const adminKeyOverride = readFlag(args, '--admin-key');
    const groupFlag = readFlag(args, '--group') || readFlag(args, '--host');

    const openValueFlags = new Set(['--ttl', '--url', '--admin-key', '--group', '--host']);
    let groupPositional = '';
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (openValueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('--')) continue;
      if (!groupPositional) groupPositional = a;
    }
    const groupSelector = groupFlag || groupPositional;

    let selectedHost = null;
    if (groupSelector) {
      selectedHost = resolveHostEntry(groupSelector);
      if (!selectedHost) {
        console.error(`Hosted family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
        process.exit(1);
      }
    } else if (!openJoined) {
      selectedHost = resolveHostEntry('');
    }

    const cfg = getOrCreateClientConfig();
    const targetUrl = (urlOverride || (openJoined ? cfg?.url : selectedHost?.url || cfg?.url) || '').replace(/\/+$/, '');
    if (!targetUrl) {
      console.error(
        openJoined
          ? 'Not joined to any family board yet. Run "agy-family join <invite>".'
          : 'Not joined or linked to any family board yet. Run "agy-family join <invite>" or "agy-family deploy".',
      );
      process.exit(1);
    }

    const saved = savedBoardCredentials(targetUrl, { host: selectedHost, client: cfg });

    const res = await requestWebLoginTicket({
      url: targetUrl,
      token: saved.token,
      adminKey: adminKeyOverride || (openJoined || (readonly && saved.token) ? '' : saved.adminKey),
      readonly: readonly || openJoined,
      ttlSec,
    });

    const roleLabel = res.scope === 'admin'
      ? `admin${res.memberName ? ` + ${res.memberName}` : ''}`
      : (res.memberName || 'member');
    if (printLinkOnly) {
      console.log(`One-time login link (${roleLabel}, valid ${res.expiresInSec}s, single use):`);
      console.log(res.enterUrl);
      return;
    }

    const opened = openUrlInSystemBrowser(res.enterUrl);
    if (opened) {
      console.log(`✓ Opened family board in browser (${roleLabel}, one-time ticket valid ${res.expiresInSec}s)`);
      console.log(`  Board URL : ${targetUrl}`);
      console.log('  Tip       : If the browser did not open, run "agy-family open --link".');
    } else {
      console.log(`One-time login link (${roleLabel}, valid ${res.expiresInSec}s, single use):`);
      console.log(res.enterUrl);
    }
    const lastResOpen = readJsonSafe(lastResultPath());
    const openVerNotice = formatCliVersionNotice({
      localVersion: CLI_VERSION_LABEL,
      serverVersion: lastResOpen?.serverVersion || '',
      minClientVersion: lastResOpen?.minClientVersion || '',
      blockedByMinVersion: Boolean(lastResOpen?.blockedByMinVersion),
    });
    if (openVerNotice) console.warn(openVerNotice);
    return;
  }

  if (cmd === 'status') {
    const cfg = getOrCreateClientConfig();
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host');
    const host = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    if (groupSelector && !host) {
      console.error(`Hosted family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
      process.exit(1);
    }
    const targetUrl = readFlag(args, '--url') || (groupSelector ? host?.url : cfg.url || host?.url) || '';
    if (!targetUrl) {
      console.error('Not joined to any family group yet. Run: agy-family join <agyfam://join?...>');
      process.exit(1);
    }
    const pIdx = args.indexOf('--period');
    const period = pIdx >= 0 ? args[pIdx + 1] || 'today' : 'today';
    const saved = savedBoardCredentials(targetUrl, { host, client: cfg });
    const viewKey = readFlag(args, '--view-key') || saved.viewKey;
    const adminKey = readFlag(args, '--admin-key') || saved.adminKey;
    if (!viewKey && !saved.token && !adminKey) throw new Error('No credentials for this board. Join it or pass --view-key.');
    const board = await fetchBoardSummary({
      url: targetUrl,
      viewKey,
      token: saved.token,
      adminKey,
      period,
    });
    const s = board.summary || {};
    const headerExtra =
      s.quotaMode === 'pool'
        ? `Pool Used ${s.poolUsedPct ?? 0}% (${Number(s.poolTotalCredits || 0).toLocaleString()} Credits · ref $${Number(s.totalUsd || 0).toFixed(2)})`
        : s.quotaMode === 'subscription'
          ? `Weekly Quota Used ${s.poolUsedPct ?? 0}% · Ref $${Number(s.totalUsd || 0).toFixed(2)}`
          : `Ref $${Number(s.totalUsd || 0).toFixed(2)}`;
    console.log(
      `${sanitizeCliText(board.boardTitle, 60)} (${sanitizeCliText(board.period, 20)}) — Online ${s.onlineCount}/${s.memberCount} (limit ${s.maxMembers || 6}) · ${headerExtra}`,
    );
    const mqLine = formatMasterQuotaLine(board.masterSubscriptionQuota);
    if (mqLine) console.log(`  ${sanitizeCliText(mqLine, 200)}`);
    for (const w of s.quotaWindows || []) {
      if (w.status === 'pending' && (w.reason === 'no-matching-usage' || String(w.pool || '').endsWith('weekly'))) {
        const hasUsage = (Number(w.tokens) || 0) > 0 || (Number(w.steps) || 0) > 0;
        const prefix = w.reason === 'coverage' && hasUsage ? 'Quota estimating' : 'Family quota pending';
        console.log(`  ${prefix} · ${formatPendingWindow(w, 'en')}`);
      }
    }
    for (const m of board.members || []) {
      const role = m.role === 'manager' ? ' [Master]' : '';
      const qStatus = m.quotaStatus || 'ok';
      const flag = qStatus === 'pending'
        ? ' [PERSONAL SHARE PENDING]'
        : qStatus === 'over'
          ? (m.quotaProvisional ? ' [OVER SHARE · EST]' : ' [OVER SHARE]')
          : qStatus === 'warn'
            ? (m.quotaProvisional ? ' [ABOVE SHARE · EST]' : ' [ABOVE SHARE]')
            : '';
      const acctFlag =
        m.accountStatus === 'mismatch'
          ? ' [non-family paused]'
          : m.accountStatus === 'verified'
            ? ' [✓ family acct]'
            : '';
      const shareStr = `${Number(m.sharePct || 0).toFixed(1)}%`.padStart(6);
      const quotaStr = `quota ${Number(m.quotaPct ?? 100).toFixed(1)}%`.padEnd(13);
      console.log(
        `  ${(sanitizeCliText(m.name, 40) + role).padEnd(18)} ${shareStr} of reported usage (${Number(m.usedTokens || 0)} tokens · ${Number(m.steps || 0)} steps · ${quotaStr} · ref $${Number(m.usedUsd || 0).toFixed(2)})  ${m.online ? 'online' : 'offline'}${acctFlag}${flag}`,
      );
      for (const dev of m.recentDevices || []) {
        console.log(`    ${sanitizeCliText(dev.tag, 12)} · usage synced through ${dev.usageThroughAt ? new Date(dev.usageThroughAt).toLocaleString() : 'unknown'}`);
      }
    }
    const lastResStatus = readJsonSafe(lastResultPath());
    if (lastResStatus?.lowerBoundBucketCount) console.warn(recoveryLimitNotice(lastResStatus.lowerBoundBucketCount));
    if (lastResStatus?.expiredBucketCount) console.warn(expiredUsageNotice(lastResStatus.expiredBucketCount));
    const statusVerNotice = formatCliVersionNotice({
      localVersion: CLI_VERSION_LABEL,
      serverVersion: board.serverVersion || lastResStatus?.serverVersion || '',
      minClientVersion: lastResStatus?.minClientVersion || '',
      blockedByMinVersion: Boolean(lastResStatus?.blockedByMinVersion),
    });
    if (statusVerNotice) console.warn(`\n${statusVerNotice}`);
    return;
  }

  if (cmd === 'leave') {
    cancelPendingSync();
    const cfgDir = configBaseDir();
    for (const f of [
      'client.json',
      'synced-hashes.json',
      'pending-buckets.json',
      'replay-totals.json',
      'expired-buckets.json',
      // account-ledger.json stays: see joinFamilyBoard.
      'last-result.json',
      'last-payload.json',
      'last-reminder.json',
      'last-version-reminder.json',
    ]) {
      rmSync(join(cfgDir, f), { force: true });
    }
    console.log('✓ Disconnected from family group and removed local invite token.');
    return;
  }

  if (cmd === 'uninstall') {
    const purgeHosts = args.includes('--purge-hosts');
    uninstallAntigravityIntegration();
    uninstallStatusLineTap();
    try {
      removeManagedInstall();
    } catch {
      // Files of the running build may be busy; they are harmless leftovers.
    }
    removeMasterConfig();
    const cfgDir = configBaseDir();
    for (const f of [
      'client.json',
      'synced-hashes.json',
      'pending-buckets.json',
      'replay-totals.json',
      'expired-buckets.json',
      // account-ledger.json stays, like device-id: whoever installs again would be billed for their own account's use.
      'last-result.json',
      'last-payload.json',
      'last-reminder.json',
      'lock-state.json',
      'version-reminder.json',
      'family-quota-auth.json',
      'scan-cache.json',
      SCAN_FAILURES_FILE,
      APP_ACCOUNTS_FILE,
      'active-account.json',
      'auto-sync.json',
      'pending-sync.db',
      'upload-lock.db',
      'sync-schedule.json',
      'cloud-quota-backoff.json',
      'quota-probe.json',
      'last-master-push.json',
      'last-member-quota-push.json',
      'pricing-cache.json',
    ]) {
      rmSync(join(cfgDir, f), { force: true });
    }
    const hadHosts = existsSync(hostConfigPath()) || existsSync(hostsRegistryPath());
    if (purgeHosts) {
      rmSync(hostConfigPath(), { force: true });
      rmSync(hostsRegistryPath(), { force: true });
      console.log('✓ Removed agy-family hook, /family skill, member credentials, and saved host admin keys.');
    } else {
      console.log('✓ Removed agy-family hook, /family skill, and local member credentials.');
      if (hadHosts) {
        console.log('ℹ Saved hosted-board admin keys (host.json / hosts.json) were preserved. Pass "--purge-hosts" to delete them too.');
      }
    }
    return;
  }

  if (cmd === 'autoupdate' || cmd === 'auto-update') {
    const sub = args[1] || 'status';
    if (sub === 'on' || sub === 'off') setAutoUpdateEnabled(sub === 'on');
    if (sub === 'channel' && args[2]) {
      try {
        setUpdateChannel(args[2]);
      } catch (err) {
        console.error(`✗ ${err.message}`);
        process.exit(1);
      }
    }
    const st = readUpdateState();
    const managed = readManagedState();
    console.log(`agy-family v${CLI_VERSION_LABEL} — auto-update: ${isAutoUpdateEnabled() ? 'on' : 'off'} · channel: ${readUpdateChannel()}`);
    console.log(`  Installed  : ${managed.current ? `v${managed.current.label}${managed.previous ? ` (previous v${managed.previous.label} kept for rollback)` : ''}` : 'npm copy only (self-managed install not set up yet)'}`);
    if (st.lastCheckAt) console.log(`  Last check : ${new Date(st.lastCheckAt).toLocaleString()}`);
    if (st.lastError) {
      console.log(`  Last error : ${st.lastError}${st.pendingBuild ? ` (v${st.pendingBuild} is waiting — run "agy-family update")` : ''}`);
    }
    console.log('  Updates come only from your family board (/dl/manifest.json), signed by the owner and verified by size and SHA-256.');
    console.log('  Switch with: agy-family autoupdate on|off · agy-family autoupdate channel stable|canary');
    return;
  }

  if (cmd === 'update' || cmd === 'upgrade') {
    const alsoDeploy = args.includes('--server') || args.includes('--deploy');
    const updateSource = selfUpdateBaseUrl(readFlag(args, '--from'));
    if (!updateSource) {
      console.error('✗ No family board to update from. Join a board first, or pass: agy-family update --from https://<your-board>');
      process.exit(1);
    }
    console.log(`Updating agy-family (current v${CLI_VERSION_LABEL}) from ${updateSource} ...`);
    const upd = await runSelfUpdate({ baseUrl: updateSource, currentVersion: CLI_VERSION_LABEL, force: args.includes('--force') });
    if (upd.status === 'unavailable') {
      console.error(`✗ Could not read a valid client manifest from ${updateSource}/dl/manifest.json. Try again later.`);
      process.exit(1);
    }
    if (upd.untrusted) {
      console.error(`✗ v${localVersionLabel(upd.manifest.version, upd.manifest.build)} 没有车主的签名，没有安装。现在的版本照常使用，请告诉车主。\n  (${upd.error})`);
      process.exit(1);
    }
    if (upd.status === 'failed') {
      console.error(`✗ Update failed: ${upd.error}\n  The current build keeps running. To reinstall from scratch:\n  npm i -g --allow-remote=all ${updateSource}/dl/agy-family.tgz`);
      process.exit(1);
    }
    if (upd.status === 'up-to-date') {
      console.log(`✓ Already on the latest build (v${localVersionLabel(upd.manifest.version, upd.manifest.build)}).`);
    } else {
      console.log(`✓ Installed v${localVersionLabel(upd.manifest.version, upd.manifest.build)}.`);
    }
    console.log('\nRefreshing Antigravity hooks & /family skill...');
    const hookRes = spawnSync(process.execPath, [THIS_CLI_PATH, 'hook', 'on'], {
      stdio: 'inherit',
    });
    if (hookRes.status !== 0) {
      installAntigravityIntegration({ executable: process.execPath, cliPath: hookCliPath() });
    }
    const hosted = resolveHostEntry('');
    if (alsoDeploy) {
      if (!hosted) {
        console.log('\nℹ No hosted Cloudflare board found locally (skipping --server deploy).');
      } else {
        console.log('\nUpgrading hosted Cloudflare Workers board...');
        const depRes = spawnSync(process.execPath, [THIS_CLI_PATH, 'deploy'], { stdio: 'inherit' });
        if (depRes.status !== 0) process.exit(depRes.status || 1);
      }
    } else if (hosted) {
      console.log('\nℹ The hosted board is deployed from its Git repository (see LOCAL.md), not by this command.');
    }
    console.log('✓ agy-family CLI & hooks are up to date.');
    return;
  }

  if (cmd === 'deploy' || cmd === 'up') {
    const workerName = readFlag(args, '--name');
    const databaseName = readFlag(args, '--db-name');
    const databaseId = readFlag(args, '--db-id');
    const boardTitle = readFlag(args, '--title');
    const adminKey = readFlag(args, '--admin-key');
    const rotateKey = args.includes('--rotate-key');
    const dryRun = args.includes('--dry-run');
    const explicitSelf = args.includes('--self') || args.includes('--join-self');
    const explicitNoSelf = args.includes('--no-self');
    const explicitWizard = args.includes('--wizard');
    const noWizard = args.includes('--no-wizard') || args.includes('--yes');
    const noMaster = args.includes('--no-master');
    const noOpen = args.includes('--no-open');
    const explicitOpen = args.includes('--open');
    const noHook = args.includes('--no-hook');
    const explicitMember = readFlag(args, '--member');
    const explicitEmail = readFlag(args, '--email');
    const selfQuota = readFlag(args, '--quota');

    let joinSelf = explicitSelf;
    let selfEmail = explicitEmail;
    let selfName = explicitMember;
    let bindMasterAfter = explicitSelf && !noMaster;
    let openAfter = explicitOpen;

    const targetHostKey = workerName ? sanitizeWorkerName(workerName) : '';
    const existingHost = targetHostKey ? resolveHostEntry(targetHostKey) : resolveHostEntry('');
    const isFreshDeploy = !existingHost;
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const shouldRunWizard =
      !dryRun &&
      !noWizard &&
      isInteractiveTty &&
      (explicitWizard || (isFreshDeploy && !explicitSelf && !explicitNoSelf && !explicitEmail && !explicitMember));

    if (shouldRunWizard) {
      console.log('🚀 agy-family 首次部署向导（Cloudflare Workers + D1 免费层）');
      const candidates = await discoverLocalAccountCandidates();
      const picked = await pickAccountInteractive({
        title: '选择要绑定的家庭组管理员账号',
        candidates,
        allowSkip: true,
        skipLabel: '仅部署看板，暂不把本机加入成员',
      });
      if (picked.mode === 'cancel') {
        console.log('已取消部署。');
        return;
      }
      if (picked.mode === 'account') {
        joinSelf = true;
        selfEmail = picked.email;
        bindMasterAfter = !noMaster;
        const defaultName =
          (picked.email && picked.email.split('@')[0]) ||
          (() => {
            try {
              return userInfo().username || 'Owner';
            } catch {
              return 'Owner';
            }
          })();
        const enteredName = await promptText({
          message: '管理员显示名称',
          defaultValue: defaultName,
        });
        if (enteredName === null) {
          console.log('已取消部署。');
          return;
        }
        selfName = enteredName || defaultName;
      } else {
        joinSelf = false;
        bindMasterAfter = false;
      }
      openAfter = !noOpen;
    }

    if (!selfName) {
      selfName =
        (selfEmail && selfEmail.includes('@') ? selfEmail.split('@')[0] : '') ||
        (() => {
          try {
            return userInfo().username || 'Owner';
          } catch {
            return 'Owner';
          }
        })();
    }

    const res = await deployToCloudflare({
      packageRoot: PACKAGE_ROOT,
      workerName,
      databaseName,
      databaseId,
      boardTitle,
      adminKey,
      rotateKey,
      dryRun,
      version: CLI_VERSION,
    });

    if (dryRun) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(`\n✓ Deployed agy-family v${CLI_VERSION} to Cloudflare Workers + D1!`);
    console.log(`  Board URL  : ${res.url}`);
    if (res.secretUpdated) {
      console.log(`  Admin Key  : ${res.adminKey}`);
    } else {
      console.log(`  Admin Key  : ${redactAdminKeyDisplay(res.adminKey, false)}`);
    }
    console.log(`  D1 DB      : ${res.databaseName} (${res.databaseId})`);
    console.log(`  Host Saved : ${res.hostConfigPath}`);
    if (res.pricingSync?.ok) {
      console.log(`  Pricing    : synced ${res.pricingSync.count} model rates from ${res.pricingSync.source}`);
    }

    let createdManager = null;
    if (joinSelf) {
      const existingClient = getOrCreateClientConfig();
      const normExistingUrl = String(existingClient?.url || '').replace(/\/+$/, '');
      if (existingClient?.token && normExistingUrl === res.url) {
        console.log(`\n✓ This device is already joined to ${res.url} as "${existingClient.memberName || 'member'}".`);
        await runSyncOnce({ cfg: existingClient, dryRun: false, fullSync: false });
      } else {
        const overview = await adminApiRequest({
          url: res.url,
          adminKey: res.adminKey,
          path: '/api/admin/overview',
        });
        const existingMgr = (overview.members || []).find((m) => m.role === 'manager' && m.active);
        if (existingMgr) {
          createdManager = existingMgr;
          console.log(
            `\nℹ Family Manager "${existingMgr.name}" already exists on this board (skipped creating duplicate manager).`,
          );
          console.log(
            `  To invite another member, run: agy-family invite "<name>" --email "<gmail>"`,
          );
        } else {
          const created = await createMemberInvite({
            url: res.url,
            adminKey: res.adminKey,
            name: selfName,
            role: 'manager',
            email: selfEmail,
            quotaPct: selfQuota !== null && selfQuota !== undefined && selfQuota !== '' ? Number(selfQuota) : null,
          });
          createdManager = created.member || null;
          console.log(`\n✓ Created Family Manager "${created.member?.name || selfName}" — joining this device now...`);
          await performJoin({ rawInvite: created.inviteUri, noHook });
        }
      }

      if (bindMasterAfter) {
        console.log('');
        const targetEmail = selfEmail || createdManager?.email_address || readLocalActiveEmailHint()?.email || '';
        await bindMasterAccountLocally({
          emailAddress: targetEmail,
          boundSource: targetEmail ? 'explicit' : 'local',
          boardMgr: createdManager,
          targetUrl: res.url,
          targetKey: res.adminKey,
          probeLive: true,
        });
      }
    }

    if (openAfter) {
      try {
        const ticket = await requestWebLoginTicket({ url: res.url, adminKey: res.adminKey, ttlSec: 60 });
        if (ticket?.enterUrl && openUrlInSystemBrowser(ticket.enterUrl)) {
          console.log(`\n✓ Opened family board in your browser (auto-unlocked as Family Manager).`);
        }
      } catch {
        // Non-fatal if browser open or ticket fails on headless hosts.
      }
    }

    console.log('\nNext steps:');
    console.log('  Invite member : agy-family invite "Alice" --email "alice@gmail.com" --quota 20');
    console.log('  Open board    : agy-family open');
    if (!bindMasterAfter) {
      console.log('  Master quota  : agy-family master bind');
    }
    if (!joinSelf && !existingHost) {
      console.log('  Join yourself : agy-family deploy --self --member "YourName" --email "master@gmail.com"');
    }
    return;
  }

  if (cmd === 'devices' || cmd === 'health' || cmd === 'diagnose') {
    // Family manager views. `devices`: every member device, its build and anything that needs attention (same
    // rules as the board). `diagnose [name] [--request]`: recent errors and the detailed report of a member's
    // devices; --request asks those devices to upload a fresh report after their next turn.
    const hostCfg = resolveHostEntry(readFlag(args, '--group') || '');
    const url = hostCfg?.url || '';
    const adminKey = savedBoardCredentials(url, { host: hostCfg }).adminKey;
    if (!url || !adminKey) {
      console.error('This command is for the family manager: no hosted board with an admin key is linked on this machine.');
      process.exit(1);
    }
    const overview = await adminApiRequest({ url, adminKey, path: '/api/admin/overview' });
    const stable = overview.clientBuilds?.stable || '';
    const now = Date.now();
    const ago = (ts) => {
      if (!ts) return '从未';
      const mins = Math.max(0, Math.round((now - Number(ts)) / 60_000));
      return mins < 60 ? `${mins} 分钟前` : mins < 48 * 60 ? `${Math.round(mins / 60)} 小时前` : `${Math.round(mins / 1440)} 天前`;
    };
    const stageZh = { 'hook-pre': '对话开始时', 'hook-stop': '对话结束时', statusline: '状态栏', sync: '后台同步', update: '自动更新', launcher: '启动', notice: '公告', cli: '命令行', report: '诊断上报' };
    const active = (overview.members || []).filter((m) => m.active !== 0 && m.active !== false);
    const positional = args.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--group');
    const wanted = positional.join(' ').trim().toLowerCase();
    const chosen = wanted ? active.filter((m) => String(m.name || '').toLowerCase().includes(wanted) || m.id === wanted) : active;
    if (wanted && !chosen.length) {
      console.error(`没有找到名字里含“${positional.join(' ')}”的成员。成员：${active.map((m) => m.name).join('、')}`);
      process.exit(1);
    }

    if (cmd === 'diagnose' && args.includes('--request')) {
      if (!wanted) {
        console.error('请指定成员，例如：agy-family diagnose tpry --request');
        process.exit(1);
      }
      for (const m of chosen) {
        await adminApiRequest({ url, adminKey, path: `/api/admin/members/${encodeURIComponent(m.id)}/diagnose`, method: 'POST' });
        console.log(`✓ 已请求 ${m.name} 的设备上传详细诊断。对方下次使用反重力后几分钟内会在后台自动上传，无需任何操作。`);
      }
      console.log(`稍后运行：agy-family diagnose ${positional.join(' ')}`);
      return;
    }

    let attention = 0;
    console.log(`${overview.settings?.boardTitle || '家庭组'} — ${cmd === 'diagnose' ? '设备诊断' : '设备健康'}（${url}）${stable ? ` · 最新正式版 v${stable}` : ''}\n`);
    for (const m of chosen) {
      const devices = m.devices || [];
      const reqAt = Number(m.diagRequestedAt) || 0;
      console.log(`${m.name}${m.role === 'manager' ? ' [管理员]' : ''} · 份额 ${m.quota_pct ?? m.quotaPct ?? '自动'}%${reqAt ? ` · 已请求详细诊断（${ago(reqAt)}）` : ''}`);
      if (devices.length === 0) {
        attention += 1;
        console.log('  ⚠ 还没有任何设备加入（没装客户端或没执行 join）');
        continue;
      }
      for (const d of devices) {
        const a = assessClientDevice({ version: d.clientVersion, lastSeenAt: d.lastSeenAt, diag: d.diag, accountStatus: m.account_status }, { stableLabel: stable, now });
        const needs = ['old', 'bad', 'warn'].includes(a.state);
        if (needs) attention += 1;
        const mark = needs ? '⚠' : a.state === 'idle' ? '–' : '✓';
        console.log(`  ${mark} #${String(d.deviceId || '').slice(-4)} ${d.platform || '?'} · v${d.clientVersion || '?'}${d.diag?.channel === 'canary' ? ' (先行通道)' : ''} · 最近联络 ${ago(d.lastSeenAt)}${d.reportAt ? ` · 诊断报告 ${ago(d.reportAt)}` : ''}`);
        if (d.neverSynced) console.log('      - 这台设备还没有成功同步过，只上报了出错信息');
        for (const issue of a.issues) console.log(`      - ${issue.text}`);
        if (cmd !== 'diagnose') continue;
        const errs = Array.isArray(d.diag?.errs) ? d.diag.errs : [];
        if (errs.length) {
          console.log('      最近错误：');
          for (const e of errs) {
            console.log(`        ${new Date(e.at).toLocaleString()} · ${stageZh[e.stage] || e.stage}${e.code ? ` · ${e.code}` : ''} · ${e.msg}${Number(e.n) > 1 ? `（×${e.n}）` : ''}`);
            for (const frame of e.st || []) console.log(`          ${frame}`);
          }
        }
        if (d.reportAt) {
          try {
            const rep = await adminApiRequest({ url, adminKey, path: `/api/admin/devices/${encodeURIComponent(m.id)}/${encodeURIComponent(d.deviceId)}/report` });
            console.log(`      详细诊断（上传于 ${new Date(rep.reportAt).toLocaleString()}）：`);
            console.log(JSON.stringify(rep.report, null, 2).split('\n').map((l) => `        ${l}`).join('\n'));
          } catch (err) {
            console.log(`      （读取详细诊断失败：${err?.message || err}）`);
          }
        }
      }
    }
    if (cmd === 'diagnose') {
      console.log(`\n需要更多信息时：agy-family diagnose ${wanted ? positional.join(' ') : '<成员名>'} --request（对方无需操作）`);
    } else {
      console.log(attention ? `\n有 ${attention} 处需要留意。查看某位成员的错误详情：agy-family diagnose <成员名>` : '\n全部正常。');
    }
    return;
  }

  if (cmd === 'invite') {
    const valueFlags = new Set(['--email', '--quota', '--role', '--color', '--url', '--admin-key', '--group', '--host']);
    const pos = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (valueFlags.has(a)) {
        i += 1;
        continue;
      }
      if (a.startsWith('--')) continue;
      pos.push(a);
    }
    const memberName = pos.join(' ').trim();
    if (!memberName) {
      console.error('Usage: agy-family invite <name> [--group <group>] [--email <gmail>] [--quota <pct>] [--role member|manager]');
      process.exit(1);
    }
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host');
    const hostCfg = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    if (groupSelector && !hostCfg) {
      console.error(`Hosted family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
      process.exit(1);
    }
    const urlOverride = readFlag(args, '--url');
    const url = urlOverride || hostCfg?.url || '';
    const adminKey = readFlag(args, '--admin-key') || savedBoardCredentials(url, { host: hostCfg }).adminKey ||
      (!urlOverride && !groupSelector ? process.env.AGY_FAMILY_ADMIN_KEY : '');
    if (!url || !adminKey) {
      console.error(
        'No hosted board configured locally. Run "agy-family deploy" first, or link an existing board with:\n  agy-family host link --url <https://...> --admin-key <adm_...>',
      );
      process.exit(1);
    }
    const email = readFlag(args, '--email');
    const quotaRaw = readFlag(args, '--quota');
    const role = readFlag(args, '--role') || 'member';
    const color = readFlag(args, '--color');
    const asJson = args.includes('--json');

    const res = await createMemberInvite({
      url,
      adminKey,
      name: memberName,
      role,
      email,
      quotaPct: quotaRaw !== null && quotaRaw !== undefined && quotaRaw !== '' ? Number(quotaRaw) : null,
      color,
    });
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const m = res.member || {};
    console.log(`✓ Created ${m.role === 'manager' ? 'Family Manager' : 'member'} "${m.name || memberName}" on ${url}`);
    if (m.emailHint) console.log(`  Bound Google Email : ${m.emailHint} (SHA-256 account binding)`);
    if (m.quotaPct != null) {
      console.log(
        m.quotaPct === 0
          ? '  Quota Share        : 0% (web-only / no Antigravity pool share)'
          : `  Quota Share        : ${m.quotaPct}%`,
      );
    }
    console.log('\nOption 1 — Paste into Antigravity / AI chat (recommended for non-technical or Windows members):');
    console.log(`  帮我安装并加入 Antigravity 家庭组看板：先确认本机 Node.js >= 22.13，并确认 Antigravity 登录的是家庭组账号；然后先执行 ${res.installCommand} ，再执行 ${res.joinOnlyCommand} ；完成后在 Antigravity 里发一条消息，再跑一次 agy-family status 确认同步正常。`);
    console.log('\nOption 2 — Run directly in terminal (Windows / macOS / Linux):');
    console.log(`  ${res.installCommand}`);
    console.log(`  ${res.joinOnlyCommand}`);
    console.log('\nThen open the web board anytime with: agy-family open');
    console.log('\nRaw invite code:');
    console.log(`  ${res.inviteUri}`);
    return;
  }

  if (cmd === 'master') {
    const action = (args[1] || 'status').toLowerCase();
    const urlOverride = readFlag(args, '--url');
    const adminKeyOverride = readFlag(args, '--admin-key');
    const groupSelector = readFlag(args, '--group') || readFlag(args, '--host');
    const host = groupSelector ? resolveHostEntry(groupSelector) : resolveHostEntry('');
    if (groupSelector && !host) {
      console.error(`Hosted family group not found: "${groupSelector}". Run "agy-family ls" to see all family groups.`);
      process.exit(1);
    }
    const targetUrl = urlOverride || host?.url || '';
    const targetKey = adminKeyOverride || savedBoardCredentials(targetUrl, { host }).adminKey;

    if (action === 'unlink' || action === 'remove' || action === 'clear') {
      const sl = uninstallStatusLineTap();
      const removed = removeMasterConfig();
      console.log(`✓ Local master subscription binding: ${removed ? 'removed' : 'not configured'}.`);
      if (sl.restored) {
        console.log(`✓ Antigravity statusLine: ${sl.hadChained ? 'restored previous statusLine command' : 'removed capture hook'}.`);
      }
      return;
    }

    if (urlOverride && !targetKey) throw new Error('No admin key for this board. Link it or pass --admin-key.');

    if (action === 'set') {
      if (!targetUrl || !targetKey) {
        console.error('No hosted board configured. Run "agy-family host link --url <...> --admin-key <...>" or pass --url and --admin-key.');
        process.exit(1);
      }
      const g5 = readFlag(args, '--gemini-5h');
      const gw = readFlag(args, '--gemini-weekly');
      const tp5 = readFlag(args, '--3p-5h') || readFlag(args, '--claude-5h');
      const tpw = readFlag(args, '--3p-weekly') || readFlag(args, '--claude-weekly');
      const tier = readFlag(args, '--tier') || 'Google AI Ultra';
      const label = readFlag(args, '--label') || '';
      const payload = {
        planTier: normalizePlanTier(tier),
        accountLabel: label,
        source: 'manual',
        observedAt: Date.now(),
        ...(g5 !== '' ? { gemini5hPct: Number(g5) } : {}),
        ...(gw !== '' ? { geminiWeeklyPct: Number(gw) } : {}),
        ...(tp5 !== '' ? { thirdParty5hPct: Number(tp5) } : {}),
        ...(tpw !== '' ? { thirdPartyWeeklyPct: Number(tpw) } : {}),
      };
      const res = await pushMasterQuotaToServer({ url: targetUrl, adminKey: targetKey, quota: payload });
      console.log(`✓ Updated master subscription quota -> ${formatMasterQuotaLine(res.masterSubscriptionQuota)}`);
      return;
    }

    if (action === 'sync') {
      if (!targetUrl || !targetKey) {
        console.error('No hosted board configured. Run "agy-family deploy" or "agy-family host link --url <...> --admin-key <...>".');
        process.exit(1);
      }
      const mCfg = readMasterConfig();
      if (!mCfg) {
        console.error('No master account bound yet. Run "agy-family master bind".');
        process.exit(1);
      }
      const res = await runMasterQuotaSync({
        quiet: args.includes('--quiet'),
        urlOverride: targetUrl,
        adminKeyOverride: targetKey,
        refresh: args.includes('--refresh') || args.includes('--refresh-quota'),
        noProbe: args.includes('--no-probe'),
      });
      if (!res) process.exit(1);
      return;
    }

    if (action === 'bind') {
      const explicitEmail = readFlag(args, '--email').trim().toLowerCase();
      let emailHash = '';
      let emailAddress = '';
      let maskedEmail = '';
      let boundSource = '';
      let boardMgr = null;

      if (targetUrl && targetKey) {
        try {
          const ov = await adminApiRequest({ url: targetUrl, adminKey: targetKey, path: '/api/admin/overview', timeoutMs: 8_000 });
          boardMgr = (ov.members || []).find((m) => m.role === 'manager' && m.active) || null;
        } catch {
          boardMgr = null;
        }
      }

      if (explicitEmail) {
        emailHash = hashEmailSha256(explicitEmail);
        emailAddress = explicitEmail;
        maskedEmail = maskEmailHint(explicitEmail);
        boundSource = 'explicit';
      } else if (process.stdin.isTTY && process.stdout.isTTY && !args.includes('--yes') && !args.includes('--no-wizard')) {
        const localCandidates = await discoverLocalAccountCandidates();
        const merged = [];
        const seen = new Set();
        const mgrEmail = String(boardMgr?.email_address || '').trim().toLowerCase();
        if (mgrEmail && mgrEmail.includes('@')) {
          seen.add(mgrEmail);
          const localMatch = localCandidates.find((c) => c.email === mgrEmail);
          merged.push({
            email: mgrEmail,
            sourceLabel: localMatch
              ? `看板管理员 · ${localMatch.sourceLabel}`
              : `看板管理员 "${boardMgr?.name || 'Master'}"`,
          });
        }
        for (const c of localCandidates) {
          if (seen.has(c.email)) continue;
          seen.add(c.email);
          merged.push({ email: c.email, sourceLabel: c.sourceLabel });
        }
        const picked = await pickAccountInteractive({
          title: '选择要绑定的家庭组主号邮箱',
          candidates: merged,
          allowSkip: false,
        });
        if (picked.mode === 'cancel') {
          console.log('已取消绑定。');
          return;
        }
        if (picked.mode === 'account' && picked.email) {
          emailAddress = picked.email;
          emailHash = hashEmailSha256(picked.email);
          maskedEmail = maskEmailHint(picked.email);
          boundSource = picked.email === mgrEmail ? 'board-manager' : 'explicit';
        }
      } else if (boardMgr && (boardMgr.expected_email_hash || boardMgr.email_address)) {
        emailAddress = String(boardMgr.email_address || '').trim().toLowerCase();
        emailHash = String(boardMgr.expected_email_hash || (emailAddress ? hashEmailSha256(emailAddress) : '')).trim().toLowerCase();
        maskedEmail = String(boardMgr.email_hint || (emailAddress ? maskEmailHint(emailAddress) : '')).trim();
        boundSource = 'board-manager';
      } else {
        const detected = readLocalActiveEmailHint();
        if (detected) {
          emailHash = detected.emailHash;
          emailAddress = detected.email || '';
          maskedEmail = detected.maskedEmail;
          boundSource = detected.source || 'local';
        }
      }

      await bindMasterAccountLocally({
        emailAddress,
        emailHash,
        maskedEmail,
        boundSource,
        boardMgr,
        targetUrl,
        targetKey,
        probeLive: true,
      });
      return;
    }

    // Default: `agy-family master status`
    const mCfg = readMasterConfig();
    const tapStatus = inspectStatusLineTap();
    const localNow = readLocalActiveEmailHint();
    console.log('Master Subscription Quota Status (100% Standalone · Zero Secrets):');
    if (mCfg) {
      const mDisp = mCfg.emailAddress || mCfg.maskedEmail || '(any active agy account)';
      console.log(`  Bound Account : ${mDisp}`);
      if (localNow) {
        const matchStr =
          !mCfg.emailHash
            ? ''
            : localNow.emailHash === mCfg.emailHash
              ? ' (✓ matches Master)'
              : ' (≠ Master — protected from overwrite)';
        console.log(`  Local CLI Now : ${localNow.email || localNow.maskedEmail}${matchStr}`);
      }
      console.log(
        `  Quota Capture : ${tapStatus.installed ? `active (${tapStatus.chained ? 'chained with existing statusLine' : 'standalone'})` : 'not installed (run "agy-family master bind")'}`,
      );
      console.log(`  Config File   : ${masterConfigPath()}`);
      const localQ = extractLocalSubscriptionQuota({ masterConfig: mCfg });
      if (localQ) {
        const g5 = localQ.buckets['gemini-5h']?.remainingFraction;
        const gw = localQ.buckets['gemini-weekly']?.remainingFraction;
        const c5 = localQ.buckets['3p-5h']?.remainingFraction;
        const cw = localQ.buckets['3p-weekly']?.remainingFraction;
        console.log(
          `  Local Cache   : ${localQ.planTier ? `${localQ.planTier} · ` : ''}Gemini 5h ${g5 !== undefined ? `${Math.round(g5 * 100)}%` : '—'} · wk ${gw !== undefined ? `${Math.round(gw * 100)}%` : '—'} | Claude 5h ${c5 !== undefined ? `${Math.round(c5 * 100)}%` : '—'} · wk ${cw !== undefined ? `${Math.round(cw * 100)}%` : '—'}`,
        );
      } else {
        console.log('  Local Cache   : waiting for next `agy` turn (or run `agy-family sync --refresh-quota`)');
      }
    } else {
      console.log('  Bound Account : none');
      console.log('  Quick setup   : agy-family master bind [--email master@gmail.com]');
    }
    if (targetUrl && targetKey) {
      try {
        const ov = await adminApiRequest({ url: targetUrl, adminKey: targetKey, path: '/api/admin/overview', timeoutMs: 8_000 });
        const line = formatMasterQuotaLine(ov.masterSubscriptionQuota);
        console.log(`  Live Board    : ${line || 'not synced yet'}`);
      } catch (err) {
        console.log(`  Live Board    : unreachable (${err.message})`);
      }
    }
    return;
  }

  if (cmd === 'host') {
    const action = (args[1] || 'show').toLowerCase();
    const revealKey = args.includes('--reveal-key');
    if (action === 'ls' || action === 'list') {
      const reg = readHostsRegistry();
      if (args.includes('--json')) {
        console.log(
          JSON.stringify(
            {
              ...reg,
              hosts: (reg.hosts || []).map((h) => redactHostForJson(h, revealKey)),
            },
            null,
            2,
          ),
        );
        return;
      }
      if (reg.hosts.length === 0) {
        console.log('No hosted boards configured on this machine yet.');
        console.log('  Deploy a free Cloudflare board : agy-family deploy --self');
        console.log('  Or link an existing board      : agy-family host link --url <https://...> --admin-key <adm_...>');
        return;
      }
      console.log(`Hosted Family Groups (${reg.hosts.length}) — Registry: ${hostsRegistryPath()}`);
      reg.hosts.forEach((h, idx) => {
        const star = h.id === reg.active ? '★' : ' ';
        const tag = h.id === reg.active ? ' [active]' : '';
        console.log(`  [${idx + 1}] ${star} ${h.id}  (${h.boardTitle || 'Antigravity 家庭组'})${tag}`);
        console.log(`        URL    : ${h.url || '(unknown)'}`);
        console.log(`        Infra  : ${h.provider || 'cloudflare'}${h.workerName ? ` · Worker: ${h.workerName}` : ''}${h.databaseName ? ` · D1: ${h.databaseName}` : ''}`);
      });
      console.log('\nSwitch active family group: agy-family host use <name|index>');
      return;
    }
    if (action === 'use' || action === 'switch') {
      const selector = args[2] || '';
      if (!selector) {
        console.error('Usage: agy-family host use <group-name|index|url>');
        process.exit(1);
      }
      const switched = setActiveHost(selector);
      if (!switched) {
        console.error(`Hosted family group not found: "${selector}". Run "agy-family host ls" to view saved family groups.`);
        process.exit(1);
      }
      console.log(`✓ Switched active family group -> ${switched.entry.id} (${switched.entry.boardTitle || 'Antigravity 家庭组'})`);
      console.log(`  Board URL : ${switched.entry.url}`);
      return;
    }
    if (action === 'link') {
      const url = readFlag(args, '--url').replace(/\/+$/, '');
      const adminKey = readFlag(args, '--admin-key');
      if (!url || !adminKey) {
        console.error(
          'Usage: agy-family host link --url <https://...> --admin-key <adm_...> [--name <alias>] [--db-name <db>] [--db-id <uuid>] [--title <title>]',
        );
        process.exit(1);
      }
      const explicitName = readFlag(args, '--name');
      const existing = resolveHostEntry(explicitName || url) || {};
      const entryId = explicitName ? sanitizeWorkerName(explicitName) : deriveHostEntryId({ ...existing, url });
      const workerName = explicitName
        ? sanitizeWorkerName(explicitName)
        : existing.workerName || (url.includes('.workers.dev') ? entryId : '');
      const databaseName = readFlag(args, '--db-name') || existing.databaseName || (workerName ? `${workerName}-db` : '');
      const databaseId = readFlag(args, '--db-id') || existing.databaseId || '';
      const boardTitle = readFlag(args, '--title') || existing.boardTitle || 'Antigravity 家庭组';
      const saved = upsertHostEntry(
        {
          id: entryId,
          name: entryId,
          provider: url.includes('.workers.dev') || databaseId ? 'cloudflare' : 'self-hosted',
          ...(workerName ? { workerName } : {}),
          ...(databaseName ? { databaseName } : {}),
          ...(databaseId ? { databaseId } : {}),
          url,
          adminKey,
          boardTitle,
          version: CLI_VERSION,
          linkedAt: Date.now(),
        },
        { setActive: true },
      );
      console.log(`✓ Linked hosted board "${saved.entry.id}" -> ${url}`);
      console.log(`  Saved to : ${saved.hostsRegistryPath} (chmod 600, active)`);
      console.log('  You can now run "agy-family ls", "agy-family open", or "agy-family invite <name>".');
      return;
    }
    if (action === 'unlink' || action === 'remove') {
      const selector = args[2] && !args[2].startsWith('--') ? args[2] : '';
      const res = removeHostEntry(selector);
      if (!res.removed) {
        console.log(selector ? `Hosted family group not found: "${selector}".` : 'Local host config: not configured.');
        return;
      }
      console.log(`✓ Unlinked hosted family group "${res.removed.id}"${res.removed.url ? ` (${res.removed.url})` : ''}.`);
      if (res.nextActive) {
        console.log(`  Active family group is now: ${res.nextActive.id} (${res.nextActive.url})`);
      }
      return;
    }
    const selector = action !== 'show' && !action.startsWith('--') ? args[1] : '';
    const reg = readHostsRegistry();
    const cfg = selector ? resolveHostEntry(selector) : resolveHostEntry('');
    if (!cfg) {
      if (selector) {
        console.error(`Hosted family group not found: "${selector}". Run "agy-family host ls" to view saved family groups.`);
        process.exit(1);
      }
      console.log('No hosted board configured on this machine yet.');
      console.log('  Deploy a free Cloudflare board : agy-family deploy --self');
      console.log('  Or link an existing board      : agy-family host link --url <https://...> --admin-key <adm_...>');
      return;
    }
    if (args.includes('--json')) {
      console.log(JSON.stringify(redactHostForJson(cfg, revealKey), null, 2));
      return;
    }
    console.log(`Hosted Family Group${reg.hosts.length > 1 ? ` (${cfg.id === reg.active ? 'active' : 'saved'}, ${reg.hosts.length} total)` : ''}:`);
    console.log(`  Name / ID  : ${cfg.id || cfg.workerName || 'agy-family'}`);
    console.log(`  Provider   : ${cfg.provider || 'cloudflare'}`);
    console.log(`  Board URL  : ${cfg.url || '(unknown)'}`);
    console.log(`  Admin Key  : ${redactAdminKeyDisplay(cfg.adminKey, revealKey)}`);
    if (cfg.workerName) console.log(`  Worker     : ${cfg.workerName}`);
    if (cfg.databaseName) console.log(`  D1 DB      : ${cfg.databaseName}${cfg.databaseId ? ` (${cfg.databaseId})` : ''}`);
    console.log(`  Config     : ${hostConfigPath()}`);
    if (cfg.url && cfg.adminKey) {
      try {
        const ov = await adminApiRequest({ url: cfg.url, adminKey: cfg.adminKey, path: '/api/admin/overview', timeoutMs: 8_000 });
        const activeMembers = (ov.members || []).filter((m) => m.active);
        console.log(`  Members    : ${activeMembers.length}/6 (${activeMembers.map((m) => m.name).join(', ') || 'none'})`);
      } catch {
        // Offline or unreachable — skip live count quietly.
      }
    }
    if (reg.hosts.length > 1) {
      console.log('  All Groups : run "agy-family ls" or "agy-family host ls"');
    }
    return;
  }

  if (cmd === 'serve') {
    const portStr = readFlag(args, '--port');
    const hostStr = readFlag(args, '--host');
    const dbStr = readFlag(args, '--db');
    const keyStr = readFlag(args, '--admin-key');
    const titleStr = readFlag(args, '--title');
    const publicUrlStr = readFlag(args, '--public-url');
    // Only here: loading the board server took nearly half of every hook's start-up time.
    const { startNodeServer } = await import('../../server-node/src/server.mjs');
    const inst = await startNodeServer({
      ...(portStr ? { port: Number(portStr) } : {}),
      ...(hostStr ? { host: hostStr } : {}),
      ...(dbStr ? { dbPath: dbStr } : {}),
      ...(keyStr ? { adminKey: keyStr } : {}),
      ...(publicUrlStr ? { publicBaseUrl: publicUrlStr } : {}),
      ...(titleStr ? { envDefaults: { boardTitle: titleStr } } : {}),
    });
    const displayUrl = publicUrlStr || `http://${inst.host === '0.0.0.0' ? '127.0.0.1' : inst.host}:${inst.port}`;
    console.log(`agy-family server listening on http://${inst.host}:${inst.port}`);
    console.log(`Board URL : ${displayUrl}`);
    console.log(`Admin Key : ${inst.adminKey}${inst.generatedAdminKey ? ' (auto-generated)' : ''}`);
    console.log(`Invite    : agy-family invite "Alice" --url ${displayUrl} --admin-key ${inst.adminKey}`);
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  recordClientError(process.argv[2] === 'hook-run' ? (process.argv[3] === 'stop' ? 'hook-stop' : process.argv[3] === 'statusline' ? 'statusline' : 'hook-pre') : 'cli', err);
  if (process.argv[2] === 'hook-run') {
    if (process.argv[3] !== 'statusline') process.stdout.write('{}');
    return;
  }
  console.error(`Error: ${err?.message || err}`);
  process.exit(1);
});
