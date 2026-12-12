// Suppress Node.js 22.x ExperimentalWarning specifically for built-in node:sqlite
// without hiding any other warnings. Must run before lazily loading node:sqlite.

import { createRequire } from 'node:module';

let cachedSqlite = null;

export function suppressSqliteExperimentalWarning(proc = globalThis.process) {
  if (!proc || typeof proc.emitWarning !== 'function') return false;
  if (proc.emitWarning.__agfSqliteQuiet) return true;
  const origEmitWarning = proc.emitWarning;
  const wrapped = function agfQuietSqliteEmitWarning(warning, ...args) {
    const msg = typeof warning === 'string' ? warning : String(warning?.message || '');
    const opt = args[0];
    const type = typeof opt === 'string'
      ? opt
      : String((opt && typeof opt === 'object' ? opt.type : '') || warning?.name || '');
    if (type === 'ExperimentalWarning' && /sqlite/i.test(msg)) return;
    return origEmitWarning.call(this, warning, ...args);
  };
  wrapped.__agfSqliteQuiet = true;
  proc.emitWarning = wrapped;
  return true;
}

suppressSqliteExperimentalWarning();

export function loadSqliteSync() {
  suppressSqliteExperimentalWarning();
  if (!cachedSqlite) {
    const req = createRequire(import.meta.url);
    cachedSqlite = req('node:sqlite');
  }
  return cachedSqlite;
}

export async function loadSqliteAsync() {
  suppressSqliteExperimentalWarning();
  if (!cachedSqlite) {
    cachedSqlite = await import('node:sqlite');
  }
  return cachedSqlite;
}
