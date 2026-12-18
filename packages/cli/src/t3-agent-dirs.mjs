// T3 Code (pingdotgg/t3code) runs the official Antigravity agent with an app-data and config folder of its own for every
// sign-in: ~/.t3/{userdata,dev}/providers/antigravity/<64 hex>/ (or under T3CODE_HOME, userdata only), the same
// folders the scanner reads conversations from. Shared by the hook installer and the self-check.
import { readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The agent config folders T3 Code has set up so far (each holds the hooks.json that agent reads). */
export function t3AgentConfigDirs({ home = homedir(), env = process.env } = {}) {
  const custom = String(env.T3CODE_HOME || '').trim();
  const t3Home = custom || join(home, '.t3');
  const dirs = [];
  for (const state of custom ? ['userdata'] : ['userdata', 'dev']) {
    const base = join(t3Home, state, 'providers', 'antigravity');
    let names = [];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!/^[a-f0-9]{64}$/.test(name)) continue;
      const dir = join(base, name, 'config');
      try {
        if (statSync(dir).isDirectory()) dirs.push(dir);
      } catch {
        // Not set up yet: T3 creates it when the agent first starts.
      }
    }
  }
  return dirs;
}
