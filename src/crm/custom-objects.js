// Custom objects (GHL parity wave 2, lane 18; GHL-094). A workspace defines its own record types (Property, Vehicle,
// Warranty ...) with their own fields, lists the records, and links each record to contacts, opportunities or companies.
// Fields are the existing custom-field engine (src/crm/depth.js): a record type's fields are crm_custom_fields rows with
// object_type 'o<type id>', so the same types, required flags and show-if rules apply, and values sit in
// crm_custom_field_values. Same contract as depth.js: every function takes a scope { workspaceId, projectId, userId }
// from the signed-in session; no tenant id is ever read from request input.
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity } from './store.js';
import { createField, updateField, listFields, saveValuesTx, fieldValues } from './depth.js';
import { visibleKeys } from './field-rules.js';
import { FIELD_SQL } from './fields-w14.js';
import { objectKey, fieldObjectType, LINK_KINDS } from './object-rules.js';
import { eOn, linkedRecords } from './workflow-e13.js'; // lane E D-A3-064
import { assertWriter, assertManager } from './access-w15.js'; // W1.5: who may write is checked in the function every path calls
import { pickDef, checkLimits } from './assoc-w15.js'; // W1.5 D-A1-011, D-A1-018

const bool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
const MAX_TYPES = 20;
const MAX_RECORDS = 20000;
const MAX_LINKS = 200;
const LINK_TABLE = { contact: 'crm_contacts', opportunity: 'crm_opportunities', company: 'crm_companies' };
const LINK_NAME = { contact: 'name', opportunity: 'title', company: 'name' };
const plain = (v) => (typeof v === 'string' ? JSON.parse(v || '{}') : (v || {}));

// ---------- record types ----------
export async function listTypes(scope, { includeArchived = false } = {}) {
  return q(`SELECT t.*, (SELECT COUNT(*) FROM crm_object_records r WHERE r.workspace_id=t.workspace_id AND r.project_id=t.project_id AND r.type_id=t.id AND r.archived_at IS NULL) AS records
    FROM crm_object_types t WHERE t.workspace_id=? AND t.project_id=? ${includeArchived ? '' : 'AND t.archived_at IS NULL'} ORDER BY t.plural, t.id`, [scope.workspaceId, scope.projectId]);
}
// By numeric id or by key.
export async function readType(scope, ref, db = { get: one }) {
  const byId = /^\d+$/.test(String(ref));
  const row = await db.get(`SELECT * FROM crm_object_types WHERE ${byId ? 'id' : 'object_key'}=? AND workspace_id=? AND project_id=?`, [byId ? Number(ref) : String(ref), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Record type not found');
  return row;
}
export async function createType(scope, input) {
  if (bool(input.name_unique)) await assertManager(scope, 'make the main field unique'); // W1.5 D-A1-010
  const singular = str(input.singular, { max: 60, min: 1, label: 'Name' });
  const plural = str(input.plural, { max: 60, label: 'Plural name' }) || `${singular}s`;
  const key = objectKey(input.object_key, plural);
  const nameLabel = str(input.name_label, { max: 60, label: 'Name field label' }) || 'Name';
  const description = str(input.description, { max: 300, label: 'Description' });
  return tx(async (db) => {
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_object_types WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_TYPES) fail(409, `Use up to ${MAX_TYPES} record types`);
    if (await db.get('SELECT id FROM crm_object_types WHERE project_id=? AND object_key=?', [scope.projectId, key])) fail(409, 'A record type with that key already exists');
    const r = await db.run('INSERT INTO crm_object_types (workspace_id, project_id, object_key, singular, plural, name_label, description, name_unique, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, key, singular, plural, nameLabel, description, bool(input.name_unique) ? 1 : 0, scope.userId ?? null]);
    await activity(db, scope, 'object_type.created', r.insertId, plural);
    return { id: r.insertId, object_key: key };
  });
}
export async function updateType(scope, input) {
  if (input.name_unique !== undefined) await assertManager(scope, 'make the main field unique'); // W1.5 D-A1-010
  return tx(async (db) => {
    const t = await db.get('SELECT * FROM crm_object_types WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.type_id, 'Record type'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Record type not found');
    const singular = input.singular === undefined ? t.singular : str(input.singular, { max: 60, min: 1, label: 'Name' });
    const plural = input.plural === undefined ? t.plural : str(input.plural, { max: 60, min: 1, label: 'Plural name' });
    const nameLabel = input.name_label === undefined ? t.name_label : (str(input.name_label, { max: 60, label: 'Name field label' }) || 'Name');
    const description = input.description === undefined ? t.description : str(input.description, { max: 300, label: 'Description' });
    const archived = input.archived === undefined ? t.archived_at : (bool(input.archived) ? new Date() : null);
    const nameUnique = input.name_unique === undefined ? Number(t.name_unique) : (bool(input.name_unique) ? 1 : 0);
    if (nameUnique && !Number(t.name_unique)) { // turning it on: two records may not already share a name
      const dup = await db.get('SELECT name FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? GROUP BY name HAVING COUNT(*)>1 LIMIT 1', [scope.workspaceId, scope.projectId, t.id]);
      if (dup) fail(409, `Two records are already called "${String(dup.name).slice(0, 60)}". Rename one first.`);
    }
    await db.run('UPDATE crm_object_types SET singular=?, plural=?, name_label=?, description=?, archived_at=?, name_unique=? WHERE id=? AND workspace_id=?', [singular, plural, nameLabel, description, archived, nameUnique, t.id, scope.workspaceId]);
    await activity(db, scope, 'object_type.updated', t.id, plural);
    return { id: Number(t.id) };
  });
}

// ---------- fields (the existing custom-field engine, one record type at a time) ----------
export const typeFields = (scope, type, opts) => listFields(scope, fieldObjectType(type.id), opts);
export async function addTypeField(scope, input) {
  const t = await readType(scope, idOf(input.type_id, 'Record type'));
  if (t.archived_at) fail(409, 'This record type is archived');
  return createField(scope, { ...input, object_type: fieldObjectType(t.id) });
}
export async function changeTypeField(scope, input) {
  const t = await readType(scope, idOf(input.type_id, 'Record type'));
  const f = await one('SELECT id FROM crm_custom_fields WHERE id=? AND workspace_id=? AND project_id=? AND object_type=?', [idOf(input.field_id, 'Field'), scope.workspaceId, scope.projectId, fieldObjectType(t.id)]);
  if (!f) fail(404, 'Field not found');
  return updateField(scope, input);
}

// ---------- records ----------
const clean = (v, label = 'Name') => str(v, { max: 190, min: 1, label });
async function checkRequired(db, scope, type, recordId) {
  const fields = await db.all(`${FIELD_SQL} WHERE f.workspace_id=? AND f.project_id=? AND f.object_type=? AND f.archived_at IS NULL`, [scope.workspaceId, scope.projectId, fieldObjectType(type.id)]);
  const have = {};
  for (const r of await db.all('SELECT f.field_key, v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.workspace_id=? AND v.project_id=? AND v.record_id=? AND f.object_type=?', [scope.workspaceId, scope.projectId, recordId, fieldObjectType(type.id)])) have[r.field_key] = r.value_text;
  const shown = visibleKeys(fields, have);
  for (const f of fields) if (Number(f.required) && shown.has(f.field_key) && (have[f.field_key] == null || have[f.field_key] === '')) fail(400, `${f.label} is required`);
}
async function targetRow(db, scope, kind, id) {
  if (!LINK_KINDS.includes(kind)) fail(400, 'Link to a contact, opportunity or company');
  const t = LINK_TABLE[kind];
  const row = await db.get(`SELECT id, ${LINK_NAME[kind]} AS label FROM ${t} WHERE id=? AND workspace_id=? AND project_id=?${kind === 'contact' ? ' AND deleted_at IS NULL AND merged_into_id IS NULL' : ''} FOR UPDATE`, [idOf(id, kind), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, `${kind[0].toUpperCase()}${kind.slice(1)} not found`);
  return row;
}
// ref: { label } or { def_id } names the relationship (W1.5); the target row is locked so two links to one target cannot both pass its limit.
async function insertLink(db, scope, rec, kind, id, ref = {}) {
  const row = await targetRow(db, scope, kind, id);
  const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_object_links WHERE record_id=? AND workspace_id=?', [rec.id, scope.workspaceId])).n);
  const had = await db.get('SELECT id, def_id FROM crm_object_links WHERE record_id=? AND workspace_id=? AND target_kind=? AND target_id=?', [rec.id, scope.workspaceId, kind, row.id]);
  if (n >= MAX_LINKS && !had) fail(409, `Link a record to up to ${MAX_LINKS} others`);
  const def = await pickDef(db, scope, rec.type_id, kind, ref);
  if (had && (def ? Number(had.def_id) === Number(def.id) : had.def_id == null)) return { ...row, def };
  await checkLimits(db, scope, def, rec.id, kind, row.id);
  if (had) await db.run('UPDATE crm_object_links SET def_id=? WHERE id=? AND workspace_id=? AND project_id=?', [def?.id ?? null, had.id, scope.workspaceId, scope.projectId]);
  else await db.run('INSERT INTO crm_object_links (workspace_id, project_id, record_id, target_kind, target_id, def_id) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, rec.id, kind, row.id, def?.id ?? null]);
  return { ...row, def };
}
// W1.6 D-A1-021: a workflow step links a record inside its own transaction (limits and labels are checked exactly as for a person).
export async function linkTx(db, scope, rec, kind, id, ref = {}) {
  const row = await insertLink(db, scope, { id: rec.id, type_id: rec.type_id, name: rec.name }, kind, id, ref);
  await activity(db, scope, 'object_record.linked', rec.id, `${rec.name} to ${kind}: ${row.label}`);
  return row;
}
async function ownedRecord(db, scope, id, lock = false) {
  const r = await db.get(`SELECT * FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Record'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Record not found');
  return r;
}

// W1.5 D-A1-010: with "main field unique" on, no two records of the type share a name. The type row is locked while the name is checked.
async function assertNameFree(db, scope, type, name, exceptId = 0) {
  if (!Number(type.name_unique)) return;
  await db.get('SELECT id FROM crm_object_types WHERE id=? AND workspace_id=? FOR UPDATE', [type.id, scope.workspaceId]);
  if (await db.get('SELECT id FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND name=? AND id<>? LIMIT 1 FOR UPDATE', [scope.workspaceId, scope.projectId, type.id, name, exceptId])) fail(409, 'A record with the same value already exists'); // locking read: sees a commit made while this waited
}
// input: type_id, name, values ({ field_key: value } or JSON), links ([{ kind, id, label }] or JSON) or contact_id / opportunity_id / company_id (+ label).
// createRecordTx runs inside the caller's transaction (the CSV import makes many in one).
export async function createRecordTx(db, scope, input) {
  await assertWriter(scope, db);
  const name = clean(input.name, 'Name');
  const values = plain(input.values);
  const links = typeof input.links === 'string' ? JSON.parse(input.links || '[]') : [...(input.links || [])];
  if (!Array.isArray(links)) fail(400, 'Links are invalid');
  for (const k of LINK_KINDS) if (input[`${k}_id`]) links.push({ kind: k, id: input[`${k}_id`], label: input.label });
  const type = await readType(scope, idOf(input.type_id, 'Record type'), db);
  if (type.archived_at) fail(409, 'This record type is archived');
  if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=?', [scope.workspaceId, scope.projectId, type.id])).n) >= MAX_RECORDS) fail(409, `Use up to ${MAX_RECORDS} records per type`);
  await assertNameFree(db, scope, type, name);
  const r = await db.run('INSERT INTO crm_object_records (workspace_id, project_id, type_id, name, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, type.id, name, scope.userId ?? null]);
  await saveValuesTx(db, scope, fieldObjectType(type.id), r.insertId, values);
  await checkRequired(db, scope, type, r.insertId);
  for (const l of links) await insertLink(db, scope, { id: r.insertId, type_id: type.id, name }, String(l.kind), l.id, { label: l.label, def_id: l.def_id });
  await activity(db, scope, 'object_record.created', r.insertId, `${type.singular}: ${name}`);
  await (await import('./records-w16.js')).emitRecordEvent(db, { ...scope, _workflow_id: input._workflow_id }, 'record_created', { id: r.insertId, name }, type);
  return { id: r.insertId, type_id: Number(type.id) };
}
export const createRecord = (scope, input) => txRetry((db) => createRecordTx(db, scope, input)); // retried when the database asks (a unique value or a limit is checked under a lock)
export async function updateRecordTx(db, scope, input) {
  await assertWriter(scope, db);
  const values = input.values === undefined ? null : plain(input.values);
  const rec = await ownedRecord(db, scope, input.record_id, true);
  if (input.revision !== undefined && Number(input.revision) !== Number(rec.revision)) fail(409, 'This record changed. Refresh before saving.');
  const type = await readType(scope, rec.type_id, db);
  const name = input.name === undefined ? rec.name : clean(input.name, 'Name');
  if (name !== rec.name) await assertNameFree(db, scope, type, name, rec.id);
  if (values) { await saveValuesTx(db, scope, fieldObjectType(type.id), rec.id, values); await checkRequired(db, scope, type, rec.id); }
  await db.run('UPDATE crm_object_records SET name=?, archived_at=?, revision=revision+1 WHERE id=? AND workspace_id=?', [name, input.archived === undefined ? rec.archived_at : (bool(input.archived) ? new Date() : null), rec.id, scope.workspaceId]);
  await activity(db, scope, 'object_record.updated', rec.id, `${type.singular}: ${name}`);
  const changed = [...(name !== rec.name ? ['name'] : []), ...(values ? Object.keys(values) : [])];
  if (changed.length) await (await import('./records-w16.js')).emitRecordEvent(db, { ...scope, _workflow_id: input._workflow_id }, 'record_changed', { id: rec.id, name }, type, changed);
  return { id: Number(rec.id) };
}
export const updateRecord = (scope, input) => txRetry((db) => updateRecordTx(db, scope, input));
// input: record_id, target_kind, target_id, and optionally label (or def_id): the relationship, when the record type defines any.
export async function addLink(scope, input) {
  return txRetry(async (db) => {
    await assertWriter(scope, db);
    const rec = await ownedRecord(db, scope, input.record_id, true);
    const row = await insertLink(db, scope, rec, String(input.target_kind), input.target_id, { label: input.label, def_id: input.def_id });
    await activity(db, scope, 'object_record.linked', rec.id, `${rec.name} to ${input.target_kind}: ${row.label}${row.def ? ` (${row.def.label})` : ''}`);
    return { record_id: Number(rec.id), target_kind: String(input.target_kind), target_id: Number(row.id), label: row.def?.label ?? null };
  });
}
export async function removeLink(scope, input) {
  return tx(async (db) => {
    await assertWriter(scope, db);
    const rec = await ownedRecord(db, scope, input.record_id, true);
    if (!LINK_KINDS.includes(String(input.target_kind))) fail(400, 'Link to a contact, opportunity or company');
    const r = await db.run('DELETE FROM crm_object_links WHERE record_id=? AND workspace_id=? AND project_id=? AND target_kind=? AND target_id=?', [rec.id, scope.workspaceId, scope.projectId, String(input.target_kind), idOf(input.target_id, 'Target')]);
    await activity(db, scope, 'object_record.unlinked', rec.id, rec.name);
    return { removed: Number(r.affectedRows) > 0 };
  });
}

// List one type's records: search by name, archived or not, and optionally only those linked to one contact / deal / company.
export async function listRecords(scope, typeRef, { search = '', archived = false, link = null, limit = 100, offset = 0 } = {}) {
  const type = await readType(scope, typeRef);
  const args = [scope.workspaceId, scope.projectId, type.id];
  let where = `r.workspace_id=? AND r.project_id=? AND r.type_id=? AND r.archived_at IS ${bool(archived) ? 'NOT ' : ''}NULL`;
  if (search) { where += ' AND r.name LIKE ?'; args.push(`%${String(search).slice(0, 190).replace(/[\\%_]/g, '\\$&')}%`); }
  if (link) {
    if (!LINK_KINDS.includes(link.kind)) fail(400, 'Link to a contact, opportunity or company');
    where += ' AND EXISTS (SELECT 1 FROM crm_object_links l WHERE l.record_id=r.id AND l.workspace_id=r.workspace_id AND l.target_kind=? AND l.target_id=?)';
    args.push(link.kind, idOf(link.id, link.kind));
  }
  const rows = await q(`SELECT r.*, (SELECT COUNT(*) FROM crm_object_links l WHERE l.record_id=r.id AND l.workspace_id=r.workspace_id) AS links
    FROM crm_object_records r WHERE ${where} ORDER BY r.id DESC LIMIT ? OFFSET ?`, [...args, Math.min(Math.max(Number(limit) || 100, 1), 500), Math.max(Number(offset) || 0, 0)]);
  const vals = await fieldValues(scope, fieldObjectType(type.id), rows.map((r) => r.id));
  return { type, items: rows.map((r) => ({ ...r, values: vals.get(r.id) || {} })) };
}
export async function readRecord(scope, id) {
  const rec = await ownedRecord({ get: one }, scope, id);
  const type = await readType(scope, rec.type_id);
  const values = (await fieldValues(scope, fieldObjectType(type.id), [rec.id])).get(rec.id) || {};
  const rows = await q('SELECT l.target_kind, l.target_id, d.label, d.reverse_label FROM crm_object_links l LEFT JOIN crm_assoc_defs d ON d.id=l.def_id AND d.workspace_id=l.workspace_id WHERE l.record_id=? AND l.workspace_id=? AND l.project_id=? ORDER BY l.id', [rec.id, scope.workspaceId, scope.projectId]);
  const links = [];
  for (const l of rows) {
    const t = await one(`SELECT ${LINK_NAME[l.target_kind]} AS label FROM ${LINK_TABLE[l.target_kind]} WHERE id=? AND workspace_id=? AND project_id=?`, [l.target_id, scope.workspaceId, scope.projectId]);
    links.push({ kind: l.target_kind, id: Number(l.target_id), label: t?.label ?? '(removed)', relation: l.label || '', reverse: l.reverse_label || '' });
  }
  const out = { ...rec, type, values, links };
  if (eOn('workflowRecordLinks')) out.linked_records = (await linkedRecords({ all: q }, scope, rec.id)).map((x) => ({ id: Number(x.id), name: x.name, type_id: Number(x.type_id) })); // lane E D-A3-064: records linked by the Associate records step
  return out;
}
// Records of any type linked to one contact / deal / company (for the other record's page).
export async function recordsLinkedTo(scope, kind, targetId) {
  if (!LINK_KINDS.includes(kind)) fail(400, 'Link to a contact, opportunity or company');
  return q(`SELECT r.id, r.name, t.id AS type_id, t.singular, t.plural, t.object_key, COALESCE(NULLIF(d.reverse_label, ''), d.label, '') AS relation FROM crm_object_links l
    LEFT JOIN crm_assoc_defs d ON d.id=l.def_id AND d.workspace_id=l.workspace_id
    JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.archived_at IS NULL
    JOIN crm_object_types t ON t.id=r.type_id AND t.workspace_id=r.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind=? AND l.target_id=? ORDER BY t.plural, r.name LIMIT 200`, [scope.workspaceId, scope.projectId, kind, idOf(targetId, kind)]);
}
