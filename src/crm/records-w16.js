// src/crm/records-w16.js — W1.6 custom records: ready-made object templates (D-A1-022), default activity associations (D-A1-019) and the
// workflow triggers and steps for records (D-A1-021 associations in workflows, D-A1-023 record created / changed and create / update / delete).
// Everything takes a scope { workspaceId, projectId, userId } and works inside this project only. Workflow steps run inside the step's own
// transaction (the same db handle) and have no author, so they follow the same rules a workflow always has; nothing here sends a message.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { assertManager } from './access-w15.js';
import * as obj from './custom-objects.js';
import { saveDef } from './assoc-w15.js';
import { emitEvent } from './events.js';

// ---------------------------------------------------------------- D-A1-022 object templates
// A template creates record types, their fields and their relationships to contacts / opportunities / companies in one go. Own wording and layout.
export const OBJECT_TEMPLATES = {
  properties: { title: 'Properties and owners', blurb: 'Buildings you work on, who owns them and who rents them.', types: [
    { key: 'property', singular: 'Property', plural: 'Properties', name_label: 'Address', fields: [
      { label: 'Property type', field_type: 'select', options: ['House', 'Rental', 'Apartment building', 'Commercial'] }, { label: 'Year built', field_type: 'number' }, { label: 'Roof type', field_type: 'select', options: ['Shingle', 'Metal', 'TPO', 'PVC', 'EPDM', 'Other'] }, { label: 'Notes', field_type: 'textarea' }],
      assoc: [{ target_kind: 'contact', label: 'Owner', reverse_label: 'Owns', relationship: 'many_to_many' }, { target_kind: 'contact', label: 'Tenant', reverse_label: 'Rents', relationship: 'many_to_many' }] }] },
  vehicles: { title: 'Vehicles and drivers', blurb: 'Company trucks and vans with the person who drives each one.', types: [
    { key: 'vehicle', singular: 'Vehicle', plural: 'Vehicles', name_label: 'Plate', name_unique: true, fields: [
      { label: 'Make', field_type: 'text' }, { label: 'Model', field_type: 'text' }, { label: 'Year', field_type: 'number' }, { label: 'Next service due', field_type: 'date' }],
      assoc: [{ target_kind: 'contact', label: 'Driver', reverse_label: 'Drives', relationship: 'one_to_many', limit: 1 }] }] },
  warranties: { title: 'Warranties', blurb: 'Warranties you give, who holds them and which job they belong to.', types: [
    { key: 'warranty', singular: 'Warranty', plural: 'Warranties', name_label: 'Warranty number', fields: [
      { label: 'Coverage', field_type: 'select', options: ['Workmanship', 'Materials', 'Workmanship and materials'] }, { label: 'Starts', field_type: 'date' }, { label: 'Ends', field_type: 'date' }, { label: 'Terms', field_type: 'textarea' }],
      assoc: [{ target_kind: 'contact', label: 'Holder', reverse_label: 'Holds', relationship: 'many_to_many' }, { target_kind: 'opportunity', label: 'Job', reverse_label: 'Warranty', relationship: 'many_to_many' }] }] },
  equipment: { title: 'Equipment and sites', blurb: 'Equipment you service, where it sits and its service dates.', types: [
    { key: 'equipment', singular: 'Equipment', plural: 'Equipment', name_label: 'Serial number', name_unique: true, fields: [
      { label: 'Manufacturer', field_type: 'text' }, { label: 'Installed on', field_type: 'date' }, { label: 'Last serviced', field_type: 'date' }, { label: 'Service every (months)', field_type: 'number' }],
      assoc: [{ target_kind: 'company', label: 'Site', reverse_label: 'Equipment', relationship: 'many_to_many' }] }] },
};
export const objectTemplateList = () => Object.entries(OBJECT_TEMPLATES).map(([key, t]) => ({ key, title: t.title, blurb: t.blurb, types: t.types.map((x) => x.plural) }));
export async function applyObjectTemplate(scope, input) {
  await assertManager(scope, 'add a record template');
  const t = OBJECT_TEMPLATES[String(input.template || '')];
  if (!t) fail(400, `Choose a template: ${Object.keys(OBJECT_TEMPLATES).join(', ')}`);
  const existing = await q('SELECT object_key FROM crm_object_types WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const taken = t.types.filter((x) => existing.some((e) => e.object_key === x.key));
  if (taken.length) fail(409, `You already have a record type called ${taken.map((x) => x.plural).join(', ')}. Rename or archive it first, then add the template.`);
  if (existing.length + t.types.length > 20) fail(409, 'Use up to 20 record types');
  const made = [];
  try {
    for (const x of t.types) {
      const ty = await obj.createType(scope, { singular: x.singular, plural: x.plural, object_key: x.key, name_label: x.name_label, name_unique: x.name_unique ? '1' : undefined, description: `From the "${t.title}" template` });
      made.push(ty.id);
      await q('UPDATE crm_object_types SET template_key=? WHERE id=? AND workspace_id=?', [String(input.template), ty.id, scope.workspaceId]);
      for (const f of x.fields) await obj.addTypeField(scope, { type_id: ty.id, ...f });
      for (const a of x.assoc || []) await saveDef(scope, { type_id: ty.id, ...a });
    }
  } catch (e) { // a partly built template is removed again; nothing else was touched
    for (const id of made) {
      await q('DELETE FROM crm_assoc_defs WHERE type_id=? AND workspace_id=?', [id, scope.workspaceId]);
      await q('DELETE FROM crm_custom_fields WHERE object_type=? AND workspace_id=? AND project_id=?', [`o${id}`, scope.workspaceId, scope.projectId]);
      await q('DELETE FROM crm_object_types WHERE id=? AND workspace_id=?', [id, scope.workspaceId]);
    }
    throw e;
  }
  await tx((db) => activity(db, scope, 'object_template.applied', made[0] ?? null, t.title));
  return { template: String(input.template), types: made.length, type_ids: made };
}

// ---------------------------------------------------------------- D-A1-019 default activity associations
export const ACTIVITY_KINDS = ['task', 'note', 'appointment'];
export async function listActivityRules(scope) {
  return q(`SELECT r.id, r.kind, r.target_kind, r.type_id, t.plural AS type_name FROM crm_activity_assoc_rules r LEFT JOIN crm_object_types t ON t.id=r.type_id AND t.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.kind, r.id`, [scope.workspaceId, scope.projectId]);
}
// input: kind (task | note | appointment), target ('company' or a record type id / key). New activity of that kind on a contact is attached to the contact's company, or to the
// records of that type the contact is linked to.
export async function saveActivityRule(scope, input) {
  await assertManager(scope, 'set default associations');
  const kind = ACTIVITY_KINDS.includes(input.kind) ? input.kind : fail(400, `Choose ${ACTIVITY_KINDS.join(', ')}`);
  const target = String(input.target ?? input.target_kind ?? '');
  return tx(async (db) => {
    await assertManager(scope, 'set default associations', db);
    let targetKind = 'company'; let typeId = 0;
    if (target !== 'company') {
      const byId = /^\d+$/.test(target);
      const t = await db.get(`SELECT id FROM crm_object_types WHERE ${byId ? 'id' : 'object_key'}=? AND workspace_id=? AND project_id=? AND archived_at IS NULL`, [byId ? Number(target) : target, scope.workspaceId, scope.projectId]);
      if (!t) fail(404, 'Record type not found');
      targetKind = 'record'; typeId = Number(t.id);
    }
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_activity_assoc_rules WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 30) fail(409, 'Use up to 30 default associations');
    const r = await db.run('INSERT IGNORE INTO crm_activity_assoc_rules (workspace_id, project_id, kind, target_kind, type_id, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, kind, targetKind, typeId, scope.userId ?? null]);
    if (!r.affectedRows) fail(409, 'That default association already exists');
    await activity(db, scope, 'activity_rule.created', r.insertId, `${kind} -> ${targetKind === 'company' ? 'company' : `record type ${typeId}`}`);
    return { id: Number(r.insertId) };
  });
}
export async function deleteActivityRule(scope, input) {
  await assertManager(scope, 'remove default associations');
  const r = await q('DELETE FROM crm_activity_assoc_rules WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.rule_id, 'Rule'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Rule not found');
  return { deleted: true };
}
// Called inside the transaction that made the activity. Cheap when the project has no rules (one indexed read).
export async function applyActivityRules(db, scope, kind, activityId, contactId) {
  if (!scope.projectId || contactId == null) return 0;
  const rules = await db.all('SELECT target_kind, type_id FROM crm_activity_assoc_rules WHERE workspace_id=? AND project_id=? AND kind=?', [scope.workspaceId, scope.projectId, kind]);
  if (!rules.length) return 0;
  const contact = await db.get('SELECT company_id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [contactId, scope.workspaceId, scope.projectId]);
  if (!contact) return 0;
  const targets = [];
  for (const r of rules) {
    if (r.target_kind === 'company') {
      if (contact.company_id) { const co = await db.get('SELECT id FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [contact.company_id, scope.workspaceId, scope.projectId]); if (co) targets.push(['company', Number(co.id)]); }
    } else {
      const recs = await db.all(`SELECT r.id FROM crm_object_links l JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.archived_at IS NULL AND r.type_id=?
        WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' AND l.target_id=? ORDER BY r.id LIMIT 5`, [r.type_id, scope.workspaceId, scope.projectId, contactId]);
      for (const x of recs) targets.push(['record', Number(x.id)]);
    }
  }
  let n = 0;
  for (const [tk, tid] of targets) {
    if (kind === 'appointment') {
      const col = tk === 'company' ? 'company_id' : 'record_id';
      const r = await db.run(`UPDATE crm_appointments SET ${col}=? WHERE id=? AND workspace_id=? AND project_id=? AND ${col} IS NULL`, [tid, activityId, scope.workspaceId, scope.projectId]); n += Number(r.affectedRows);
    } else if (kind === 'note') {
      const note = await db.get('SELECT body, is_private FROM crm_notes WHERE id=? AND workspace_id=?', [activityId, scope.workspaceId]);
      if (!note || Number(note.is_private)) continue; // a private note never leaves its author
      const r = await db.run('INSERT INTO crm_panel_notes (workspace_id, project_id, kind, ref_id, body, actor_id, source_note_id) SELECT ?,?,?,?,?,?,? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM crm_panel_notes WHERE workspace_id=? AND kind=? AND ref_id=? AND source_note_id=?)',
        [scope.workspaceId, scope.projectId, tk, tid, String(note.body).slice(0, 5000), scope.userId ?? null, activityId, scope.workspaceId, tk, tid, activityId]); n += Number(r.affectedRows);
    } else {
      const r = await db.run('INSERT IGNORE INTO crm_activity_links (workspace_id, project_id, kind, activity_id, target_kind, target_id) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, 'task', activityId, tk, tid]); n += Number(r.affectedRows);
    }
  }
  return n;
}
// Tasks attached by a default association, for the company / record panel.
export async function linkedTaskIds(scope, targetKind, targetId) {
  return (await q('SELECT activity_id FROM crm_activity_links WHERE workspace_id=? AND project_id=? AND kind=? AND target_kind=? AND target_id=? LIMIT 200', [scope.workspaceId, scope.projectId, 'task', targetKind, targetId])).map((r) => Number(r.activity_id));
}

// ---------------------------------------------------------------- D-A1-023 / D-A1-021 workflow triggers and steps for records
export const RECORD_TRIGGERS = { record_created: 'Custom record created', record_changed: 'Custom record changed' };
export const RECORD_TRIGGER_FILTERS = { record_created: ['type'], record_changed: ['type', 'fields_contains'] };
export const RECORD_STEP_TYPES = new Set(['create_record', 'update_record', 'delete_record', 'associate_record']);
export const RECORD_STEP_LABELS = { create_record: 'Create custom record', update_record: 'Update custom record', delete_record: 'Archive custom record', associate_record: 'Associate custom record' };
const VALUES = ['values', 'Field values, one per line as key: value (merge fields allowed)', 'textarea'];
export const RECORD_STEP_FIELDS = {
  create_record: [['record_type', 'Record type key', 'text'], ['name', 'Name (merge fields allowed)', 'text'], VALUES, ['link_contact', 'Link it to the contact in this run', 'select:|yes'], ['out', 'Save the new record id as variable (letters, digits, _)', 'text']],
  update_record: [['which', 'Which record', 'select:trigger|linked'], ['record_type', 'Record type key (needed for "linked")', 'text'], ['name', 'New name (empty = unchanged)', 'text'], VALUES],
  delete_record: [['which', 'Which record', 'select:trigger|linked'], ['record_type', 'Record type key (needed for "linked")', 'text']],
  associate_record: [['mode', 'Do', 'select:add|remove'], ['record_type', 'Record type key', 'text'], ['find', 'Find the record', 'select:trigger|name'], ['name', 'Record name to find (merge fields allowed)', 'text'], ['create_if_missing', 'Create it when no record has that name', 'select:|yes'],
    ['with', 'Associate it with', 'select:contact|company|opportunity'], ['label', 'Relationship label (when the type has several)', 'text']],
};
export const RECORD_STEP_REQUIRED = { create_record: ['record_type', 'name'], update_record: ['which'], delete_record: ['which'], associate_record: ['mode', 'record_type', 'find', 'with'] };
const parseValues = (text) => {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) { const k = line.slice(0, i).trim(); if (/^[a-z][a-z0-9_]{0,39}$/.test(k)) out[k] = line.slice(i + 1).trim(); } }
  return out;
};
async function typeBy(db, run, key) {
  const k = String(key || '').trim().toLowerCase().slice(0, 30);
  const t = k ? await db.get('SELECT * FROM crm_object_types WHERE workspace_id=? AND project_id=? AND object_key=? AND archived_at IS NULL', [run.workspace_id, run.project_id, k]) : null;
  return t;
}
async function targetRecord(db, run, cfg, contactId) {
  if (cfg.which === 'linked') {
    const t = await typeBy(db, run, cfg.record_type);
    if (!t || contactId == null) return null;
    return db.get(`SELECT r.* FROM crm_object_links l JOIN crm_object_records r ON r.id=l.record_id AND r.workspace_id=l.workspace_id AND r.project_id=l.project_id AND r.archived_at IS NULL AND r.type_id=?
      WHERE l.workspace_id=? AND l.project_id=? AND l.target_kind='contact' AND l.target_id=? ORDER BY r.id LIMIT 1`, [t.id, run.workspace_id, run.project_id, contactId]);
  }
  return run.record_id ? db.get('SELECT * FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=?', [run.record_id, run.workspace_id, run.project_id]) : null;
}
// executeStep hands over: db (the step's transaction), scope, run, step, cfg, c (the contact or null), mergeText, dry, next. Returns the step result.
export async function runRecordStep(db, scope, run, step, cfg, c, { mergeText, dry, next }) {
  const ok = (detail, extra = {}) => ({ outcome: 'ok', detail, next, ...extra });
  const skip = (detail) => ({ outcome: 'skipped', detail, next });
  const sc = { workspaceId: run.workspace_id, projectId: run.project_id, userId: null };
  try {
    if (step.type === 'create_record') {
      const t = await typeBy(db, run, cfg.record_type);
      if (!t) return skip(`No active record type with the key "${String(cfg.record_type || '').slice(0, 30)}"`);
      const name = (await mergeText(String(cfg.name || ''))).trim().slice(0, 190);
      if (!name) return skip('The record name came out empty');
      if (dry) return ok(`Would create a ${t.singular} called "${name}"`);
      const values = {}; for (const [k, v] of Object.entries(parseValues(cfg.values))) values[k] = await mergeText(v);
      const made = await obj.createRecordTx(db, sc, { _workflow_id: run.workflow_id, type_id: t.id, name, values, ...(cfg.link_contact === 'yes' && c ? { contact_id: c.id } : {}) });
      const out = String(cfg.out || '').trim();
      return ok(`${t.singular} "${name}" created`, out && /^[A-Za-z0-9_]{1,40}$/.test(out) ? { vars: { [out]: String(made.id) } } : {});
    }
    if (step.type === 'update_record' || step.type === 'delete_record') {
      const rec = await targetRecord(db, run, cfg, c?.id ?? run.contact_id ?? null);
      if (!rec) return skip(cfg.which === 'linked' ? 'No record of that type is linked to the contact' : 'This run did not start from a record');
      if (step.type === 'delete_record') {
        if (rec.archived_at) return ok('Already archived');
        if (dry) return ok(`Would archive "${rec.name}"`);
        await obj.updateRecordTx(db, sc, { record_id: rec.id, archived: '1', _workflow_id: run.workflow_id });
        return ok(`"${rec.name}" archived (it can be restored)`);
      }
      const newName = cfg.name ? (await mergeText(String(cfg.name))).trim().slice(0, 190) : undefined;
      const values = {}; for (const [k, v] of Object.entries(parseValues(cfg.values))) values[k] = await mergeText(v);
      if (dry) return ok(`Would update "${rec.name}"`);
      await obj.updateRecordTx(db, sc, { record_id: rec.id, ...(newName ? { name: newName } : {}), ...(Object.keys(values).length ? { values } : {}), _workflow_id: run.workflow_id });
      return ok(`"${rec.name}" updated`);
    }
    if (step.type === 'associate_record') {
      const t = await typeBy(db, run, cfg.record_type);
      if (!t) return skip(`No active record type with the key "${String(cfg.record_type || '').slice(0, 30)}"`);
      let rec = null;
      if (cfg.find === 'trigger') { rec = await targetRecord(db, run, { which: 'trigger' }, null); if (rec && Number(rec.type_id) !== Number(t.id)) rec = null; }
      else {
        const name = (await mergeText(String(cfg.name || ''))).trim().slice(0, 190);
        if (!name) return skip('The record name came out empty');
        rec = await db.get('SELECT * FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [run.workspace_id, run.project_id, t.id, name]);
        if (!rec && cfg.create_if_missing === 'yes' && cfg.mode !== 'remove') {
          if (dry) return ok(`Would create a ${t.singular} called "${name}" and associate it`);
          const made = await obj.createRecordTx(db, sc, { _workflow_id: run.workflow_id, type_id: t.id, name, values: {} });
          rec = await db.get('SELECT * FROM crm_object_records WHERE id=? AND workspace_id=? AND project_id=?', [made.id, run.workspace_id, run.project_id]);
        }
      }
      if (!rec) return skip('No matching record to associate');
      const kind = cfg.with;
      let targetId = null;
      if (kind === 'contact') targetId = c?.id ?? run.contact_id ?? null;
      else if (kind === 'company') targetId = run.company_id ?? c?.company_id ?? null;
      else targetId = run.context ? Number(parseCtx(run.context).opportunity_id) || null : null;
      if (!targetId) return skip(`This run has no ${kind} to associate with`);
      if (dry) return ok(`Would ${cfg.mode === 'remove' ? 'remove the association of' : 'associate'} "${rec.name}" ${cfg.mode === 'remove' ? 'from' : 'with'} the ${kind}`);
      if (cfg.mode === 'remove') {
        const r = await db.run('DELETE FROM crm_object_links WHERE record_id=? AND workspace_id=? AND project_id=? AND target_kind=? AND target_id=?', [rec.id, run.workspace_id, run.project_id, kind, targetId]);
        return ok(r.affectedRows ? `"${rec.name}" no longer associated with the ${kind}` : 'They were not associated');
      }
      await obj.linkTx(db, sc, rec, kind, targetId, { label: cfg.label || undefined });
      return ok(`"${rec.name}" associated with the ${kind}`);
    }
  } catch (e) {
    if (e.crm) return { outcome: 'skipped', detail: e.message, next };
    throw e;
  }
  return { outcome: 'failed', detail: 'Unknown record step', next: '' };
}
const parseCtx = (v) => { try { return typeof v === 'string' ? JSON.parse(v || '{}') : v || {}; } catch { return {}; } };

// Events raised by custom-objects.js after a record is written. The record's first linked contact (if any) rides along so contact steps can run.
export async function emitRecordEvent(db, scope, type, rec, typeRow, changed = []) {
  if (!await db.get("SELECT 1 AS x FROM crm_workflows WHERE workspace_id=? AND project_id=? AND status='published' AND trigger_type=? LIMIT 1", [scope.workspaceId, scope.projectId, type])) return false; // nobody listens: no extra reads
  const link = await db.get("SELECT target_id FROM crm_object_links WHERE record_id=? AND workspace_id=? AND project_id=? AND target_kind='contact' ORDER BY id LIMIT 1", [rec.id, scope.workspaceId, scope.projectId]);
  return emitEvent(db, scope, type, { contactId: link ? Number(link.target_id) : null, recordId: Number(rec.id) }, { record_id: Number(rec.id), type_key: typeRow.object_key, type: typeRow.object_key, record_name: String(rec.name).slice(0, 190), fields: changed.join(','), workflow_id: scope._workflow_id ?? null });
}
