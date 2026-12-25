// src/pm/listing-prep.js — Property Management RF7: listing prep (spec route 13, Flow 3 "Listing prep", migration 221).
// A Listing prep job sits on a property with anchor_on = the target list date. A checklist copied from a template whose
// items carry offset_days gets a due_on on each of those items, counted back from the list date (src/field/store.js
// datePunchList), so the punch list dates itself. Pre-listing findings are triaged fix / disclose / price in
// (field_checklist_items.disposition). Every change lands in the Job Log (kind 'listing') and crm_activity; the
// listed-properties restriction (src/pm/access.js) and the assigned-only job rule (src/field/job-access.js) are checked
// here, so REST and MCP cannot pass them either. Nothing is sent. Task 1 holds the vocabulary; the store follows.
import { q, one } from '../db.js';
import { fail, idOf, activity } from '../crm/store.js';
import { writeLog, dateOf, fmtDate, businessDay, retryTx, addChecklistToJob, datePunchList, setChecklistItemDone } from '../field/store.js';
import { requireJobAccess, jobFilterSql } from '../field/job-access.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { createPropertyJob } from './properties.js';

export const PREP_TYPE = 'Listing prep'; // a job type in src/field/store.js PM_TYPES
export const PREP_TEMPLATE = 'Listing prep'; // the starter in src/pm/seeds.js PM_STARTER_TEMPLATES
export const DISPOSITIONS = ['fix', 'disclose', 'price_in'];
export const DISPOSITION_LABELS = { fix: 'Fix', disclose: 'Disclose', price_in: 'Price in' };
export const DUE_SOON_DAYS = 7;
export const STATE_LABELS = { done: 'Done', overdue: 'Overdue', due_soon: 'Due this week', later: 'Later', undated: 'No date' };
export const LOG = 'listing';

export function dispositionOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!DISPOSITIONS.includes(s)) fail(400, 'Disposition must be one of: fix, disclose, price in');
  return s;
}
const DAY = 86400000;
const isoOf = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
export function addDays(iso, n) {
  return new Date(Date.parse(`${isoOf(iso)}T12:00:00Z`) + Number(n) * DAY).toISOString().slice(0, 10);
}
// offset_days is "days before" the anchor: 56 = eight weeks before, 0 = the day itself, -3 = three days after.
export function dueOnFrom(anchorOn, offsetDays) {
  if (!anchorOn || offsetDays == null) return null;
  return addDays(anchorOn, -Number(offsetDays));
}
export function dueState(item, today) {
  if (Number(item.done)) return 'done';
  if (!item.due_on) return 'undated';
  const due = isoOf(item.due_on);
  if (due < today) return 'overdue';
  return due <= addDays(today, DUE_SOON_DAYS) ? 'due_soon' : 'later';
}

const blank = (v) => v == null || String(v).trim() === '';
const reader = { get: one, all: q };

// ---------- locks ----------
async function prepJob(db, scope, jobId, { lock = true } = {}) {
  const job = await db.get(`SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  if (job.deleted_at) fail(409, 'This job is in the trash. Restore it first.');
  if (job.archived_at) fail(409, 'This job is archived.');
  if (!job.property_id) fail(409, 'This job is not on a property. Link it to the property first.');
  await requirePropertyAccess(scope, job.property_id, 'Job not found');
  return job;
}
async function prepItem(db, scope, itemId, { lock = true } = {}) {
  const it = await db.get(`SELECT i.id, i.checklist_id, i.text, i.disposition, c.job_id, c.name AS checklist_name, j.property_id, j.deleted_at
    FROM field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id JOIN field_jobs j ON j.id=c.job_id
    WHERE i.id=? AND c.workspace_id=? AND c.project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(itemId, 'Item'), scope.workspaceId, scope.projectId]);
  if (!it || it.deleted_at) fail(404, 'Item not found');
  await requireJobAccess(scope, it.job_id, 'Item not found');
  if (!it.property_id) fail(409, 'This checklist is not on a property job');
  await requirePropertyAccess(scope, it.property_id, 'Item not found');
  return it;
}

// ---------- writes ----------
export async function prepTemplateId(scope) {
  const t = await one('SELECT id FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND name=? AND archived_at IS NULL ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId, PREP_TEMPLATE]);
  return t ? Number(t.id) : null;
}
async function sellerOf(scope, propertyId) {
  const r = await one(`SELECT r.contact_id FROM pm_contact_roles r JOIN crm_contacts c ON c.id=r.contact_id AND c.archived_at IS NULL
    WHERE r.workspace_id=? AND r.project_id=? AND r.property_id=? AND r.role='seller' ORDER BY r.id LIMIT 1`, [scope.workspaceId, scope.projectId, propertyId]);
  return r ? Number(r.contact_id) : null;
}
// A Listing prep job on the property, its list date, and (unless template_id is '0') the Listing prep checklist dated
// from it. The customer is the picked contact, else the property's seller, else its largest owner (createPropertyJob);
// with none the call is refused. Three steps in their own transactions, in this order: a failure after the first leaves
// a job without a date or a checklist, which the page shows and lets staff finish; nothing is ever half-dated.
export async function startListingPrep(scope, input = {}) {
  const listOn = dateOf(input.list_on, 'List date');
  if (!listOn) fail(400, 'Type the target list date');
  const propertyId = idOf(input.property_id, 'Property');
  await requirePropertyAccess(scope, propertyId);
  const contactId = blank(input.contact_id) ? await sellerOf(scope, propertyId) : input.contact_id;
  const templateId = String(input.template_id ?? '').trim() === '0' ? null : blank(input.template_id) ? await prepTemplateId(scope) : idOf(input.template_id, 'Template');
  const job = await createPropertyJob(scope, { property_id: propertyId, contact_id: contactId ?? '', type: PREP_TYPE, description: input.description ?? '' });
  await setListDate(scope, { job_id: job.id, list_on: listOn });
  const checklist = templateId ? await addChecklistToJob(scope, { job_id: job.id, template_id: templateId }) : null;
  return { id: job.id, job_id: job.id, job_code: job.job_code, anchor_on: listOn, checklist_id: checklist ? Number(checklist.id) : null };
}
export async function setListDate(scope, input = {}) {
  const anchor = dateOf(input.list_on, 'List date');
  return retryTx(async (db) => {
    const job = await prepJob(db, scope, input.job_id);
    await db.run('UPDATE field_jobs SET anchor_on=? WHERE id=? AND workspace_id=? AND project_id=?', [anchor, job.id, scope.workspaceId, scope.projectId]);
    await datePunchList(db, scope, job.id);
    await writeLog(db, scope, job.id, LOG, anchor ? `List date set to ${anchor}; the punch list is dated back from it` : 'List date cleared; the punch list has no dates');
    await activity(db, scope, 'pm.listing.list_date', job.id, `${job.job_code}: ${anchor || 'cleared'}`);
    return { id: Number(job.id), job_id: Number(job.id), anchor_on: anchor };
  });
}
export async function setDisposition(scope, input = {}) {
  const d = dispositionOf(input.disposition);
  return retryTx(async (db) => {
    const it = await prepItem(db, scope, input.item_id);
    if ((it.disposition || null) === d) return { id: Number(it.id), job_id: Number(it.job_id), disposition: d, changed: false };
    await db.run('UPDATE field_checklist_items SET disposition=? WHERE id=? AND checklist_id=?', [d, it.id, it.checklist_id]);
    await writeLog(db, scope, it.job_id, LOG, `${d ? DISPOSITION_LABELS[d] : 'Not triaged'}: ${it.checklist_name} > ${it.text}`);
    await activity(db, scope, 'pm.listing.disposition', it.id, d || 'none');
    return { id: Number(it.id), job_id: Number(it.job_id), disposition: d, changed: true };
  });
}
// Done or undone through the Field checklist rule (a step that needs a photo needs the photo first, BUG-023).
export async function setPrepItemDone(scope, input = {}) {
  const it = await prepItem(reader, scope, input.item_id, { lock: false });
  const r = await setChecklistItemDone(scope, { item_id: it.id, done: input.done });
  return { ...r, job_id: Number(it.job_id) };
}

// ---------- reads ----------
export async function listPrepJobs(scope) {
  const jf = await jobFilterSql(scope, 'j.id');
  const pf = await propertyFilterSql(scope, 'j.property_id');
  const rows = await q(`SELECT j.id, j.job_code, j.status, j.anchor_on, j.property_id, p.name AS property_name
    FROM field_jobs j JOIN pm_properties p ON p.id=j.property_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.type=? AND j.deleted_at IS NULL AND j.archived_at IS NULL${jf.sql}${pf.sql}
    ORDER BY j.anchor_on IS NULL, j.anchor_on, j.id LIMIT 200`, [scope.workspaceId, scope.projectId, PREP_TYPE, ...jf.args, ...pf.args]);
  const ids = rows.map((r) => Number(r.id));
  const items = ids.length ? await q('SELECT c.job_id, i.done, i.due_on FROM field_checklists c JOIN field_checklist_items i ON i.checklist_id=c.id WHERE c.job_id IN (?) AND c.workspace_id=?', [ids, scope.workspaceId]) : [];
  const today = businessDay().date;
  return rows.map((r) => {
    const states = items.filter((i) => Number(i.job_id) === Number(r.id)).map((i) => dueState({ done: i.done, due_on: fmtDate(i.due_on) }, today));
    const n = (s) => states.filter((x) => x === s).length;
    return { id: Number(r.id), job_code: r.job_code, status: r.status, property_id: Number(r.property_id), property_name: r.property_name, list_on: fmtDate(r.anchor_on), total: states.length, done: n('done'), overdue: n('overdue'), due_soon: n('due_soon') };
  });
}
export async function punchList(scope, jobId) {
  const job = await prepJob(reader, scope, jobId, { lock: false });
  const prop = await one('SELECT name FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=?', [job.property_id, scope.workspaceId, scope.projectId]);
  const rows = await q(`SELECT i.id, i.position, i.text, i.kind, i.done, i.due_on, i.disposition, c.id AS checklist_id, c.name AS checklist_name
    FROM field_checklists c JOIN field_checklist_items i ON i.checklist_id=c.id WHERE c.job_id=? AND c.workspace_id=? AND c.project_id=?
    ORDER BY i.due_on IS NULL, i.due_on, c.id, i.position, i.id`, [job.id, scope.workspaceId, scope.projectId]);
  const today = businessDay().date;
  const items = rows.map((i) => {
    const due = fmtDate(i.due_on); const state = dueState({ done: i.done, due_on: due }, today);
    return { id: Number(i.id), checklist_id: Number(i.checklist_id), checklist_name: i.checklist_name, text: i.text, kind: i.kind || 'check', done: Number(i.done) ? 1 : 0, due_on: due,
      state, state_label: STATE_LABELS[state], disposition: i.disposition || null, disposition_label: i.disposition ? DISPOSITION_LABELS[i.disposition] : '' };
  });
  return {
    job: { id: Number(job.id), job_code: job.job_code, status: job.status, property_id: Number(job.property_id), property_name: prop ? prop.name : '', list_on: fmtDate(job.anchor_on) },
    items, findings: Object.fromEntries(DISPOSITIONS.map((d) => [d, items.filter((i) => i.disposition === d)])),
  };
}
