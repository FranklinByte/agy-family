// Keeping our own entry in Antigravity's hooks.json working without asking the member (family branch, 1.0.17).
//
// An update replaces the build behind the launcher but never touched hooks.json, so nothing about the hook commands
// could be fixed for members who already have them. And the commands name the exact Node.js binary: Homebrew's has the
// version in its path and is deleted by the next `brew upgrade`, after which neither the guard nor the reporting runs,
// silently.

import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { hookCommandTarget } from './diagnostics.mjs';
import { readJsonSafe, writeJsonAtomic } from './client-state.mjs';

const EVENTS = [['PreInvocation', 'pre-invocation'], ['Stop', 'stop']];

/**
 * A path for the same Node.js that survives its next upgrade: Homebrew keeps `<prefix>/opt/<formula>` pointing at the
 * current version. Anything else is returned as it is, also when that link is missing or points elsewhere.
 */
export function stableNodePath(executable, { exists = existsSync, realpath = realpathSync } = {}) {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(String(executable || ''));
  if (!m) return executable;
  const stable = `${m[1]}/opt/${m[2]}/bin/node`;
  try {
    return exists(stable) && realpath(stable) === realpath(executable) ? stable : executable;
  } catch {
    return executable;
  }
}

/** The Node.js binary a hook command of ours starts, or ''. */
export function hookCommandExecutable(command, platform = process.platform) {
  const text = String(command || '');
  if (platform === 'win32') {
    const m = /^call "([^"]+)" -e "/.exec(text) || /^([^"\s]+) -e "/.exec(text);
    return m ? m[1] : '';
  }
  const m = /^'((?:[^']|'\\'')+)' '/.exec(text);
  return m ? m[1].replaceAll("'\\''", "'") : '';
}

/**
 * Rewrites the commands of our own hook entry where they differ from what this build would write. Only an entry that is
 * recognisably ours, complete and switched on: one the member turned off, took apart or pointed elsewhere is left as it
 * is (the self-check reports it). The member's Node.js is kept (under its lasting name) as long as it exists.
 * Returns true when something was written. Never throws.
 */
export function refreshOwnHooks({ home = homedir(), hooksFile, launcher, buildCommand, executable = process.execPath, platform = process.platform, exists = existsSync, realpath = realpathSync } = {}) {
  try {
    if (!launcher || !exists(launcher)) return false;
    const hooks = readJsonSafe(hooksFile);
    const entry = hooks && typeof hooks === 'object' && !Array.isArray(hooks) ? hooks['agy-family'] : null;
    if (!entry || typeof entry !== 'object' || entry.enabled === false) return false;
    const next = { ...entry };
    let changed = false;
    for (const [event, arg] of EVENTS) {
      const list = entry[event];
      if (!Array.isArray(list) || list.length !== 1 || typeof list[0]?.command !== 'string') return false;
      const current = list[0].command;
      if (!new RegExp(`hook-run[' ,]+${arg}\\b`).test(current) || !['launcher', 'npm-copy'].includes(hookCommandTarget(current))) return false;
      const own = hookCommandExecutable(current, platform);
      if (!own) return false;
      const command = buildCommand(stableNodePath(exists(own) ? own : executable, { exists, realpath }), launcher, arg, platform);
      if (command === current) continue;
      next[event] = [{ ...list[0], command }];
      changed = true;
    }
    if (changed) writeJsonAtomic(hooksFile, { ...hooks, 'agy-family': next });
    return changed;
  } catch {
    return false;
  }
}
