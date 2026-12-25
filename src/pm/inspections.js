// src/pm/inspections.js — realty field RF4: unit inspections (spec docs/superpowers/specs/2026-10-07-realty-field-
// property-management-design.md, Data model "217_pm_inspections" shipped as migration 227, Flow 4, route 9). An
// inspection is a Field checklist on the unit's standing Inspection job (one job per unit, type 'Inspection', in the
// largest live contact owner's name, reused by every inspection of the unit) plus a pm_inspections row. The checklist is
// copied from the property starter of its kind (src/pm/seeds.js) or a template the user picks; a missing starter is a
// 409 that says to set up property management (nothing is seeded silently). A move-out is compared with the unit's
// latest done move-in item by item (pairCompare: by position when both come from one template, else like with like),
// with the photos filed to each item. Item writes go through the Field
// checklist store, so the assigned-only job rule and the photo-stage rule apply as on the job page. The listed-properties
// rule (src/pm/access.js) is checked on every read and lock. The report (makeReport, below) is the checklist PDF saved
// with customer access. Nothing is sent. Job Log kind 'inspection'. Tenant self-inspection and signatures are RF5.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { writeLog, dateOf, fmtDate, businessDay, businessTime, retryTx, createJob, lockJob, progressOf, setChecklistItemDone, noteChecklistItem } from '../field/store.js';
import * as extras from '../field/checklists-extra.js';
import { createPair, readThumb } from '../field/photos.js';
import { uploadDocument } from '../field/documents.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { SINGLE_UNIT } from './properties.js';

export const INSPECTION_KINDS = ['move_in', 'move_out', 'periodic', 'pre_listing', 'final_walkthrough', 'rent_ready'];
export const KIND_LABELS = { move_in: 'Move-in', move_out: 'Move-out', periodic: 'Periodic', pre_listing: 'Pre-listing', final_walkthrough: 'Final walkthrough', rent_ready: 'Rent-ready' };
export const INSPECTION_STATUSES = ['scheduled', 'done', 'signed'];
export const STATUS_LABELS = { scheduled: 'Scheduled', done: 'Done', signed: 'Signed' };
// The property starter (src/pm/seeds.js PM_STARTER_TEMPLATES) each kind copies unless a template is picked.
export const STARTER_OF_KIND = {
  move_in: 'Move-in inspection', move_out: 'Move-out inspection', periodic: 'Annual inspection',
  pre_listing: 'Listing prep', final_walkthrough: 'Final walkthrough before closing', rent_ready: 'Rent-ready',
};
const LOG = 'inspection';
const blank = (v) => v == null || String(v).trim() === '' || String(v).trim() === '0';
const unitText = (u) => (u.label && u.label !== SINGLE_UNIT ? `, unit ${u.label}` : '');

export function inspectionKindOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!INSPECTION_KINDS.includes(s)) fail(400, `Inspection kind must be one of: ${INSPECTION_KINDS.join(', ')}`);
  return s;
}

// Flow 4: "The compare view pairs items by template position". Every position on either side, in order; a side with no
// item at that position is null.
export function pairByPosition(now, before) {
  const at = (list) => new Map((list || []).map((i) => [Number(i.position), i]));
  const a = at(now); const b = at(before);
  const positions = [...new Set([...a.keys(), ...b.keys()])].sort((x, y) => x - y);
  return positions.map((position) => ({ position, now: a.get(position) || null, before: b.get(position) || null }));
}

// The two shipped starters (Move-in and Move-out inspection) differ in order, so position pairing would put a move-in
// damage photo beside a move-out meter reading. Checklists copied from one template pair by position; otherwise an
// item pairs with the same wording (case and spacing aside), then a photo item with the matching photo stage (a move-out
// 'after' with a move-in 'before', otherwise the same stage). Rows follow the newer checklist; an earlier item with no
// match gets a row of its own with now null and position null, so it is shown but never paired.
const norm = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const STAGE_MATCH = { after: 'before' };
export function pairCompare(now, before, { sameTemplate = false } = {}) {
  if (sameTemplate) return pairByPosition(now, before);
  const left = [...(before || [])].sort((x, y) => Number(x.position) - Number(y.position));
  const used = new Set();
  const take = (test) => { const b = left.find((x) => !used.has(x) && test(x)); if (b) used.add(b); return b || null; };
  const rows = [...(now || [])].sort((x, y) => Number(x.position) - Number(y.position)).map((n) => ({ position: Number(n.position), now: n, before: null }));
  for (const r of rows) r.before = take((b) => norm(b.text) === norm(r.now.text));
  for (const r of rows) {
    const st = r.now.required_photo_stage;
    if (!r.before && st) r.before = take((b) => b.required_photo_stage === (STAGE_MATCH[st] || st));
  }
  return [...rows, ...left.filter((b) => !used.has(b)).map((b) => ({ position: null, now: null, before: b }))];
}

// ---------- the unit and its jobs (also used by src/pm/turnovers.js) ----------
// The unit locked with its property. A unit of an unlisted property answers like a missing one; an archived property is 409.
export async function lockUnitRow(db, scope, unitId) {
  const u = await db.get(`SELECT u.*, p.name AS property_name, p.archived_at AS property_archived_at, p.address_line1, p.city, p.state, p.lat, p.lng
    FROM pm_units u JOIN pm_properties p ON p.id=u.property_id WHERE u.id=? AND u.workspace_id=? AND u.project_id=? FOR UPDATE`, [idOf(unitId, 'Unit'), scope.workspaceId, scope.projectId]);
  if (!u) fail(404, 'Unit not found');
  await requirePropertyAccess(scope, u.property_id, 'Unit not found');
  if (u.property_archived_at) fail(409, 'This property is archived. Restore it first.');
  return u;
}
// A new Field job on the unit in the largest live contact owner's name (the rule of src/pm/requests.js standingJob and
// src/pm/properties.js createPropertyJob): no contact owner = refused, no contact is invented. The job's workflow is the
// one whose job_type matches `type` (src/field/boards.js workflowFor). It is reached through the unit, whose property
// access was checked, so the assigned-only job check does not apply to the lock.
export async function newJobOnUnit(db, scope, u, { type, description }) {
  const o = await db.get('SELECT contact_id FROM pm_ownerships WHERE property_id=? AND contact_id<>0 AND to_on IS NULL ORDER BY pct_bp DESC, id LIMIT 1', [u.property_id]);
  if (!o) fail(400, `Add an owner to this property first: its ${type} job is in the owner's name`);
  const job = await createJob(db, scope, {
    contact_id: o.contact_id, type, description,
    address: [u.address_line1, u.label !== SINGLE_UNIT ? `Unit ${u.label}` : '', u.city, u.state].filter(Boolean).join(', '),
    ...(u.lat != null && u.lng != null ? { lat: Number(u.lat), lng: Number(u.lng) } : {}),
  });
  await db.run('UPDATE field_jobs SET property_id=?, unit_id=? WHERE id=?', [u.property_id, u.id, job.id]);
  return lockJob(db, scope, job.id, { access: false });
}
async function standingInspectionJob(db, scope, u) {
  const have = await db.get("SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND unit_id=? AND type='Inspection' AND archived_at IS NULL AND deleted_at IS NULL ORDER BY id LIMIT 1",
    [scope.workspaceId, scope.projectId, u.id]);
  if (have) return lockJob(db, scope, have.id, { access: false });
  const job = await newJobOnUnit(db, scope, u, { type: 'Inspection', description: `Standing inspection job for "${u.property_name}"${unitText(u)}` });
  await writeLog(db, scope, job.id, LOG, `Job ${job.job_code} is the standing Inspection job of "${u.property_name}"${unitText(u)}`);
  return job;
}

// ---------- the checklist ----------
async function templateFor(db, scope, kind, templateId) {
  if (!blank(templateId)) {
    const t = await extras.usableTemplate(db, scope, templateId); // own, or shared in the workspace
    if (t.archived_at) fail(409, 'That template is archived.');
    return t;
  }
  const t = await db.get('SELECT * FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, STARTER_OF_KIND[kind]]);
  if (!t) fail(409, `The "${STARTER_OF_KIND[kind]}" checklist template is missing or archived. Set up property management on Properties, or pick a template.`);
  return t;
}
// The copy addChecklistToJob makes (src/field/store.js), inside this transaction, with each dropdown's options.
async function copyChecklist(db, scope, job, tpl, name) {
  const items = await db.all('SELECT text, required_photo_stage, kind, `condition`, options FROM field_checklist_template_items WHERE template_id=? ORDER BY position, id', [tpl.id]);
  const r = await db.run('INSERT INTO field_checklists (workspace_id, project_id, job_id, name, template_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, job.id, name, tpl.id]);
  let pos = 0;
  for (const it of items) {
    const cond = extras.parseCondition(it.condition);
    await db.run('INSERT INTO field_checklist_items (checklist_id, position, text, required_photo_stage, kind, `condition`, options) VALUES (?,?,?,?,?,?,?)',
      [r.insertId, ++pos, it.text, it.required_photo_stage, it.kind || 'check', cond ? JSON.stringify(cond) : null, it.kind === 'dropdown' ? it.options : null]);
  }
  await writeLog(db, scope, job.id, 'checklist', `Checklist "${name}" added (${items.length} item${items.length === 1 ? '' : 's'}, from template)`);
  return { id: Number(r.insertId), items: items.length };
}
// A move-out's comparison: the move-in asked for (same unit, kind move_in), else the unit's latest done move-in, else
// its latest scheduled one; 0 when the unit has none.
async function compareTarget(db, scope, u, v) {
  if (!blank(v)) {
    const m = await db.get('SELECT id, unit_id, kind FROM pm_inspections WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, 'Inspection'), scope.workspaceId, scope.projectId]);
    if (!m || Number(m.unit_id) !== Number(u.id)) fail(404, 'Move-in inspection not found on this unit');
    if (m.kind !== 'move_in') fail(409, 'A move-out is compared with a move-in inspection');
    return Number(m.id);
  }
  const m = await db.get("SELECT id FROM pm_inspections WHERE workspace_id=? AND project_id=? AND unit_id=? AND kind='move_in' ORDER BY status='scheduled', performed_on DESC, id DESC LIMIT 1",
    [scope.workspaceId, scope.projectId, u.id]);
  return m ? Number(m.id) : 0;
}

// Realty field RF5: an inspection may name the lease it belongs to (the tenant portal shows that lease's move-in and
// move-out for self-inspection); the lease must be on this unit. 0 = none.
async function leaseOnUnit(db, scope, u, v) {
  if (blank(v)) return 0;
  const l = await db.get('SELECT id, unit_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?', [idOf(v, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!l || Number(l.unit_id) !== Number(u.id)) fail(404, 'Lease not found on this unit');
  return Number(l.id);
}
export async function scheduleInspection(scope, input) {
  const kind = inspectionKindOf(input.kind);
  const on = dateOf(input.performed_on, 'Inspection date') || businessDay().date;
  return retryTx(async (db) => {
    const u = await lockUnitRow(db, scope, input.unit_id);
    const leaseId = await leaseOnUnit(db, scope, u, input.lease_id);
    const tpl = await templateFor(db, scope, kind, input.template_id);
    const compareTo = kind === 'move_out' ? await compareTarget(db, scope, u, input.compare_to_id) : 0;
    const job = await standingInspectionJob(db, scope, u);
    return insertInspection(db, scope, {u,kind,on,job,tpl,leaseId,compareTo});
  });
}

const checklistName = (kind, on, label) =>
  `${KIND_LABELS[kind]} inspection ${on}${label !== SINGLE_UNIT ? ` - unit ${label}` : ''}`.slice(0, 120);
async function insertInspection(db, scope, {u,kind,on,job,tpl,leaseId=0,compareTo=0}) {
  const name = checklistName(kind, on, u.label);
  const list = await copyChecklist(db, scope, job, tpl, name);
  const r = await db.run(`INSERT INTO pm_inspections (workspace_id, project_id, unit_id, property_id, lease_id, kind, job_id, checklist_id, compare_to_id, performed_on, status, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,'scheduled',?)`, [scope.workspaceId, scope.projectId, u.id, u.property_id, leaseId, kind, job.id, list.id, compareTo, on, scope.userId ?? null]);
  await writeLog(db, scope, job.id, LOG, `${KIND_LABELS[kind]} inspection scheduled for ${on} on "${u.property_name}"${unitText(u)}${compareTo ? `, compared with inspection #${compareTo}` : ''}`);
  await activity(db, scope, 'pm.inspection.scheduled', r.insertId, `${u.property_name}: ${u.label} ${kind}`);
  return { id: Number(r.insertId), job_id: Number(job.id), checklist_id: list.id, compare_to_id: compareTo, lease_id: leaseId, kind, status: 'scheduled', performed_on: on };
}

// A date change keeps the original checklist. A follow-up copies its active
// template into a fresh list on the existing job, never a new Field job.
export async function planInspection(scope, {id,revision,property,due,followup}) {
  const on = dateOf(due, 'Inspection date');
  if (!on || on < businessDay().date) fail(400, 'Choose today or a future inspection date.');
  const keys = [scope.workspaceId,scope.projectId];
  const peek = await one('SELECT unit_id,job_id FROM pm_inspections WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',
    [...keys,property,id]);
  if (!peek) fail(404, 'Inspection not found.');
  return retryTx(async db => {
    // Match scheduleInspection's unit-first locking, including when two
    // automations request the next visit from the same completed inspection.
    const u = await db.get(`SELECT u.id,u.property_id,u.label,p.name AS property_name
      FROM pm_units u JOIN pm_properties p ON p.id=u.property_id AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id
      WHERE u.workspace_id=? AND u.project_id=? AND u.id=? AND u.property_id=?
        AND p.archived_at IS NULL AND p.status<>'inactive' FOR UPDATE`, [...keys,peek.unit_id,property]);
    if (!u) fail(404, 'Inspection not found.');
    const job = await lockJob(db, scope, peek.job_id);
    const r = await lockInspection(db, scope, id);
    if (r.property_id!==property || r.unit_id!==u.id || r.job_id!==job.id || job.property_id!==property ||
        job.unit_id!==u.id || job.type!=='Inspection') fail(404, 'Inspection not found.');
    if (revision!==r.revision) fail(409, 'Reload this inspection and check the current date.');
    if (r.lease_id || !['periodic','pre_listing','rent_ready','final_walkthrough'].includes(r.kind))
      fail(409, 'Review move and lease inspections in the property workspace.');
    const list = await db.get('SELECT template_id,name FROM field_checklists WHERE workspace_id=? AND project_id=? AND id=? AND job_id=? FOR UPDATE',
      [...keys,r.checklist_id,job.id]);
    if (!list) fail(409, 'The checklist has changed. Review this inspection in the property workspace.');
    const previous = fmtDate(r.performed_on);
    if (followup) {
      if (r.status!=='done') fail(409, 'Select the latest completed staff inspection.');
      if (on<=previous) fail(400, 'Choose a date after the completed inspection.');
      // Check insertion order too. A later visit may have been backdated,
      // but the older request must never create a second follow-up.
      const other = await db.get(`SELECT id FROM pm_inspections WHERE workspace_id=? AND project_id=?
        AND unit_id=? AND kind=? AND (status='scheduled' OR performed_on>? OR id>?)
        LIMIT 1 FOR UPDATE`, [...keys,u.id,r.kind,previous,id]);
      if (other) fail(409, 'A later or scheduled inspection already exists. Reload the inspection queue.');
      const tpl = await db.get(`SELECT id FROM field_checklist_templates
        WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL FOR UPDATE`, [...keys,list.template_id]);
      if (!tpl) fail(409, 'Choose a current checklist template in the property workspace.');
      const next = await insertInspection(db,scope,{u,kind:r.kind,on,job,tpl});
      return {id:next.id,revision:1};
    }
    if (r.status!=='scheduled' || r.report_document_id) fail(409, 'Only scheduled staff inspections can be moved.');
    if (on===previous) fail(409, 'This inspection is already scheduled for that day.');
    if (await db.get(`SELECT id FROM pm_inspections WHERE workspace_id=? AND project_id=? AND unit_id=?
        AND kind=? AND performed_on=? AND id<>? LIMIT 1 FOR UPDATE`, [...keys,u.id,r.kind,on,id]))
      fail(409, 'An inspection of this type is already on the calendar that day.');
    if (list.name===checklistName(r.kind,previous,u.label))
      await db.run('UPDATE field_checklists SET name=? WHERE workspace_id=? AND project_id=? AND id=? AND job_id=?',
        [checklistName(r.kind,on,u.label),...keys,r.checklist_id,job.id]);
    await db.run('UPDATE pm_inspections SET performed_on=?,revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?',
      [on,...keys,r.id]);
    await writeLog(db,scope,job.id,LOG,`Inspection #${r.id} moved from ${previous} to ${on}`);
    await activity(db,scope,'pm.inspection.rescheduled',r.id,'Staff inspection date changed.');
    return {id:r.id,revision:r.revision+1};
  });
}

// ---------- reads ----------
const SELECT = `SELECT i.*, u.label AS unit_label, p.name AS property_name, j.job_code, c.name AS checklist_name, c.template_id AS checklist_template_id, d.name AS report_name
  FROM pm_inspections i JOIN pm_units u ON u.id=i.unit_id JOIN pm_properties p ON p.id=i.property_id JOIN field_jobs j ON j.id=i.job_id
  LEFT JOIN field_checklists c ON c.id=i.checklist_id LEFT JOIN field_documents d ON d.id=i.report_document_id AND d.archived_at IS NULL`;
function shape(r) {
  return {
    id: Number(r.id), unit_id: Number(r.unit_id), unit_label: r.unit_label, property_id: Number(r.property_id), property_name: r.property_name,
    lease_id: Number(r.lease_id || 0), kind: r.kind, kind_label: KIND_LABELS[r.kind] || r.kind, status: r.status, status_label: STATUS_LABELS[r.status] || r.status,
    performed_on: fmtDate(r.performed_on), job_id: Number(r.job_id), job_code: r.job_code, checklist_id: Number(r.checklist_id), checklist_name: r.checklist_name || '',
    compare_to_id: Number(r.compare_to_id || 0), report_document_id: r.report_document_id == null ? null : Number(r.report_document_id),
    report_name: r.report_name || null, revision: Number(r.revision), created_at: r.created_at,
  };
}
async function rowOf(scope, id) {
  const r = await one(`${SELECT} WHERE i.id=? AND i.workspace_id=? AND i.project_id=?`, [idOf(id, 'Inspection'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Inspection not found');
  await requirePropertyAccess(scope, r.property_id, 'Inspection not found');
  return r;
}
// The checklist's items read straight from the table (an inspection is a property record: a properties.view login reads
// it without the job), with conditions applied and the live photos filed to each item.
async function itemsOf(scope, checklistId) {
  const rows = await q('SELECT i.*, u.name AS done_by_name FROM field_checklist_items i LEFT JOIN users u ON u.id=i.done_by WHERE i.checklist_id=? ORDER BY i.position, i.id', [checklistId]);
  extras.applyConditions(rows);
  const ids = rows.map((i) => Number(i.id));
  const pics = ids.length ? await q('SELECT id, checklist_item_id FROM field_photos WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND checklist_item_id IN (?) ORDER BY taken_at, id', [scope.workspaceId, scope.projectId, ids]) : [];
  return rows.map((i) => ({
    id: Number(i.id), position: Number(i.position), text: i.text, kind: i.kind || 'check', done: Number(i.done) === 1, value: i.value ?? null, note: i.note || '',
    done_by_name: i.done_by_name || null, done_at_et: i.done_at ? businessTime(i.done_at) : null, visible: i.visible !== false,
    required_photo_stage: i.required_photo_stage || null, options: i.options || null, condition_label: i.condition_label || null,
    photo_ids: pics.filter((p) => Number(p.checklist_item_id) === Number(i.id)).map((p) => Number(p.id)),
  }));
}

export async function listInspections(scope, input = {}) {
  const vis = await propertyFilterSql(scope, 'i.property_id');
  let where = 'i.workspace_id=? AND i.project_id=?'; const args = [scope.workspaceId, scope.projectId];
  if (!blank(input.unit_id)) { where += ' AND i.unit_id=?'; args.push(idOf(input.unit_id, 'Unit')); }
  if (!blank(input.property_id)) { where += ' AND i.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  if (!blank(input.kind)) { where += ' AND i.kind=?'; args.push(inspectionKindOf(input.kind)); }
  const st = String(input.status ?? 'all').trim().toLowerCase() || 'all';
  if (st !== 'all') {
    if (!INSPECTION_STATUSES.includes(st)) fail(400, `Status must be all or one of: ${INSPECTION_STATUSES.join(', ')}`);
    where += ' AND i.status=?'; args.push(st);
  }
  const rows = await q(`${SELECT} WHERE ${where}${vis.sql} ORDER BY i.performed_on DESC, i.id DESC LIMIT 500`, [...args, ...vis.args]);
  const counts = rows.length ? await q('SELECT checklist_id, SUM(done) AS d, COUNT(*) AS n FROM field_checklist_items WHERE checklist_id IN (?) GROUP BY checklist_id', [rows.map((r) => r.checklist_id)]) : [];
  return rows.map((r) => {
    const c = counts.find((x) => Number(x.checklist_id) === Number(r.checklist_id));
    return { ...shape(r), items_done: Number(c?.d || 0), items_total: Number(c?.n || 0) };
  });
}

export async function readInspection(scope, id) {
  const r = await rowOf(scope, id);
  const items = await itemsOf(scope, r.checklist_id);
  let compare = null;
  if (Number(r.compare_to_id)) {
    const m = await one(`${SELECT} WHERE i.id=? AND i.workspace_id=? AND i.project_id=?`, [r.compare_to_id, scope.workspaceId, scope.projectId]);
    if (m) {
      const earlier = await itemsOf(scope, m.checklist_id);
      const s = shape(m);
      compare = { id: s.id, kind_label: s.kind_label, performed_on: s.performed_on, status_label: s.status_label, rows: pairCompare(items.filter((i) => i.visible), earlier.filter((i) => i.visible), { sameTemplate: r.checklist_template_id != null && Number(r.checklist_template_id) === Number(m.checklist_template_id) }) };
    }
  }
  return { ...shape(r), items, progress: progressOf(items), compare };
}

// ---------- writes ----------
async function lockInspection(db, scope, id) {
  const r = await db.get('SELECT * FROM pm_inspections WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Inspection'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Inspection not found');
  await requirePropertyAccess(scope, r.property_id, 'Inspection not found');
  return r;
}
// The item must sit on this inspection's checklist; the write itself is the Field checklist store's.
async function itemOn(scope, input) {
  const r = await rowOf(scope, input.inspection_id);
  if (r.status === 'signed') fail(409, 'This inspection is signed. It cannot change.');
  const it = await one('SELECT id FROM field_checklist_items WHERE id=? AND checklist_id=?', [idOf(input.item_id, 'Item'), r.checklist_id]);
  if (!it) fail(404, 'Item not found on this inspection');
  return Number(it.id);
}
export async function checkItem(scope, input) {
  const itemId = await itemOn(scope, input);
  return setChecklistItemDone(scope, { item_id: itemId, done: input.done ?? '1', ...(input.expected_done !== undefined ? { expected_done: input.expected_done } : {}) });
}
export async function setItemValue(scope, input) {
  const itemId = await itemOn(scope, input);
  return extras.setChecklistItemValue(scope, { item_id: itemId, value: input.value });
}
export async function noteItem(scope, input) {
  const itemId = await itemOn(scope, input);
  return noteChecklistItem(scope, { item_id: itemId, note: input.note ?? '' });
}
export async function markDone(scope, input) {
  const on = dateOf(input.performed_on, 'Inspection date');
  return tx(async (db) => {
    const r = await lockInspection(db, scope, input.inspection_id);
    if (r.status !== 'scheduled') fail(409, 'This inspection is already done.');
    const day = on || businessDay().date;
    await db.run("UPDATE pm_inspections SET status='done', performed_on=?, revision=revision+1 WHERE id=?", [day, r.id]);
    await writeLog(db, scope, r.job_id, LOG, `${KIND_LABELS[r.kind]} inspection #${r.id} done on ${day}`);
    await activity(db, scope, 'pm.inspection.done', r.id, `${r.kind} ${day}`);
    return { id: Number(r.id), status: 'done', performed_on: day };
  });
}
// Flow 4 "reusing photo pairs": the first photo of each side at one position becomes a before/after pair on the job.
export async function pairPhotos(scope, input) {
  const n = await readInspection(scope, input.inspection_id);
  if (!n.compare) fail(409, 'This inspection is not compared with a move-in.');
  const row = n.compare.rows.find((x) => x.now && x.now.position === Number(input.position));
  const after = row?.now?.photo_ids?.[0]; const before = row?.before?.photo_ids?.[0];
  if (!after || !before) fail(409, 'A pair needs a photo on both sides of this item.');
  return createPair(scope, { job_id: n.job_id, before_photo_id: before, after_photo_id: after, title: `${n.property_name}${n.unit_label !== SINGLE_UNIT ? ` ${n.unit_label}` : ''}: ${row.now.text}`.slice(0, 160) });
}

// ---------- the report (Flow 4) ----------
// The checklist PDF (src/field/checklists-extra.js checklistPdf: every shown item, its answer, who and when, up to three
// thumbnails per item) saved as a field_documents row with customer access on the inspection job, which puts it on the
// owner portal (src/pm/portal.js ownerDocuments). Item notes are left out: a note can hold a resident's forwarding address
// or phone, and the owner portal never shows tenant contact details (spec "Owner portal scope"). Making it again saves a
// new document and archives the previous one. A scheduled inspection becomes done; its date stays as typed.
export const reportFileName = (n) => `Inspection-${n.job_code}-${n.kind}-${n.performed_on}-${n.id}.pdf`.replace(/[^A-Za-z0-9._-]+/g, '-');
export async function makeReport(scope, input) {
  const n = await readInspection(scope, input.inspection_id);
  if (n.status === 'signed') fail(409, 'This inspection is signed. Its report stays as it is.');
  const items = n.items.filter((i) => i.visible).map((i) => ({ ...i, note: '' }));
  const thumbs = {};
  for (const it of items) {
    for (const pid of it.photo_ids.slice(0, 3)) {
      try { (thumbs[it.id] = thumbs[it.id] || []).push((await readThumb(scope, pid)).buffer); } catch { /* a photo with no usable thumb is left out */ }
    }
  }
  const name = `${n.kind_label} inspection - ${n.property_name}${n.unit_label !== SINGLE_UNIT ? `, unit ${n.unit_label}` : ''}`;
  const pdf = await extras.checklistPdf({ list: { name, items, progress: n.progress }, job: { job_code: n.job_code, status: `${n.status_label} ${n.performed_on}` }, thumbs });
  const up = await uploadDocument(scope, { job_id: n.job_id, access: 'customer', file: { upload: true, filename: reportFileName(n), mimetype: 'application/pdf', buffer: pdf } });
  const docId = Number(up.ids[0]); const docName = up.documents[0].name;
  return tx(async (db) => {
    const r = await lockInspection(db, scope, n.id);
    const old = r.report_document_id == null ? null : Number(r.report_document_id);
    await db.run("UPDATE pm_inspections SET report_document_id=?, status=IF(status='scheduled','done',status), revision=revision+1 WHERE id=?", [docId, r.id]);
    if (old && old !== docId) await db.run('UPDATE field_documents SET archived_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [old, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, r.job_id, LOG, `${KIND_LABELS[r.kind]} inspection #${r.id} report saved as "${docName}" (customer access)${old ? '; the earlier report is archived' : ''}`);
    await activity(db, scope, 'pm.inspection.report', r.id, docName);
    return { id: Number(r.id), report_document_id: docId, status: r.status === 'scheduled' ? 'done' : r.status, archived_report_id: old };
  });
}
