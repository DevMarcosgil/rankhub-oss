// Pure rules for custom objects and custom dashboard widgets (GHL parity wave 2, lane 18). No database, no clock, so the
// unit tests load this file on its own. src/crm/custom-objects.js and src/crm/custom-widgets.js use it.

export class RuleError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; } }
const fail = (status, message) => { throw new RuleError(status, message); };

// ---------- object types ----------
export const OBJECT_KEY = /^[a-z][a-z0-9_]{2,29}$/;
// A record type may not shadow a built-in record type or a word the pages already use.
export const RESERVED_OBJECT_KEYS = ['contact', 'contacts', 'opportunity', 'opportunities', 'company', 'companies', 'deal', 'deals', 'task', 'tasks', 'note', 'notes', 'user', 'users', 'value', 'values', 'tag', 'tags', 'custom', 'constructor', 'prototype'];
export const LINK_KINDS = ['contact', 'opportunity', 'company'];

export function keyFromName(name) {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'o_$1').slice(0, 30);
}
export function objectKey(input, fallbackName = '') {
  const key = String(input ?? '').trim() || keyFromName(fallbackName);
  if (!OBJECT_KEY.test(key)) fail(400, 'Use a key of 3 to 30 lowercase letters, digits and underscores, starting with a letter');
  if (RESERVED_OBJECT_KEYS.includes(key)) fail(400, 'That key is already used by a built-in record type');
  return key;
}
// The object_type stored on a custom field of record type `id` (crm_custom_fields.object_type is VARCHAR(12)).
export const fieldObjectType = (id) => `o${Number(id)}`;
export function typeIdOfObjectType(objectType) {
  const m = /^o([1-9]\d{0,9})$/.exec(String(objectType ?? ''));
  return m ? Number(m[1]) : null;
}

// ---------- metrics ----------
export const AGGS = ['count', 'sum', 'avg', 'min', 'max'];
export const AGG_LABEL = { count: 'Count', sum: 'Sum', avg: 'Average', min: 'Lowest', max: 'Highest' };
export const OPP_STATUSES = ['open', 'won', 'lost', 'abandoned'];

// source: 'contacts' | 'opportunities' | 'o<type id>'. field: '' (count rows) | 'amount' (opportunities) | a number or
// currency custom field key. group_by: '' | 'source' (contacts) | 'status' (opportunities) | a dropdown custom field key.
// `fields` is the list of active custom fields of the source ({ field_key, field_type, label }).
export function normalizeMetric(input, { fields = [], isSource = () => true } = {}) {
  const src = String(input.source ?? '').trim();
  if (!(src === 'contacts' || src === 'opportunities' || typeIdOfObjectType(src))) fail(400, 'Choose contacts, opportunities or a record type');
  if (!isSource(src)) fail(404, 'Record type not found');
  const agg = AGGS.includes(input.agg) ? input.agg : (input.agg === undefined || input.agg === '' ? 'count' : fail(400, 'Choose count, sum, average, lowest or highest'));
  const byKey = new Map(fields.map((f) => [f.field_key, f]));
  let field = String(input.field ?? '').trim();
  if (agg === 'count') field = '';
  else {
    if (!field) fail(400, `${AGG_LABEL[agg]} needs a number field to work on`);
    if (field === 'amount') { if (src !== 'opportunities') fail(400, 'Only opportunities have an amount'); }
    else {
      const f = byKey.get(field);
      if (!f || !['number', 'currency'].includes(f.field_type)) fail(400, 'Pick a number or currency field');
    }
  }
  let groupBy = String(input.group_by ?? '').trim();
  if (groupBy) {
    if (groupBy === 'source') { if (src !== 'contacts') fail(400, 'Only contacts have a source'); }
    else if (['utm_source', 'utm_medium', 'utm_campaign'].includes(groupBy)) { if (src !== 'contacts') fail(400, 'Only contacts have UTM fields'); } // W7.1 D-A1-083: the contact's first form submission
    else if (groupBy === 'status') { if (src !== 'opportunities') fail(400, 'Only opportunities have a status'); }
    else if (byKey.get(groupBy)?.field_type !== 'select') fail(400, 'Group by a dropdown field');
  }
  let status = '';
  if (src === 'opportunities' && input.status) {
    status = String(input.status);
    if (!OPP_STATUSES.includes(status)) fail(400, 'Choose open, won, lost or abandoned');
  }
  return { source: src, agg, field, group_by: groupBy, status };
}

const num = (v) => { if (v == null || v === '') return null; const n = typeof v === 'number' ? v : Number(v); return Number.isFinite(n) ? n : null; };
// rows: [{ value, group }]. value is a number (dollars for an amount) or null; group is a label or null.
// Rows with no value are left out of sum / avg / min / max but counted by `count`. Nothing is estimated: an empty
// set gives value null (shown as a dash), never 0 for average / lowest / highest.
export function computeMetric(rows, { agg = 'count', group_by: groupBy = '' } = {}) {
  const calc = (list) => {
    if (agg === 'count') return list.length;
    const vals = list.map((r) => num(r.value)).filter((v) => v != null);
    if (!vals.length) return agg === 'sum' ? 0 : null;
    if (agg === 'sum') return round2(vals.reduce((t, v) => t + v, 0));
    if (agg === 'avg') return round2(vals.reduce((t, v) => t + v, 0) / vals.length);
    if (agg === 'min') return Math.min(...vals);
    return Math.max(...vals);
  };
  const out = { value: calc(rows), rows: rows.length, groups: [] };
  if (groupBy) {
    const by = new Map();
    for (const r of rows) { const k = r.group == null || r.group === '' ? '(none)' : String(r.group); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
    out.groups = [...by.entries()].map(([group, list]) => ({ group, rows: list.length, value: calc(list) }))
      .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity) || a.group.localeCompare(b.group));
  }
  return out;
}
const round2 = (v) => Math.round(v * 100) / 100;

// ---------- table widgets ----------
export const TABLE_BUILTIN = {
  contacts: [['name', 'Name'], ['email', 'Email'], ['phone', 'Phone'], ['company', 'Company'], ['source', 'Source'], ['created_at', 'Added']],
  opportunities: [['title', 'Title'], ['status', 'Status'], ['amount', 'Value'], ['created_at', 'Created']],
  object: [['name', 'Name'], ['created_at', 'Added']],
};
export const builtinKind = (source) => (source === 'contacts' ? 'contacts' : source === 'opportunities' ? 'opportunities' : 'object');
export const MAX_TABLE_COLUMNS = 8;
export const MAX_TABLE_ROWS = 100;

// columns: built-in keys, or `cf:<field_key>` for a custom field. fields: active custom fields of the source.
export function normalizeTable(input, { fields = [], isSource = () => true } = {}) {
  const src = String(input.source ?? '').trim();
  if (!(src === 'contacts' || src === 'opportunities' || typeIdOfObjectType(src))) fail(400, 'Choose contacts, opportunities or a record type');
  if (!isSource(src)) fail(404, 'Record type not found');
  const raw = Array.isArray(input.columns) ? input.columns : String(input.columns ?? '').split(',');
  const wanted = [...new Set(raw.map((c) => String(c).trim()).filter(Boolean))];
  const builtin = new Set(TABLE_BUILTIN[builtinKind(src)].map(([k]) => k));
  const byKey = new Map(fields.map((f) => [f.field_key, f]));
  const columns = wanted.length ? wanted : TABLE_BUILTIN[builtinKind(src)].slice(0, 3).map(([k]) => k);
  if (columns.length > MAX_TABLE_COLUMNS) fail(400, `Use up to ${MAX_TABLE_COLUMNS} columns`);
  for (const c of columns) {
    if (c.startsWith('cf:')) { if (!byKey.has(c.slice(3))) fail(400, 'That custom field was not found'); }
    else if (!builtin.has(c)) fail(400, `Unknown column ${c.slice(0, 40)}`);
  }
  const limit = input.limit === undefined || input.limit === '' ? 25 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_TABLE_ROWS) fail(400, `Show 1 to ${MAX_TABLE_ROWS} rows`);
  const sort = ['newest', 'oldest', 'name'].includes(input.sort) ? input.sort : 'newest';
  return { source: src, columns, limit, sort };
}

export const WIDGET_KINDS = ['table', 'metric'];
export const widgetKey = (id) => `cw_${Number(id)}`;
export function widgetIdOfKey(key) {
  const m = /^cw_([1-9]\d{0,17})$/.exec(String(key ?? ''));
  return m ? Number(m[1]) : null;
}
export function widgetTitle(v, label = 'Widget title') {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim();
  if (!s || s.length > 80) fail(400, `${label} must be 1 to 80 characters`);
  return s;
}
// "Sales (copy)", then "Sales (copy 2)" ...: the first title not in `taken`, always within 80 characters.
export function copyTitle(title, taken) {
  const used = new Set([...taken].map((t) => String(t).toLowerCase()));
  const base = String(title).replace(/ \(copy(?: \d+)?\)$/i, '');
  const fit = (suffix) => `${base.slice(0, 80 - suffix.length)}${suffix}`;
  let t = fit(' (copy)');
  for (let i = 2; used.has(t.toLowerCase()); i++) t = fit(` (copy ${i})`);
  return t;
}
