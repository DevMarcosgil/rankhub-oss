// src/crm/records-w15.js — W1.5 the list of one custom record type: sort by a field or a header, choose the columns, filter on fields (D-A1-031),
// and smart lists for it: saved, shareable views with a share level (D-A1-025). Also the CSV export of a list or of ticked rows.
// Every query carries workspace and project; a type, list or field id from another project is simply not found. A list shared as "view" can be
// used but not changed by anyone but its maker or an owner or admin; "edit" lets any writer change it; "private" is its maker's (and the
// admins'). Whether a person is an admin is read from the database, never from the role in the scope.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { readType } from './custom-objects.js';
import { fieldObjectType, LINK_KINDS } from './object-rules.js';
import { hasFullAccess } from './pipeline-access.js';
import { assertWriter, assertCustomerView } from './access-w15.js';
import { formulaSafe } from '../util/csv.js';

const arr = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));
const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
export const SHARES = ['private', 'view', 'edit'];
export const LIST_MAX = 100;
export const MAX_FILTERS = 6;
export const FILTER_KEYS = ['search', 'archived', 'link_kind', 'link_id', 'created_from', 'created_to', 'fields']; // plus ff_<n>_key / ff_<n>_op / ff_<n>_value
export const OPS = ['eq', 'neq', 'contains', 'empty', 'not_empty', 'gt', 'lt'];
export const SORT_BLOCKED = ['checkbox', 'richtext', 'file', 'signature']; // no useful order
const NUMERIC = new Set(['number', 'currency']);
const ISO = new Set(['date', 'datetime']);
export const BUILTIN_COLUMNS = [['created', 'Added'], ['updated', 'Updated'], ['links', 'Links']];
const BUILTIN_SORT = { name: 'r.name', created: 'r.created_at', updated: 'r.updated_at', links: 'links' };
const cfKey = (k) => /^cf:[a-z][a-z0-9_]{0,39}$/.test(String(k));
const esc = (s) => String(s).replace(/[\\%_]/g, '\\$&');

async function fieldsOf(scope, type) {
  return q('SELECT id, field_key, label, field_type FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL ORDER BY position, id', [scope.workspaceId, scope.projectId, fieldObjectType(type.id)]);
}
export async function columnChoices(scope, type) {
  return [...BUILTIN_COLUMNS.map(([key, label]) => ({ key, label })), ...(await fieldsOf(scope, type)).map((f) => ({ key: `cf:${f.field_key}`, label: f.label }))];
}

// ---------- filters ----------
// input: search, archived, link_kind + link_id, created_from / created_to, and up to six field conditions: fields (a list or JSON) or ff_<n>_key / ff_<n>_op / ff_<n>_value.
export function normalizeFilters(input = {}) {
  const f = typeof input === 'string' ? JSON.parse(input || '{}') : (input || {});
  const out = {};
  if (f.search) out.search = String(f.search).trim().slice(0, 160);
  if (bool(f.archived)) out.archived = true;
  const kind = f.link_kind ?? f.link?.kind; const lid = f.link_id ?? f.link?.id;
  if (kind) { if (!LINK_KINDS.includes(kind)) fail(400, 'Link to a contact, opportunity or company'); out.link = { kind, id: idOf(lid, kind) }; }
  for (const k of ['created_from', 'created_to']) if (f[k]) { if (!DAY.test(String(f[k])) || Number.isNaN(Date.parse(`${f[k]}T00:00:00Z`))) fail(400, 'Dates use YYYY-MM-DD'); out[k] = String(f[k]); }
  if (out.created_from && out.created_to && out.created_from > out.created_to) fail(400, 'The start date is after the end date');
  let conds = f.fields;
  if (typeof conds === 'string') { try { conds = JSON.parse(conds); } catch { fail(400, 'Field conditions are not valid'); } }
  if (!Array.isArray(conds)) conds = Array.from({ length: MAX_FILTERS }, (_, i) => ({ key: f[`ff_${i}_key`], op: f[`ff_${i}_op`], value: f[`ff_${i}_value`] })).filter((c) => c.key);
  conds = conds.filter((c) => c && c.key);
  if (conds.length > MAX_FILTERS) fail(400, `Use up to ${MAX_FILTERS} field conditions`);
  const list = [];
  for (const c of conds) {
    const key = String(c.key).replace(/^cf:/, '');
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) fail(400, 'Unknown field');
    const op = OPS.includes(c.op) ? c.op : 'eq';
    list.push({ key, op, value: String(c.value ?? '').slice(0, 500) });
  }
  if (list.length) out.fields = list;
  return out;
}

function where(scope, type, f, fieldMap, ids) {
  let w = 'r.workspace_id=? AND r.project_id=? AND r.type_id=?'; const a = [scope.workspaceId, scope.projectId, type.id];
  w += ` AND r.archived_at IS ${f.archived ? 'NOT ' : ''}NULL`;
  if (ids?.length) { w += ` AND r.id IN (${ids.map(() => '?').join(',')})`; a.push(...ids); }
  if (f.search) {
    const like = `%${esc(f.search)}%`;
    w += ' AND (r.name LIKE ? OR EXISTS (SELECT 1 FROM crm_custom_field_values sv JOIN crm_custom_fields sf ON sf.id=sv.field_id AND sf.workspace_id=sv.workspace_id WHERE sv.record_id=r.id AND sv.workspace_id=r.workspace_id AND sv.project_id=r.project_id AND sf.object_type=? AND sf.field_type NOT IN (\'file\',\'signature\',\'user\') AND sv.value_text LIKE ?))';
    a.push(like, fieldObjectType(type.id), like);
  }
  if (f.link) { w += ' AND EXISTS (SELECT 1 FROM crm_object_links l WHERE l.record_id=r.id AND l.workspace_id=r.workspace_id AND l.target_kind=? AND l.target_id=?)'; a.push(f.link.kind, f.link.id); }
  if (f.created_from) { w += ' AND r.created_at >= ?'; a.push(new Date(`${f.created_from}T00:00:00Z`)); }
  if (f.created_to) { w += ' AND r.created_at < ?'; a.push(new Date(Date.parse(`${f.created_to}T00:00:00Z`) + 86400000)); }
  for (const c of f.fields || []) {
    const fd = fieldMap.get(c.key); if (!fd) fail(400, `Unknown field ${c.key.slice(0, 40)}`);
    const base = 'SELECT 1 FROM crm_custom_field_values v WHERE v.field_id=? AND v.record_id=r.id AND v.workspace_id=r.workspace_id AND v.project_id=r.project_id';
    const num = NUMERIC.has(fd.field_type);
    if (c.op === 'empty') { w += ` AND NOT EXISTS (${base} AND v.value_text<>'')`; a.push(fd.id); }
    else if (c.op === 'not_empty') { w += ` AND EXISTS (${base} AND v.value_text<>'')`; a.push(fd.id); }
    else if (c.op === 'contains') { w += ` AND EXISTS (${base} AND v.value_text LIKE ?)`; a.push(fd.id, `%${esc(c.value)}%`); }
    else if (c.op === 'gt' || c.op === 'lt') {
      if (!num && !ISO.has(fd.field_type)) fail(400, `${fd.label}: greater and less than work on numbers, amounts and dates`);
      if (num && !Number.isFinite(Number(c.value))) fail(400, `${fd.label}: use a number`);
      w += ` AND EXISTS (${base} AND ${num ? 'CAST(v.value_text AS DECIMAL(24,6))' : 'v.value_text'} ${c.op === 'gt' ? '>' : '<'} ?)`; a.push(fd.id, num ? Number(c.value) : c.value);
    } else {
      const val = fd.field_type === 'checkbox' ? (['1', 'true', 'yes', 'on'].includes(c.value.toLowerCase()) ? '1' : '0') : c.value;
      w += c.op === 'neq' ? ` AND NOT EXISTS (${base} AND v.value_text=?)` : ` AND EXISTS (${base} AND v.value_text=?)`; a.push(fd.id, val);
    }
  }
  return { w, a };
}

// input: filters (or the filter keys), sort ("name", "created", "updated", "links", "cf:<key>"), dir (asc | desc), ids, limit, offset, list_id (a saved list's filters, sort and direction).
export async function queryRecords(scope, typeRef, input = {}) {
  const type = await readType(scope, typeRef);
  const base = { ...input };
  let f = normalizeFilters(input.filters ?? input);
  if (input.list_id) { // a saved list: its filters, then whatever the person typed on top; its sort unless they chose another
    const l = await readRecordList(scope, input.list_id, type);
    f = { ...l.filters, ...f, fields: [...(l.filters.fields || []), ...(f.fields || [])].slice(0, MAX_FILTERS) }; if (!f.fields.length) delete f.fields;
    if (!input.sort) base.sort = l.sort;
    if (!input.dir) base.dir = l.dir;
  }
  const fieldRows = await fieldsOf(scope, type); const fieldMap = new Map(fieldRows.map((x) => [x.field_key, x]));
  const ids = arr(base.ids).map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, 1000);
  const { w, a } = where(scope, type, f, fieldMap, ids);
  const dirIn = String(base.dir ?? '').toLowerCase();
  const dir = dirIn === 'desc' || (!base.sort && dirIn !== 'asc') ? 'DESC' : 'ASC'; // no sort chosen: newest first, as the list always was
  const sortKey = String(base.sort || 'created');
  let order; const orderArgs = [];
  if (cfKey(sortKey)) {
    const fd = fieldMap.get(sortKey.slice(3)); if (!fd) fail(400, 'Unknown sort field');
    if (SORT_BLOCKED.includes(fd.field_type)) fail(400, `${fd.label} cannot be sorted`);
    const val = '(SELECT sv.value_text FROM crm_custom_field_values sv WHERE sv.field_id=? AND sv.record_id=r.id AND sv.workspace_id=r.workspace_id LIMIT 1)';
    order = `${NUMERIC.has(fd.field_type) ? `CAST(${val} AS DECIMAL(24,6))` : val} IS NULL, ${NUMERIC.has(fd.field_type) ? `CAST(${val} AS DECIMAL(24,6))` : val} ${dir}, r.id DESC`;
    orderArgs.push(fd.id, fd.id);
  } else if (Object.hasOwn(BUILTIN_SORT, sortKey)) order = `${BUILTIN_SORT[sortKey]} ${dir}, r.id DESC`;
  else fail(400, 'Unknown sort');
  const limit = Math.min(Math.max(Number(base.limit) || 100, 1), 5000); const offset = Math.max(Number(base.offset) || 0, 0);
  const total = Number((await one(`SELECT COUNT(*) AS n FROM crm_object_records r WHERE ${w}`, a)).n);
  const rows = await q(`SELECT r.*, (SELECT COUNT(*) FROM crm_object_links l WHERE l.record_id=r.id AND l.workspace_id=r.workspace_id) AS links
    FROM crm_object_records r WHERE ${w} ORDER BY ${order} LIMIT ${limit} OFFSET ${offset}`, [...a, ...orderArgs]);
  const vals = new Map();
  if (rows.length) {
    const ph = rows.map(() => '?').join(',');
    for (const v of await q(`SELECT v.record_id, f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.project_id=? AND f.object_type=? AND v.record_id IN (${ph})`, [scope.workspaceId, scope.projectId, fieldObjectType(type.id), ...rows.map((r) => r.id)])) (vals.get(Number(v.record_id)) || vals.set(Number(v.record_id), {}).get(Number(v.record_id)))[v.field_key] = v.value_text;
  }
  return { type, filters: f, sort: sortKey, dir: dir.toLowerCase(), total, items: rows.map((r) => ({ ...r, id: Number(r.id), links: Number(r.links), values: vals.get(Number(r.id)) || {} })) };
}

// ---------- the columns a person chose (their own view; nobody else's) ----------
const colKey = (type) => `orec_cols_${Number(type.id)}`;
export async function recordColumns(scope, type) {
  const r = await one('SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, scope.userId ?? 0, colKey(type)]);
  let list = null; try { list = r ? JSON.parse(r.v) : null; } catch { list = null; }
  const ok = new Set((await columnChoices(scope, type)).map((c) => c.key));
  if (Array.isArray(list) && list.length) return list.filter((c) => ok.has(c));
  return [...(await fieldsOf(scope, type)).slice(0, 4).map((f) => `cf:${f.field_key}`), 'links', 'created'];
}
export async function saveRecordColumns(scope, input) {
  if (input.type_id == null && input.type == null) fail(400, 'Choose a record type');
  const type = await readType(scope, input.type_id ?? input.type);
  const want = arr(input.columns ?? input['columns[]']).map(String);
  const ok = new Set((await columnChoices(scope, type)).map((c) => c.key));
  if (want.some((c) => !ok.has(c))) fail(400, 'Unknown column');
  if (bool(input.reset) || !want.length) await q('DELETE FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=? AND k=?', [scope.workspaceId, scope.projectId, scope.userId ?? 0, colKey(type)]);
  else await q('INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, scope.projectId, scope.userId ?? 0, colKey(type), JSON.stringify([...new Set(want)])]);
  return { columns: want };
}

// ---------- smart lists ----------
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
async function listOf(scope, r) {
  const admin = await hasFullAccess(scope); const mine = r.created_by != null && Number(r.created_by) === Number(scope.userId);
  return { id: Number(r.id), type_id: Number(r.type_id), name: r.name, filters: parse(r.filters), sort: r.sort_key, dir: r.sort_dir, columns: r.columns ? parse(r.columns) : null, share: r.share, created_by: r.created_by == null ? null : Number(r.created_by), mine, can_edit: admin || mine || r.share === 'edit' };
}
const seeable = async (scope, r) => r.share !== 'private' || (r.created_by != null && Number(r.created_by) === Number(scope.userId)) || await hasFullAccess(scope);
export async function listRecordLists(scope, typeRef) {
  const type = await readType(scope, typeRef);
  const rows = await q('SELECT * FROM crm_record_lists WHERE workspace_id=? AND project_id=? AND type_id=? ORDER BY name', [scope.workspaceId, scope.projectId, type.id]);
  const out = [];
  for (const r of rows) if (await seeable(scope, r)) out.push(await listOf(scope, r));
  return out;
}
export async function readRecordList(scope, id, type = null) {
  const r = await one('SELECT * FROM crm_record_lists WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'List'), scope.workspaceId, scope.projectId]);
  if (!r || (type && Number(r.type_id) !== Number(type.id)) || !await seeable(scope, r)) fail(404, 'List not found');
  return listOf(scope, r);
}
// input: type_id, list_id (to change one), name, filters / filter keys, sort, dir, columns, share.
export async function saveRecordList(scope, input) {
  await assertWriter(scope);
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const filters = normalizeFilters(input.filters ?? input);
  const share = SHARES.includes(input.share) ? input.share : 'private';
  const dir = String(input.dir ?? '').toLowerCase() === 'desc' || (!input.sort && !input.dir) ? 'desc' : 'asc'; // nothing chosen: newest first
  return tx(async (db) => {
    await assertWriter(scope, db);
    const cur = input.list_id ? await db.get('SELECT * FROM crm_record_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'List'), scope.workspaceId, scope.projectId]) : null;
    if (input.list_id && (!cur || !await seeable(scope, cur))) fail(404, 'List not found');
    if (!cur && input.type_id == null && input.type == null) fail(400, 'Choose a record type');
    const type = await readType(scope, cur ? cur.type_id : (input.type_id ?? input.type), db);
    const fields = new Map((await db.all("SELECT field_key, field_type FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL", [scope.workspaceId, scope.projectId, fieldObjectType(type.id)])).map((x) => [x.field_key, x]));
    for (const c of filters.fields || []) if (!fields.has(c.key)) fail(400, `Unknown field ${c.key.slice(0, 40)}`);
    let sort = String(input.sort || 'created');
    if (cfKey(sort)) { const fd = fields.get(sort.slice(3)); if (!fd) fail(400, 'Unknown sort field'); if (SORT_BLOCKED.includes(fd.field_type)) fail(400, `${sort.slice(3)} cannot be sorted`); } else if (!Object.hasOwn(BUILTIN_SORT, sort)) fail(400, 'Unknown sort');
    const ok = new Set([...BUILTIN_COLUMNS.map((c) => c[0]), ...[...fields.keys()].map((k) => `cf:${k}`)]);
    const cols = arr(input.columns ?? input['columns[]']).map(String);
    if (cols.some((c) => !ok.has(c))) fail(400, 'Unknown column');
    if (cur) {
      const maker = Number(cur.created_by) === Number(scope.userId) || await hasFullAccess(scope, db);
      if (!maker && cur.share !== 'edit') fail(403, 'You can use this list but not change it.'); // shared as view: use it, not change it
      await db.run('UPDATE crm_record_lists SET name=?, filters=?, sort_key=?, sort_dir=?, columns=?, share=? WHERE id=? AND workspace_id=?', [name, JSON.stringify(filters), sort, dir, cols.length ? JSON.stringify(cols) : null, maker ? share : cur.share, cur.id, scope.workspaceId]);
      await activity(db, scope, 'record_list.updated', cur.id, name);
      return { id: Number(cur.id) };
    }
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_record_lists WHERE workspace_id=? AND project_id=? AND type_id=?', [scope.workspaceId, scope.projectId, type.id])).n) >= LIST_MAX) fail(409, `Use up to ${LIST_MAX} lists per record type`);
    if (await db.get('SELECT id FROM crm_record_lists WHERE project_id=? AND type_id=? AND name=?', [scope.projectId, type.id, name])) fail(409, 'A list with that name exists');
    const r = await db.run('INSERT INTO crm_record_lists (workspace_id, project_id, type_id, name, filters, sort_key, sort_dir, columns, share, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, type.id, name, JSON.stringify(filters), sort, dir, cols.length ? JSON.stringify(cols) : null, share, scope.userId ?? null]);
    await activity(db, scope, 'record_list.created', r.insertId, name);
    return { id: Number(r.insertId) };
  });
}
// A copy of a list you can see, private to you, with a new name.
export async function duplicateRecordList(scope, input) {
  await assertWriter(scope);
  const src = await readRecordList(scope, input.list_id);
  const name = str(input.name || `${src.name} copy`, { max: 80, min: 1, label: 'Name' });
  return saveRecordList(scope, { type_id: src.type_id, name, filters: src.filters, sort: src.sort, dir: src.dir, columns: src.columns || [], share: 'private' });
}
export async function deleteRecordList(scope, input) {
  await assertWriter(scope);
  return tx(async (db) => {
    const cur = await db.get('SELECT * FROM crm_record_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'List'), scope.workspaceId, scope.projectId]);
    if (!cur || !await seeable(scope, cur)) fail(404, 'List not found');
    if (Number(cur.created_by) !== Number(scope.userId) && !await hasFullAccess(scope, db)) fail(403, 'Only its maker, an owner or an admin can delete this list.');
    await db.run('DELETE FROM crm_record_lists WHERE id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
    await activity(db, scope, 'record_list.deleted', cur.id, cur.name);
    return { deleted: true };
  });
}

// ---------- CSV export of a list, a filtered view or ticked rows ----------
const cell = (v) => `"${formulaSafe(String(v ?? '')).replaceAll('"', '""')}"`;
export async function exportRecordsCsv(scope, typeRef, input = {}) {
  await assertCustomerView(scope);
  const out = await queryRecords(scope, typeRef, { ...input, limit: 5000 });
  const fields = await fieldsOf(scope, out.type);
  const header = [out.type.name_label, ...fields.map((f) => f.field_key), 'links', 'added'];
  const text = (f, v) => (f.field_type === 'richtext' ? String(v ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() : v ?? '');
  const body = out.items.map((r) => [r.name, ...fields.map((f) => text(f, r.values[f.field_key])), r.links, r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : ''].map(cell).join(','));
  return { filename: `${out.type.object_key}.csv`, csv: [header.map(cell).join(','), ...body].join('\r\n'), count: out.items.length };
}
