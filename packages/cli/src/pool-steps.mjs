// Spending what is left between syncs (family branch).
//
// The board tells each member, per weekly pool, how much of their share is left (reference dollars) and what one step
// costs. Every model call on this device (subagents included) is one step; once the steps since that figure would use it
// up, the pool is stopped here at once instead of when the next figure arrives. Parallel hook processes append one line
// each, so none of them can lose another's step.
//
// "Since that figure" means since the scan behind the last upload, not since the board was last asked: the board only
// knows what was uploaded, so an answer to a status probe says nothing about the steps made after that scan. (Counting
// from the probe gave a long turn its whole allowance back every time another prompt was sent: 1.0.17.)
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clientConfigDir } from './client-state.mjs';

export const POOL_STEP_LOG = 'pool-steps.log';
const POOL_STEP_LOG_MAX_BYTES = 64 * 1024;
const POOLS = ['gemini', 'thirdParty'];

/** The time (this device's clock) up to which the board's figure already includes this device's usage. */
export function poolUsageBasis(lockSnap) {
  return Number(lockSnap?.usageAt || lockSnap?.checkedAt || lockSnap?.syncedAt || 0) || 0;
}

// Lines are `<basis when written>|<pool>|<time of the call>`.
const stepTime = (line) => Number(line.split('|')[2]) || 0;

export function readPoolSteps(home, lockSnap, now = Date.now()) {
  const out = { gemini: 0, thirdParty: 0, bytes: 0 };
  let text = '';
  try {
    text = readFileSync(join(clientConfigDir(home), POOL_STEP_LOG), 'utf8');
  } catch {
    return out;
  }
  out.bytes = text.length;
  const basis = poolUsageBasis(lockSnap);
  for (const line of text.split('\n')) {
    const pool = line.split('|')[1];
    if (!POOLS.includes(pool)) continue;
    const at = stepTime(line);
    if (at >= basis && at <= now + 60_000) out[pool]++;
  }
  return out;
}

export function notePoolStep(home, lockSnap, pool, now = Date.now(), knownBytes = 0) {
  if (!POOLS.includes(pool)) return;
  const file = join(clientConfigDir(home), POOL_STEP_LOG);
  const basis = poolUsageBasis(lockSnap);
  try {
    if (knownBytes > POOL_STEP_LOG_MAX_BYTES) {
      const keep = readFileSync(file, 'utf8').split('\n').filter((l) => l && stepTime(l) >= basis);
      writeFileSync(file, keep.length ? keep.join('\n') + '\n' : '', { mode: 0o600 });
    }
    appendFileSync(file, `${basis}|${pool}|${now}\n`, { mode: 0o600 });
  } catch {
    // Counting is best effort; the next figure from the board catches up anyway.
  }
}
