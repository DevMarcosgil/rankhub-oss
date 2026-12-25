// src/crm/assoc-w15.js — W1.5 association labels and limits between a custom record and a contact, opportunity or company (D-A1-011, D-A1-018).
// An association definition names the relationship ("Owner", "Tenant") from one record type to one kind of target, with an optional name for
// the other direction ("Owns" / "Owned by") and two limits:
//   max_per_record   how many targets of that kind one record may be linked to under this label  (empty = no limit)
//   max_per_target   how many records of the type one target may be linked from under this label (empty = no limit)
// relationship shortcut, read from the target's side like the other CRMs do:
//   one_to_one  1 / 1    one_to_many  one target, up to N records (record 1, target N)    many_to_one  a record names up to N targets, a target has 1 record
//   many_to_many  no limit (or the two limits typed in)
// A link made under a label is held to the limits when it is made (page, bulk, import, API, MCP, workflow all end in checkLimits); a limit
// cannot be set below what is already linked. A type with no definition for a kind keeps working with unlabelled links, as before.
// Defining relationships changes the shape of the CRM, so it is for an owner or admin, checked here on the signed-in person.
import { q } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { assertManager } from './access-w15.js';

export const KINDS = ['contact', 'opportunity', 'company'];
export const RELATIONSHIPS = ['one_to_one', 'one_to_many', 'many_to_one', 'many_to_many'];
export const MAX_LIMIT = 1000;
export const MAX_DEFS_PER_TYPE = 30;
const view = (d) => ({ id: Number(d.id), type_id: Number(d.type_id), target_kind: d.target_kind, label: d.label, reverse_label: d.reverse_label || '', max_per_record: d.max_per_record == null ? null : Number(d.max_per_record), max_per_target: d.max_per_target == null ? null : Number(d.max_per_target), relationship: relationshipOf(d) });
export function relationshipOf(d) {
  const r = d.max_per_record == null ? null : Number(d.max_per_record); const t = d.max_per_target == null ? null : Number(d.max_per_target);
  if (r === 1 && t === 1) return 'one_to_one';
  if (r === 1) return 'one_to_many';
  if (t === 1) return 'many_to_one';
  return 'many_to_many';
}
const limitOf = (v, label) => {
  if (v === undefined || v === null || v === '' || v === 'none') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) fail(400, `${label} is a whole number from 1 to ${MAX_LIMIT}, or empty for no limit`);
  return n;
};

export async function listDefs(scope, typeId, db = null) {
  const run = db ? (sql, p) => db.all(sql, p) : q;
  return (await run('SELECT * FROM crm_assoc_defs WHERE workspace_id=? AND project_id=? AND type_id=? ORDER BY target_kind, label', [scope.workspaceId, scope.projectId, typeId])).map(view);
}
async function typeOf(db, scope, ref) { // a type id, or its key
  if (ref == null || ref === '') fail(400, 'Choose a record type');
  const byId = /^\d+$/.test(String(ref));
  const t = await db.get(`SELECT id, plural FROM crm_object_types WHERE ${byId ? 'id' : 'object_key'}=? AND workspace_id=? AND project_id=?`, [byId ? Number(ref) : String(ref), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Record type not found');
  return t;
}
// The most links any one record (or target) holds under a definition: a limit may not be set below it.
async function peak(db, defId, by) {
  const r = await db.get(`SELECT COALESCE(MAX(n),0) AS n FROM (SELECT COUNT(*) AS n FROM crm_object_links WHERE def_id=? GROUP BY ${by}) t`, [defId]);
  return Number(r.n);
}

// input: type_id, def_id (to change one), target_kind, label, reverse_label, relationship + limit, or max_per_record / max_per_target.
export async function saveDef(scope, input) {
  await assertManager(scope, 'define relationships');
  const label = str(input.label, { max: 40, min: 1, label: 'Label' });
  const reverse = str(input.reverse_label, { max: 40, label: 'Name from the other side' });
  let rec; let tgt;
  if (input.relationship) {
    if (!RELATIONSHIPS.includes(input.relationship)) fail(400, `Choose ${RELATIONSHIPS.join(', ')}`);
    const n = limitOf(input.limit, 'The limit');
    rec = input.relationship === 'one_to_one' || input.relationship === 'one_to_many' ? 1 : input.relationship === 'many_to_one' ? n : null;
    tgt = input.relationship === 'one_to_one' || input.relationship === 'many_to_one' ? 1 : input.relationship === 'one_to_many' ? n : null;
    if (input.relationship === 'many_to_many') { rec = limitOf(input.max_per_record, 'Records per target'); tgt = limitOf(input.max_per_target, 'Targets per record'); }
  } else { rec = limitOf(input.max_per_record, 'Targets per record'); tgt = limitOf(input.max_per_target, 'Records per target'); }
  return tx(async (db) => {
    await assertManager(scope, 'define relationships', db);
    if (input.def_id) {
      const cur = await db.get('SELECT * FROM crm_assoc_defs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.def_id, 'Relationship'), scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Relationship not found');
      if (rec != null && await peak(db, cur.id, 'record_id') > rec) fail(409, `A record already has more than ${rec} link(s) under "${cur.label}". Remove some first.`);
      if (tgt != null && await peak(db, cur.id, 'target_kind, target_id') > tgt) fail(409, `Something already has more than ${tgt} record(s) linked under "${cur.label}". Remove some first.`);
      if (await db.get('SELECT id FROM crm_assoc_defs WHERE project_id=? AND type_id=? AND target_kind=? AND label=? AND id<>?', [scope.projectId, cur.type_id, cur.target_kind, label, cur.id])) fail(409, 'That kind already has a relationship with this label');
      await db.run('UPDATE crm_assoc_defs SET label=?, reverse_label=?, max_per_record=?, max_per_target=? WHERE id=? AND workspace_id=?', [label, reverse, rec, tgt, cur.id, scope.workspaceId]);
      await activity(db, scope, 'assoc_def.updated', cur.id, `${label} (${cur.target_kind})`);
      return { id: Number(cur.id) };
    }
    const t = await typeOf(db, scope, input.type_id ?? input.type);
    const kind = KINDS.includes(input.target_kind) ? input.target_kind : fail(400, 'Choose contact, opportunity or company');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_assoc_defs WHERE workspace_id=? AND project_id=? AND type_id=?', [scope.workspaceId, scope.projectId, t.id])).n) >= MAX_DEFS_PER_TYPE) fail(409, `Use up to ${MAX_DEFS_PER_TYPE} relationships per record type`);
    if (await db.get('SELECT id FROM crm_assoc_defs WHERE project_id=? AND type_id=? AND target_kind=? AND label=?', [scope.projectId, t.id, kind, label])) fail(409, 'That kind already has a relationship with this label');
    const r = await db.run('INSERT INTO crm_assoc_defs (workspace_id, project_id, type_id, target_kind, label, reverse_label, max_per_record, max_per_target, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, t.id, kind, label, reverse, rec, tgt, scope.userId ?? null]);
    await activity(db, scope, 'assoc_def.created', r.insertId, `${t.plural}: ${label} (${kind})`);
    return { id: Number(r.insertId) };
  });
}
// Links made under the label keep their record-to-target link, but lose the label.
export async function deleteDef(scope, input) {
  await assertManager(scope, 'remove relationships');
  return tx(async (db) => {
    await assertManager(scope, 'remove relationships', db);
    const cur = await db.get('SELECT * FROM crm_assoc_defs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.def_id, 'Relationship'), scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Relationship not found');
    await db.run('UPDATE crm_object_links SET def_id=NULL WHERE def_id=? AND workspace_id=? AND project_id=?', [cur.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_assoc_defs WHERE id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
    await activity(db, scope, 'assoc_def.deleted', cur.id, cur.label);
    return { deleted: true };
  });
}

// Which definition a new link falls under. ref: { def_id } or { label } (what the caller named), or nothing. Unlabelled when the type has no
// definition for that kind; the only definition when there is exactly one; otherwise the caller must say.
export async function pickDef(db, scope, typeId, kind, ref = {}) {
  const defs = await db.all('SELECT * FROM crm_assoc_defs WHERE workspace_id=? AND project_id=? AND type_id=? AND target_kind=? ORDER BY id', [scope.workspaceId, scope.projectId, typeId, kind]);
  const wantId = ref.def_id ?? ref.relationship_id; const wantLabel = ref.label;
  if (wantId != null && wantId !== '') { const d = defs.find((x) => Number(x.id) === Number(wantId)); if (!d) fail(404, 'Relationship not found for this record type'); return d; }
  if (wantLabel) { const d = defs.find((x) => x.label.toLowerCase() === String(wantLabel).trim().toLowerCase()); if (!d) fail(404, `No relationship called "${String(wantLabel).slice(0, 40)}" for this record type`); return d; }
  if (!defs.length) return null;
  if (defs.length === 1) return defs[0];
  return fail(400, `Choose how they are related: ${defs.map((d) => d.label).join(', ')}`);
}
// Called with the record and the target locked. `exceptLink` is a link being relabelled (it does not count against itself).
export async function checkLimits(db, scope, def, recordId, kind, targetId) {
  if (!def) return;
  if (def.max_per_record != null) {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_object_links WHERE def_id=? AND record_id=? AND workspace_id=? AND NOT (target_kind=? AND target_id=?) FOR UPDATE', [def.id, recordId, scope.workspaceId, kind, targetId])).n); // locking reads: they see links committed while this waited for the lock
    if (n >= def.max_per_record) fail(409, `A record can have ${def.max_per_record === 1 ? 'only one' : `up to ${def.max_per_record}`} ${kind} under "${def.label}"`);
  }
  if (def.max_per_target != null) {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_object_links WHERE def_id=? AND target_kind=? AND target_id=? AND workspace_id=? AND record_id<>? FOR UPDATE', [def.id, kind, targetId, scope.workspaceId, recordId])).n);
    if (n >= def.max_per_target) fail(409, `That ${kind} already has ${def.max_per_target === 1 ? 'a record' : `${def.max_per_target} records`} under "${def.label}"`);
  }
}
