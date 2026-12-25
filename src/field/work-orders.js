// src/field/work-orders.js — r11 money track (2026-10-05): BUG-043 + BQ-03 (ROOFR-099). Work orders, crews, crew
// members and the subcontractor home, on migration 122 (field_work_orders, field_crews, field_crew_members).
//
// A crew is a named team in a project. A member is a login (user_id) or an outside subcontractor typed by name and
// company (user_id NULL until the sub gets a login). kind 'sub' marks a subcontractor.
// A work order is what a crew does on a job and when: title, instructions, a materials note, scheduled start/end
// (typed as Eastern wall time, stored UTC), status draft | dispatched | viewed | accepted | declined | in_progress | done |
// canceled. The tool masks "$" amounts in its text for a role without money.view (team.maskMoneyText).
//
// Who sees which work orders (woVisibility):
//   owner / admin and every role without a restriction -> all of the project's work orders
//   a login linked to a crew member of kind 'sub'       -> only the work orders of its own crews (the sub home)
//   an assigned-only role (jobs.assigned_only)          -> work orders on its assigned jobs or of its own crews
// A work order the login may not see answers like one that does not exist (404). Changing one needs jobs.edit; a member
// of the work order's crew may also accept or decline it and mark it started or done (that is the sub's whole job).
//
// Roofr lane C, RF-10 (2026-10-30, migration 324): a work order is SENT to a crew lead (a contact tagged "crew") through a
// tokenised public link (/share/work-order/<token>, only the SHA-256 of the token is stored). Sending moves it to
// dispatched, stamps sent_at, makes the link, asks for the Spanish copy when translate_to='es' (best effort), and lets the
// Google Calendar sync push the dates as an event (create_event). The crew lead accepts or declines from the link when
// request_approval is on. Items (field_work_order_items: labor | material | other, unit, unit cost, quantity, total) come
// from a proposal option, a material order, or are typed; costs are integer cents and print only when show_costs. Photos
// and measurement reports of the job attach by id. Instruction templates (field_wo_instruction_templates) paste into the
// instructions. "show customer" gates the customer's name and phone on the crew copy; the address always shows.
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf } from '../crm/store.js';
import { writeLog, lockJob, fromBusinessTime } from './store.js';
import { visibleJobIds } from './job-access.js';
import * as team from './team.js';
import {
  WO_STATUSES, WO_STATUS_LABELS, WO_OPEN_STATUSES as OPEN_STATUSES, WO_CREW_MOVES as CREW_MOVES,
  canCrewRespond, shouldTransitionToViewed,
} from './roofr-work-order-lifecycle.js';
import { etParts } from './calendar.js';
import { hashToken, tokenHint, newUrlToken } from '../util/token-hash.js';
// Concierge Plan A: a work order made from a Concierge repair carries its status back to the move (src/concierge/sync.js).
// Lazy: the concierge modules import this file (insertWorkOrder), so a static import here would be a cycle.
const conciergeSync = () => import('../concierge/sync.js');
// Realty field RF2: a work order made from a maintenance request carries its status back to the request
// (src/pm/requests.js afterWorkOrder). Lazy for the same reason: src/pm/requests.js imports insertWorkOrder.
const pmSync = () => import('../pm/requests.js');

export { WO_STATUSES, WO_STATUS_LABELS, OPEN_STATUSES, CREW_MOVES };
import { checkFieldLines } from './catalog-offices.js';
import { resolveCatalogLines } from './order-catalog.js';
export const MEMBER_KINDS = ['employee', 'sub'];
// Lane C
export const ITEM_TYPES = ['labor', 'material', 'other'];
export const ITEM_TYPE_LABELS = { labor: 'Labor', material: 'Material', other: 'Other' };
export const APPROVAL_RESPONSES = ['accepted', 'declined'];
export const CREW_TAG = 'crew';
export const MAX_ITEMS = 200;
const WHEN = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})$/;
const last = v => (Array.isArray(v) ? v[v.length - 1] : v);
const flagOf = (v, base) => (v === undefined ? base : (['1', 'true', 'on', 'yes', 1, true].includes(last(v)) ? 1 : 0));
const parseIds = v => { if (v == null || v === '') return []; if (Array.isArray(v)) return v.map(Number).filter(n => Number.isSafeInteger(n) && n > 0); try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(Number).filter(n => n > 0) : []; } catch { return String(v).split(',').map(Number).filter(n => Number.isSafeInteger(n) && n > 0); } };

// ---------- visibility ----------
export async function myCrewIds(scope) {
  if (!scope?.userId) return { crews: [], sub: false };
  const rows = await q('SELECT m.crew_id, m.kind FROM field_crew_members m JOIN field_crews c ON c.id=m.crew_id WHERE m.workspace_id=? AND m.project_id=? AND m.user_id=? AND c.active=1', [scope.workspaceId, scope.projectId, scope.userId]);
  return { crews: [...new Set(rows.map(r => Number(r.crew_id)))], sub: rows.some(r => r.kind === 'sub') };
}
export async function woVisibility(scope) {
  if (!scope || !scope.userId) return { all: true, crews: [], jobs: null, sub: false };
  const user = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (user && (user.role === 'owner' || user.role === 'admin')) return { all: true, crews: [], jobs: null, sub: false };
  const mine = await myCrewIds(scope);
  if (mine.sub) return { all: false, crews: mine.crews, jobs: [], sub: true };
  const vis = await visibleJobIds(scope);
  if (vis) return { all: false, crews: mine.crews, jobs: [...vis], sub: false };
  return { all: true, crews: mine.crews, jobs: null, sub: false };
}
function visSql(v, alias = 'wo') {
  if (v.all) return { sql: '', args: [] };
  const parts = []; const args = [];
  if (v.crews.length) { parts.push(`${alias}.crew_id IN (${v.crews.map(() => '?').join(',')})`); args.push(...v.crews); }
  if (v.jobs && v.jobs.length) { parts.push(`${alias}.job_id IN (${v.jobs.map(() => '?').join(',')})`); args.push(...v.jobs); }
  return { sql: parts.length ? ` AND (${parts.join(' OR ')})` : ' AND 1=0', args };
}
const canSee = (v, row) => v.all || v.crews.includes(Number(row.crew_id)) || (!!v.jobs && v.jobs.includes(Number(row.job_id)));

// ---------- crews ----------
export async function listCrews(scope, { all = false } = {}) {
  const crews = await q(`SELECT * FROM field_crews WHERE workspace_id=? AND project_id=?${all ? '' : ' AND active=1'} ORDER BY active DESC, name`, [scope.workspaceId, scope.projectId]);
  const members = crews.length ? await q(`SELECT m.*, u.email AS user_email FROM field_crew_members m LEFT JOIN users u ON u.id=m.user_id WHERE m.workspace_id=? AND m.crew_id IN (${crews.map(() => '?').join(',')}) ORDER BY m.kind, m.name, m.id`, [scope.workspaceId, ...crews.map(c => c.id)]) : [];
  return crews.map(c => ({ id: Number(c.id), name: c.name, active: !!Number(c.active), members: members.filter(m => Number(m.crew_id) === Number(c.id)).map(m => ({ id: Number(m.id), crew_id: Number(m.crew_id), user_id: m.user_id == null ? null : Number(m.user_id), user_email: m.user_email || null, name: m.name, company: m.company || '', phone: m.phone || '', kind: m.kind })) }));
}
async function crewRow(db, scope, crewId) {
  const row = await db.get('SELECT * FROM field_crews WHERE id=? AND workspace_id=? AND project_id=?', [idOf(crewId, 'Crew'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Crew not found');
  return row;
}
export async function createCrew(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Crew name' });
  return tx(async db => {
    try {
      const r = await db.run('INSERT INTO field_crews (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, name]);
      await writeLog(db, scope, null, 'work_order', `Crew "${name}" created`, { source: 'app' });
      return { id: r.insertId, name };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A crew with this name exists'); throw e; }
  });
}
export async function updateCrew(scope, input) {
  return tx(async db => {
    const row = await crewRow(db, scope, input.crew_id);
    const name = input.name === undefined ? row.name : str(input.name, { max: 80, min: 1, label: 'Crew name' });
    const active = input.active === undefined ? Number(row.active) : (['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0);
    try { await db.run('UPDATE field_crews SET name=?, active=? WHERE id=?', [name, active, row.id]); }
    catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A crew with this name exists'); throw e; }
    await writeLog(db, scope, null, 'work_order', `Crew "${row.name}"${name !== row.name ? ` renamed "${name}"` : ''}${active !== Number(row.active) ? (active ? ' restored' : ' retired') : ''}`, { source: 'app' });
    return { id: Number(row.id), name, active: !!active };
  });
}
export async function addMember(scope, input) {
  const kind = MEMBER_KINDS.includes(String(input.kind || 'employee')) ? String(input.kind || 'employee') : fail(400, `Kind must be one of: ${MEMBER_KINDS.join(', ')}`);
  return tx(async db => {
    const crew = await crewRow(db, scope, input.crew_id);
    let userId = null; let name = str(input.name, { max: 120, label: 'Name' });
    if (input.user_id !== undefined && input.user_id !== '') {
      const u = await db.get('SELECT id, name, email FROM users WHERE id=? AND workspace_id=?', [idOf(input.user_id, 'User'), scope.workspaceId]);
      if (!u) fail(404, 'User not found');
      userId = Number(u.id); if (!name) name = u.name || u.email;
      if (await db.get('SELECT id FROM field_crew_members WHERE crew_id=? AND user_id=?', [crew.id, userId])) fail(409, 'That login is already on this crew');
    }
    if (!name) fail(400, 'Type the member name or pick a login');
    const company = str(input.company, { max: 120, label: 'Company' }); const phone = str(input.phone, { max: 40, label: 'Phone' });
    const r = await db.run('INSERT INTO field_crew_members (workspace_id, project_id, crew_id, user_id, name, company, phone, kind) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, crew.id, userId, name, company, phone, kind]);
    await writeLog(db, scope, null, 'work_order', `${kind === 'sub' ? 'Subcontractor' : 'Member'} ${name}${company ? ` (${company})` : ''} added to crew "${crew.name}"`, { source: 'app' });
    return { id: r.insertId, crew_id: Number(crew.id), user_id: userId, name, kind };
  });
}
export async function removeMember(scope, input) {
  return tx(async db => {
    const m = await db.get('SELECT m.*, c.name AS crew_name FROM field_crew_members m JOIN field_crews c ON c.id=m.crew_id WHERE m.id=? AND m.workspace_id=? AND m.project_id=?', [idOf(input.member_id, 'Member'), scope.workspaceId, scope.projectId]);
    if (!m) fail(404, 'Member not found');
    await db.run('DELETE FROM field_crew_members WHERE id=?', [m.id]);
    await writeLog(db, scope, null, 'work_order', `${m.name} removed from crew "${m.crew_name}"`, { source: 'app' });
    return { id: Number(m.id) };
  });
}

// ---------- lane C: crew leads (contacts tagged "crew") ----------
export async function listCrewLeads(scope) {
  const rows = await q(`SELECT c.id, c.name, c.phone, c.email, c.company FROM crm_contacts c JOIN crm_contact_tags t ON t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag=?
    WHERE c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL ORDER BY c.name, c.id LIMIT 300`, [CREW_TAG, scope.workspaceId, scope.projectId]);
  return rows.map(c => ({ id: Number(c.id), name: c.name, phone: c.phone || '', email: c.email || '', company: c.company || '' }));
}
// A new crew lead: a contact tagged "crew". Not a lead: no lead alert, no pipeline. Needs a phone or an email so the link can be sent.
export async function createCrewLead(scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Crew lead name' });
  const phone = str(input.phone, { max: 40, label: 'Phone' });
  const emailRaw = str(input.email, { max: 254, label: 'Email' }).toLowerCase();
  if (emailRaw && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) fail(400, 'Email does not look right');
  const email = emailRaw || null;
  const company = str(input.company, { max: 160, label: 'Company' });
  if (!phone && !email) fail(400, 'A crew lead needs a phone or an email');
  return tx(async db => {
    if (email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [scope.projectId, email])) fail(409, 'A contact already uses that email in this project. Tag that contact "crew" instead.');
    const r = await db.run('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, email, phone, company, 'crew']);
    await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, r.insertId, CREW_TAG]);
    await writeLog(db, scope, null, 'work_order', `Crew lead ${name}${company ? ` (${company})` : ''} added`, { source: 'app' });
    return { id: Number(r.insertId), name, phone, email: email || '', company };
  });
}
async function crewLeadIdOf(db, scope, v) {
  if (v === undefined) return undefined;
  if (v === '' || v == null) return null;
  const c = await db.get('SELECT c.id FROM crm_contacts c JOIN crm_contact_tags t ON t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag=? WHERE c.id=? AND c.workspace_id=? AND c.project_id=?', [CREW_TAG, idOf(v, 'Crew lead'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Crew lead not found: pick a contact tagged "crew"');
  return Number(c.id);
}

// ---------- work orders ----------
// 'YYYY-MM-DDTHH:MM' (datetime-local, Eastern) -> UTC Date; '' -> null.
export function whenOf(v, label) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const m = WHEN.exec(s);
  if (!m) fail(400, `${label} must be a date and time like 2026-10-06T08:00`);
  return fromBusinessTime(m[1], m[2]);
}
const etLocal = d => { if (!d) return ''; const p = etParts(new Date(d)); return `${p.date}T${p.time}`; };
export function fieldsOf(input, base = {}) {
  const out = {
    title: input.title === undefined ? base.title : str(input.title, { max: 160, min: 1, label: 'Title' }),
    instructions: input.instructions === undefined ? (base.instructions ?? '') : str(input.instructions, { max: 5000, label: 'Instructions' }),
    materials_note: input.materials_note === undefined ? (base.materials_note ?? '') : str(input.materials_note, { max: 2000, label: 'Materials note' }),
    scheduled_start: input.scheduled_start === undefined ? (base.scheduled_start ?? null) : whenOf(input.scheduled_start, 'Start'),
    scheduled_end: input.scheduled_end === undefined ? (base.scheduled_end ?? null) : whenOf(input.scheduled_end, 'End'),
    // lane C option toggles (1/0); a field left out keeps its value (new work order: all on, no translation)
    show_customer: flagOf(input.show_customer, base.show_customer ?? 1),
    show_costs: flagOf(input.show_costs, base.show_costs ?? 1),
    create_event: flagOf(input.create_event, base.create_event ?? 1),
    request_approval: flagOf(input.request_approval, base.request_approval ?? 1),
    translate_to: input.translate_to === undefined ? (base.translate_to ?? null) : (String(last(input.translate_to) ?? '').toLowerCase() === 'es' ? 'es' : null),
  };
  if (!out.title) fail(400, 'Title is required');
  if (out.scheduled_start && out.scheduled_end && new Date(out.scheduled_end) <= new Date(out.scheduled_start)) fail(400, 'End must be after start');
  return out;
}
async function crewIdOf(db, scope, v) {
  if (v === undefined) return undefined;
  if (v === '' || v == null) return null;
  return Number((await crewRow(db, scope, v)).id);
}
const SELECT = `SELECT wo.*, j.job_code, j.address, j.status AS job_status, c.name AS crew_name, cl.name AS crew_lead_name, cl.phone AS crew_lead_phone, cl.email AS crew_lead_email, cl.company AS crew_lead_company, cu.name AS customer_name
  FROM field_work_orders wo JOIN field_jobs j ON j.id=wo.job_id LEFT JOIN crm_contacts cu ON cu.id=j.contact_id AND cu.workspace_id=j.workspace_id LEFT JOIN field_crews c ON c.id=wo.crew_id LEFT JOIN crm_contacts cl ON cl.id=wo.crew_lead_contact_id AND cl.workspace_id=wo.workspace_id`;
function shape(r) {
  return {
    id: Number(r.id), job_id: Number(r.job_id), job_code: r.job_code, address: r.address || '', job_status: r.job_status, crew_id: r.crew_id == null ? null : Number(r.crew_id), crew_name: r.crew_name || '',
    title: r.title, instructions: r.instructions || '', materials_note: r.materials_note || '', scheduled_start: r.scheduled_start, scheduled_end: r.scheduled_end,
    start_local: etLocal(r.scheduled_start), end_local: etLocal(r.scheduled_end), status: r.status, status_label: WO_STATUS_LABELS[r.status] || r.status, status_note: r.status_note || '',
    revision: Number(r.revision), created_at: r.created_at, updated_at: r.updated_at,
    // lane C
    crew_lead_contact_id: r.crew_lead_contact_id == null ? null : Number(r.crew_lead_contact_id),
    crew_lead: r.crew_lead_contact_id == null ? null : { id: Number(r.crew_lead_contact_id), name: r.crew_lead_name || '', phone: r.crew_lead_phone || '', email: r.crew_lead_email || '', company: r.crew_lead_company || '' },
    show_customer: !!Number(r.show_customer ?? 1), show_costs: !!Number(r.show_costs ?? 1), create_event: !!Number(r.create_event ?? 1), request_approval: !!Number(r.request_approval ?? 1),
    translate_to: r.translate_to || null, sent_at: r.sent_at || null, sent: !!r.sent_at, viewed_at: r.viewed_at || null, customer_name: r.customer_name || '', // L4 (RX-w4-34, 35)
    share: r.share_hash ? { hint: r.share_hint || '', made_at: r.share_made_at || null } : null,
    approval_response: r.approval_response || null, approval_note: r.approval_note || '', approval_at: r.approval_at || null,
    // RF3 owner approval of the price (src/pm/approvals.js) and the migration 593 SLA stamp.
    approval: r.approval || 'none',
    sla_target_hours: r.sla_target_hours == null ? null : Number(r.sla_target_hours), sla_due_at: r.sla_due_at || null, sla_breached_at: r.sla_breached_at || null,
    photo_ids: parseIds(r.photo_ids), report_ids: parseIds(r.report_ids), source_proposal_ids: parseIds(r.source_proposal_ids), source_order_ids: parseIds(r.source_order_ids),
    total_cents: Number(r.total_cents || 0),
  };
}
export async function readWorkOrder(scope, id, v = null) {
  const row = await one(`${SELECT} WHERE wo.id=? AND wo.workspace_id=? AND wo.project_id=?`, [idOf(id, 'Work order'), scope.workspaceId, scope.projectId]);
  if (!row || !canSee(v || await woVisibility(scope), row)) fail(404, 'Work order not found');
  return shape(row);
}
export async function listWorkOrders(scope, input = {}) {
  const v = await woVisibility(scope);
  let where = 'wo.workspace_id=? AND wo.project_id=?'; const args = [scope.workspaceId, scope.projectId];
  if (input.job_id) { where += ' AND wo.job_id=?'; args.push(idOf(input.job_id, 'Job')); }
  if (input.crew_id) { where += ' AND wo.crew_id=?'; args.push(idOf(input.crew_id, 'Crew')); }
  if (input.status === 'open') { where += ` AND wo.status IN (${OPEN_STATUSES.map(() => '?').join(',')})`; args.push(...OPEN_STATUSES); }
  else if (input.status) { if (!WO_STATUSES.includes(input.status)) fail(400, `Status must be one of: open, ${WO_STATUSES.join(', ')}`); where += ' AND wo.status=?'; args.push(input.status); }
  if (input.from) { where += ' AND wo.scheduled_start>=?'; args.push(input.from); }
  if (input.to) { where += ' AND wo.scheduled_start<?'; args.push(input.to); }
  if (input.mine) { // the crew home: only the work orders of my own crews, whatever my role
    const mine = await myCrewIds(scope);
    where += mine.crews.length ? ` AND wo.crew_id IN (${mine.crews.map(() => '?').join(',')})` : ' AND 1=0'; args.push(...mine.crews);
  }
  const vs = visSql(v); where += vs.sql; args.push(...vs.args);
  const rows = await q(`${SELECT} WHERE ${where} ORDER BY wo.scheduled_start IS NULL, wo.scheduled_start, wo.id LIMIT 500`, args);
  return { rows: rows.map(shape), visibility: { all: v.all, sub: v.sub } };
}
// ---------- PM response-target SLA stamps (migration 593) ----------
// The maintenance flow (src/pm/requests.js makeWorkOrder) passes the request's priority; the project's response
// targets on pm_settings (migration 215) become this work order's own stamp: sla_target_hours and sla_due_at
// (its created_at + the target). Per-work-order persistence is the delta: the request list's target/due/overdue
// shape stays src/pm/requests.js's, computed from the request's own created_at. No settings row, a blank target
// or no priority (every other caller, e.g. Concierge) leaves both columns NULL. The breach itself is raised by
// the wo_sla_breached time trigger (src/crm/time-triggers.js), which stamps sla_breached_at.
export const SLA_PRIORITIES = ['emergency', 'urgent', 'routine'];
export async function stampWorkOrderSla(db, scope, workOrderId, priority) {
  if (!SLA_PRIORITIES.includes(priority)) return null;
  const s = await db.get('SELECT target_emergency_hours, target_urgent_hours, target_routine_hours FROM pm_settings WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const hours = s ? Number(s[`target_${priority}_hours`]) : NaN;
  if (!Number.isFinite(hours) || hours <= 0) return null;
  await db.run('UPDATE field_work_orders SET sla_target_hours=?, sla_due_at=DATE_ADD(created_at, INTERVAL ? HOUR) WHERE id=? AND workspace_id=?', [hours, hours, workOrderId, scope.workspaceId]);
  return hours;
}

// The insert inside a caller's transaction (Concierge Plan A: a routed repair becomes a work order in the same commit
// as the repair's own change). job is a lockJob row; input is the createWorkOrder input without job_id.
export async function insertWorkOrder(db, scope, job, input) {
  const f = fieldsOf(input);
  const status = input.status === 'dispatched' ? 'dispatched' : 'draft';
  const crewId = (await crewIdOf(db, scope, input.crew_id)) ?? null;
  const leadId = (await crewLeadIdOf(db, scope, input.crew_lead_contact_id)) ?? null;
  if (status === 'dispatched' && !crewId && !leadId) fail(400, 'Pick a crew or a crew lead before dispatching');
  const r = await db.run('INSERT INTO field_work_orders (workspace_id, project_id, job_id, crew_id, title, instructions, materials_note, scheduled_start, scheduled_end, status, created_by, crew_lead_contact_id, show_customer, show_costs, create_event, request_approval, translate_to) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, job.id, crewId, f.title, f.instructions, f.materials_note, f.scheduled_start, f.scheduled_end, status, scope.userId || null, leadId, f.show_customer, f.show_costs, f.create_event, f.request_approval, f.translate_to]);
  await stampWorkOrderSla(db, scope, r.insertId, input.priority);
  await writeLog(db, scope, job.id, 'work_order', `Work order #${r.insertId} "${f.title}" created (${WO_STATUS_LABELS[status]})${f.scheduled_start ? `, starts ${etLocal(f.scheduled_start).replace('T', ' ')} ET` : ''}`, { source: 'app' });
  return { id: r.insertId, job_id: job.id, status };
}
export async function createWorkOrder(scope, input) {
  fieldsOf(input); // validated before the transaction opens, as before
  return tx(async db => insertWorkOrder(db, scope, await lockJob(db, scope, input.job_id), input));
}
async function lockWo(db, scope, id) {
  const row = await db.get('SELECT * FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Work order'), scope.workspaceId, scope.projectId]);
  if (!row || !canSee(await woVisibility(scope), row)) fail(404, 'Work order not found');
  return row;
}
const checkRev = (row, input) => { if (input.revision != null && input.revision !== '' && Number(input.revision) !== Number(row.revision)) fail(409, 'This work order changed since the page loaded. Reload it and try again.'); };
export async function updateWorkOrder(scope, input) {
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    checkRev(row, input);
    const f = fieldsOf(input, row);
    const crewId = await crewIdOf(db, scope, input.crew_id);
    const crew = crewId === undefined ? row.crew_id : crewId;
    const leadId = await crewLeadIdOf(db, scope, input.crew_lead_contact_id);
    const lead = leadId === undefined ? row.crew_lead_contact_id : leadId;
    await db.run('UPDATE field_work_orders SET crew_id=?, title=?, instructions=?, materials_note=?, scheduled_start=?, scheduled_end=?, crew_lead_contact_id=?, show_customer=?, show_costs=?, create_event=?, request_approval=?, translate_to=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?',
      [crew, f.title, f.instructions, f.materials_note, f.scheduled_start, f.scheduled_end, lead, f.show_customer, f.show_costs, f.create_event, f.request_approval, f.translate_to, row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} "${f.title}" updated${f.scheduled_start ? ` (starts ${etLocal(f.scheduled_start).replace('T', ' ')} ET)` : ''}`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1 };
  });
}
async function checkDispatchCatalog(db, scope, row) {
  const items = await db.all('SELECT catalog_id FROM field_work_order_items WHERE work_order_id=? AND workspace_id=? AND project_id=? AND catalog_id IS NOT NULL', [row.id, scope.workspaceId, scope.projectId]);
  await checkFieldLines(db, scope, row.job_id, items);
}
export async function setWorkOrderStatus(scope, input) {
  const status = WO_STATUSES.includes(String(input.status)) ? String(input.status) : fail(400, `Status must be one of: ${WO_STATUSES.join(', ')}`);
  const note = str(input.note, { max: 255, label: 'Note' });
  const editor = await team.can(scope, 'jobs.edit');
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    checkRev(row, input);
    if (row.status === status) return { id: Number(row.id), status, unchanged: true };
    if (!editor) {
      const mine = await myCrewIds(scope);
      const onCrew = row.crew_id != null && mine.crews.includes(Number(row.crew_id));
      if (!onCrew) fail(403, 'Changing this work order needs the "jobs.edit" permission.');
      if (!CREW_MOVES[status] || !CREW_MOVES[status].includes(row.status)) fail(409, `From ${WO_STATUS_LABELS[row.status]} your crew can ${Object.keys(CREW_MOVES).filter(k => CREW_MOVES[k].includes(row.status)).map(k => WO_STATUS_LABELS[k].toLowerCase()).join(' or ') || 'not change it'}.`);
      if (status === 'declined' && !note) fail(400, 'Say why you decline it (the note is shown to the office).');
    }
    if (status === 'dispatched' && row.crew_id == null && row.crew_lead_contact_id == null) fail(400, 'Pick a crew or a crew lead before dispatching');
    if (status === 'dispatched') await checkDispatchCatalog(db, scope, row);
    // Realty field RF3 (Flow 1 step 6): a priced work order the owner has not approved stays a Draft (or is canceled).
    if (row.approval === 'pending' && !['draft', 'canceled'].includes(status)) fail(409, "This work order is waiting for the owner's approval of its price. Dispatch it once the owner approves, or cancel it.");
    await db.run('UPDATE field_work_orders SET status=?, status_note=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [status, note, row.id]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} "${row.title}": ${WO_STATUS_LABELS[row.status]} -> ${WO_STATUS_LABELS[status]}${note ? ` (${note})` : ''}`, { source: 'app' });
    await (await conciergeSync()).afterWorkOrder(db, scope, row, status); // Concierge Plan A: the repair and its request follow
    await (await pmSync()).afterWorkOrder(db, scope, row, status); // realty field RF2: the maintenance request follows
    return { id: Number(row.id), status, revision: Number(row.revision) + 1 };
  });
}
export async function removeWorkOrder(scope, input) {
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    if (['in_progress', 'done'].includes(row.status)) fail(409, `A work order that is ${WO_STATUS_LABELS[row.status].toLowerCase()} stays on the job. Cancel it instead.`);
    await db.run('DELETE FROM field_work_order_items WHERE work_order_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    await db.run('DELETE FROM field_work_orders WHERE id=?', [row.id]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} "${row.title}" removed`, { source: 'app' });
    await (await conciergeSync()).afterWorkOrderRemoved(db, scope, row); // Concierge Plan A: the repair waits for a crew again
    await (await pmSync()).afterWorkOrderRemoved(db, scope, row); // realty field RF2: the request waits for a new work order
    return { id: Number(row.id), job_id: Number(row.job_id) };
  });
}

// ---------- lane C: items ----------
const MAX_QTY = 100000;
const centsOf = (v, label) => { if (v == null || String(v).trim() === '') return null; const s = String(v).trim().replace(/^\$/, '').replace(/,/g, ''); const n = Number(s); if (!Number.isFinite(n) || n < 0 || n > 10_000_000) fail(400, `${label} must be a dollar amount from 0 to 10,000,000`); return Math.round(n * 100); };
const qtyOf = (v) => { const s = String(v ?? '').trim(); if (!s) return 1; const n = Number(s); if (!Number.isFinite(n) || n < 0 || n > MAX_QTY) fail(400, `Quantity must be a number from 0 to ${MAX_QTY}`); return Math.round(n * 1000) / 1000; };
// Pure. Items from the form (item_type[], item_name[], item_details[], item_unit[], item_unit_cost[] in dollars, item_qty[])
// or from the API (items: [{ type, name, details, unit, unit_cost_cents, qty }]). Blank names are dropped.
export function itemsOf(input) {
  let rows;
  if (Array.isArray(input.items)) rows = input.items.map(i => ({ type: i.type, name: i.name, details: i.details, unit: i.unit, unit_cost_cents: i.unit_cost_cents == null || i.unit_cost_cents === '' ? null : Number(i.unit_cost_cents), qty: i.qty, catalog_id: i.catalog_id ?? null, source: i.source, source_id: i.source_id ?? null }));
  else {
    const arr = k => [].concat(input[k] ?? []);
    const names = arr('item_name');
    rows = names.map((name, i) => ({ type: arr('item_type')[i], name, details: arr('item_details')[i], unit: arr('item_unit')[i], unit_cost_cents: centsOf(arr('item_unit_cost')[i], `Unit cost on line ${i + 1}`), qty: arr('item_qty')[i], catalog_id: null, source: 'manual', source_id: null }));
  }
  const sourceIds = Array.isArray(input.items) ? input.items.map(i => i.id) : [].concat(input.item_id ?? []);
  rows.forEach((r, i) => { if (sourceIds[i]) r.original_id = idOf(sourceIds[i], 'Work order item'); });
  const out = rows.filter(r => String(r.name ?? '').trim()).map((r, i) => {
    const type = ITEM_TYPES.includes(String(r.type || 'labor')) ? String(r.type || 'labor') : fail(400, `Item type must be one of: ${ITEM_TYPES.join(', ')}`);
    const unitCost = r.unit_cost_cents == null ? null : (Number.isSafeInteger(Number(r.unit_cost_cents)) && Number(r.unit_cost_cents) >= 0 ? Number(r.unit_cost_cents) : fail(400, `Unit cost on line ${i + 1} must be whole cents`));
    return { ...(r.original_id ? { original_id: r.original_id } : {}), type, name: str(r.name, { max: 255, min: 1, label: 'Item name' }), details: str(r.details, { max: 500, label: 'Details' }), unit: str(r.unit, { max: 20, label: 'Unit' }), unit_cost_cents: unitCost, qty: qtyOf(r.qty), catalog_id: r.catalog_id == null ? null : Number(r.catalog_id), source: ['manual', 'proposal', 'order'].includes(r.source) ? r.source : 'manual', source_id: r.source_id == null ? null : Number(r.source_id) };
  });
  if (out.length > MAX_ITEMS) fail(400, `A work order holds at most ${MAX_ITEMS} items`);
  return out;
}
// Pure. total = round(qty x unit cost) per item (an item without a cost counts 0), and the sum.
export function itemTotals(items) {
  const rows = items.map(i => ({ ...i, total_cents: i.unit_cost_cents == null ? 0 : Math.round(Number(i.qty) * Number(i.unit_cost_cents)) }));
  return { items: rows, total_cents: rows.reduce((s, i) => s + i.total_cents, 0), by_type: Object.fromEntries(ITEM_TYPES.map(t => [t, rows.filter(i => i.type === t).reduce((s, i) => s + i.total_cents, 0)])) };
}
// Pure. A proposal option's lines as work-order items: material -> material, labor -> labor, anything else -> other.
// Quantity = the adjusted quantity when the option carries one; unit cost = the line's cost (what the crew is paid for
// labor, what the material costs), never the sell price.
export function itemsFromProposalOption(option, proposalId = null) {
  return (option?.lines || []).filter(l => Number(l.adjusted_qty ?? l.qty) > 0).map(l => ({
    type: l.type === 'material' ? 'material' : l.type === 'labor' ? 'labor' : 'other', name: String(l.name || ''), details: l.sku ? `SKU ${l.sku}` : '', unit: String(l.unit || ''),
    unit_cost_cents: l.unit_cost_cents == null ? null : Number(l.unit_cost_cents), qty: Number(l.adjusted_qty ?? l.qty), catalog_id: l.catalog_id ?? null, source: 'proposal', source_id: proposalId == null ? null : Number(proposalId),
  }));
}
// Pure. A material order's lines as material items.
export function itemsFromOrder(record) {
  return (record?.lines || []).filter(l => Number(l.qty) > 0).map(l => ({
    type: 'material', name: String(l.name || ''), details: [l.supplier, l.sku ? `SKU ${l.sku}` : ''].filter(Boolean).join(' - '), unit: String(l.unit || ''),
    unit_cost_cents: l.unit_cost_cents == null ? null : Number(l.unit_cost_cents), qty: Number(l.qty), catalog_id: l.catalog_id == null ? null : Number(l.catalog_id), source: 'order', source_id: Number(record.id),
  }));
}
export async function listItems(scope, workOrderId) {
  const rows = await q('SELECT * FROM field_work_order_items WHERE work_order_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [idOf(workOrderId, 'Work order'), scope.workspaceId, scope.projectId]);
  return rows.map(r => ({ id: Number(r.id), position: Number(r.position), type: r.type, type_label: ITEM_TYPE_LABELS[r.type] || r.type, name: r.name, details: r.details || '', unit: r.unit || '', unit_cost_cents: r.unit_cost_cents == null ? null : Number(r.unit_cost_cents), qty: Number(r.qty), total_cents: Number(r.total_cents), catalog_id: r.catalog_id == null ? null : Number(r.catalog_id), source: r.source, source_id: r.source_id == null ? null : Number(r.source_id) }));
}
async function writeItems(db, scope, row, items, { append = false } = {}) {
  const existing = append ? await db.all('SELECT position FROM field_work_order_items WHERE work_order_id=? AND workspace_id=? ORDER BY position', [row.id, scope.workspaceId]) : [];
  if (!append) await db.run('DELETE FROM field_work_order_items WHERE work_order_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
  let pos = existing.length ? Math.max(...existing.map(r => Number(r.position))) + 1 : 0;
  const t = itemTotals(items);
  for (const i of t.items) {
    await db.run('INSERT INTO field_work_order_items (workspace_id, project_id, work_order_id, position, type, name, details, unit, unit_cost_cents, qty, total_cents, catalog_id, source, source_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, row.id, pos++, i.type, i.name.slice(0, 255), i.details.slice(0, 500), i.unit.slice(0, 20), i.unit_cost_cents, i.qty, i.total_cents, i.catalog_id, i.source, i.source_id]);
  }
  const sum = await db.get('SELECT COALESCE(SUM(total_cents),0) AS t, COUNT(*) AS n FROM field_work_order_items WHERE work_order_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
  await db.run('UPDATE field_work_orders SET total_cents=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [Number(sum.t), row.id, scope.workspaceId]);
  return { total_cents: Number(sum.t), count: Number(sum.n) };
}
// A new crew draft copies an order's items within the conversion transaction.
export async function insertFromMaterialOrder(db, scope, job, title, order) {
  const items = itemsOf({ items: itemsFromOrder(order) });
  if (!items.length) fail(409, 'The material order has no lines with a positive quantity.');
  const draft = await insertWorkOrder(db, scope, job, { title, show_costs: false });
  await writeItems(db, scope, draft, items);
  await db.run('UPDATE field_work_orders SET source_order_ids=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify([Number(order.id)]), draft.id, scope.workspaceId, scope.projectId]);
  return draft;
}
// Replaces the items grid (the form posts every line).
export async function setItems(scope, input) {
  const items = itemsOf(input);
  await team.requirePerm(scope, 'jobs.edit', 'Changing work order items');
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    checkRev(row, input);
    if (items.some(i => i.original_id)) {
      const old = await db.all('SELECT id,catalog_id,source,source_id FROM field_work_order_items WHERE work_order_id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
      const existing = new Map(old.map(i => [Number(i.id), i]));
      for (const i of items.filter(i => i.original_id)) {
        const saved = existing.get(i.original_id);
        if (!saved) fail(409, 'A work order item changed. Reload the page and try again.');
        Object.assign(i, { catalog_id: saved.catalog_id, source: saved.source, source_id: saved.source_id });
      }
    }
    await checkFieldLines(db, scope, row.job_id, items);
    const r = await writeItems(db, scope, row, items);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} items: ${r.count} line${r.count === 1 ? '' : 's'}, ${(r.total_cents / 100).toFixed(2)} total`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, ...r };
  });
}
// Adds items from the job's proposal option (from=proposal, source_id=proposal id, option=key) or material order (from=order).
export async function importItems(scope, input) {
  await team.requirePerm(scope, 'jobs.edit', 'Importing work order items');
  const from = String(input.from || '');
  if (!['proposal', 'order'].includes(from)) fail(400, 'Import from "proposal" or "order"');
  const wo = await readWorkOrder(scope, input.work_order_id ?? input.id);
  let items; let label; let col; let materialOrder;
  if (from === 'proposal') {
    const { readProposal } = await import('./proposals.js');
    const { optionOf } = await import('./order.js');
    const p = await readProposal(scope, input.source_id);
    if (Number(p.job.id) !== wo.job_id) fail(409, 'That proposal is on another job');
    const option = optionOf(p, input.option);
    items = itemsFromProposalOption(option, p.id); label = `proposal ${p.number} (${option.label})`; col = 'source_proposal_ids';
  } else {
    const { readOrderById } = await import('./order.js');
    materialOrder = await readOrderById(scope, input.source_id);
    if (Number(materialOrder.job_id) !== wo.job_id) fail(409, 'That material order is on another job');
    label = `material order MO-${materialOrder.id}`; col = 'source_order_ids';
  }
  return tx(async db => {
    const row = await lockWo(db, scope, wo.id);
    checkRev(row, input);
    if (materialOrder) {
      const positive = materialOrder.lines.filter(l => Number(l.qty) > 0);
      await resolveCatalogLines(db, scope, materialOrder, positive);
      items = itemsFromOrder({ ...materialOrder, lines: positive });
    } else {
      await checkFieldLines(db, scope, row.job_id, items);
    }
    if (!items.length) fail(409, `Nothing to import from ${label}`);
    const r = await writeItems(db, scope, row, items, { append: true });
    const ids = [...new Set([...parseIds(row[col]), Number(input.source_id)])];
    await db.run(`UPDATE field_work_orders SET ${col}=? WHERE id=? AND workspace_id=?`, [JSON.stringify(ids), row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id}: ${items.length} item${items.length === 1 ? '' : 's'} imported from ${label}`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, added: items.length, ...r };
  });
}

// ---------- lane C: instruction templates ----------
const tplShape = r => ({ id: Number(r.id), name: r.name, body: r.body, active: !!Number(r.active), updated_at: r.updated_at });
export async function listInstructionTemplates(scope, { active = true } = {}) {
  try { return (await q(`SELECT * FROM field_wo_instruction_templates WHERE workspace_id=? AND project_id=?${active ? ' AND active=1' : ''} ORDER BY name, id LIMIT 200`, [scope.workspaceId, scope.projectId])).map(tplShape); }
  catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return []; throw e; }
}
export async function readInstructionTemplate(scope, id) {
  const r = await one('SELECT * FROM field_wo_instruction_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Instruction template not found');
  return tplShape(r);
}
export async function saveInstructionTemplate(scope, input) {
  await team.requirePerm(scope, 'jobs.edit', 'Saving instruction templates');
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const body = str(input.body, { max: 5000, min: 1, label: 'Instructions' });
  return tx(async db => {
    const id = input.template_id != null && String(input.template_id).trim() !== '' ? idOf(input.template_id, 'Template') : null;
    const clash = await db.get(`SELECT id FROM field_wo_instruction_templates WHERE project_id=? AND name=?${id ? ' AND id<>?' : ''}`, id ? [scope.projectId, name, id] : [scope.projectId, name]);
    if (clash) fail(409, `An instruction template named ${name} already exists`);
    if (id) {
      const have = await db.get('SELECT id FROM field_wo_instruction_templates WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
      if (!have) fail(404, 'Instruction template not found');
      await db.run('UPDATE field_wo_instruction_templates SET name=?, body=?, active=1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [name, body, id, scope.workspaceId]);
      await writeLog(db, scope, null, 'work_order', `Instruction template "${name}" updated`, { source: 'app' });
      return { id, name, updated: true };
    }
    const r = await db.run('INSERT INTO field_wo_instruction_templates (workspace_id, project_id, name, body, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, body, scope.userId ?? null]);
    await writeLog(db, scope, null, 'work_order', `Instruction template "${name}" saved`, { source: 'app' });
    return { id: Number(r.insertId), name, updated: false };
  });
}
export async function archiveInstructionTemplate(scope, input) {
  await team.requirePerm(scope, 'jobs.edit', 'Archiving instruction templates');
  const t = await readInstructionTemplate(scope, input.template_id ?? input.id);
  await q('UPDATE field_wo_instruction_templates SET active=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [input.restore ? 1 : 0, t.id, scope.workspaceId]);
  return { id: t.id, active: !!input.restore };
}
// Pure. The template body appended to the instructions (a blank line between), capped at the instructions limit.
export function appendInstructions(current, body) {
  const a = String(current || '').trim(); const b = String(body || '').trim();
  const joined = a ? `${a}\n\n${b}` : b;
  if (joined.length > 5000) fail(400, 'Instructions would be over 5,000 characters with this template');
  return joined;
}
export async function applyInstructionTemplate(scope, input) {
  await team.requirePerm(scope, 'jobs.edit', 'Changing work orders');
  const t = await readInstructionTemplate(scope, input.template_id);
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    checkRev(row, input);
    const instructions = appendInstructions(row.instructions, t.body);
    await db.run('UPDATE field_work_orders SET instructions=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [instructions, row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id}: instruction template "${t.name}" inserted`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, instructions };
  });
}

// ---------- lane C: attachments (photos and measurement reports of the job) ----------
async function attach(scope, input, { table, col, label, extra = '' }) {
  await team.requirePerm(scope, 'jobs.edit', 'Changing work orders');
  const ids = [...new Set(parseIds(input[col] ?? input.ids))];
  return tx(async db => {
    const row = await lockWo(db, scope, input.work_order_id ?? input.id);
    checkRev(row, input);
    if (ids.length) {
      const ok = await db.all(`SELECT id FROM ${table} WHERE id IN (?) AND job_id=? AND workspace_id=? AND project_id=?${extra}`, [ids, row.job_id, scope.workspaceId, scope.projectId]);
      const okIds = new Set(ok.map(r => Number(r.id)));
      const bad = ids.filter(i => !okIds.has(i));
      if (bad.length) fail(404, `${label} ${bad.join(', ')} ${bad.length === 1 ? 'is' : 'are'} not on this job`);
    }
    await db.run(`UPDATE field_work_orders SET ${col}=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?`, [JSON.stringify(ids), row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id}: ${ids.length} ${label.toLowerCase()}${ids.length === 1 ? '' : 's'} attached`, { source: 'app' });
    return { id: Number(row.id), revision: Number(row.revision) + 1, [col]: ids };
  });
}
export const attachPhotos = (scope, input) => attach(scope, input, { table: 'field_photos', col: 'photo_ids', label: 'Photo', extra: ' AND deleted_at IS NULL' });
export const attachReports = (scope, input) => attach(scope, input, { table: 'field_measures', col: 'report_ids', label: 'Report' });
// What the page lists for a work order: the job's photos and measures with the attached ones marked.
export async function attachableFor(scope, w) {
  const photos = await q('SELECT id, stage, taken_at, original_name FROM field_photos WHERE job_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL ORDER BY taken_at DESC, id DESC LIMIT 200', [w.job_id, scope.workspaceId, scope.projectId]).catch(() => []);
  const measures = await q('SELECT id, status, source, created_at FROM field_measures WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 50', [w.job_id, scope.workspaceId, scope.projectId]).catch(() => []);
  const on = new Set(w.photo_ids); const onR = new Set(w.report_ids);
  return { photos: photos.map(p => ({ id: Number(p.id), stage: p.stage, taken_at: p.taken_at, name: p.original_name || `Photo ${p.id}`, attached: on.has(Number(p.id)) })), measures: measures.map(m => ({ id: Number(m.id), status: m.status, source: m.source, created_at: m.created_at, attached: onR.has(Number(m.id)) })) };
}

// ---------- lane C: send, public link, approval ----------
// Pure. What a work order still needs before it is sent. The first entry blocks; the rest are advisory.
export function sendChecklist(w) {
  const out = [];
  if (!w.crew_lead_contact_id && !w.crew_id) out.push({ code: 'lead', text: 'Pick a crew lead (or a crew)', blocks: true });
  if (!w.scheduled_start) out.push({ code: 'start', text: 'Set a start date', blocks: false });
  if (!String(w.instructions || '').trim()) out.push({ code: 'instructions', text: 'Write the instructions', blocks: false });
  return out;
}
// Pure. The next status when a work order is sent (or sent again), from where it is.
export function sendTransition(status) {
  if (['in_progress', 'done', 'canceled'].includes(status)) fail(409, `A work order that is ${WO_STATUS_LABELS[status].toLowerCase()} cannot be sent.`);
  return 'dispatched';
}
export const shareUrl = (token, appUrl = '') => `${appUrl}/share/work-order/${token}`;
// Sends the work order to its crew lead: status dispatched, sent_at, a fresh link (the old one stops working), the
// approval reset. Returns the token ONCE; only its hash is stored. Translation and the calendar push happen after the
// commit and never fail the send (deps are injectable for tests).
export async function sendWorkOrder(scope, input, deps = {}) {
  await team.requirePerm(scope, 'jobs.edit', 'Sending work orders');
  const w = await readWorkOrder(scope, input.work_order_id ?? input.id);
  const blocked = sendChecklist(w).find(c => c.blocks);
  if (blocked) fail(400, `${blocked.text} before sending.`);
  const next = sendTransition(w.status);
  if (w.approval === 'pending') fail(409, "This work order is waiting for the owner's approval of its price.");
  const token = newUrlToken();
  const out = await tx(async db => {
    const row = await lockWo(db, scope, w.id);
    checkRev(row, input);
    await checkDispatchCatalog(db, scope, row);
    const now = new Date();
    await db.run('UPDATE field_work_orders SET status=?, status_note=?, sent_at=?, share_hash=?, share_hint=?, share_made_at=?, approval_response=NULL, approval_note=?, approval_at=NULL, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?',
      [next, '', now, hashToken(token), tokenHint(token), now, '', row.id, scope.workspaceId]);
    await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} "${row.title}" sent to ${w.crew_lead ? w.crew_lead.name : w.crew_name} (${WO_STATUS_LABELS[row.status]} -> ${WO_STATUS_LABELS[next]}, link ...${tokenHint(token)}${w.translate_to ? ', Spanish copy requested' : ''}${w.create_event && w.scheduled_start ? ', calendar event' : ''})`, { source: 'app' });
    if (row.status !== next) {
      await (await conciergeSync()).afterWorkOrder(db, scope, row, next);
      await (await pmSync()).afterWorkOrder(db, scope, row, next);
    }
    return { id: Number(row.id), status: next, revision: Number(row.revision) + 1, token, url: shareUrl(token), hint: tokenHint(token), sent_at: now };
  });
  let translation = null;
  if (w.translate_to === 'es') translation = await (deps.translate || (async () => (await import('./work-order-translate.js')).translateOnSend(scope, w.id)))().catch(e => ({ available: false, reason: String(e.message || e) }));
  let calendar = null;
  if (w.create_event && w.scheduled_start) calendar = await (deps.calendarSync || (async () => (await import('./gcal-sync.js')).requestProjectSync(scope)))().catch(e => ({ queued: 0, reason: String(e.message || e) }));
  return { ...out, translation, calendar };
}
// The public row for a share token (hash lookup). null when unknown, revoked or canceled.
const TOKEN_RE = /^[A-Za-z0-9_-]{32,64}$/;
export async function readByShareToken(token) {
  const t = String(token ?? '');
  if (!TOKEN_RE.test(t)) return null;
  const row = await one(`${SELECT} WHERE wo.share_hash=? AND wo.status<>'canceled'`, [hashToken(t)]);
  return row ? { ...shape(row), workspace_id: Number(row.workspace_id), project_id: Number(row.project_id) } : null;
}
// Transition the current delivery on its first open. A pre-stamped legacy row keeps its original first-open evidence.
export async function markViewed(w, token = null) {
  if (!shouldTransitionToViewed(w)) return false;
  const scope = publicScope(w);
  return txRetry(async db => {
    const ids = [w.id, scope.workspaceId, scope.projectId];
    const row = await db.get('SELECT id, job_id, title, status, viewed_at, share_hash FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', ids);
    if (!shouldTransitionToViewed(row) || (token !== null && row.share_hash !== hashToken(token))) return false;
    await db.run("UPDATE field_work_orders SET status='viewed', viewed_at=COALESCE(viewed_at, CURRENT_TIMESTAMP(3)), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND status='dispatched'", ids);
    if (!row.viewed_at) await writeLog(db, scope, row.job_id, 'work_order', `Work order #${row.id} "${row.title}" was opened by the crew lead (${WO_STATUS_LABELS.dispatched} -> ${WO_STATUS_LABELS.viewed})`, { source: 'app' });
    return true;
  });
}
export const publicScope = (w) => ({ workspaceId: w.workspace_id, projectId: w.project_id });
// Pure. What the crew lead sees. The customer's name and phone only when show_customer; costs only when show_costs.
export function publicView(w, { items = [], job = {}, copy = null, business = '' } = {}) {
  const t = itemTotals(items);
  const text = (k) => (copy && copy.fields && copy.fields[k]) || w[k] || '';
  return {
    id: w.id, title: text('title'), instructions: text('instructions'), materials_note: text('materials_note'), lang: copy?.lang || 'en', machine: !!copy?.machine,
    status: w.status, status_label: WO_STATUS_LABELS[w.status] || w.status, job_code: w.job_code, address: w.address, start_local: w.start_local, end_local: w.end_local,
    customer: w.show_customer ? { name: job.customer_name || '', phone: job.customer_phone || '' } : null,
    crew_lead: w.crew_lead ? { name: w.crew_lead.name } : null, crew_name: w.crew_name, business,
    show_costs: !!w.show_costs,
    items: t.items.map(i => ({ type: i.type, type_label: ITEM_TYPE_LABELS[i.type] || i.type, name: i.name, details: i.details, unit: i.unit, qty: i.qty, unit_cost_cents: w.show_costs ? i.unit_cost_cents : null, total_cents: w.show_costs ? i.total_cents : null })),
    total_cents: w.show_costs ? t.total_cents : null,
    photo_ids: w.photo_ids, report_ids: w.report_ids,
    approval: { asked: !!w.request_approval, response: w.approval_response, note: w.approval_note, at: w.approval_at, open: !!w.request_approval && canCrewRespond(w.status) },
    sent_at: w.sent_at,
  };
}
// Pure. The crew lead's answer from the link: accepted | declined (a decline needs a note). Allowed while the work order
// is sent, viewed, accepted or declined (the lead may change the answer until the crew starts); never on a draft or a finished one.
export function approvalTransition(w, response, note = '') {
  const r = String(response || '').toLowerCase();
  if (!APPROVAL_RESPONSES.includes(r)) fail(400, 'Answer "accepted" or "declined"');
  if (!w.request_approval) fail(409, 'This work order did not ask for an answer');
  if (!canCrewRespond(w.status)) fail(409, w.status === 'draft' ? 'This work order was not sent yet' : `This work order is ${(WO_STATUS_LABELS[w.status] || w.status).toLowerCase()} and no longer takes an answer`);
  if (r === 'declined' && !String(note || '').trim()) fail(400, 'Say why you decline it');
  return { status: r, approval_response: r };
}
export async function respondApproval(token, input = {}) {
  const w = await readByShareToken(token);
  if (!w) fail(404, 'This link is not available');
  const note = str(input.note, { max: 255, label: 'Note' });
  const scope = publicScope(w);
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [w.id, scope.workspaceId, scope.projectId]);
    if (!row || row.status === 'canceled' || row.share_hash !== hashToken(String(token))) fail(404, 'This link is not available');
    const next = approvalTransition(row, input.response, note);
    await db.run('UPDATE field_work_orders SET status=?, status_note=?, approval_response=?, approval_note=?, approval_at=CURRENT_TIMESTAMP(3), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [next.status, note, next.approval_response, note, row.id, scope.workspaceId]);
    await writeLog(db, { ...scope, userId: null }, row.job_id, 'work_order', `Work order #${row.id} "${row.title}": ${w.crew_lead ? w.crew_lead.name : 'the crew lead'} ${next.approval_response} it from the link${note ? ` (${note})` : ''}`, { source: 'public' });
    if (row.status !== next.status) {
      await (await conciergeSync()).afterWorkOrder(db, scope, row, next.status);
      await (await pmSync()).afterWorkOrder(db, scope, row, next.status);
    }
    return { id: Number(row.id), status: next.status, approval_response: next.approval_response };
  });
}
// A photo or report the crew lead may open from the link: only one attached to this work order.
export const sharedPhotoId = (w, id) => (w.photo_ids.includes(Number(id)) ? Number(id) : null);
export const sharedReportId = (w, id) => (w.report_ids.includes(Number(id)) ? Number(id) : null);
// The staff view of the public copy (what the crew lead sees), for the PDF and the preview panel.
export async function crewCopy(scope, w, { lang = null } = {}) {
  const items = await listItems(scope, w.id);
  const job = await one('SELECT j.id, c.name AS customer_name, c.phone AS customer_phone FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=?', [w.job_id, scope.workspaceId]);
  let copy = null;
  const want = lang || w.translate_to;
  if (want === 'es') copy = await (await import('./work-order-translate.js')).cachedCopy(scope, w, 'es', { see: true }).catch(() => null);
  const brand = await one('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]).catch(() => null);
  return publicView(w, { items, job: job || {}, copy: copy && copy.complete ? copy : null, business: brand?.business_name || '' });
}

// ---------- the Dispatch Calendar ----------
// Scheduled work orders in [from, to) (Eastern dates) as FullCalendar events of kind 'dispatch', same visibility.
export async function calendarEvents(scope, { from, to }, { colors = 'var(--chart-4)' } = {}) {
  const fromAt = new Date(Date.parse(`${from}T00:00:00Z`) - 14 * 3600000); const toAt = new Date(Date.parse(`${to}T00:00:00Z`) + 14 * 3600000);
  const { rows } = await listWorkOrders(scope, { from: fromAt, to: toAt });
  return rows.filter(r => r.scheduled_start && r.status !== 'canceled').filter(r => { const d = etParts(new Date(r.scheduled_start)).date; return d >= from && d < to; }).map(r => {
    const start = new Date(r.scheduled_start); const end = r.scheduled_end ? new Date(r.scheduled_end) : new Date(start.getTime() + 2 * 3600000);
    return {
      id: `dispatch:${r.id}`, title: `${r.job_code} · ${r.title}${r.crew_name ? ` (${r.crew_name})` : r.crew_lead ? ` (${r.crew_lead.name})` : ''}`, allDay: false, start: start.toISOString(), end: end.toISOString(),
      url: `/field/work-orders?project=${scope.projectId}&wo=${r.id}`, backgroundColor: colors, borderColor: colors, classNames: ['fc-rh-dispatch', `fc-rh-wo-${r.status}`], startEditable: false, durationEditable: false,
      extendedProps: { kind: 'dispatch', kind_label: 'Crew dispatch', sub: r.status_label, crew: r.crew_name || (r.crew_lead ? r.crew_lead.name : ''), record_id: r.id, wo_status: r.status, create_event: r.create_event, sent: r.sent },
    };
  });
}
