// How much weekly quota a model takes compared with its list price (family branch, 2026-12-22).
//
// Shares are worked out from reference dollars at list price. That is fair only if every model costs the pool the same per
// dollar. Gemini 4 Carbon does not: over both family groups (12-13 → 12-22) the pool's drops are explained best with
// Carbon at 3x (12-hour windows: R² 0.92, against 0.72 at 1x; 80% of resamples between 2.5x and 4.25x). Upstream found the
// same 3x on its own (#50, v0.7.22: since Google's price change of 2026-12-01). Neon, Hydrogen and Helium fit 1x, and so
// do both Claude models in their own pool.
//
// Only shares use this. The dollars shown stay list price. A board can set its own (setting `quotaWeights`,
// { "gemini-4-carbon": 3 }) should Google change it again.

import { cycleStartAt } from './quota-refills.mjs';

const BUILTIN = Object.freeze([{ key: 'gemini-4-carbon', name: 'Gemini 4 Carbon', pattern: /carbon/i, weight: 3 }]);

const keyOf = (model) => String(model || '').trim().toLowerCase().replace(/[\s_.]+/g, '-');

export function quotaWeightOf(model, settings = null) {
  const own = settings?.quotaWeights;
  if (own && typeof own === 'object') {
    const v = Number(own[keyOf(model)]);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return BUILTIN.find((x) => x.pattern.test(String(model || '')))?.weight ?? 1;
}

/** For the page: the models that do not count 1x, and whether that already applies to the running cycle. */
export function listQuotaWeights(settings, { geminiResetAt = 0, geminiRefill = null, settledFromMs = 0 } = {}) {
  const own = settings?.quotaWeights && typeof settings.quotaWeights === 'object' ? settings.quotaWeights : {};
  const models = BUILTIN.filter((x) => !(x.key in own)).map((x) => ({ name: x.name, weight: x.weight }));
  for (const [k, v] of Object.entries(own)) if (Number(v) > 0 && Number(v) !== 1) models.push({ name: k, weight: Number(v) });
  const start = cycleStartAt(geminiResetAt, geminiRefill);
  const active = start >= settledFromMs;
  return { models, active, from: active ? null : Number(geminiResetAt) || null };
}

/** For the admin API: null clears, otherwise { model: 0.1–20 }. Returns { ok, value } or { ok: false, error }. */
export function sanitizeQuotaWeights(raw) {
  if (raw === null) return { ok: true, value: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length > 50) return { ok: false, error: 'Invalid quotaWeights (expected { "model-id": number } or null).' };
  const value = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (!keyOf(k) || !Number.isFinite(n) || n < 0.1 || n > 20) return { ok: false, error: 'Invalid quotaWeights: ' + String(k).slice(0, 60) + ' (0.1–20).' };
    value[keyOf(k)] = n;
  }
  return { ok: true, value };
}
