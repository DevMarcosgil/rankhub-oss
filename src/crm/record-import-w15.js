// src/crm/record-import-w15.js — W1.5 CSV import of custom-object records (D-A1-008), the same two steps as the contact, deal and company imports:
// preview changes nothing and saves the parsed rows; apply runs once and replays its saved result. Create, update or both, a rule for empty cells,
// a dedupe choice (the record name, or one of the type's unique fields) that decides which existing record a row means, unique-field conflicts
// refused row by row, a row-by-row error report with codes, and the import history (src/crm/import-w14.js lists and downloads these too).
// Every query carries workspace and project; a type or batch from another project is simply not found. Writing is for owner, admin and member.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import { parseCsv } from '../util/csv.js';
import { readType, createRecordTx, updateRecordTx } from './custom-objects.js';
import { coerceValue } from './depth.js';
import { fieldObjectType } from './object-rules.js';
import { assertWriter } from './access-w15.js';
import { MODES, MAX_BYTES, MAX_ROWS } from './import-w14.js';
import { recordRun } from './import-runs.js'; // KW Wave 2 F8

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
export const ERROR_CODES = {
  E_COLUMNS: 'The row has a different number of cells than the header', E_NAME_REQUIRED: 'The record name is empty', E_NAME_LONG: 'The record name is longer than 190 characters',
  E_FIELD_INVALID: 'A field value is not valid', E_REQUIRED: 'A required field is empty', E_UNIQUE: 'A unique field already holds this value on another record',
  E_DUPLICATE_FILE: 'The same match value appears earlier in the file', E_DUPLICATE_EXISTING: 'A record with this match value exists; it is kept as it is', E_USER_UNKNOWN: 'The person is not a member of this workspace',
  E_NAME_TAKEN: 'Another record already has this name (the main field is unique)',
};
const NOT_MAPPABLE = new Set(['file', 'signature']); // set by uploading, never by a cell
const clean = (v) => String(v ?? '').replace(/^﻿/, '').trim().toLowerCase();

async function typeFields(db, scope, type) {
  return db.all('SELECT id, field_key, label, field_type, options, required, is_unique, config, object_type FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL ORDER BY position, id', [scope.workspaceId, scope.projectId, fieldObjectType(type.id)]);
}
// Columns are found by the column the person named for a target (mapping: { name: "Header", <field_key>: "Header" }), else by the type's own
// words: the name column by "name" or the type's main-field label, a field by its key or its label.
export function resolveColumns(headers, mapping, type, fields) {
  const col = {};
  const find = (asked) => headers.indexOf(clean(asked));
  const nameAsked = mapping.name ? clean(mapping.name) : '';
  const ni = nameAsked ? headers.indexOf(nameAsked) : headers.findIndex((h) => h === 'name' || h === clean(type.name_label));
  if (nameAsked && ni < 0) fail(400, `There is no column "${nameAsked.slice(0, 40)}" to use for the name`);
  if (ni < 0) fail(400, `The file needs a column for the record name (${type.name_label} or name)`);
  col.name = ni;
  for (const f of fields) {
    if (NOT_MAPPABLE.has(f.field_type)) continue;
    const asked = mapping[f.field_key] ? clean(mapping[f.field_key]) : '';
    const i = asked ? find(asked) : headers.findIndex((h, idx) => idx !== ni && (h === f.field_key || h === clean(f.label)));
    if (asked && i < 0) fail(400, `There is no column "${asked.slice(0, 40)}" to use for ${f.label}`);
    if (i >= 0) col[f.field_key] = i;
  }
  return col;
}
export function mappingFrom(input) {
  const m = {};
  for (const [k, v] of Object.entries(input)) if (k.startsWith('map_') && v) m[k.slice(4)] = String(v);
  if (input.mapping && typeof input.mapping === 'object') Object.assign(m, input.mapping);
  else if (typeof input.mapping === 'string' && input.mapping.trim()) { try { Object.assign(m, JSON.parse(input.mapping)); } catch { fail(400, 'The column mapping is not valid'); } }
  return m;
}
function dedupeKey(input, type, fields, col) {
  const asked = String(input.dedupe ?? '').trim();
  if (asked && asked !== 'name') {
    const f = fields.find((x) => x.field_key === asked);
    if (!f || !Number(f.is_unique)) fail(400, 'Match on the record name or on one of the unique fields');
    if (col[f.field_key] === undefined) fail(400, `Map a column for ${f.label} to match on it`);
    return asked;
  }
  if (asked === 'name' || Number(type.name_unique)) return 'name';
  return fields.find((f) => Number(f.is_unique) && col[f.field_key] !== undefined)?.field_key || 'name';
}

export async function previewRecordImport(scope, input) {
  await assertWriter(scope);
  if (input.type_id == null && input.type == null) fail(400, 'Choose a record type');
  const type = await readType(scope, input.type_id ?? input.type);
  if (type.archived_at) fail(409, 'This record type is archived');
  const mode = MODES.includes(input.mode) ? input.mode : 'create';
  const csv = input.csv;
  if (typeof csv !== 'string' || !csv.trim()) fail(400, 'Paste CSV text');
  if (Buffer.byteLength(csv, 'utf8') > MAX_BYTES) fail(400, 'Import must be smaller than 1.5 MB');
  let rows; try { rows = parseCsv(csv, { maxBytes: MAX_BYTES, strictQuotes: true }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2 || rows.length > MAX_ROWS + 1) fail(400, `Provide a header and 1-${MAX_ROWS} rows`);
  const headerRow = rows.shift(); const headers = headerRow.map(clean);
  if (new Set(headers).size !== headers.length) fail(400, 'Column names must be unique');
  const db = { all: q, get: one };
  const fields = await typeFields(db, scope, type);
  const col = resolveColumns(headers, mappingFrom(input), type, fields);
  const dedupe = dedupeKey(input, type, fields, col);
  const users = new Map((await q('SELECT id, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL', [scope.workspaceId])).map((u) => [String(u.email).toLowerCase(), Number(u.id)]));
  const parsed = rows.map((cells, index) => {
    const row = index + 2; const value = { name: String(cells[col.name] ?? '').trim(), cf: {} };
    let error = null; let code = null;
    const bad = (c, msg) => { if (!error) { error = msg || ERROR_CODES[c]; code = c; } };
    if (cells.length !== headers.length) bad('E_COLUMNS');
    else if (!value.name) bad('E_NAME_REQUIRED');
    else if (value.name.length > 190) bad('E_NAME_LONG');
    for (const f of fields) {
      if (col[f.field_key] === undefined) continue;
      const raw = String(cells[col[f.field_key]] ?? '').trim();
      if (raw === '') { value.cf[f.field_key] = ''; continue; }
      let v = raw;
      if (f.field_type === 'user') { const id = /^\d{1,12}$/.test(raw) ? Number(raw) : users.get(raw.toLowerCase()); if (!id) { bad('E_USER_UNKNOWN', `${f.label}: ${ERROR_CODES.E_USER_UNKNOWN}`); continue; } v = String(id); }
      try { value.cf[f.field_key] = coerceValue(f, v) ?? ''; } catch (e) { if (!e.crm) throw e; bad('E_FIELD_INVALID', `${f.label}: ${e.message}`); }
    }
    return { row, value, error, code };
  });
  const saved = { v: 3, kind: 'records', type_id: Number(type.id), mode, update_empty: bool(input.update_empty), dedupe, mapped: Object.fromEntries(Object.entries(col).map(([k, i]) => [k, headerRow[i].replace(/^﻿/, '').trim()])), rows: parsed };
  const planned = await plan(db, scope, saved, type, fields);
  const counts = countsOf(planned); const errors = errorsOf(planned);
  const filename = String(input.filename ?? '').replace(/[^\w .-]/g, '').slice(0, 160);
  const r = await q('INSERT INTO crm_import_batches (workspace_id, project_id, created_by, rows_json, kind, source, row_count, filename, errors_json) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, scope.userId ?? 0, JSON.stringify(saved), 'records', 'csv', parsed.length, filename, JSON.stringify(errors)]);
  return { id: Number(r.insertId), kind: 'records', type_id: Number(type.id), mode, dedupe, update_empty: saved.update_empty, mapped: saved.mapped, headers: headerRow.map((h) => String(h).replace(/^﻿/, '').trim()), counts, rows: planned.slice(0, 100).map(view), errors: errors.slice(0, 100), error_count: errors.length, total: parsed.length };
}
const view = (x) => ({ row: x.row, name: x.value.name, disposition: x.disposition, reason: x.reason || '', code: x.code || null });
const countsOf = (rows) => Object.fromEntries(['create', 'update', 'unchanged', 'duplicate', 'skipped', 'rejected'].map((k) => [k, rows.filter((x) => x.disposition === k).length]));
const errorsOf = (rows) => rows.filter((x) => x.disposition === 'rejected' || x.disposition === 'duplicate').map((x) => ({ row: x.row, code: x.code || 'E_DUPLICATE_FILE', message: x.reason, name: x.value.name, email: '' }));

// What each row would do against the records as they are now. Replanned at apply, so a record changed since the preview is seen.
async function plan(db, scope, saved, type, fields) {
  const existing = await db.all('SELECT id, name FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=?', [scope.workspaceId, scope.projectId, type.id]);
  const byName = new Map(existing.map((r) => [r.name.toLowerCase(), Number(r.id)]));
  const idsOfValues = async (f) => new Map((await db.all('SELECT record_id, value_text FROM crm_custom_field_values WHERE field_id=? AND workspace_id=? AND project_id=?', [f.id, scope.workspaceId, scope.projectId])).map((r) => [String(r.value_text).toLowerCase(), Number(r.record_id)]));
  const uniques = fields.filter((f) => Number(f.is_unique));
  const held = new Map(); for (const f of uniques) held.set(f.field_key, await idsOfValues(f)); // value -> the record that holds it
  const matchBy = saved.dedupe === 'name' ? byName : held.get(saved.dedupe) || new Map();
  const seen = new Set(); const seenUnique = new Map(uniques.map((f) => [f.field_key, new Set()]));
  const out = [];
  for (const r of saved.rows) {
    if (r.error) { out.push({ ...r, disposition: 'rejected', reason: r.error }); continue; }
    const v = r.value; const key = (saved.dedupe === 'name' ? v.name : v.cf[saved.dedupe] || '').toLowerCase();
    if (key && seen.has(key)) { out.push({ ...r, disposition: 'duplicate', code: 'E_DUPLICATE_FILE', reason: ERROR_CODES.E_DUPLICATE_FILE }); continue; }
    if (key) seen.add(key);
    const hit = key ? matchBy.get(key) : undefined;
    if (hit && saved.mode === 'create') { out.push({ ...r, disposition: 'duplicate', code: 'E_DUPLICATE_EXISTING', reason: ERROR_CODES.E_DUPLICATE_EXISTING, match_id: hit }); continue; }
    if (!hit && saved.mode === 'update') { out.push({ ...r, disposition: 'skipped', reason: 'No record to update' }); continue; }
    const selfId = hit || 0;
    let conflict = null;
    for (const f of uniques) {
      const val = v.cf[f.field_key]; if (val === undefined || val === '') continue;
      const lower = String(val).toLowerCase(); const holder = held.get(f.field_key).get(lower);
      if ((holder && holder !== selfId) || seenUnique.get(f.field_key).has(lower)) { conflict = f; break; }
    }
    if (conflict) { out.push({ ...r, disposition: 'rejected', code: 'E_UNIQUE', reason: `${conflict.label}: ${ERROR_CODES.E_UNIQUE}` }); continue; }
    if (Number(type.name_unique) && saved.dedupe !== 'name') {
      const holder = byName.get(v.name.toLowerCase());
      if (holder && holder !== selfId) { out.push({ ...r, disposition: 'rejected', code: 'E_NAME_TAKEN', reason: ERROR_CODES.E_NAME_TAKEN }); continue; }
    }
    if (!hit) {
      const missing = fields.find((f) => Number(f.required) && !NOT_MAPPABLE.has(f.field_type) && !v.cf[f.field_key]);
      if (missing) { out.push({ ...r, disposition: 'rejected', code: 'E_REQUIRED', reason: `${missing.label}: ${ERROR_CODES.E_REQUIRED}` }); continue; }
    }
    for (const f of uniques) { const val = v.cf[f.field_key]; if (val) seenUnique.get(f.field_key).add(String(val).toLowerCase()); }
    out.push({ ...r, disposition: hit ? 'update' : 'create', match_id: hit || null, reason: '' });
  }
  return out;
}

export async function applyRecordImport(scope, input) {
  await assertWriter(scope);
  if (!bool(input.confirm)) fail(400, 'Confirm the import');
  return tx(async (db) => {
    await assertWriter(scope, db);
    const batch = await db.get('SELECT * FROM crm_import_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.batch_id, 'Import'), scope.workspaceId, scope.projectId]);
    let saved; try { saved = batch && JSON.parse(batch.rows_json); } catch { saved = null; }
    if (!batch || !saved || saved.v !== 3 || saved.kind !== 'records') fail(404, 'Import not found');
    if (batch.status === 'applied') return JSON.parse(batch.result_json);
    if (batch.status !== 'preview') fail(409, 'Import is no longer available');
    const type = await readType(scope, saved.type_id, db);
    if (type.archived_at) fail(409, 'This record type is archived');
    const fields = await typeFields(db, scope, type);
    const rows = await plan(db, scope, saved, type, fields);
    const result = { created: 0, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, rejected: 0 };
    for (const r of rows) {
      if (r.disposition !== 'create' && r.disposition !== 'update') { result[r.disposition === 'unchanged' ? 'unchanged' : r.disposition]++; continue; }
      const values = {};
      for (const [k, val] of Object.entries(r.value.cf)) if (val !== '' || (saved.update_empty && r.disposition === 'update')) values[k] = val;
      await db.run('SAVEPOINT import_row');
      try {
        if (r.disposition === 'create') { await createRecordTx(db, scope, { type_id: type.id, name: r.value.name, values }); result.created++; }
        else { await updateRecordTx(db, scope, { record_id: r.match_id, name: saved.dedupe === 'name' ? undefined : r.value.name, values: Object.keys(values).length ? values : undefined }); result.updated++; }
        await db.run('RELEASE SAVEPOINT import_row');
      } catch (e) { // a rule the preview could not see (a limit, a race): this row is undone and counted rejected, the others go on
        if (!e.crm) throw e;
        await db.run('ROLLBACK TO SAVEPOINT import_row'); result.rejected++;
      }
    }
    await recordRun(scope, { source: 'records', file_name: batch.filename, rows_in: batch.row_count, created: result.created, updated: result.updated, skipped: (result.duplicate || 0) + (result.skipped || 0) + (result.unchanged || 0), failed: result.rejected || 0, batch_id: batch.id }, db); // KW Wave 2 F8
    await db.run("UPDATE crm_import_batches SET status='applied', result_json=?, applied_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [JSON.stringify(result), batch.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'records.imported', batch.id, `${type.plural}: ${Object.entries(result).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join('; ') || 'nothing changed'}`);
    return result;
  });
}
