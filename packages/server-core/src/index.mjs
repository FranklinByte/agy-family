import { deviceVersionReports } from './version-reports.mjs';
import { USAGE_SOURCES } from '../../core/src/usage-sources.mjs';
// Framework-free Web Standard Fetch API server shared across Cloudflare Workers (D1)
// and Docker / Node.js (built-in node:sqlite).

import {
  HttpError,
  htmlRes,
  isHttpsRequest,
  jsonRes,
  readJsonBody,
  resolveEffectiveMinClientVersion,
  safeDecodeURIComponent,
  SERVER_VERSION,
} from './http-utils.mjs';
import { handleAdminRoute } from './routes/admin.mjs';
import { createAuthHelpers, handleAuthRoute } from './routes/auth.mjs';
import { handleSyncRoute } from './routes/sync.mjs';
import { checkLatestRelease } from './release-check.mjs';
import { handleClientDownloadRoute, sharedClientBuilds } from './client-download.mjs';
import { ackNotices, listNotices, loadNoticeSummary, recordNoticeViews, resolveNoticeMember } from './notices.mjs';
import { ensureSchema } from './schema.mjs';
import { hideSeatHandOver } from './seat-transfer.mjs';
import { loadSelfChecks, withoutSuspects } from './self-check.mjs';
import { incidentSummary } from './stats/account-incidents.mjs';
import { quotaEvidenceSummary } from './stats/quota-audit.mjs';
import { dailyCheckSummary } from './stats/quota-daily-check.mjs';
import { SERVER_READER_DEVICE } from './stats/quota-timeline.mjs';
import {
  buildBoardCsv,
  buildBoardPayload,
  buildMemberDetailPayload,
  checkOfflineMembersAndAlert,
  evaluateQuotaProgress,
  getPeriodWindow,
  loadSettings,
  resolveFamilyQuotas,
  syncServerPricingCache,
} from './stats.mjs';
import { FAVICON_SVG, renderDashboardHtml } from './ui.mjs';

export { SERVER_VERSION };

// Addresses are for the owner, masked ones too: names here are the beginning of an address, so `al***@gmail.com` next to
// the name gave the whole of it to anyone who opened the board (2026-12-25).
const NO_EMAIL = Object.freeze({ email: '', emailHint: '' });
const withoutAccount = (quota) => (quota ? { ...quota, accountLabel: '' } : quota);

export function createApp({
  db,
  adminKey = '',
  publicBaseUrl = '',
  envDefaults = {},
  runtime = 'node',
  serverVersion = SERVER_VERSION,
  fetchFn = globalThis.fetch,
  nowFn = () => Date.now(),
  autoMigrate = true,
  authRateLimit = { maxFailures: 5, windowMs: 120_000, lockMs: 60_000 },
  // Keeps a promise running after the response was sent (Workers: `ctx.waitUntil`). Optional.
  defer = null,
  // Told about unexpected errors (not the 4xx HttpErrors) so a self-hosted server can log them. Optional.
  onError = null,
} = {}) {
  let migrated = false;
  const auth = createAuthHelpers({ db, adminKey, publicBaseUrl, authRateLimit });
  const ctx = { db, adminKey, publicBaseUrl, envDefaults, runtime, serverVersion, fetchFn, auth, defer };

  async function initIfNeeded() {
    if (autoMigrate && !migrated) {
      await ensureSchema(db);
      migrated = true;
    }
  }

  return async function fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const reqIsHttps = isHttpsRequest(request, url, publicBaseUrl);
    const withTransportHeaders = (res) => {
      if (reqIsHttps && res && res.headers && !res.headers.has('Strict-Transport-Security')) {
        try {
          res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
        } catch {
          // Ignore immutable header sets on synthetic responses.
        }
      }
      return res;
    };

    if (request.method === 'OPTIONS') {
      if (path.startsWith('/api/admin/') || path.startsWith('/api/auth/')) {
        return withTransportHeaders(new Response(null, { status: 204 }));
      }
      // No body with a 204: Response refuses one, and every preflight ended as a server error.
      const { headers } = jsonRes({ ok: true });
      headers.delete('Content-Type');
      return withTransportHeaders(new Response(null, { status: 204, headers }));
    }

    await initIfNeeded();
    const now = nowFn();

    const handleRequest = async () => {
      // Health check
      if (request.method === 'GET' && path === '/health') {
        return jsonRes({ ok: true, version: serverVersion, runtime, time: now });
      }

      // Lightweight isolate-cached latest release check (zero D1 writes)
      if (request.method === 'GET' && path === '/api/release/latest') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const force = url.searchParams.get('force') === '1' && Boolean(access.viewer?.isAdmin);
        const rel = await checkLatestRelease({
          currentVersion: serverVersion,
          fetchFn,
          now,
          force,
          disabled: Boolean(envDefaults.disableUpdateCheck),
        });
        const isAdmin = Boolean(access.viewer?.isAdmin);
        const hookUrl = isAdmin ? String(settings.deployHookUrl || '').trim() : '';
        let deployHookHost = '';
        if (hookUrl) {
          try {
            deployHookHost = new URL(hookUrl).hostname;
          } catch {}
        }
        return jsonRes(
          {
            ...rel,
            runtime,
            ...(isAdmin ? { deployHookConfigured: Boolean(hookUrl), deployHookHost } : {}),
          },
          200,
          {},
          { allowCors: settings.boardAccessMode !== 'cli-only' },
        );
      }

      // Family's own client build (tarball + manifest), relayed from its GitHub Release assets
      const downloadRes = await handleClientDownloadRoute({
        request,
        path,
        now,
        repo: envDefaults.clientReleaseRepo,
        fetchFn,
      });
      if (downloadRes) return downloadRes;

      // Favicon (SVG icon served at both /favicon.svg and /favicon.ico)
      if (request.method === 'GET' && (path === '/favicon.svg' || path === '/favicon.ico')) {
        return new Response(FAVICON_SVG, {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      const authRes = await handleAuthRoute({ request, url, path, now, ctx });
      if (authRes) return authRes;

      // Dashboard Shell HTML
      // `/notices` is the same page; the script opens the notices list when it sees that address.
      if (request.method === 'GET' && (path === '/' || path === '/notices')) {
        const settings = await loadSettings(db, envDefaults);
        return htmlRes(renderDashboardHtml({ boardTitle: settings.boardTitle }));
      }

      // Board JSON
      if (request.method === 'GET' && path === '/api/board') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const board = await buildBoardPayload(db, { period, from, to, source, envDefaults, now });
        const payload = { ...board, serverVersion, viewer: access.viewer };
        try {
          // Newest stable client build, so the page can mark devices that are behind. Cached; never waits.
          const builds = await sharedClientBuilds({ db, repo: envDefaults.clientReleaseRepo, fetchFn, now, defer });
          if (builds) payload.clientBuilds = { stable: builds.stable, stableSince: builds.stableSince || null };
        } catch {
          // Optional.
        }
        try {
          payload.notices = await loadNoticeSummary(db, { memberId: access.viewer?.memberId || '', now });
        } catch {
          // Notices are optional; the board must render even if they cannot be read.
        }
        const effectiveMinClientVersion = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (effectiveMinClientVersion && access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId)) {
          const reports = await deviceVersionReports(db, effectiveMinClientVersion, access.viewer.isAdmin ? null : access.viewer.memberId);
          payload.members = board.members.map(m => reports.has(m.id) ? {
            ...m, updateDeviceCount: reports.get(m.id).filter(d => ['blocked', 'update'].includes(d.status)).length,
          } : m);
        }
        // 自检: the signed-in member's own devices; everyone's for the owner (self-check.mjs).
        if (access.viewer?.isAdmin || access.viewer?.memberId) {
          try {
            payload.selfChecks = await loadSelfChecks(db, { memberId: access.viewer.isAdmin ? null : access.viewer.memberId, stable: payload.clientBuilds?.stable || '', now });
          } catch {
            // Optional.
          }
        }
        // Unclaimed quota drops written down as evidence (quota-audit.mjs): the owner's board raises a banner.
        if (access.viewer?.isAdmin) {
          try {
            payload.quotaEvidence = await quotaEvidenceSummary(db);
          } catch {
            // Optional.
          }
          try {
            // When the server last read the quota itself: the owner is told if it stops (the sign-in may have run out).
            const r = await db.get('SELECT MAX(observed_at) AS at FROM quota_reading_log WHERE device_id = ?', [SERVER_READER_DEVICE]);
            if (Number(r?.at)) payload.serverReaderAt = Number(r.at);
          } catch {
            // Optional.
          }
          try {
            payload.accountIncident = await incidentSummary(db);
            payload.dailySuspect = await dailyCheckSummary(db);
          } catch {
            // Optional.
          }
        }
        // Risk flags are for the owner to look into, not something every visitor of the board sees.
        if (!access.viewer?.isAdmin) {
          // Visitors get the country only, never an address (masked or not).
          payload.members = payload.members.map((m) => ({ ...m, integrityFlags7d: 0, lastIp: '', lastMaskedIp: '', lastCity: '', ...NO_EMAIL }));
          payload.masterSubscriptionQuota = withoutAccount(payload.masterSubscriptionQuota);
          // Nor that a seat changed hands (seat-transfer.mjs).
          payload.members = hideSeatHandOver(payload.members);
          if (payload.summary) payload.summary = { ...payload.summary, integrityFlags7d: 0 };
          return jsonRes(withoutSuspects(payload), 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
        }
        return jsonRes(payload, 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
      }

      // Family notices: written by the admin, readable by anyone who can open the board
      if (request.method === 'GET' && path === '/api/notices') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        return jsonRes({ notices: await listNotices(db, { memberId: access.viewer?.memberId || '', now }) }, 200, {}, { allowCors: false });
      }

      // The board reports what a visitor did with notices: `seen` (it was on their screen) and `ack` ("do not
      // show again"). Both are stored for the signed-in member, or for the member the visitor says they are
      // (`me`, picked from the member list on a board anyone can open); otherwise the browser alone remembers.
      if (request.method === 'POST' && (path === '/api/notices/ack' || path === '/api/notices/seen')) {
        if (request.headers.get('X-Requested-With') !== 'agy-family') {
          return jsonRes({ error: 'Cross-site request blocked.' }, 403, {}, { allowCors: false });
        }
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const body = await readJsonBody(request, 16 * 1024);
        const memberId = await resolveNoticeMember(db, access.viewer?.memberId || '', body?.me);
        // Without a sign-in it is only what the visitor says: kept, but marked as such.
        const claimed = !access.viewer?.memberId;
        if (path === '/api/notices/seen') {
          const seen = await recordNoticeViews(db, memberId, body?.ids, now, { claimed });
          return jsonRes({ ok: true, stored: Boolean(memberId), seen }, 200, {}, { allowCors: false });
        }
        const acked = await ackNotices(db, memberId, body?.ids, now, { claimed });
        return jsonRes({ ok: true, stored: Boolean(memberId), acked }, 200, {}, { allowCors: false });
      }

      // Board CSV Settlement Export
      if (request.method === 'GET' && path === '/api/board/export.csv') {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        // The settlement export is the owner's tool; members read the board itself.
        if (!access.viewer?.isAdmin) return jsonRes({ error: 'Only the family admin can export the board.' }, 403, {}, { allowCors: false });
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'cycle';
        const source = USAGE_SOURCES.includes(url.searchParams.get('source'))
          ? url.searchParams.get('source')
          : 'all';
        const board = await buildBoardPayload(db, { period, from, to, source, envDefaults, now });
        const csv = buildBoardCsv(board);
        const fileTag = period === 'custom' && board.window ? `${board.window.fromDate}_${board.window.toDate}` : period;
        return new Response(csv, {
          status: 200,
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="agy-family-${fileTag}.csv"`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }

      // Per-Member Drill-Down Detail
      const boardMemberMatch = path.match(/^\/api\/board\/member\/([^/]+)$/);
      if (request.method === 'GET' && boardMemberMatch) {
        const settings = await loadSettings(db, envDefaults);
        const access = await auth.requireBoardAccess(request, url, settings, now);
        if (!access.ok) return access.response;
        const memberId = safeDecodeURIComponent(boardMemberMatch[1]);
        const from = (url.searchParams.get('from') || '').trim();
        const to = (url.searchParams.get('to') || '').trim();
        const rawPeriod = url.searchParams.get('period');
        const period = ['today', 'yesterday', '7d', 'cycle', '30d', 'custom'].includes(rawPeriod)
          ? rawPeriod
          : from
            ? 'custom'
            : 'today';
        const detail = await buildMemberDetailPayload(db, memberId, { period, from, to, envDefaults, now });
        if (!detail) return jsonRes({ error: 'Member not found.' }, 404, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
        const effectiveMin = resolveEffectiveMinClientVersion(settings.minClientVersion);
        if (access.viewer.authenticated && (access.viewer.isAdmin || access.viewer.memberId === memberId)) {
          detail.versionReports = (await deviceVersionReports(db, effectiveMin, memberId)).get(memberId) || [];
          if (!effectiveMin || !detail.versionReports.some((r) => r.status === 'blocked')) {
            detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
          }
        } else {
          detail.recentIntegrityEvents = detail.recentIntegrityEvents.filter((e) => e.kind !== 'version.blocked');
        }
        if (!access.viewer?.isAdmin) {
          detail.recentIntegrityEvents = [];
          detail.devices = (detail.devices || []).map((dev) => ({ ...dev, ip: '', maskedIp: '', city: '' }));
          Object.assign(detail, NO_EMAIL);
        }
        const shownDetail = access.viewer?.isAdmin ? detail : withoutSuspects(hideSeatHandOver(detail));
        return jsonRes({ ...shownDetail, serverVersion: SERVER_VERSION }, 200, {}, { allowCors: settings.boardAccessMode !== 'cli-only' });
      }

      const syncRes = await handleSyncRoute({ request, url, path, now, ctx });
      if (syncRes) return syncRes;

      const adminRes = await handleAdminRoute({ request, url, path, now, ctx });
      if (adminRes) return adminRes;

      return jsonRes({ error: 'Not found.' }, 404);
    };

    try {
      return withTransportHeaders(await handleRequest());
    } catch (err) {
      if (err instanceof HttpError) {
        const allowCors = !path.startsWith('/api/admin/') && !path.startsWith('/api/auth/');
        return withTransportHeaders(jsonRes({ error: err.message }, err.status, {}, { allowCors }));
      }
      if (typeof onError === 'function') {
        try {
          onError(err, { method: request.method, path });
        } catch {
          // A logging failure must not change the response.
        }
      }
      return withTransportHeaders(jsonRes({ error: 'Internal server error.' }, 500, {}, { allowCors: false }));
    }
  };
}

export { checkOfflineMembersAndAlert, evaluateQuotaProgress, getPeriodWindow, resolveFamilyQuotas, syncServerPricingCache };
