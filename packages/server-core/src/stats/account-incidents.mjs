// When the family's master account stops answering (family branch, 2026-12-22), for the owner.
//
// The server reads the quota with the official agy every ten minutes. If that fails it now says why, in agy's own words,
// and the board tells a blocked account from an expired sign-in or a dead network. As soon as it looks like a block, what
// everyone did in the 72 hours before is written down for good: who was using the pool in which ten minutes, on which
// device and model, which account each device was on, and anything that had been tampered with.
//
// What it cannot show: that the last one to use it is the one to blame. Google may act days later. The page says so.
//
// Also here, because it is the same question asked later: what is kept of a member who is deleted from the board.

import { normalizeModelName } from '../../../core/src/protobuf.mjs';
import { scrubDiagnosticText } from '../../../core/src/scrub.mjs';
import { sendDedupedAlert } from '../webhooks.mjs';
import { computeBucketCostParts } from './pricing-format.mjs';
import { loadWhereabouts, whereaboutsDuring } from './quota-audit.mjs';
import { classifyQuotaPoolForModel } from './quota-reconcile.mjs';
import { SERVER_READER_DEVICE } from './quota-timeline.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const INCIDENT_WINDOW_MS = 72 * HOUR;
export const REMOVED_RECORD_KEEP_MS = 400 * DAY;
// While it lasts, late uploads still complete the picture; after a day the record stays as it is.
const REBUILD_FOR_MS = DAY;
const MAX_ERRORS = 12;

export const CREATE_ACCOUNT_INCIDENTS_SQL = `CREATE TABLE IF NOT EXISTS account_incidents (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_fail_at INTEGER NOT NULL,
  failures INTEGER NOT NULL DEFAULT 1,
  ended_at INTEGER,
  errors_json TEXT NOT NULL,
  evidence_json TEXT,
  evidence_at INTEGER,
  acked_at INTEGER
)`;
export const CREATE_REMOVED_RECORDS_SQL = `CREATE TABLE IF NOT EXISTS removed_member_records (
  member_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  removed_at INTEGER NOT NULL,
  record_json TEXT NOT NULL
)`;

// What agy says, most telling first. The wording is the CLI's own (seen in 1.6.1: TOS_VIOLATION, "Verify your account to
// continue using Antigravity.", "This account is not eligible for Antigravity.", "Please sign in to view account usage.")
// and what blocked users report ("This service has been disabled in this account for violation of Terms of Service").
const KINDS = [
  ['tos', /tos[_ ]?violation|violat\w*[^.]{0,40}terms|terms of service (block|violation)|disabled in this account|account[^.]{0,30}(suspended|disabled|banned|terminated)/i],
  ['verify', /validation[_ ]required|verify your (account|identity)/i],
  ['ineligible', /not eligible|no quota pools/i],
  ['denied', /permission[_ ]denied|user_project_denied|forbidden|\b403\b/i],
  ['network', /timed? ?out|timeout|deadline|econn|enotfound|eai_again|refused|reset by peer|no such host|dial tcp|proxy|\btls\b|network|unavailable|\b50[0234]\b/i],
  ['signin', /not signed in|please sign in|sign in to|signed out|invalid_grant|unauthenticated|please log in|login required|\b401\b/i],
];
// Kinds that mean Google turned the account away: written down at the first sight of them.
const BLOCKED = new Set(['tos', 'verify', 'ineligible', 'denied']);
const RANK = ['network', 'other', 'signin', 'denied', 'ineligible', 'verify', 'tos'];

export function classifyReaderError(text) {
  const t = String(text || '');
  return KINDS.find(([, re]) => re.test(t))?.[0] || 'other';
}

/** The error as it was, without addresses, tokens, paths or query strings. */
export function cleanReaderError(text) {
  return scrubDiagnosticText(String(text || ''), { max: 1500 }).replace(/\b(?!127\.)(\d{1,3}\.){3}\d{1,3}\b/g, '<ip>').trim() || '(no message)';
}

const parse = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function namesById(db) {
  const names = new Map(((await db.all('SELECT member_id, name FROM removed_member_records').catch(() => [])) || []).map((r) => [r.member_id, r.name + '（已删除）']));
  for (const m of (await db.all('SELECT id, name FROM members')) || []) names.set(m.id, m.name);
  return names;
}

/**
 * Who was using the family quota in each ten minutes of [from, to), from the marks taken with every server reading.
 * A mark holds each member's usage so far, so usage shows up when it reached the board. What arrived long after it was
 * used (a device that had been offline) is told apart by the hour it belongs to and left out: the hourly list has it.
 */
export function segmentsFromMarks(marks, hourUsd, { from, to }) {
  const byPool = new Map();
  for (const m of marks) {
    if (!byPool.has(m.pool)) byPool.set(m.pool, []);
    byPool.get(m.pool).push(m);
  }
  const slots = new Map();
  for (const [pool, list] of byPool) {
    list.sort((a, b) => a.at - b.at);
    const fam = pool.startsWith('3p') ? 'claude' : 'gemini';
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      const b = list[i];
      if (b.at <= from || a.at >= to) continue;
      const before = a.cycleStart === b.cycleStart ? a.usage : {};
      for (const [id, usd] of Object.entries(b.usage)) {
        const grew = Number(usd) - (Number(before[id]) || 0);
        if (!(grew > 0.0005)) continue;
        let there = 0;
        for (let h = Math.floor((a.at - 15 * MIN) / HOUR) * HOUR; h < b.at; h += HOUR) there += hourUsd(id, h, fam);
        if (there < grew * 0.5) continue;
        const key = a.at + '-' + b.at;
        const s = slots.get(key) || { from: a.at, to: b.at, users: new Map() };
        const u = s.users.get(id) || { gemini: 0, claude: 0 };
        u[fam] += grew;
        s.users.set(id, u);
        slots.set(key, s);
      }
    }
  }
  const out = [];
  for (const s of [...slots.values()].sort((a, b) => a.from - b.from)) {
    const who = [...s.users.keys()].sort().join();
    const last = out.at(-1);
    if (last && last.who === who && s.from - last.to <= MIN) {
      last.to = s.to;
      for (const [id, u] of s.users) { const x = last.users.get(id); x.gemini += u.gemini; x.claude += u.claude; }
    } else out.push({ who, from: s.from, to: s.to, users: s.users });
  }
  return out.map((s) => ({ from: s.from, to: s.to, users: [...s.users].map(([id, u]) => ({ id, gemini: round2(u.gemini), claude: round2(u.claude) })).sort((a, b) => (b.gemini + b.claude) - (a.gemini + a.claude)) }));
}

/** Everything the board knows about the time before `to`, ready to be kept. */
export async function buildEvidence(db, { to, now = Date.now(), settings = {} }) {
  const from = to - INCIDENT_WINDOW_MS;
  const names = await namesById(db);
  const nameOf = (id) => names.get(id) || '?';
  const tagOf = (id) => '#' + String(id || '').slice(-4);
  const buckets = (await db.all(
    'SELECT member_id, device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, steps, updated_at FROM usage_buckets WHERE bucket_hour_ms > ? AND bucket_hour_ms < ? ORDER BY bucket_hour_ms ASC',
    [from - HOUR, to],
  )) || [];
  const perHour = new Map();
  const hours = [];
  for (const b of buckets) {
    const model = normalizeModelName(b.model);
    const fam = classifyQuotaPoolForModel(model) === 'thirdParty' ? 'claude' : 'gemini';
    const c = computeBucketCostParts(b, settings);
    const usd = c.inputUsd + c.outputUsd + c.cacheReadUsd;
    const k = b.member_id + '|' + b.bucket_hour_ms + '|' + fam;
    // The marks may count a model several times over (quota-weights.mjs); enough of it is there either way.
    perHour.set(k, (perHour.get(k) || 0) + usd * 5);
    if (!(Number(b.steps) > 0) && !(usd > 0)) continue;
    hours.push({
      hour: Number(b.bucket_hour_ms), id: b.member_id, name: nameOf(b.member_id), device: tagOf(b.device_id), source: b.source || '', model,
      steps: Number(b.steps) || 0, tokens: (Number(b.input_tokens) || 0) + (Number(b.output_tokens) || 0) + (Number(b.cache_read_tokens) || 0),
      usd: round2(usd), until: Math.min(Number(b.bucket_hour_ms) + HOUR, Math.max(Number(b.bucket_hour_ms), Number(b.updated_at) || 0), to),
    });
  }
  const marks = ((await db.all('SELECT * FROM quota_usage_marks WHERE at > ? AND at <= ? ORDER BY at', [from - HOUR, to]).catch(() => [])) || [])
    .map((m) => ({ pool: m.pool, at: Number(m.at), cycleStart: Number(m.cycle_start), usage: parse(m.usage_json, {}) }));
  const segments = segmentsFromMarks(marks, (id, h, fam) => perHour.get(id + '|' + h + '|' + fam) || 0, { from, to })
    .map((s) => ({ ...s, users: s.users.map((u) => ({ ...u, name: nameOf(u.id) })) }));

  // The order of last use: to ten minutes where a mark shows it, to the hour otherwise.
  const last = new Map();
  for (const h of hours) {
    const x = last.get(h.id) || { id: h.id, name: h.name, from: 0, to: 0, exact: false, devices: new Set(), models: new Set() };
    if (h.until >= x.to) {
      if (h.hour > x.from) { x.devices = new Set(); x.models = new Set(); }
      x.from = h.hour; x.to = h.until;
      x.devices.add(h.device); x.models.add(h.model);
    }
    last.set(h.id, x);
  }
  for (const s of segments) {
    for (const u of s.users) {
      const x = last.get(u.id);
      if (x && s.to > x.from && !(x.exact && x.to >= s.to)) { x.from = Math.max(s.from, s.to - 11 * MIN); x.to = s.to; x.exact = true; }
    }
  }
  const lastUsers = [...last.values()].sort((a, b) => b.to - a.to || b.from - a.from).map((x) => ({ ...x, devices: [...x.devices], models: [...x.models] }));

  const ctx = await loadWhereabouts(db, { since: from });
  const people = whereaboutsDuring(ctx, { from, to, start: from, end: to, now });
  const ips = (await db.all('SELECT member_id, device_id, ip, country, city, first_at, last_at FROM device_ip_history WHERE last_at >= ? AND first_at <= ? ORDER BY last_at DESC', [from, now]).catch(() => [])) || [];
  const devices = (await db.all('SELECT member_id, device_id, platform, client_kind, client_version, first_seen_at, last_seen_at FROM member_devices').catch(() => [])) || [];
  const events = ((await db.all('SELECT member_id, member_name, device_id, kind, severity, summary, detected_at FROM integrity_events WHERE detected_at >= ? AND detected_at <= ? ORDER BY detected_at DESC', [to - 30 * DAY, Math.max(to, now)]).catch(() => [])) || [])
    // What a device did. The board's own guesses about the pool (quota.*, master.*) say nothing about one person.
    .filter((e) => e.severity !== 'info' && !/^(quota|master)\./.test(e.kind))
    .map((e) => ({ at: Number(e.detected_at), name: nameOf(e.member_id) === '?' ? e.member_name : nameOf(e.member_id), device: tagOf(e.device_id), kind: e.kind, text: e.summary }));
  const unclaimed = ((await db.all('SELECT evidence_json FROM quota_evidence WHERE cleared_at IS NULL AND end_at >= ? AND start_at <= ? ORDER BY start_at DESC', [to - 14 * DAY, to]).catch(() => [])) || [])
    .map((r) => parse(r.evidence_json, {})).map((e) => ({ label: e.label, start: e.start, end: e.end, dropPct: e.dropPct }));
  const suspectDays = ((await db.all("SELECT day, drop_pct, expected_pct FROM quota_daily_checks WHERE status = 'suspect' AND start_at >= ? AND start_at <= ? ORDER BY start_at DESC", [to - 14 * DAY, to]).catch(() => [])) || [])
    .map((r) => ({ day: r.day, drop: Number(r.drop_pct), expected: Number(r.expected_pct) }));
  const readings = ((await db.all('SELECT pool, observed_at, remaining_pct FROM quota_reading_log WHERE device_id = ? AND observed_at <= ? ORDER BY observed_at DESC LIMIT 12', [SERVER_READER_DEVICE, to]).catch(() => [])) || [])
    .map((r) => ({ pool: r.pool, at: Number(r.observed_at), pct: Number(r.remaining_pct) }));

  return {
    from, to, builtAt: now, lastUsers, segments, hours,
    people: people.map((p) => ({
      ...p,
      devices: devices.filter((d) => d.member_id === p.memberId).map((d) => ({
        tag: tagOf(d.device_id), platform: d.platform || '', client: [d.client_kind, d.client_version].filter(Boolean).join(' '),
        firstSeen: Number(d.first_seen_at) || 0, lastSeen: Number(d.last_seen_at) || 0,
        note: (p.devices.find((x) => x.tag === tagOf(d.device_id)) || {}).text || '',
        accounts: ctx.accountLog.filter((a) => a.member_id === p.memberId && a.device_id === d.device_id && a.last_at >= from && a.first_at <= to).map((a) => ({ status: a.status, from: Number(a.first_at), to: Number(a.last_at) })),
        addresses: ips.filter((i) => i.member_id === p.memberId && i.device_id === d.device_id).map((i) => ({ ip: i.ip, country: i.country || '', city: i.city || '', from: Number(i.first_at), to: Number(i.last_at) })),
      })),
    })),
    events, unclaimed, suspectDays, readings,
  };
}

const openIncident = (db) => db.get("SELECT * FROM account_incidents WHERE ended_at IS NULL AND kind != 'manual' ORDER BY started_at DESC LIMIT 1");

/** One failed reading. Returns the incident it belongs to. */
export async function recordReaderFailure(db, { error, settings = {}, now = Date.now(), fetchFn = globalThis.fetch } = {}) {
  const text = cleanReaderError(error);
  const kind = classifyReaderError(error);
  let row = await openIncident(db);
  if (!row) {
    const ok = Number((await db.get('SELECT MAX(observed_at) AS at FROM quota_reading_log WHERE device_id = ?', [SERVER_READER_DEVICE]).catch(() => null))?.at) || null;
    row = { id: 'inc_' + now, kind, started_at: now, last_ok_at: ok, last_fail_at: now, failures: 0, errors_json: '[]', evidence_json: null, evidence_at: null };
    await db.run('INSERT INTO account_incidents (id, kind, started_at, last_ok_at, last_fail_at, failures, errors_json) VALUES (?, ?, ?, ?, ?, 0, ?)', [row.id, kind, now, ok, now, '[]']);
  }
  const errors = parse(row.errors_json, []);
  const same = errors.find((e) => e.text === text);
  if (same) { same.last = now; same.n += 1; } else if (errors.length < MAX_ERRORS) errors.push({ text, kind, first: now, last: now, n: 1 });
  const failures = Number(row.failures) + 1;
  // The most telling thing agy said stands for the whole incident.
  const worst = RANK.indexOf(kind) > RANK.indexOf(row.kind) ? kind : row.kind;
  await db.run('UPDATE account_incidents SET kind = ?, last_fail_at = ?, failures = ?, errors_json = ? WHERE id = ?', [worst, now, failures, JSON.stringify(errors), row.id]);

  // A sign-in that is gone may be a blocked Google account as well: from the second failure on. A dead network never is.
  const keep = BLOCKED.has(worst) || (worst !== 'network' && failures >= 2);
  if (keep && (!row.evidence_at || now - Number(row.started_at) < REBUILD_FOR_MS)) {
    const evidence = await buildEvidence(db, { to: Number(row.started_at), now, settings });
    await db.run('UPDATE account_incidents SET evidence_json = ?, evidence_at = ? WHERE id = ?', [JSON.stringify(evidence), now, row.id]);
    if (BLOCKED.has(worst)) {
      try {
        await sendDedupedAlert({
          db, alertKey: 'account-incident:' + row.id, kind: 'account.blocked', title: '[' + (settings.boardTitle || 'agy-family') + '] 主号的 Antigravity 可能被停用',
          message: '服务器读不到额度，Google 的原话：' + text.slice(0, 200) + '。前 72 小时的使用记录已自动存证，在看板的家庭组管理里查看。',
          settings, payload: { id: row.id, kind: worst }, now, fetchFn,
        });
      } catch { /* The record is what matters. */ }
    }
  }
  return { id: row.id, kind: worst, failures, kept: keep };
}

/** A reading came through: whatever was wrong is over. Late uploads of the first day are taken in once more. */
export async function noteReaderSuccess(db, { settings = {}, now = Date.now() } = {}) {
  const row = await openIncident(db).catch(() => null);
  if (!row) return false;
  if (row.evidence_at && now - Number(row.started_at) < REBUILD_FOR_MS) {
    await db.run('UPDATE account_incidents SET evidence_json = ?, evidence_at = ? WHERE id = ?', [JSON.stringify(await buildEvidence(db, { to: Number(row.started_at), now, settings })), now, row.id]);
  }
  await db.run('UPDATE account_incidents SET ended_at = ? WHERE id = ?', [now, row.id]);
  return true;
}

/** The owner asks for a record of the last 72 hours: a member's own account was blocked, or something else happened. */
export async function keepEvidenceNow(db, { note = '', settings = {}, now = Date.now() } = {}) {
  const id = 'man_' + now;
  await db.run(
    'INSERT INTO account_incidents (id, kind, started_at, last_ok_at, last_fail_at, failures, ended_at, errors_json, evidence_json, evidence_at, acked_at) VALUES (?, ?, ?, NULL, ?, 0, ?, ?, ?, ?, ?)',
    [id, 'manual', now, now, now, JSON.stringify(note ? [{ text: String(note).slice(0, 300), kind: 'note', first: now, last: now, n: 1 }] : []), JSON.stringify(await buildEvidence(db, { to: now, now, settings })), now, now],
  );
  return id;
}

const rowOut = (r, withEvidence) => ({
  id: r.id, kind: r.kind, startedAt: Number(r.started_at), lastOkAt: Number(r.last_ok_at) || null, lastFailAt: Number(r.last_fail_at), failures: Number(r.failures),
  endedAt: Number(r.ended_at) || null, ackedAt: Number(r.acked_at) || null, evidenceAt: Number(r.evidence_at) || null, errors: parse(r.errors_json, []),
  ...(withEvidence ? { evidence: r.evidence_json ? parse(r.evidence_json, null) : null } : {}),
});

/** Incidents with a record, newest first, and how many short interruptions there were besides. */
export async function listIncidents(db, now = Date.now()) {
  const rows = ((await db.all('SELECT * FROM account_incidents ORDER BY started_at DESC LIMIT 200').catch(() => [])) || []);
  const shown = rows.filter((r) => r.evidence_at || (!r.ended_at && Number(r.failures) >= 2));
  const month = rows.filter((r) => !shown.includes(r) && Number(r.started_at) > now - 30 * DAY);
  return { incidents: shown.map((r) => rowOut(r, true)), blips: month.length };
}

/** For the owner's board: what is wrong right now, or a record not looked at yet. */
export async function incidentSummary(db) {
  const rows = ((await db.all("SELECT * FROM account_incidents WHERE kind != 'manual' AND (ended_at IS NULL OR (evidence_at IS NOT NULL AND acked_at IS NULL)) ORDER BY started_at DESC LIMIT 5").catch(() => [])) || []);
  const r = rows.find((x) => !x.acked_at || !x.ended_at);
  if (!r || (!r.evidence_at && Number(r.failures) < 4)) return null;
  const x = rowOut(r, false);
  const told = x.errors.filter((e) => e.kind === x.kind).at(-1) || x.errors.at(-1);
  return { id: x.id, kind: x.kind, startedAt: x.startedAt, lastOkAt: x.lastOkAt, endedAt: x.endedAt, acked: Boolean(x.ackedAt), kept: Boolean(x.evidenceAt), error: told ? told.text : '' };
}

export async function ackIncidents(db, { now = Date.now() } = {}) {
  await db.run('UPDATE account_incidents SET acked_at = ? WHERE acked_at IS NULL', [now]);
  await db.run("UPDATE quota_daily_checks SET acked_at = ? WHERE acked_at IS NULL", [now]).catch(() => {});
}

// --- Members who are deleted --------------------------------------------------------------------------------------

/** Everything that deleting a member would erase, except how to reach or sign in as them. Call before deleting. */
export async function keepRemovedMember(db, memberId, { settings = {}, now = Date.now() } = {}) {
  const m = await db.get('SELECT id, name, role, active, quota_pct, created_at, left_at, last_seen_at FROM members WHERE id = ?', [memberId]);
  if (!m) return false;
  const all = (sql, params = [memberId]) => db.all(sql, params).then((r) => r || []).catch(() => []);
  const record = {
    member: { name: m.name, role: m.role, quotaPct: m.quota_pct, joinedAt: Number(m.created_at) || null, leftAt: Number(m.left_at) || null, lastSeenAt: Number(m.last_seen_at) || null },
    devices: await all('SELECT device_id, platform, client_kind, client_version, first_seen_at, last_seen_at FROM member_devices WHERE member_id = ?'),
    addresses: await all('SELECT device_id, ip, country, city, first_at, last_at, syncs FROM device_ip_history WHERE member_id = ? ORDER BY last_at DESC'),
    accounts: await all('SELECT device_id, status, first_at, last_at FROM device_account_log WHERE member_id = ? ORDER BY first_at ASC'),
    events: await all('SELECT device_id, kind, severity, summary, detected_at FROM integrity_events WHERE member_id = ? ORDER BY detected_at DESC'),
    hours: (await all('SELECT device_id, bucket_hour_ms, source, model, input_tokens, output_tokens, cache_read_tokens, steps FROM usage_buckets WHERE member_id = ? AND bucket_hour_ms >= ? ORDER BY bucket_hour_ms ASC', [memberId, now - 120 * DAY]))
      .map((b) => { const c = computeBucketCostParts(b, settings); return { device_id: b.device_id, hour: Number(b.bucket_hour_ms), source: b.source || '', model: normalizeModelName(b.model), steps: Number(b.steps) || 0, tokens: (Number(b.input_tokens) || 0) + (Number(b.output_tokens) || 0) + (Number(b.cache_read_tokens) || 0), usd: round2(c.inputUsd + c.outputUsd + c.cacheReadUsd) }; }),
  };
  await db.run('INSERT OR REPLACE INTO removed_member_records (member_id, name, removed_at, record_json) VALUES (?, ?, ?, ?)', [memberId, m.name, now, JSON.stringify(record)]);
  await db.run('DELETE FROM removed_member_records WHERE removed_at < ?', [now - REMOVED_RECORD_KEEP_MS]);
  return true;
}

export async function listRemovedMembers(db) {
  return ((await db.all('SELECT member_id, name, removed_at FROM removed_member_records ORDER BY removed_at DESC').catch(() => [])) || [])
    .map((r) => ({ id: r.member_id, name: r.name, removedAt: Number(r.removed_at) }));
}

export async function loadRemovedMember(db, memberId) {
  const r = await db.get('SELECT * FROM removed_member_records WHERE member_id = ?', [memberId]);
  return r ? { id: r.member_id, name: r.name, removedAt: Number(r.removed_at), ...parse(r.record_json, {}) } : null;
}
