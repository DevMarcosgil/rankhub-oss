// D-A5-034 (GHL parity W9.4, Batch T): project custom values in ad copy. Ad text, headlines and links may carry
// {{custom.<key>}} tokens (the CRM's merge-token spelling, src/crm/merge-tokens.js) or a bare {{<key>}}; both resolve
// from the project's custom values (crm_custom_values, src/crm/depth.js listCustomValues) at preview time and again
// at submit time. An unknown token BLOCKS the submit with a clear message: an ad never goes out with a raw token in
// it. Behind CRM_ADS_CUSTOM_VALUES; with the flag off nothing here runs and drafts submit exactly as before.
import { q } from '../db.js';
import { config } from '../config.js';

export const customValuesOn = () => config.crm?.adsCustomValues === true;

const TOKEN = /\{\{\s*(?:custom\.)?([a-z][a-z0-9_]{0,39})\s*\}\}/g;

/** Pure: resolve the tokens of one string against a { key: value } map. Returns { text, missing[] }. */
export function resolveAdText(text, values = {}) {
  const missing = [];
  const out = String(text ?? '').replace(TOKEN, (m, key) => {
    if (Object.prototype.hasOwnProperty.call(values, key)) return String(values[key] ?? '');
    missing.push(key);
    return m;
  });
  return { text: out, missing: [...new Set(missing)] };
}

/** Pure: walk a spec's copy fields. Meta: campaign/ad set names, ad message, headline, link and carousel cards.
 *  Google: campaign/group names, headlines, descriptions, final URL. Returns { spec, missing[] } (a deep copy). */
export function resolveSpecValues(spec, values = {}) {
  const missing = new Set();
  const walk = (v) => {
    if (typeof v === 'string') { const r = resolveAdText(v, values); r.missing.forEach((k) => missing.add(k)); return r.text; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const copy = walk(JSON.parse(JSON.stringify(spec || {})));
  // Only copy-bearing keys are walked back in: walk() above touched every string, so rebuild from the copy but keep
  // non-copy fields (budgets, ids, targeting) from the same deep copy — they contain no tokens by construction, and
  // any token typed there resolves or is reported the same way.
  return { spec: copy, missing: [...missing] };
}

/** The project's custom values as a { key: value } map. */
export async function projectValues(scope) {
  const rows = await q('SELECT value_key, value_text FROM crm_custom_values WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return Object.fromEntries(rows.map((r) => [r.value_key, r.value_text ?? '']));
}

/** Resolve a spec against the project's values. Throws a crm error naming the unknown tokens when any are missing. */
export async function resolveForProject(scope, spec, { block = true } = {}) {
  const values = await projectValues(scope);
  const { spec: resolved, missing } = resolveSpecValues(spec, values);
  if (block && missing.length) {
    const e = new Error(`This ad uses custom values that are not set for this project: ${missing.map((k) => `{{${k}}}`).join(', ')}. Set them under CRM > Custom values, or take the tokens out of the ad.`);
    e.crm = true; e.statusCode = 400; e.code = 'unknown_custom_value';
    throw e;
  }
  return { spec: resolved, missing };
}
