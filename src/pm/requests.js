// src/pm/requests.js — realty field RF2: maintenance requests (spec docs/superpowers/specs/2026-10-07-realty-field-
// property-management-design.md, Data model 215, routes 6, 7 and 21, Flow 1 steps 1-5 and 7, Decisions 12 and 14).
// A request comes from the project's seeded request form (route 21: /f/<token>?unit=<pm_units.qr_token> carries the
// unit in the hidden question unit_ref, filed by afterCapture inside capture's transaction, or ?tenant=<portal token> from
// the tenant portal (RF5)) or is typed by staff. Staff
// triage it (category = a data/trades.json key, priority, the unit when the form came without one) and make its work
// order on the property's standing Maintenance job: one job per property (property_id set, unit_id NULL, type
// Maintenance), made the first time in the largest live contact owner's name and reused after. The work order carries
// the unit, the priority, the not-to-exceed price and the charge-back flag (migration 211). The request follows its work
// order through afterWorkOrder / afterWorkOrderRemoved (called from src/field/work-orders.js). Charge-back is a flag
// until leases ship (RF5); owner approval is RF3. The listed-properties restriction (src/pm/access.js) is checked on
// every read and write; a request with no unit is seen by unrestricted logins only. Nothing is sent: the follow-up task
// capture() already makes is the staff notice. Job Log kind 'maintenance'; no amount is ever written into a log line.
// Lock order: a request's work order before the request (setWorkOrderStatus locks the work order, then the request
// through afterWorkOrder); making a work order locks the property, then the request.
import fs from 'node:fs';
import path from 'node:path';
import { rentalContact } from './contacts.js';
import crypto from 'node:crypto';
import { hashToken } from '../util/token-hash.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity, validateFieldDefs, ensurePipeline } from '../crm/store.js';
import { writeLog, centsOf, createJob, lockJob, retryTx } from '../field/store.js';
import { can, requirePerm } from '../field/team.js';
import { visibleJobIds } from '../field/job-access.js';
import { insertWorkOrder, OPEN_STATUSES as WO_OPEN, WO_STATUS_LABELS } from '../field/work-orders.js';
import { daysInStatus } from '../field/boards.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { SINGLE_UNIT } from './properties.js';
// Realty field RF3: the owner's approval of a price (src/pm/approvals.js). Lazy: that module imports this one.
const approvals = () => import('./approvals.js');
// Realty field RF5: a done charge-back work order drafts its charge on the lease (src/pm/charges.js). Lazy: charges.js
// imports the lease store, which imports src/pm/inspections.js; nothing there imports this module.
const charges = () => import('./charges.js');

export const PRIORITIES = ['emergency', 'urgent', 'routine'];
export const REQUEST_STATUSES = ['new', 'triaged', 'scheduled', 'waiting_owner', 'done', 'closed'];
export const OPEN_REQUEST = ['new', 'triaged', 'scheduled', 'waiting_owner'];
export const STATUS_LABELS = { new: 'New', triaged: 'Triaged', scheduled: 'Scheduled', waiting_owner: 'Waiting on owner', done: 'Done', closed: 'Closed' };
// The trades list Concierge shipped (data/trades.json, read the same way as src/concierge/items.js:15).
export const TRADES = JSON.parse(fs.readFileSync(path.join(config.root, 'data/trades.json'), 'utf8')).trades.map((t) => ({ key: t.key, label: t.label }));
export const tradeLabel = (key) => TRADES.find((t) => t.key === key)?.label || '';
export const INTAKE_TITLE = 'Report a maintenance problem';
export const NOT_SURE = 'Not sure';
const THANK_YOU = 'Thank you. We have your request and will be in touch about a time.';
// The seeded form's questions (validated by crm validateFieldDefs). unit_ref is rendered as a hidden input filled from
// ?unit= on the intake form only (intakeHidden); the tenant never types it.
export const INTAKE_FIELDS = [
  { key: 'unit_ref', label: 'Unit link', type: 'text' },
  { key: 'description', label: 'What is wrong?', type: 'textarea', required: true },
  { key: 'category', label: 'What kind of problem is it?', type: 'select', options: [...TRADES.map((t) => t.label), NOT_SURE] },
  { key: 'emergency', label: 'This is an emergency: water is leaking, there is no heat or no power, or a door will not lock', type: 'checkbox' },
  { key: 'availability', label: 'When can we come in? Days and times', type: 'text' },
  { key: 'entry_ok', label: 'You may enter if nobody is home', type: 'checkbox' },
  { key: 'pets', label: 'Pets at home (kind and where they will be)', type: 'text' },
];
const LOG = 'maintenance';
const QR = /^[a-f0-9]{32}$/;
// RF3 (route 19): the owner portal's intake link carries the property instead of a unit: owner:<portal token>:<property id>.
const OWNER_REF = /^owner:([a-f0-9]{32}):(\d{1,12})$/;
// RF5 (route 17): the tenant portal's intake link carries the lease: tenant:<portal token>.
const TENANT_REF = /^tenant:([a-f0-9]{32})$/;
const MAX_TARGET_HOURS = 720;
// What a request becomes when its work order moves (canceled and removed are handled apart: the request waits again).
const REQUEST_OF_WO = { draft: 'triaged', dispatched: 'scheduled', viewed: 'scheduled', accepted: 'scheduled', in_progress: 'scheduled', declined: 'triaged', done: 'done' };

// ---------- input helpers ----------
const blank = (v) => v == null || String(v).trim() === '';
const num = (v) => (v == null ? null : Number(v));
const has = (input, k) => input[k] !== undefined;
const yes = (v) => v === true || /^(1|true|on|yes)$/i.test(String(v ?? '').trim());
function pickOf(v, list, label, dflt) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return dflt;
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
// A trade key or label in any case; blank or "Not sure" = not sorted ('').
function tradeOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s || s === NOT_SURE.toLowerCase()) return '';
  return TRADES.find((t) => t.key === s || t.label.toLowerCase() === s)?.key ?? null;
}
function categoryOf(v) {
  const k = tradeOf(v);
  if (k === null) fail(400, `Category must be one of the trades: ${TRADES.map((t) => t.label).join(', ')}`);
  return k;
}
// The not-to-exceed price, typed in dollars, kept in integer cents (centsOf: no float, two decimals at most). Blank = no cap.
// A price of zero would cap the work at nothing, so it is refused: leave the field blank for no cap.
const NTE_LABEL = 'Not-to-exceed price';
function nteOf(v) {
  const cents = blank(v) ? null : centsOf(v, NTE_LABEL);
  if (cents === 0) fail(400, `${NTE_LABEL} must be more than zero. Leave it blank for no cap.`);
  return cents;
}
// RF3 (owner approvals) builds on this: true when a cost in cents is above a work order's not-to-exceed cents. No NTE
// (null) is no cap. Both numbers are whole cents; anything else is a programming error, never a rounded answer.
export function exceedsNte(nteCents, costCents) {
  if (nteCents == null) return false;
  const whole = (n) => (typeof n === 'bigint' ? n >= 0n : Number.isSafeInteger(n) && n >= 0);
  if (!whole(nteCents) || !whole(costCents)) throw new TypeError('exceedsNte takes whole cents');
  return BigInt(costCents) > BigInt(nteCents);
}
function hoursOf(v, label) {
  if (blank(v)) return null;
  const s = String(v).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || n < 1 || n > MAX_TARGET_HOURS) fail(400, `${label} must be a whole number of hours from 1 to ${MAX_TARGET_HOURS}, or blank`);
  return n;
}
const checkRev = (row, input) => {
  if (!blank(input.revision) && Number(input.revision) !== Number(row.revision)) fail(409, 'This request changed since the page loaded. Reload it and try again.');
};
function requestFields(input) {
  const description = str(input.description, { max: 4000, label: 'What is wrong' });
  if (!description) fail(400, 'Say what is wrong');
  return {
    description,
    category: categoryOf(input.category),
    priority: pickOf(input.priority, PRIORITIES, 'Priority', 'routine'),
    availability: str(input.availability, { max: 300, label: 'When to come' }),
    entry_ok: yes(input.entry_ok) ? 1 : 0,
    pets: str(input.pets, { max: 120, label: 'Pets' }),
  };
}

// ---------- settings and the request form ----------
export async function readSettings(scope) {
  const s = await one('SELECT * FROM pm_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const form = s && Number(s.intake_form_id)
    ? await one('SELECT id, token, active FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [s.intake_form_id, scope.workspaceId, scope.projectId])
    : null;
  return {
    targets: { emergency: num(s?.target_emergency_hours ?? null), urgent: num(s?.target_urgent_hours ?? null), routine: num(s?.target_routine_hours ?? null) },
    intake: form ? { form_id: Number(form.id), token: form.token, path: `/f/${form.token}`, active: Number(form.active) === 1 } : null,
  };
}
export const reportUrl = (intake, qrToken) => `${config.appUrl}${intake.path}?unit=${qrToken}`;

export async function saveTargets(scope, input) {
  const t = { emergency: hoursOf(input.target_emergency, 'Emergency target'), urgent: hoursOf(input.target_urgent, 'Urgent target'), routine: hoursOf(input.target_routine, 'Routine target') };
  return tx(async (db) => {
    await db.run('INSERT IGNORE INTO pm_settings (workspace_id, project_id) VALUES (?,?)', [scope.workspaceId, scope.projectId]);
    await db.run('UPDATE pm_settings SET target_emergency_hours=?, target_urgent_hours=?, target_routine_hours=?, revision=revision+1 WHERE workspace_id=? AND project_id=?',
      [t.emergency, t.urgent, t.routine, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, null, LOG, `Response targets: ${PRIORITIES.map((p) => `${p} ${t[p] == null ? 'blank' : `${t[p]} h`}`).join(', ')}`);
    await activity(db, scope, 'pm.maintenance.targets', null, PRIORITIES.map((p) => `${p}=${t[p] ?? ''}`).join(' '));
    return { targets: t };
  });
}

// One plain form per project (route 21), no deal (create_opportunity 0). Written directly instead of through
// crm createForm, which always opens deals for a plain form (src/crm/store.js:526-530). Safe to press twice: the settings
// row is locked first, and a form that still exists is returned as it is.
export async function seedIntakeForm(scope) {
  const pipelineId = await ensurePipeline(scope);
  const fields = validateFieldDefs(INTAKE_FIELDS);
  return tx(async (db) => {
    await db.run('INSERT IGNORE INTO pm_settings (workspace_id, project_id) VALUES (?,?)', [scope.workspaceId, scope.projectId]);
    const s = await db.get('SELECT * FROM pm_settings WHERE workspace_id=? AND project_id=? FOR UPDATE', [scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Project not found');
    const have = Number(s.intake_form_id)
      ? await db.get('SELECT id, token FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [s.intake_form_id, scope.workspaceId, scope.projectId])
      : null;
    if (have) return { form_id: Number(have.id), token: have.token, path: `/f/${have.token}`, created: false };
    const stage = await db.get('SELECT id FROM crm_stages WHERE pipeline_id=? AND workspace_id=? ORDER BY position, id LIMIT 1', [pipelineId, scope.workspaceId]);
    if (!stage) fail(409, 'The CRM pipeline has no stage. Add one on the CRM pipeline page, then set up again.');
    const token = crypto.randomBytes(32).toString('hex');
    const r = await db.run("INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, create_opportunity, thank_you) VALUES (?,?,?,?,?,?,'form',0,?)",
      [token, scope.workspaceId, scope.projectId, INTAKE_TITLE, stage.id, JSON.stringify(fields), THANK_YOU]);
    await db.run('UPDATE pm_settings SET intake_form_id=?, revision=revision+1 WHERE id=?', [r.insertId, s.id]);
    await activity(db, scope, 'form.created', r.insertId, INTAKE_TITLE);
    await writeLog(db, scope, null, LOG, `Maintenance request form "${INTAKE_TITLE}" set up`);
    return { form_id: Number(r.insertId), token, path: `/f/${token}`, created: true };
  });
}

// The hidden questions of the public form page (src/routes/crm.js): { unit_ref } on the project's request form only.
// Filled from ?unit= when it is a 32-hex unit link, from ?owner=<portal token>&property=<id> when the owner portal sent
// the visitor (RF3), or from an owner reference already in ?unit= (the refused-post re-render); else ''. Any other form
// gets {} and renders as before.
export async function intakeHidden(form, query = {}) {
  if (!form) return {};
  const s = await one('SELECT id FROM pm_settings WHERE project_id=? AND intake_form_id=?', [form.project_id, form.id]);
  if (!s) return {};
  const unit = String(query.unit ?? '').trim().toLowerCase();
  if (QR.test(unit) || OWNER_REF.test(unit) || TENANT_REF.test(unit)) return { unit_ref: unit };
  const owner = String(query.owner ?? '').trim().toLowerCase(); const property = String(query.property ?? '').trim();
  if (QR.test(owner) && /^\d{1,12}$/.test(property)) return { unit_ref: `owner:${owner}:${Number(property)}` };
  const tenant = String(query.tenant ?? '').trim().toLowerCase();
  if (QR.test(tenant)) return { unit_ref: `tenant:${tenant}` };
  return { unit_ref: '' };
}

// Called inside capture()'s transaction (src/crm/store.js) after the submission row is written. Files one request when
// the form is the project's request form; any other form returns null. Never fails the visitor: an unknown, foreign,
// archived or malformed unit link files an unplaced request for staff to place. RF3: an owner reference (the owner
// portal's link) places the request on the owned property, on its unit when the property has exactly one, with the
// owner contact as the reporter; a revoked link, another project, a property the owner does not hold live, or an
// archived one is treated like no link.
export async function afterCapture(db, scope, form, submissionId, contact, answers) {
  const s = await db.get('SELECT id FROM pm_settings WHERE project_id=? AND intake_form_id=?', [scope.projectId, form.id]);
  if (!s) return null;
  const a = answers || {};
  const ref = String(a.unit_ref ?? '').trim().toLowerCase();
  let unit = null; let property = null; let contactId = contact?.id ?? null;
  let leaseId = 0;
  if (QR.test(ref)) {
    unit = await db.get('SELECT u.id, u.property_id, u.label FROM pm_units u JOIN pm_properties p ON p.id=u.property_id WHERE u.qr_token=? AND u.workspace_id=? AND u.project_id=? AND p.archived_at IS NULL', [ref, scope.workspaceId, scope.projectId]);
  } else if (OWNER_REF.test(ref)) {
    const [, token, pid] = OWNER_REF.exec(ref);
    const owned = await db.get(`SELECT p.id, p.name, l.contact_id, (SELECT COUNT(*) FROM pm_units u WHERE u.property_id=p.id) AS units, (SELECT MIN(u.id) FROM pm_units u WHERE u.property_id=p.id) AS unit_id
      FROM pm_portal_links l JOIN pm_ownerships o ON o.contact_id=l.contact_id AND o.to_on IS NULL JOIN pm_properties p ON p.id=o.property_id
      WHERE l.token_hash=? AND l.kind='owner' AND l.revoked_at IS NULL AND l.workspace_id=? AND l.project_id=? AND p.id=? AND p.project_id=? AND p.archived_at IS NULL`,
    [hashToken(token), scope.workspaceId, scope.projectId, Number(pid), scope.projectId]);
    if (owned) {
      property = { id: Number(owned.id), name: owned.name };
      contactId = Number(owned.contact_id);
      if (Number(owned.units) === 1) unit = await db.get('SELECT id, property_id, label FROM pm_units WHERE id=?', [owned.unit_id]);
    }
  }
  if (!unit && TENANT_REF.test(ref)) { // RF5: the tenant portal's link places the request on the lease's unit, reported by its first tenant
    const [, token] = TENANT_REF.exec(ref);
    const lease = await db.get(`SELECT l.id, l.unit_id, (SELECT x.contact_id FROM pm_lease_parties x WHERE x.lease_id=l.id AND x.role='tenant' ORDER BY x.id LIMIT 1) AS tenant_id
      FROM pm_portal_links k JOIN pm_leases l ON l.id=k.lease_id JOIN pm_properties p ON p.id=l.property_id
      WHERE k.token_hash=? AND k.kind='tenant' AND k.revoked_at IS NULL AND k.workspace_id=? AND k.project_id=? AND l.status IN ('active','notice') AND p.archived_at IS NULL`,
    [hashToken(token), scope.workspaceId, scope.projectId]);
    if (lease) {
      unit = await db.get('SELECT id, property_id, label FROM pm_units WHERE id=?', [lease.unit_id]);
      leaseId = Number(lease.id);
      if (lease.tenant_id != null) contactId = Number(lease.tenant_id);
    }
  }
  const propertyId = unit ? unit.property_id : (property ? property.id : null);
  const r = await db.run('INSERT INTO pm_requests (workspace_id, project_id, unit_id, property_id, lease_id, contact_id, category, priority, description, availability, entry_ok, pets, submission_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [
    scope.workspaceId, scope.projectId, unit ? unit.id : null, propertyId, leaseId, contactId,
    tradeOf(a.category) || '', a.emergency === true ? 'emergency' : 'routine', String(a.description ?? '').slice(0, 4000) || '(no description)',
    String(a.availability ?? '').slice(0, 300), a.entry_ok === true ? 1 : 0, String(a.pets ?? '').slice(0, 120), submissionId,
  ]);
  const where = unit ? ` for unit ${unit.label}` : property ? ` for "${property.name}" from its owner; place it on its unit` : ' with no unit link; place it on its unit';
  await writeLog(db, scope, null, LOG, `Maintenance request #${r.insertId} received from the form${where}`);
  await activity(db, scope, 'pm.request.created', r.insertId, unit ? `unit ${unit.label}` : property ? `property ${property.name}` : 'not placed');
  return { id: Number(r.insertId), unit_id: unit ? Number(unit.id) : null, property_id: propertyId == null ? null : Number(propertyId) };
}

// ---------- reads ----------
// Some older triage forms could move a tenant's request without moving the lease.
// Do not disclose it to the destination property or dispatch it there.
export const REQUEST_LEASE_MATCH = `(r.lease_id=0 OR EXISTS (
  SELECT 1 FROM pm_leases l WHERE l.workspace_id=r.workspace_id AND l.project_id=r.project_id
    AND l.id=r.lease_id AND l.property_id=r.property_id AND l.unit_id=r.unit_id))`;
const SELECT = `SELECT r.*, u.label AS unit_label, p.name AS property_name, p.archived_at AS property_archived_at, c.name AS contact_name,
    EXISTS (SELECT 1 FROM pm_repair_media m WHERE m.workspace_id=r.workspace_id AND m.project_id=r.project_id AND m.request_id=r.id) AS has_media,
    wo.status AS wo_status, wo.title AS wo_title, wo.nte_cents AS wo_nte_cents, wo.chargeback AS wo_chargeback, wo.revision AS wo_revision, cr.name AS wo_crew_name
  FROM pm_requests r LEFT JOIN pm_units u ON u.id=r.unit_id LEFT JOIN pm_properties p ON p.id=r.property_id
  LEFT JOIN crm_contacts c ON c.id=r.contact_id LEFT JOIN field_work_orders wo ON wo.id=r.work_order_id LEFT JOIN field_crews cr ON cr.id=wo.crew_id`;
// Review 2026-10-10 (finding 5): job and work-order details (title, crew, price, charge-back, revision) show only to a
// login that may see the standing job: jobs.view, and the job itself when the role is assigned-only. Everyone else gets
// the work order's status alone and no job id, so the pages print no job link, crew or price. A scope without a login
// (workers, public token pages) is never restricted; the public pages pick their own fields.
async function jobsVisibility(scope) {
  if (!scope.userId) return { view: true, ids: null };
  const view = await can(scope, 'jobs.view');
  return { view, ids: view ? await visibleJobIds(scope) : null };
}
const seesJob = (vis, jobId) => vis.view && (!vis.ids || (jobId != null && vis.ids.has(Number(jobId))));
function shape(r, targets, now, vis) {
  const target = targets[r.priority] ?? null;
  const created = new Date(r.created_at);
  const due = target == null ? null : new Date(created.getTime() + target * 3600000);
  const open = OPEN_REQUEST.includes(r.status);
  const full = seesJob(vis, r.job_id);
  const woOpen = WO_OPEN.includes(r.wo_status);
  return {
    id: Number(r.id), unit_id: num(r.unit_id), property_id: num(r.property_id), unit_label: r.unit_label ?? null, property_name: r.property_name ?? null,
    property_archived: !!r.property_archived_at, unit_locked: !!(r.lease_id || r.has_media || r.work_order_id),
    lease_id: Number(r.lease_id || 0), contact_id: num(r.contact_id), contact_name: r.contact_name ?? null,
    category: r.category || '', category_label: tradeLabel(r.category), priority: r.priority, description: r.description || '',
    availability: r.availability || '', entry_ok: Number(r.entry_ok) === 1, pets: r.pets || '',
    source: r.submission_id == null ? 'staff' : 'form', submission_id: num(r.submission_id), job_id: full ? num(r.job_id) : null, work_order_id: num(r.work_order_id),
    status: r.status, status_label: STATUS_LABELS[r.status] || r.status, status_note: r.status_note || '', open,
    created_at: r.created_at, triaged_at: r.triaged_at || null, age_hours: Math.max(0, Math.floor((now.getTime() - created.getTime()) / 3600000)),
    days_in_status: daysInStatus(r.status_changed_at, now), target_hours: target, due_at: due, overdue: open && due != null && now > due,
    revision: Number(r.revision),
    wo: r.work_order_id && r.wo_status ? (full ? {
      id: Number(r.work_order_id), title: r.wo_title, status: r.wo_status, status_label: WO_STATUS_LABELS[r.wo_status] || r.wo_status, open: woOpen,
      crew_name: r.wo_crew_name || '', nte_cents: num(r.wo_nte_cents), chargeback: Number(r.wo_chargeback) === 1, revision: Number(r.wo_revision),
    } : { id: Number(r.work_order_id), status: r.wo_status, status_label: WO_STATUS_LABELS[r.wo_status] || r.wo_status, open: woOpen }) : null,
  };
}

// Open first, then emergency, urgent, routine, then oldest. status: 'open' (default) | 'all' | one status.
export async function listRequests(scope, input = {}) {
  const settings = await readSettings(scope);
  const vis = await propertyFilterSql(scope, 'r.property_id');
  const args = [scope.workspaceId, scope.projectId];
  let where = `r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH}`;
  const st = String(input.status ?? '').trim().toLowerCase() || 'open';
  if (st === 'open') { where += ` AND r.status IN (${OPEN_REQUEST.map(() => '?').join(',')})`; args.push(...OPEN_REQUEST); }
  else if (st !== 'all') { where += ' AND r.status=?'; args.push(pickOf(st, REQUEST_STATUSES, 'Status', '')); }
  if (!blank(input.priority)) { where += ' AND r.priority=?'; args.push(pickOf(input.priority, PRIORITIES, 'Priority', '')); }
  if (!blank(input.property_id)) { where += ' AND r.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  if (!blank(input.unit_id)) { where += ' AND r.unit_id=?'; args.push(idOf(input.unit_id, 'Unit')); }
  const rows = await q(`${SELECT} WHERE ${where}${vis.sql}
    ORDER BY r.status IN (${OPEN_REQUEST.map(() => '?').join(',')}) DESC, FIELD(r.priority, 'emergency', 'urgent', 'routine'), r.created_at, r.id LIMIT 500`,
  [...args, ...vis.args, ...OPEN_REQUEST]);
  const now = new Date(); const jobs = await jobsVisibility(scope);
  return { rows: rows.map((r) => shape(r, settings.targets, now, jobs)), settings };
}

export async function readRequest(scope, id) {
  const r = await one(`${SELECT} WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH}`, [idOf(id, 'Request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Request not found');
  await requirePropertyAccess(scope, r.property_id || 0, 'Request not found'); // no unit = property 0 = unrestricted logins only
  return shape(r, (await readSettings(scope)).targets, new Date(), await jobsVisibility(scope));
}

// ---------- staff writes ----------
async function unitFor(db, scope, unitId) {
  if (blank(unitId)) fail(400, 'Pick the unit');
  const u = await db.get('SELECT u.id, u.property_id, u.label, p.name AS property_name, p.archived_at FROM pm_units u JOIN pm_properties p ON p.id=u.property_id WHERE u.id=? AND u.workspace_id=? AND u.project_id=?',
    [idOf(unitId, 'Unit'), scope.workspaceId, scope.projectId]);
  if (!u) fail(404, 'Unit not found');
  await requirePropertyAccess(scope, u.property_id, 'Unit not found');
  if (u.archived_at) fail(409, 'This property is archived. Restore it first.');
  return u;
}

export async function createRequest(scope, input) {
  return tx(db=>createRequestIn(db,scope,input));
}

export async function createRequestIn(db,scope,input){
  const f=requestFields(input);
  const u=await unitFor(db,scope,input.unit_id);
  const contactId=blank(input.contact_id)?null:Number((await rentalContact(db,scope,input.contact_id)).id);
  return insertStaffRequest(db,scope,u,f,contactId);
}

async function insertStaffRequest(db, scope, u, f, contactId) {
  const r = await db.run('INSERT INTO pm_requests (workspace_id, project_id, unit_id, property_id, contact_id, category, priority, description, availability, entry_ok, pets, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, u.id, u.property_id, contactId, f.category, f.priority, f.description, f.availability, f.entry_ok, f.pets, scope.userId ?? null]);
  await writeLog(db, scope, null, LOG, `Maintenance request #${r.insertId} added by staff for "${u.property_name}", unit ${u.label} (${f.priority})`);
  await activity(db, scope, 'pm.request.created', r.insertId, `${u.property_name}: ${u.label}`);
  return { id: Number(r.insertId), status: 'new' };
}

// The request and its work order, locked in the module's order (work order first). The peek outside the transaction
// finds both ids and checks the listed-properties restriction before anything else answers, so a hidden request is a
// 404 and never a 409. fn(db, request, workOrder|null).
async function withRequest(scope, input, fn) {
  const rid = idOf(input.request_id ?? input.id, 'Request');
  const peek = await one(`SELECT property_id, work_order_id FROM pm_requests r WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH}`, [rid, scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Request not found');
  await requirePropertyAccess(scope, peek.property_id || 0, 'Request not found');
  return retryTx(async (db) => {
    const wo = peek.work_order_id ? await db.get('SELECT * FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.work_order_id, scope.workspaceId, scope.projectId]) : null;
    const r = await db.get(`SELECT r.* FROM pm_requests r WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH} FOR UPDATE`, [rid, scope.workspaceId, scope.projectId]);
    if (!r || Number(r.work_order_id || 0) !== Number(peek.work_order_id || 0) || Number(r.property_id || 0) !== Number(peek.property_id || 0)) {
      fail(409, 'This request changed since the page loaded. Reload it and try again.');
    }
    return fn(db, r, wo);
  });
}

export async function triageRequest(scope, input, {dispatchNote,expectedProperty}={}) {
  const automation = expectedProperty !== undefined;
  const safety = automation ? (await import('./desk-ai.js')).prepareRepair : null;
  return withRequest(scope, input, async (db, r, wo) => {
    const keys = [scope.workspaceId, scope.projectId];
    if (automation) {
      // Triage from a redacted queue never moves requests, changes a work
      // order or overrides an existing escalation or emergency indication.
      if (r.property_id !== expectedProperty || !await db.get(`SELECT id FROM pm_properties
        WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND status<>'inactive' FOR UPDATE`,
        [...keys, expectedProperty])) fail(404, 'Request not found');
      if (r.unit_id && !await db.get('SELECT id FROM pm_units WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? FOR UPDATE',
        [...keys, expectedProperty, r.unit_id])) fail(404, 'Request not found');
      if (r.work_order_id || !['new','triaged'].includes(r.status)) fail(409, 'Review linked or closed work in Maintenance.');
      if (!PRIORITIES.includes(input.priority) || safety(r, {priority:input.priority}).priority !== input.priority)
        fail(409, 'Check safety in Maintenance. This update cannot lower the required priority.');
    }
    checkRev(r, input);
    if (!OPEN_REQUEST.includes(r.status)) fail(409, 'This request is done or closed. Reopen it first.');
    // Review 2026-10-10 (finding 1): a request on an archived property is not triaged; the page's unit list would
    // otherwise move it to another property's unit without anyone asking for it.
    if (!automation && r.property_id) {
      const p = await db.get('SELECT archived_at FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=?', [...keys, r.property_id]);
      if (p?.archived_at) fail(409, 'This property is archived. Restore it first.');
    }
    const category = has(input, 'category') ? categoryOf(input.category) : r.category;
    const priority = has(input, 'priority') ? pickOf(input.priority, PRIORITIES, 'Priority', r.priority) : r.priority;
    let unitId = num(r.unit_id); let propertyId = num(r.property_id); let jobId = num(r.job_id); let placed = null;
    if (has(input, 'unit_id') && !blank(input.unit_id) && Number(input.unit_id) !== unitId) {
      if (wo) fail(409, 'This request has a work order on its unit. Cancel the work order to move the request.');
      // Uploads acquire this same request lock before inserting evidence. An
      // attachment can arrive after the form opened without bumping revision.
      if (r.lease_id || await db.get(`SELECT id FROM pm_repair_media
        WHERE workspace_id=? AND project_id=? AND request_id=? LIMIT 1 FOR UPDATE`, [...keys, r.id])) {
        fail(409, 'This unit is locked to protect the original report. Create a separate request for a different unit.');
      }
      placed = await unitFor(db, scope, input.unit_id);
      unitId = Number(placed.id); propertyId = Number(placed.property_id);
      // Review 2026-10-10 (finding 2): another property has its own standing job; the old one is forgotten with the move.
      if (propertyId !== num(r.property_id)) jobId = null;
    }
    const status = r.status === 'new' ? 'triaged' : r.status;
    await db.run(`UPDATE pm_requests SET category=?, priority=?, unit_id=?, property_id=?, job_id=?, status=?, ${status !== r.status ? 'status_changed_at=CURRENT_TIMESTAMP(3), ' : ''}triaged_by=?, triaged_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`,
      [category, priority, unitId, propertyId, jobId, status, scope.userId ?? null, r.id,...keys]);
    if (wo && wo.priority !== priority) await db.run('UPDATE field_work_orders SET priority=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [priority, wo.id]);
    await writeLog(db, scope, jobId, LOG, `Request #${r.id} triaged: ${tradeLabel(category) || 'category not set'}, ${priority}${placed ? `, placed on "${placed.property_name}" unit ${placed.label}` : ''}`);
    if(dispatchNote) await db.run(`INSERT INTO pm_dispatch_notes
      (workspace_id,project_id,request_id,request_revision,reviewed_by,priority,summary) VALUES (?,?,?,?,?,?,?)`,
      [scope.workspaceId,scope.projectId,r.id,Number(r.revision)+1,scope.userId,priority,dispatchNote]);
    await activity(db, scope, 'pm.request.triaged', r.id, priority);
    return { id: Number(r.id), status, revision: Number(r.revision) + 1 };
  });
}

// The property's standing Maintenance job (Flow 1 step 4): the live Maintenance job on the whole property (unit_id NULL),
// else a new one in the largest live contact owner's name. Called with the property row locked, so two first work
// orders on one property cannot make two jobs. No owner = refused (no contact is ever invented, as createPropertyJob).
async function standingJob(db, scope, p) {
  const have = await db.get("SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND property_id=? AND unit_id IS NULL AND type='Maintenance' AND archived_at IS NULL AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1",
    [scope.workspaceId, scope.projectId, p.id]);
  // Review 2026-10-10 (finding 4): the standing job is reached through the request, whose property access was checked
  // already; it is never looked up by job id, so the assigned-only job check does not apply (a jobs.assigned_only login
  // with properties.edit and jobs.edit may make the work order on a job it is not assigned to).
  if (have) return lockJob(db, scope, have.id, { access: false });
  const o = await db.get(`SELECT o.contact_id FROM pm_ownerships o
    JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id AND c.project_id=o.project_id
    WHERE o.property_id=? AND o.workspace_id=? AND o.project_id=? AND o.to_on IS NULL
      AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
    ORDER BY o.pct_bp DESC, o.id LIMIT 1`, [p.id, scope.workspaceId, scope.projectId]);
  if (!o) fail(400, "Add an owner to this property first: its standing Maintenance job is in the owner's name");
  const job = await createJob(db, scope, {
    contact_id: o.contact_id, type: 'Maintenance', description: `Standing maintenance job for "${p.name}"`,
    address: [p.address_line1, p.city, p.state].filter(Boolean).join(', '),
    ...(p.lat != null && p.lng != null ? { lat: Number(p.lat), lng: Number(p.lng) } : {}),
  });
  await db.run('UPDATE field_jobs SET property_id=? WHERE id=? AND workspace_id=? AND project_id=?', [p.id, job.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, job.id, LOG, `Job ${job.job_code} is the standing Maintenance job of "${p.name}"`);
  return lockJob(db, scope, job.id, { access: false });
}
const instructionsOf = (r) => [
  r.description,
  r.availability ? `When: ${r.availability}` : '',
  `Entry: ${Number(r.entry_ok) === 1 ? 'allowed when nobody is home' : 'only when someone is home; the office sets the time'}`,
  r.pets ? `Pets: ${r.pets}` : '',
].filter(Boolean).join('\n').slice(0, 5000);

export async function makeWorkOrder(scope, input) {
  const rid = idOf(input.request_id ?? input.id, 'Request');
  const nte = nteOf(input.nte);
  const peek = await one(`SELECT property_id, unit_id FROM pm_requests r WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH}`, [rid, scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Request not found');
  await requirePropertyAccess(scope, peek.property_id || 0, 'Request not found');
  if (!peek.property_id || !peek.unit_id) fail(409, 'Place this request on its unit first (Triage).');
  return retryTx(async (db) => {
    const p = await db.get('SELECT * FROM pm_properties WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.property_id, scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Request not found');
    if (p.archived_at) fail(409, 'This property is archived. Restore it first.');
    const r = await db.get(`SELECT r.* FROM pm_requests r WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${REQUEST_LEASE_MATCH} FOR UPDATE`, [rid, scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Request not found');
    if (Number(r.property_id || 0) !== Number(p.id)) fail(409, 'This request moved to another unit. Reload the page.');
    checkRev(r, input);
    if (r.work_order_id) fail(409, 'This request already has a work order.');
    if (!OPEN_REQUEST.includes(r.status)) fail(409, 'This request is done or closed. Reopen it first.');
    const unit = await db.get('SELECT id, label FROM pm_units WHERE id=?', [r.unit_id]);
    return issueWorkOrder(db, scope, p, unit, r, input, nte);
  });
}

// Shared by the request detail page and the ROS shortcut. The latter must not
// create a second request, a draft without its owner approval, or a stray job
// if the property changes or the work order fails partway through.
async function issueWorkOrder(db, scope, p, unit, r, input, nte) {
  const job = await standingJob(db, scope, p);
  const A = await approvals();
  // RF3 (Flow 1 step 6): a price the owner must approve cannot be dispatched now; nothing is made.
  if (yes(input.dispatch) && A.needsApproval(num(p.approval_limit_cents), nte)) fail(409, "This price needs the owner's approval first. Make the work order without Dispatch now; dispatch it once the owner approves.");
  const where = unit.label === SINGLE_UNIT ? p.name : `${p.name}, unit ${unit.label}`;
  const made = await insertWorkOrder(db, scope, job, {
    title: blank(input.title) ? `${tradeLabel(r.category) || 'Maintenance'}: ${where}`.slice(0, 160) : input.title,
    instructions: blank(input.instructions) ? instructionsOf(r) : input.instructions,
    materials_note: input.materials_note, crew_id: input.crew_id, scheduled_start: input.scheduled_start, scheduled_end: input.scheduled_end,
    status: yes(input.dispatch) ? 'dispatched' : 'draft',
    priority: r.priority, // migration 593: the work order carries the priority's response-target SLA stamp
  });
  const chargeback = yes(input.chargeback) ? 1 : 0;
  await db.run('UPDATE field_work_orders SET unit_id=?, priority=?, nte_cents=?, chargeback=? WHERE id=? AND workspace_id=? AND project_id=?', [r.unit_id, r.priority, nte, chargeback, made.id, scope.workspaceId, scope.projectId]);
  const approval = await A.syncApproval(db, scope, { id: made.id, job_id: job.id, approval: 'none' }, p, nte);
  const status = approval === 'pending' ? 'waiting_owner' : (made.status === 'dispatched' ? 'scheduled' : 'triaged');
  await db.run(`UPDATE pm_requests SET job_id=?, work_order_id=?, status=?, ${status !== r.status ? 'status_changed_at=CURRENT_TIMESTAMP(3), ' : ''}triaged_by=COALESCE(triaged_by, ?), triaged_at=COALESCE(triaged_at, CURRENT_TIMESTAMP(3)), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`,
    [job.id, made.id, status, scope.userId ?? null, r.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, job.id, LOG, `Request #${r.id}: work order #${made.id} made for ${where} (${r.priority})${nte != null ? ', with a not-to-exceed price' : ''}${approval === 'pending' ? ", waiting on the owner's approval" : ''}${chargeback ? ', charge-back to the tenant' : ''}`);
  await activity(db, scope, 'pm.request.work_order', r.id, `work order ${made.id}`);
  return { id: Number(r.id), work_order_id: Number(made.id), job_id: Number(job.id), status, approval };
}

export async function draftMaintenanceOrder(scope, input) {
  const propertyId = idOf(input.property_id, 'Property');
  const unitId = blank(input.unit_id) ? null : idOf(input.unit_id, 'Unit');
  const label = str(input.unit_label, { max: 40, label: 'Unit' });
  const title = str(input.title, { min: 3, max: 160, label: 'Title' });
  const notes = str(input.notes, { max: 500, label: 'Notes' });
  const fields = requestFields({ description: [title, notes].filter(Boolean).join('\n'), priority: input.priority });
  const nte = nteOf(input.nte);
  await requirePropertyAccess(scope, propertyId);
  await requirePerm(scope, 'properties.edit', 'Drafting a maintenance order');
  await requirePerm(scope, 'jobs.edit', 'Drafting a maintenance order');
  if (nte !== null) await requirePerm(scope, 'money.edit', 'Setting a spending limit');

  return retryTx(async db => {
    const ids = [scope.workspaceId, scope.projectId, propertyId];
    const p = await db.get('SELECT * FROM pm_properties WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE', ids);
    if (!p) fail(404, 'Property not found.');
    if (p.archived_at) fail(409, 'This property is archived. Restore it before booking a repair.');
    const units = await db.all(`SELECT id,label,property_id FROM pm_units
      WHERE workspace_id=? AND project_id=? AND property_id=?${unitId ? ' AND id=?' : label ? ' AND label=?' : ''}
      ORDER BY id LIMIT 2 FOR UPDATE`, [...ids, ...(unitId ? [unitId] : label ? [label] : [])]);
    if (!units.length) fail(404, 'Unit not found on this property. Check the unit and try again.');
    if (units.length !== 1) fail(400, 'Choose which unit needs the repair.');
    const unit = units[0];
    const saved = await insertStaffRequest(db, scope, { ...unit, property_name: p.name }, fields, null);
    const request = { ...fields, id: saved.id, unit_id: unit.id, status: saved.status };
    // Pass only the validated title. This shortcut never sends, schedules,
    // authorizes unattended entry, dispatches or charges a resident.
    const result = await issueWorkOrder(db, scope, p, unit, request, { title }, nte);
    return {
      id: result.work_order_id, request_id: result.id, job_id: result.job_id,
      property_id: propertyId, unit_id: Number(unit.id), unit_label: unit.label,
      project_id: scope.projectId, title, priority: fields.priority,
      status: 'draft', approval: result.approval,
    };
  });
}

function onWorkOrder(fn) {
  return (scope, input) => withRequest(scope, input, async (db, r, wo) => {
    if (!wo) fail(409, 'This request has no work order yet.');
    if (!blank(input.wo_revision) && Number(input.wo_revision) !== Number(wo.revision)) fail(409, 'This work order changed since the page loaded. Reload it and try again.');
    if (r.status === 'closed') fail(409, 'This request is closed. Reopen it first.');
    return fn(db, scope, r, wo, input);
  });
}
// The NTE of the request's open work order; blank clears it. Logged without the amount. RF3: a price the owner must
// approve (src/pm/approvals.js) is asked on a Draft work order only; past Draft the crew is already on it, so such a
// price is refused, while a price the owner already approved, or one under the limit, is fine at any status.
export const setNte = onWorkOrder(async (db, scope, r, wo, input) => {
  const nte = nteOf(input.nte);
  if (!WO_OPEN.includes(wo.status)) fail(409, `A work order that is ${String(WO_STATUS_LABELS[wo.status] || wo.status).toLowerCase()} keeps its price.`);
  if (num(wo.nte_cents) === nte) return { id: Number(r.id), work_order_id: Number(wo.id), unchanged: true };
  const A = await approvals();
  const p = await db.get('SELECT * FROM pm_properties WHERE id=?', [r.property_id]);
  if (!p) fail(409, 'Place this request on its unit first (Triage).');
  if (wo.status !== 'draft' && await A.wouldWait(db, wo, p, nte)) fail(409, 'This work order is already dispatched. Move it back to Draft before asking the owner about a new price.');
  await db.run('UPDATE field_work_orders SET nte_cents=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [nte, wo.id]);
  await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: not-to-exceed price ${nte == null ? 'cleared' : 'changed'}`);
  await activity(db, scope, 'pm.work_order.nte', wo.id, nte == null ? 'cleared' : 'changed');
  const approval = await A.syncApproval(db, scope, wo, p, nte);
  const status = await followApproval(db, scope, r, wo.status, approval);
  return { id: Number(r.id), work_order_id: Number(wo.id), approval, status };
});
// The charge-back flag (Flow 1 step 7). Stored only: leases and their charges arrive with RF5, which bills it.
export const setChargeback = onWorkOrder(async (db, scope, r, wo, input) => {
  const on = yes(input.chargeback) ? 1 : 0;
  if (Number(wo.chargeback) === on) return { id: Number(r.id), chargeback: on === 1, unchanged: true };
  await db.run('UPDATE field_work_orders SET chargeback=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [on, wo.id]);
  await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: charge-back to the tenant ${on ? 'on (billed once leases are on)' : 'off'}`);
  await activity(db, scope, 'pm.work_order.chargeback', wo.id, on ? 'on' : 'off');
  return { id: Number(r.id), chargeback: on === 1 };
});

export async function closeRequest(scope, input) {
  const note = str(input.note, { max: 500, label: 'Note' });
  return withRequest(scope, input, async (db, r, wo) => {
    if (r.status === 'closed') return { id: Number(r.id), status: 'closed', unchanged: true };
    if (wo && WO_OPEN.includes(wo.status)) fail(409, 'Cancel the work order or let it finish before closing the request.');
    await db.run("UPDATE pm_requests SET status='closed', status_note=?, status_changed_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=?", [note, r.id]);
    await writeLog(db, scope, r.job_id ?? null, LOG, `Request #${r.id} closed${note ? `: ${note}` : ''}`);
    await activity(db, scope, 'pm.request.closed', r.id, note);
    return { id: Number(r.id), status: 'closed' };
  });
}
export async function reopenRequest(scope, input) {
  return withRequest(scope, input, async (db, r, wo) => {
    if (r.status !== 'closed') fail(409, 'Only a closed request can be reopened.');
    // Review 2026-10-10 (finding 3): the request goes where its work order is (a canceled or removed one already left it).
    const status = wo ? (REQUEST_OF_WO[wo.status] || 'triaged') : (r.triaged_at ? 'triaged' : 'new');
    await db.run("UPDATE pm_requests SET status=?, status_note='', status_changed_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=?", [status, r.id]);
    await writeLog(db, scope, r.job_id ?? null, LOG, `Request #${r.id} reopened (${STATUS_LABELS[status]})`);
    await activity(db, scope, 'pm.request.reopened', r.id, status);
    return { id: Number(r.id), status };
  });
}

// ---------- RF3: the request while the owner is asked ----------
// A pending approval parks the request on Waiting on owner; an answer (or a price that no longer needs one) puts it
// back where its work order leaves it. A closed request never moves. r = { id, status, job_id }.
async function followApproval(db, scope, r, woStatus, approval) {
  const next = approval === 'pending' ? 'waiting_owner' : (r.status === 'waiting_owner' ? (REQUEST_OF_WO[woStatus] || 'triaged') : r.status);
  if (next === r.status || r.status === 'closed') return r.status;
  await db.run('UPDATE pm_requests SET status=?, status_changed_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [next, r.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, r.job_id ?? null, LOG, `Request #${r.id}: ${STATUS_LABELS[r.status]} -> ${STATUS_LABELS[next]} (${approval === 'pending' ? "waiting on the owner's approval" : 'the owner has answered'})`);
  return next;
}
// Called by src/pm/approvals.js decide() with the work order locked, after an approval.
export async function afterApproval(db, scope, wo) {
  const r = await db.get('SELECT id, status, job_id FROM pm_requests WHERE work_order_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [wo.id, scope.workspaceId, scope.projectId]);
  if (!r) return null;
  return { id: Number(r.id), status: await followApproval(db, scope, r, wo.status, 'approved') };
}

// ---------- the work-order hooks (src/field/work-orders.js setWorkOrderStatus / removeWorkOrder) ----------
async function backToTriage(db, scope, wo, why) {
  const r = await db.get('SELECT id, status FROM pm_requests WHERE work_order_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [wo.id, scope.workspaceId, scope.projectId]);
  if (!r) return null;
  const status = r.status === 'closed' ? 'closed' : 'triaged';
  await db.run(`UPDATE pm_requests SET work_order_id=NULL, status=?, ${status !== r.status ? 'status_changed_at=CURRENT_TIMESTAMP(3), ' : ''}revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [status, r.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, wo.job_id, LOG, `Request #${r.id}: work order #${wo.id} ${why}; the request waits for a new work order`);
  return { id: Number(r.id), status };
}
export async function afterWorkOrder(db, scope, wo, status) {
  // RF3: a canceled or finished work order needs no owner answer any more.
  if (status === 'canceled' || status === 'done') await (await approvals()).expirePending(db, scope, wo, `the work order is ${String(WO_STATUS_LABELS[status]).toLowerCase()}`);
  if (status === 'done') await (await charges()).chargebackFromWorkOrder(db, scope, wo); // realty field RF5 (Flow 1 step 7)
  if (status === 'canceled') return backToTriage(db, scope, wo, 'canceled');
  const r = await db.get('SELECT id, status FROM pm_requests WHERE work_order_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [wo.id, scope.workspaceId, scope.projectId]);
  if (!r) return null;
  const next = REQUEST_OF_WO[status];
  if (!next || next === r.status || r.status === 'closed') return { id: Number(r.id), status: r.status };
  await db.run('UPDATE pm_requests SET status=?, status_changed_at=CURRENT_TIMESTAMP(3), revision=revision+1 WHERE id=?', [next, r.id]);
  await writeLog(db, scope, wo.job_id, LOG, `Request #${r.id}: ${STATUS_LABELS[r.status]} -> ${STATUS_LABELS[next]} (work order #${wo.id} ${WO_STATUS_LABELS[status] || status})`);
  return { id: Number(r.id), status: next };
}
export async function afterWorkOrderRemoved(db, scope, wo) {
  await (await approvals()).expirePending(db, scope, wo, 'the work order was removed'); // RF3
  return backToTriage(db, scope, wo, 'removed');
}
