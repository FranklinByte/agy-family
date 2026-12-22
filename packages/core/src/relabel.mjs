// When a new version learns the name of a model that was recorded by number (family branch, 1.0.19).
//
// Everything this device remembers goes by hour, source and model name: the scan cache, the account ledger and what has been
// sent. A model the client does not know is `Model #1557`. Once an update knows it (1.0.17: Gemini Helium), conversations
// read again carry the name while all of that still has the number: usage the ledger held as the member's own was no longer
// recognised as such and went out as the family's, and half an hour's worth looked like usage that had shrunk.
// So the names are brought up to date first, in all three.

import { estimateUsageUsd } from './pricing.mjs';
import { normalizeModelName } from './protobuf.mjs';

/** The name this version knows for a model recorded by number, or ''. */
export function learntName(model) {
  if (typeof model !== 'string' || !/^Model #\d+$/.test(model)) return '';
  const name = normalizeModelName(model);
  return name === model ? '' : name;
}

/** The scan cache with every known model by name. The same object when there is nothing to change. */
export function renameCachedModels(cache) {
  let out = cache;
  for (const [path, record] of Object.entries(cache || {})) {
    if (!Array.isArray(record?.entries) || !record.entries.some((e) => learntName(e?.model))) continue;
    if (out === cache) out = { ...cache };
    out[path] = { ...record, entries: record.entries.map((e) => { const name = learntName(e?.model); return name ? { ...e, model: name } : e; }) };
  }
  return out;
}

const FIELDS = ['in', 'out', 'cache', 'think', 'steps'];

/**
 * The ledger and the sent fingerprints with every known model by name. Where an hour stands under both the number and the
 * name (what 1.0.17 and 1.0.18 left behind), the number is right: it was written before the names got mixed up.
 */
export function renameLedgerModels(ledger, hashes) {
  const byName = new Map();
  const collect = (map, where) => {
    for (const key of Object.keys(map || {})) {
      const [hour, source, ...model] = key.split('|');
      const name = learntName(model.join('|'));
      if (!name) continue;
      const to = `${hour}|${source}|${name}`;
      if (!byName.has(to)) byName.set(to, { name, ledger: new Set(), hashes: new Set() });
      byName.get(to)[where].add(key);
    }
  };
  collect(ledger?.lastRaw, 'ledger');
  collect(ledger?.excluded, 'ledger');
  collect(hashes, 'hashes');
  if (!byName.size) return { ledger, hashes };

  const next = ledger ? { ...ledger, lastRaw: { ...ledger.lastRaw }, excluded: { ...ledger.excluded } } : ledger;
  const sent = hashes ? { ...hashes } : hashes;
  for (const [to, from] of byName) {
    if (from.ledger.size) {
      for (const part of ['lastRaw', 'excluded']) {
        const had = [...from.ledger].filter((k) => next[part][k]);
        delete next[part][to];
        if (had.length) next[part][to] = Object.fromEntries(FIELDS.map((f) => [f, had.reduce((n, k) => n + (Number(next[part][k][f]) || 0), 0)]));
        for (const k of from.ledger) delete next[part][k];
      }
    }
    if (!sent) continue;
    // One number: the same figures under the name, so nothing is sent again. Several in one hour: the board kept only the
    // larger of them, so the sum goes out. None: it never was the family's.
    const only = from.hashes.size === 1 ? sent[[...from.hashes][0]] : '';
    delete sent[to];
    for (const k of from.hashes) delete sent[k];
    if (only) {
      const [input, output, cacheRead, thinking, steps] = String(only).split(':').map(Number);
      sent[to] = `${input}:${output}:${cacheRead}:${thinking || 0}:${steps}:${estimateUsageUsd({ model: from.name, input, output, cacheRead })}`;
    }
  }
  return { ledger: next, hashes: sent };
}
