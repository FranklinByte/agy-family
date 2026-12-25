// Read-only scanner for native and frontend-hosted Antigravity conversation SQLite databases.
// Supports both Node.js built-in `node:sqlite` and a pluggable WASM reader (e.g. `sql.js`)
// so the VS Code / Antigravity Desktop Extension runs identically across macOS, Windows, and Linux.

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { inspectHostedRootAuth, normalizeSha256Hex } from './account.mjs';
import { parseStepUsageMetadata } from './protobuf.mjs';
import { loadSqliteAsync } from './quiet-sqlite-warning.mjs';
import { renameCachedModels } from './relabel.mjs';
import { isHostedUsageSource } from './usage-sources.mjs';
import { readSqliteFileWithWal } from './wal.mjs';

// Version 6 adds context compaction / summarization steps (`step_type = 23`) on top of v5 metadata fingerprints.
// Version 7 (family 1.0.16, from upstream #26) adds step fingerprints and fork reconciliation for every hosted source
// (`orca`, `t3code`, `acp`): a T3 Code fork copies its parent's whole database, which was billed again.
export const SCAN_CACHE_VERSION = 7;

// Include main model turns (`step_type = 15`) and context compaction/summarization LLM calls (`step_type = 23`)
// across completed (3), context-compacted/cleared (5), cancelled (6), and error-with-usage (7) statuses.
// Antigravity transitions older completed turns from status=3 -> status=5 during automatic context
// compaction while keeping their exact billed usage metadata intact; excluding status=5 both drops
// historical usage and causes false bucket-rollback / odometer-shrink alarms.
const STEP_USAGE_SQL =
  'SELECT metadata FROM steps WHERE step_type IN (15, 23) AND status IN (3, 5, 6, 7) AND metadata IS NOT NULL';

export function defaultConversationRoots(home = homedir(), {
  platform = process.platform, env = home === homedir() ? process.env : {}, onDiscoveryError = () => {},
} = {}) {
  const roots = [
    { source: 'desktop', dir: join(home, '.gemini', 'antigravity', 'conversations') },
    { source: 'desktop', rootId: 'ide', dir: join(home, '.gemini', 'antigravity-ide', 'conversations') },
    { source: 'cli', dir: join(home, '.gemini', 'antigravity-cli', 'conversations') },
  ];

  // Enumerate one level of managed slots; unrelated application data is outside the scan.
  function addSlots(source, parent, suffix, slotPattern, prefix = '') {
    try {
      for (const slot of readdirSync(parent, { withFileTypes: true })) {
        if (slot.isDirectory() && slotPattern.test(slot.name)) {
          roots.push({ source, rootId: prefix + slot.name, dir: join(parent, slot.name, ...suffix, 'conversations') });
        }
      }
    } catch (err) {
      if (err.code !== 'ENOENT') onDiscoveryError(err);
    }
  }

  let orcaDir = env.ORCA_USER_DATA_PATH;
  if (!orcaDir) {
    if (platform === 'darwin') orcaDir = join(home, 'Library', 'Application Support', 'orca');
    if (platform === 'win32' && env.APPDATA) orcaDir = join(env.APPDATA, 'orca');
    if (platform === 'linux') orcaDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'orca');
  }
  if (orcaDir) {
    addSlots('orca', join(orcaDir, 'agy-sessions'), [], /^[a-f0-9]{32}$/);
    // Orca stages per-chat slots under GEMINI_HOME/sessions when Windows drives differ.
    if (platform === 'win32') {
      const userHome = env.USERPROFILE || (env.HOMEDRIVE && env.HOMEPATH ? env.HOMEDRIVE + env.HOMEPATH : home);
      const geminiDir = join(userHome, '.gemini');
      // Orca-owned Gemini homes live inside orcaDir and are already on its volume.
      if (win32.isAbsolute(win32.relative(geminiDir, orcaDir))) {
        addSlots('orca', join(geminiDir, 'sessions'), [], /^[a-f0-9]{32}$/);
      }
    }
    // Shared ACP homes used by older Orca builds.
    for (const folder of ['antigravity-chat', 'antigravity-agy-chat']) {
      roots.push({ source: 'orca', rootId: folder, dir: join(orcaDir, folder, 'antigravity-acp', 'conversations') });
    }
  }
  const t3Home = env.T3CODE_HOME?.trim() || join(home, '.t3');
  for (const state of env.T3CODE_HOME?.trim() ? ['userdata'] : ['userdata', 'dev']) {
    addSlots('t3code', join(t3Home, state, 'providers', 'antigravity'), ['antigravity-acp'], /^[a-f0-9]{64}$/, state + '/');
  }
  // Standalone ACP servers (e.g. the ACP registry binary) share a store across editors.
  const defaultGemini = join(home, '.gemini');
  const configuredGemini = env.GEMINI_HOME?.replace(/^~(?=$|[\\/])/, () => home);
  for (const base of new Set([defaultGemini, configuredGemini].filter(Boolean))) {
    const dir = resolve(base, 'antigravity-acp', 'conversations');
    // A host can point GEMINI_HOME at its own managed profile.
    if (!roots.some((root) => resolve(root.dir) === dir)) {
      roots.push({ source: 'acp', rootId: base === defaultGemini ? 'default' : 'configured', dir });
    }
  }
  return roots;
}

export async function createNodeSqliteReader() {
  try {
    const { DatabaseSync } = await loadSqliteAsync();
    return {
      name: 'node:sqlite',
      readStepMetadata(filePath) {
        let db;
        try {
          db = new DatabaseSync(filePath, { readOnly: true, timeout: 1500 });
          const rows = db.prepare(STEP_USAGE_SQL).all();
          return rows.map((r) => r.metadata).filter(Boolean);
        } finally {
          try {
            db?.close();
          } catch {
            // Ignore close errors.
          }
        }
      },
    };
  } catch {
    return null;
  }
}

export function createSqlJsReader(SQL) {
  if (!SQL || typeof SQL.Database !== 'function') {
    throw new Error('Expected an initialized sql.js module with a Database constructor.');
  }
  return {
    name: 'sql.js',
    readStepMetadata(filePath) {
      let db;
      try {
        const bytes = readSqliteFileWithWal(filePath);
        db = new SQL.Database(bytes);
        const res = db.exec(STEP_USAGE_SQL);
        if (!Array.isArray(res) || res.length === 0) return [];
        const rows = [];
        for (const row of res[0].values || []) {
          if (row && row[0] instanceof Uint8Array) rows.push(row[0]);
        }
        return rows;
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore close errors.
        }
      }
    },
  };
}

// A conversation database that can never be read (cut short by a crash, not a conversation at all, a step in a form
// this client does not know) must not hold back everything else the member used: one such file used to fail every sync
// for good. The same failure is given a few tries, then that file (or that one step) is left out and the rest goes on.
// Every scan still tries again, so a file that reads once more counts once more. A busy or locked file is not a
// failure: that always means "try again later".
const FAILURE_TRIES = 3;
const FAILURE_MIN_SPAN_MS = 60_000;
// A broken file the app keeps writing to looks new each time: after this long without one good read it is left out too.
const FAILURE_MAX_HOLD_MS = 30 * 60_000;

export function isBusyReadError(err) {
  const code = Number(err?.errcode);
  if (Number.isInteger(code) && [5, 6].includes(code & 0xff)) return true; // SQLITE_BUSY, SQLITE_LOCKED
  return err?.code === 'EBUSY' || err?.code === 'EAGAIN' || /\b(?:locked|busy)\b/i.test(String(err?.message || ''));
}

/** Counts failures per file or step across scans; `next` is what the caller saves for the following scan. */
function failureLedger(previous, now) {
  const prev = previous && typeof previous === 'object' ? previous : {};
  const next = {};
  return {
    next,
    keep(key) {
      if (prev[key]) next[key] = prev[key];
    },
    /** One more failure. True once this one is to be left out instead of failing the scan. */
    givesUp(key, signature) {
      const p = prev[key];
      const since = p && p.since <= now ? p.since : now;
      const same = Boolean(p && p.sig === signature && p.first <= now);
      const rec = { sig: signature, n: same ? p.n + 1 : 1, first: same ? p.first : now, total: (Number(p?.total) || 0) + 1, since };
      next[key] = rec;
      return (rec.n >= FAILURE_TRIES && now - rec.first >= FAILURE_MIN_SPAN_MS) ||
        (rec.total >= FAILURE_TRIES && now - rec.since >= FAILURE_MAX_HOLD_MS);
    },
  };
}

function sessionKey(source, file, rootId = '') {
  return source + (rootId ? ':' + rootId : '') + ':' + file;
}

// Keep billing sources and session watermarks stable across hosted moves and forks (upstream #26: Orca, T3 Code and
// standalone ACP). `allowedSources` are the sources whose copies of a step may own it.
function reconcileHostedSource(hostedSource, allowedSources, files, previous, roots) {
  const hostedFiles = files.filter((file) => file.source === hostedSource);
  if (!hostedFiles.length) return;
  const origin = new Map();
  const live = new Set();
  const legacy = new Map();
  const activeSessions = new Set(
    files.filter((file) => allowedSources.has(file.source)).map(({ record }) => record.watermark || record.session),
  );
  const rootByDir = new Map(roots.map((root) => [root.dir, root]));
  const previousSessions = new Set();

  // v3/v4 (and pre-v7 t3code/acp) have no metadata digest. Match the complete numeric tuple and its
  // occurrence count across files, retaining ambiguity when two sessions match.
  function visit(record, callback, numeric = false) {
    const repeats = new Map();
    record.entries.forEach((entry, index) => {
      const key = numeric
        ? JSON.stringify([entry.ts, entry.model, entry.input, entry.output, entry.cacheRead, entry.thinking])
        : record.fingerprints?.[index];
      if (!key) return;
      const ordinal = repeats.get(key) || 0;
      repeats.set(key, ordinal + 1);
      callback(entry, key + ':' + ordinal, index);
    });
  }

  // Recover the original source and watermark from local history before choosing
  // which physical copy contributes a row. Native databases take precedence when allowed.
  for (const [path, record] of Object.entries(previous)) {
    if (!Array.isArray(record?.entries)) continue;
    const root = rootByDir.get(dirname(path));
    const numeric = !record.fingerprints?.length;
    visit(record, (entry, key, index) => {
      if (!allowedSources.has(entry.source)) return;
      const session = record.stepSessions?.[index] || record.watermark || record.session ||
        sessionKey(root?.source || entry.source, basename(path), root?.rootId);
      previousSessions.add(session);
      const owner = { source: entry.source, session };
      if (numeric) {
        if (activeSessions.has(session)) return; // The live DB supplies exact fingerprints below.
        const earlier = legacy.get(key);
        legacy.set(key, earlier === undefined || earlier?.session === session ? owner : null);
      } else if (!origin.has(key) || entry.source !== hostedSource) {
        origin.set(key, owner);
      }
    }, numeric);
  }
  for (const file of files) {
    if (file.source === hostedSource || !allowedSources.has(file.source)) continue;
    visit(file.record, (entry, key) => {
      origin.set(key, { source: entry.source, session: file.record.session });
      live.add(key);
    });
  }

  function earliestStepTs(record) {
    let minTs = Infinity;
    for (const e of record?.entries || []) {
      if (e && Number.isFinite(e.ts) && e.ts > 0 && e.ts < minTs) minTs = e.ts;
    }
    return minTs;
  }

  // Process previously tracked or older/smaller parent DBs before newly forked copies so cold rescans attribute
  // shared steps to the parent session deterministically (including on Linux filesystems where birthtimeMs is 0).
  const orderedHosted = [...hostedFiles].sort((a, b) => {
    const aKnown = previousSessions.has(a.record.watermark || a.record.session) ? 0 : 1;
    const bKnown = previousSessions.has(b.record.watermark || b.record.session) ? 0 : 1;
    if (aKnown !== bKnown) return aKnown - bKnown;
    if (a.birthtimeMs > 0 && b.birthtimeMs > 0 && a.birthtimeMs !== b.birthtimeMs) return a.birthtimeMs - b.birthtimeMs;
    const aFirst = earliestStepTs(a.record);
    const bFirst = earliestStepTs(b.record);
    if (aFirst !== bFirst) return aFirst - bFirst;
    if (a.record.entries.length !== b.record.entries.length) return a.record.entries.length - b.record.entries.length;
    const aMtime = a.mtimeMs || 0;
    const bMtime = b.mtimeMs || 0;
    if (aMtime !== bMtime) return aMtime - bMtime;
    return String(a.record.session || '').localeCompare(String(b.record.session || ''));
  });

  for (const file of orderedHosted) {
    const { record } = file;
    const legacyOwners = [];
    if (legacy.size) visit(record, (_, key, i) => { legacyOwners[i] = legacy.get(key); }, true);
    // If the parent no longer exists, its surviving DB continues its watermark.
    // A fork alongside a live parent owns only the new steps added to the fork.
    if (!record.watermark) {
      const missingParents = new Set();
      visit(record, (_, key, i) => {
        const parent = origin.get(key) || legacyOwners[i];
        if (parent && !activeSessions.has(parent.session)) missingParents.add(parent.session);
      });
      const [parent] = missingParents;
      if (missingParents.size === 1) {
        record.watermark = parent;
        activeSessions.add(parent);
      }
    }
    const watermark = record.watermark || record.session;
    const counted = [];
    const stepSessions = {};
    visit(record, (entry, key, index) => {
      const owner = origin.get(key) || legacyOwners[index] || { source: entry.source, session: watermark };
      origin.set(key, owner);
      if (owner.session !== watermark) stepSessions[index] = owner.session;
      const attributed = owner.source === entry.source ? entry : { ...entry, source: owner.source };
      record.entries[index] = attributed;
      if (!live.has(key)) counted.push({ entry: attributed, session: owner.session, fingerprint: record.fingerprints[index] });
      live.add(key);
    });
    if (Object.keys(stepSessions).length) record.stepSessions = stepSessions;
    else delete record.stepSessions;
    if (record.fingerprints?.length) file.counted = counted;
  }
}

function reconcileHostedSteps(files, previous, roots) {
  reconcileHostedSource('orca', new Set(['desktop', 'cli', 'orca']), files, previous, roots);
  reconcileHostedSource('t3code', new Set(['t3code']), files, previous, roots);
  reconcileHostedSource('acp', new Set(['acp']), files, previous, roots);
}

// A native conversation can start as a byte-for-byte copy of another: a Side Question (侧边提问) copies its parent's
// whole database and adds its own turn. Bill each step once. A step is its metadata digest plus its repeat ordinal in
// the file (identical metadata twice in one conversation stays two steps). The oldest file holding a step keeps it,
// so the parent keeps its history, a copy keeps only what it added, and a later copy never takes steps from an
// earlier one. Returns how many steps (and tokens) were left out as copies.
function dedupeNativeCopies(files) {
  const native = files.filter((f) => (f.source === 'desktop' || f.source === 'cli') && f.record.fingerprints?.length);
  const skipped = { steps: 0, tokens: 0, entries: [] };
  if (native.length < 2) return skipped;
  const birth = (f) => (Number.isFinite(f.born) && f.born > 0 ? f.born : Infinity);
  native.sort((a, b) => birth(a) - birth(b) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const billed = new Set();
  for (const file of native) {
    const { record } = file;
    if (record.fingerprints.length !== record.entries.length) continue; // Not aligned: count as is.
    const repeats = new Map();
    const counted = [];
    let copies = 0;
    record.entries.forEach((entry, index) => {
      const digest = record.fingerprints[index];
      const ordinal = repeats.get(digest) || 0;
      repeats.set(digest, ordinal + 1);
      const key = digest + ':' + ordinal;
      if (billed.has(key)) {
        copies += 1;
        skipped.tokens += (entry.input || 0) + (entry.output || 0) + (entry.cacheRead || 0);
        skipped.entries.push(entry);
        return;
      }
      billed.add(key);
      counted.push({ entry, session: record.session, fingerprint: digest });
    });
    if (copies) {
      file.counted = counted;
      skipped.steps += copies;
    }
  }
  return skipped;
}

// Deleting a conversation does not give back what it used. Its steps stay counted as long as they can matter (the hours a
// sync still sends), or everything used later in the same hour would hide behind what the board has already: a member
// whose tools delete conversations as they go reported 19 of 69 steps for such an hour (2026-12-25).
const GONE_KEEP_MS = 35 * 24 * 60 * 60 * 1000;
const GONE_MAX_STEPS = 20_000;

/** One key per step and repeat in its file: by its metadata digest, and by its figures should the app have rewritten it. */
function stepKeys(record, onStep) {
  const repeats = new Map();
  const nth = (key) => {
    const n = repeats.get(key) || 0;
    repeats.set(key, n + 1);
    return key + ':' + n;
  };
  record.entries.forEach((e, i) => {
    const digest = record.fingerprints?.[i];
    onStep(e, i, digest ? nth('d' + digest) : '', nth('n' + [e.ts, e.input, e.output, e.cacheRead, e.thinking].join('/')));
  });
}

/**
 * What is left of conversations that were in the cache and are no longer on disk: `{ [path]: record }` for the next cache,
 * each with only the steps no conversation on disk holds (a branch or a Side Question copy goes on with its original's).
 */
function deletedConversations(prevCache, nextCache, live, rootByDir, now) {
  const gone = [];
  for (const [path, record] of Object.entries(prevCache)) {
    if (nextCache[path] || !Array.isArray(record?.entries) || record.fingerprints?.length !== record.entries.length) continue;
    if (existsSync(path)) continue; // Left out for another reason (another account's folder, not readable just now).
    gone.push([path, record]);
  }
  if (!gone.length) return {};
  const held = new Set();
  // What was deleted earlier has been compared with everything that has not changed since.
  const justNow = gone.some(([, record]) => !record.gone);
  for (const { record, fresh } of live) if (justNow || fresh) stepKeys(record, (_e, _i, digest, figures) => { if (digest) held.add(digest); held.add(figures); });
  // The latest first: they are the ones that count should there ever be too many.
  const last = (record) => record.entries.reduce((t, e) => Math.max(t, Number(e?.ts) || 0), 0);
  gone.sort((a, b) => last(b[1]) - last(a[1]) || (a[0] < b[0] ? -1 : 1));
  const out = {};
  let room = GONE_MAX_STEPS;
  for (const [path, record] of gone) {
    const root = rootByDir.get(dirname(path));
    const entries = [];
    const fingerprints = [];
    stepKeys(record, (e, i, digest, figures) => {
      if (held.has(digest) || held.has(figures)) return;
      held.add(digest);
      held.add(figures);
      if (!(Number(e?.ts) >= now - GONE_KEEP_MS) || entries.length >= room) return;
      entries.push(e);
      fingerprints.push(record.fingerprints[i]);
    });
    if (!entries.length) continue;
    room -= entries.length;
    const source = entries[0].source;
    const rootId = record.gone ? record.rootId || '' : root?.rootId || '';
    out[path] = { v: record.v, gone: record.gone || now, rootId, session: record.session || sessionKey(source, basename(path), rootId), entries, fingerprints };
  }
  return out;
}

function inferHostedSourceFromRealPath(realDir) {
  const norm = String(realDir || '').replace(/\\/g, '/').toLowerCase();
  if (/\/agy-sessions\/[a-f0-9]{32}\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'orca';
  if (/\/antigravity-(?:agy-)?chat\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'orca';
  if (/\/providers\/antigravity\/[a-f0-9]{64}\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 't3code';
  if (/\/antigravity-acp\/conversations(?:\/[^/]+)?$/i.test(norm)) return 'acp';
  return null;
}

export function hasLocalHostedConversationDbs(home = homedir(), opts = {}) {
  const roots = defaultConversationRoots(home, opts);
  for (const root of roots) {
    try {
      if (!isHostedUsageSource(root.source)) {
        const inferred = inferHostedSourceFromRealPath(realpathSync.native(root.dir));
        if (!inferred) continue;
      }
      const files = readdirSync(root.dir, { withFileTypes: true });
      if (files.some((f) => f.name.endsWith('.db') && (f.isFile() || f.isSymbolicLink()))) {
        return true;
      }
    } catch {
      // Ignore missing or unreadable directories in this fast preflight check.
    }
  }
  return false;
}

export async function scanLocalUsage({
  home = homedir(),
  roots = null,
  sourceFilter = 'all',
  reader = null,
  fileCache = null,
  expectedEmailHash = '',
  trustHostedSources = false,
  forceRead = false,
  failures = null,
  now = Date.now(),
} = {}) {
  const activeReader = reader || (await createNodeSqliteReader());
  if (!activeReader) {
    return {
      supported: false,
      complete: false,
      reader: null,
      entries: [],
      ideEntries: [],
      scannedDbs: 0,
      cachedDbs: 0,
      nextCache: fileCache || {},
      nextFailures: failures || {},
      skippedDbs: 0,
    };
  }

  const cleanExpected = normalizeSha256Hex(expectedEmailHash);
  let complete = true;
  let hostedDiscoverySkipped = false;
  function onDiscoveryError() {
    if (cleanExpected) hostedDiscoverySkipped = true;
    else complete = false;
  }
  const targetRoots = roots || defaultConversationRoots(home, { onDiscoveryError });

  const prevCache = renameCachedModels(fileCache && typeof fileCache === 'object' ? fileCache : {});
  const nextCache = {};
  const entries = [];
  // Steps out of the standalone IDE's own folder. It reports as `desktop` like the Desktop App, but signs in by itself.
  const ideEntries = [];
  const filesRead = [];
  const failed = failureLedger(failures, now);
  const skippedFiles = new Set();
  const summaries = new Map();
  const seenFileIds = new Set();
  const countedDirs = new Set();
  const skippedHostedFileIds = new Set();
  const skippedHostedSources = new Set();
  const verifiedHostedSources = new Set();
  const unverifiedHostedSources = new Set();
  let scannedDbs = 0;
  let cachedDbs = 0;
  let totalDbFiles = 0;
  let readableRoots = 0;
  let skippedHostedDbs = 0;

  function recordEntry(entry, session, file) {
    entries.push(entry);
    if (file.rootId === 'ide' && entry.source === 'desktop') ideEntries.push(entry);
    let summary = summaries.get(session);
    if (!summary) {
      summary = { source: file.source, file: file.file, ...(file.rootId ? { rootId: file.rootId } : {}),
        session, steps: 0, tokens: 0, lastTsMs: 0 };
      summaries.set(session, summary);
    }
    summary.steps++;
    summary.tokens += entry.input + entry.output + entry.cacheRead;
    summary.lastTsMs = Math.max(summary.lastTsMs, entry.ts);
  }

  // Classify physical directories before applying the source or account filter.
  // A shared inode or symlink pointing to a hosted frontend store retains its hosted classification,
  // while benign symlinks (e.g. dotfile managers or macOS /tmp -> /private/tmp) stay native.
  const physicalRoots = new Map();
  function rootError(err, source) {
    if (err.code === 'ENOENT') return;
    if (cleanExpected && isHostedUsageSource(source)) hostedDiscoverySkipped = true;
    else if (sourceFilter === 'all' || sourceFilter === source) complete = false;
  }
  for (const root of targetRoots) {
    try {
      const realDir = realpathSync.native(root.dir);
      const inferredHosted = !isHostedUsageSource(root.source)
        ? inferHostedSourceFromRealPath(realDir)
        : null;
      const effectiveRoot = inferredHosted ? { ...root, source: inferredHosted, dir: realDir } : root;
      const directory = statSync(effectiveRoot.dir, { bigint: true });
      const id = directory.ino ? directory.dev + ':' + directory.ino : realDir;
      const existing = physicalRoots.get(id);
      if (!existing || (!isHostedUsageSource(existing.source) && isHostedUsageSource(effectiveRoot.source))) {
        physicalRoots.set(id, effectiveRoot);
      }
    } catch (err) {
      rootError(err, root.source);
    }
  }

  // Evaluate hosted roots before native roots so hardlinked/aliased hosted DBs cannot leak into native scans.
  const orderedRoots = [...physicalRoots.values()].sort(
    (a, b) => Number(isHostedUsageSource(b.source)) - Number(isHostedUsageSource(a.source)),
  );

  for (const { source, dir, rootId = '' } of orderedRoots) {
    if (sourceFilter !== 'all' && source !== sourceFilter) continue;
    let filenames = [];
    try {
      const files = readdirSync(dir, { withFileTypes: true });
      const names = new Set(files.map((file) => file.name));
      for (const file of files) {
        if (!file.name.endsWith('.db')) continue;
        if (!file.isFile() && !file.isSymbolicLink()) continue;
        if (isHostedUsageSource(source) && file.isSymbolicLink()) continue;
        // A staged Orca migration still has its original database in another root.
        if (source === 'orca' && names.has(file.name + '.migrating')) continue;
        filenames.push(file.name);
      }
      readableRoots++;
    } catch (err) {
      rootError(err, source);
      continue;
    }

    if (cleanExpected && isHostedUsageSource(source)) {
      const rootAuth = inspectHostedRootAuth(dir);
      const recordSkippedFileIds = () => {
        for (const file of filenames) {
          try {
            const st = statSync(join(dir, file), { bigint: true });
            const fid = st.ino ? `${st.dev}:${st.ino}` : realpathSync.native(join(dir, file));
            skippedHostedFileIds.add(fid);
          } catch {
            // Ignore transient disappearance.
          }
        }
      };
      if (rootAuth.kind === 'non-oauth') {
        // Explicit API key / Agent Platform profile: never part of the Google Family subscription pool.
        recordSkippedFileIds();
        continue;
      }
      if (rootAuth.kind === 'oauth') {
        if (rootAuth.emailHash !== cleanExpected) {
          // Verified to belong to a different Google account.
          recordSkippedFileIds();
          continue;
        }
        verifiedHostedSources.add(source);
      } else if (trustHostedSources) {
        // Keychain-backed hosted store explicitly opted in by the user; filtered via account-ledger.
        unverifiedHostedSources.add(source);
      } else {
        // Unverified hosted store under bound mode: skip safely without stalling native coverage/odometer.
        if (filenames.length > 0) {
          skippedHostedDbs += filenames.length;
          skippedHostedSources.add(source);
          recordSkippedFileIds();
        }
        continue;
      }
    }

    countedDirs.add(dir);
    for (const file of filenames) {
      const fullPath = join(dir, file);
      let stat;
      let fileId = fullPath;
      try {
        stat = statSync(fullPath);
        const biStat = statSync(fullPath, { bigint: true });
        fileId = biStat.ino ? `${biStat.dev}:${biStat.ino}` : realpathSync.native(fullPath);
        if (!isHostedUsageSource(source) && cleanExpected && !trustHostedSources) {
          if (skippedHostedFileIds.has(fileId)) continue;
          const realFile = realpathSync.native(fullPath);
          const inferredFileHosted = inferHostedSourceFromRealPath(realFile);
          if (inferredFileHosted) {
            const fileAuth = inspectHostedRootAuth(dirname(realFile));
            if (fileAuth.kind !== 'oauth' || fileAuth.emailHash !== cleanExpected) {
              if (fileAuth.kind === 'unverified') {
                skippedHostedDbs += 1;
                skippedHostedSources.add(inferredFileHosted);
              }
              continue;
            }
          }
        }
      } catch (err) {
        if (isBusyReadError(err) || !failed.givesUp(fullPath, 'stat:' + (err?.code || ''))) {
          if (isBusyReadError(err)) failed.keep(fullPath);
          complete = false;
          continue;
        }
        // Left out, but what it had already counted stays counted.
        skippedFiles.add(fullPath);
        const known = prevCache[fullPath];
        if (Array.isArray(known?.entries) && known.entries.every((item) => item?.source === source)) {
          const record = { ...known, entries: [...known.entries], session: sessionKey(source, file, rootId) };
          nextCache[fullPath] = record;
          totalDbFiles += 1;
          filesRead.push({ source, file, rootId, record, born: 0, birthtimeMs: 0, mtimeMs: known.mtimeMs || 0 });
        }
        continue;
      }
      if (seenFileIds.has(fileId)) continue;
      seenFileIds.add(fileId);
      totalDbFiles += 1;

      let walMtimeMs = 0;
      let walSize = 0;
      const walPath = `${fullPath}-wal`;
      try {
        const wStat = statSync(walPath);
        walMtimeMs = wStat.mtimeMs;
        walSize = wStat.size;
      } catch (err) {
        if (err.code !== 'ENOENT') complete = false;
      }

      // `born` orders native copies (dedupeNativeCopies); birthtimeMs / mtimeMs order hosted forks.
      const fileTimes = { born: stat.birthtimeMs, birthtimeMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : 0, mtimeMs: stat.mtimeMs };
      const cached = prevCache[fullPath];
      if (
        !forceRead && cached &&
        cached.v === SCAN_CACHE_VERSION &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        (cached.walMtimeMs ?? 0) === walMtimeMs &&
        (cached.walSize ?? 0) === walSize &&
        Array.isArray(cached.entries)
      ) {
        const record = isHostedUsageSource(source) ? { ...cached, entries: [...cached.entries] } : cached;
        nextCache[fullPath] = record;
        cachedDbs += 1;
        if (cached.unreadable?.length) {
          skippedFiles.add(fullPath);
          for (const digest of cached.unreadable) failed.keep('step:' + digest);
        }
        record.session = sessionKey(source, file, rootId);
        filesRead.push({ source, file, rootId, record, ...fileTimes });
        continue;
      }

      const dbEntries = [];
      const fingerprints = [];
      const unreadable = [];
      let readOk = false;
      try {
        const blobs = activeReader.readStepMetadata(fullPath);
        scannedDbs += 1;
        readOk = true;
        for (const blob of blobs) {
          const parsed = parseStepUsageMetadata(blob, {
            source,
            onUnreadable: () => {
              const digest = createHash('sha256').update(blob).digest('base64url').slice(0, 22);
              unreadable.push(digest);
              if (failed.givesUp('step:' + digest, 'step')) return;
              readOk = false;
              complete = false;
            },
          });
          if (parsed) {
            dbEntries.push(parsed);
            fingerprints.push(createHash('sha256').update(blob).digest('base64url').slice(0, 22));
          }
        }
      } catch (err) {
        if (isBusyReadError(err)) {
          failed.keep(fullPath);
          complete = false;
        } else if (failed.givesUp(fullPath, [stat.mtimeMs, stat.size, walMtimeMs, walSize].join(':'))) {
          skippedFiles.add(fullPath);
        } else {
          complete = false;
        }
        for (const digest of cached?.unreadable || []) failed.keep('step:' + digest);
        // Skip locked, partial, or non-conversation DB files safely; keep prior cached entries if any.
        if (cached && Array.isArray(cached.entries) && (cached.v === SCAN_CACHE_VERSION ||
            cached.entries.every((item) => item?.source === source))) {
          const record = { ...cached, entries: [...cached.entries] };
          nextCache[fullPath] = record;
          record.session = sessionKey(source, file, rootId);
          filesRead.push({ source, file, rootId, record, ...fileTimes });
          continue;
        }
      }

      const record = { v: SCAN_CACHE_VERSION, mtimeMs: stat.mtimeMs, size: stat.size,
        walMtimeMs, walSize, entries: dbEntries, ...(fingerprints.length ? { fingerprints } : {}),
        ...(unreadable.length ? { unreadable } : {}),
        ...(cached?.watermark ? { watermark: cached.watermark } : {}) };
      if (readOk && unreadable.length) {
        skippedFiles.add(fullPath);
        // Steps that were readable before and no longer are: keep the fuller record, nothing already counted shrinks.
        if (Array.isArray(cached?.entries) && cached.entries.length > dbEntries.length &&
            cached.entries.every((item) => item?.source === source)) {
          Object.assign(record, { mtimeMs: cached.mtimeMs, size: cached.size, walMtimeMs: cached.walMtimeMs, walSize: cached.walSize,
            entries: [...cached.entries] });
          if (cached.fingerprints) record.fingerprints = cached.fingerprints;
          else delete record.fingerprints;
        }
      }
      if (readOk) nextCache[fullPath] = record;
      record.session = sessionKey(source, file, rootId);
      filesRead.push({ source, file, rootId, record, fresh: true, ...fileTimes });
    }
  }

  // A conversation deleted just now still tells its branches whose steps they hold; one deleted earlier has done so.
  reconcileHostedSteps(filesRead, Object.fromEntries(Object.entries(prevCache).filter(([, r]) => !r?.gone)), targetRoots);
  const copiedSteps = dedupeNativeCopies(filesRead);
  const rootByDir = new Map([...targetRoots, ...physicalRoots.values()].map((root) => [root.dir, root]));
  const deleted = sourceFilter === 'all' ? deletedConversations(prevCache, nextCache, filesRead, rootByDir, now) : {};
  Object.assign(nextCache, deleted);
  // A hosted folder that is not counted this time (signed out, another account) does not count what was deleted in it.
  const deletedFiles = Object.entries(deleted)
    .map(([path, record]) => ({ source: record.entries[0].source, file: basename(path), rootId: record.rootId, record, dir: dirname(path) }))
    .filter((f) => !isHostedUsageSource(f.source) || countedDirs.has(f.dir));
  // Replay can revisit precisely the steps counted for billing, including hosted fork deduplication.
  // Digests are already in the scanner cache; no additional per-step index is persisted here.
  function visitCountedSteps(visit) {
    const counted = (entry, session, file, fingerprint) => {
      if (sourceFilter === 'all' || entry.source === sourceFilter) visit(entry, session, file, fingerprint);
    };
    for (const file of filesRead) {
      if (file.counted) {
        for (const { entry, session, fingerprint } of file.counted) counted(entry, session, file, fingerprint);
      } else {
        file.record.entries.forEach((entry, i) => counted(entry, file.record.session, file, file.record.fingerprints?.[i]));
      }
    }
  }
  visitCountedSteps(recordEntry);

  // The odometer and the summaries are about what is on disk: that is how the board knows something was deleted.
  let allTimeTokens = 0;
  for (const e of entries) {
    allTimeTokens += (Number(e.input) || 0) + (Number(e.output) || 0) + (Number(e.cacheRead) || 0);
  }
  const stepsOnDisk = entries.length;
  for (const { record, rootId } of deletedFiles) {
    for (const entry of record.entries) {
      entries.push(entry);
      if (rootId === 'ide' && entry.source === 'desktop') ideEntries.push(entry);
    }
  }

  // A source is exclusively token-verified only if none of its scanned roots relied on unverified trust.
  const pureVerifiedHostedSources = [...verifiedHostedSources].filter((src) => !unverifiedHostedSources.has(src));

  return {
    supported: true,
    readFailed: !complete,
    complete: complete && readableRoots > 0 && sourceFilter === 'all',
    hostedDiscoverySkipped,
    skippedHostedDbs,
    skippedHostedSources: [...skippedHostedSources].sort(),
    verifiedHostedSources: pureVerifiedHostedSources.sort(),
    reader: activeReader.name,
    entries,
    ideEntries,
    scannedDbs,
    cachedDbs,
    // Steps found again in a copied conversation (Side Question) and billed only once.
    duplicateSteps: copiedSteps.steps,
    duplicateTokens: copiedSteps.tokens,
    duplicateEntries: copiedSteps.entries,
    visitCountedSteps: (visit) => {
      visitCountedSteps(visit);
      for (const file of deletedFiles) file.record.entries.forEach((entry, i) => visit(entry, file.record.session, file, file.record.fingerprints[i]));
    },
    // Steps of deleted conversations that still count.
    deletedSteps: entries.length - stepsOnDisk,
    odometer: {
      dbFiles: totalDbFiles,
      allTimeSteps: stepsOnDisk,
      allTimeTokens,
    },
    fileSummaries: [...summaries.values()],
    nextCache,
    // Databases left out (wholly or for single steps) because they keep failing, and the tries so far for the next scan.
    skippedDbs: skippedFiles.size,
    nextFailures: failed.next,
  };
}
