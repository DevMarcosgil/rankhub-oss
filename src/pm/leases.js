// src/pm/leases.js — realty field RF5: leases, their parties and rent steps (spec docs/superpowers/specs/2026-10-07-
// realty-field-property-management-design.md, Data model "213_pm_leases" shipped as migration 231, Flow 5, route 4).
// This first part is the vocabulary and the pure date rules; the store follows (Tasks 2 and 3).
import { rentalContact as contactOf,newRentalContact } from './contacts.js';
import { q, one } from '../db.js';
import { fail, idOf, activity } from '../crm/store.js';
import { centsOf, fmtDate, businessDay, dateOf, writeLog, retryTx } from '../field/store.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { lockUnitRow } from './inspections.js';
import { OPEN_TURN, openTurnoverIn } from './turnovers.js';
import { SINGLE_UNIT } from './properties.js';
import { moveTasks, moveInWorklist, readMoveIn, recordMoveIn } from './lease-move-in.js';
import { appsFor } from '../entitlements.js';
import {guardLeasePricing,guardRateEdit} from './renewal-desk-policy.js';
import {requireBedDraft,requireBedResident,requireBedTerm,requireRentalUnit} from './beds-access.js';
import {requireRemovableTenant} from './lease-deposits.js';

export const LEASE_STATUSES = ['draft', 'active', 'notice', 'ended'];
export const LEASE_LABELS = { draft: 'Draft', active: 'Active', notice: 'Notice given', ended: 'Ended' };
export const LIVE_LEASE = ['active', 'notice'];
export const PARTY_ROLES = ['tenant', 'cosigner', 'occupant'];
export const MAX_PERIODS = 24; // the most rent periods one generator run makes for a lease
export const LEASE_QUEUES = {
  renewals:'Renewals due in 60 days', expired:'Past end date', scheduled:'Scheduled renewals',
  notice:'Move-outs', move_in:'Move-in tasks left',
};
const blank = (v) => v == null || String(v).trim() === '';

export const periodOf = (date) => String(date).slice(0, 7);
export function nextPeriod(period) {
  const [y, m] = String(period).split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}
// The due day of a period; a month shorter than the due day uses its last day (31 -> Feb 28 or 29).
export function dueOnFor(period, dueDay) {
  const [y, m] = String(period).split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(Math.min(Number(dueDay) || 1, last)).padStart(2, '0')}`;
}
export function addDays(date, n) {
  return new Date(Date.parse(`${String(date).slice(0, 10)}T12:00:00Z`) + Number(n) * 86400000).toISOString().slice(0, 10);
}
export function dueDayOf(v) {
  if (blank(v)) return 1;
  const s = String(v).trim();
  if (!/^\d{1,2}$/.test(s) || Number(s) < 1 || Number(s) > 31) fail(400, 'Rent due day must be a day of the month from 1 to 31');
  return Number(s);
}
export function graceDaysOf(v) {
  if (blank(v)) return null;
  const s = String(v).trim();
  if (!/^\d{1,2}$/.test(s) || Number(s) > 31) fail(400, 'Grace days must be a whole number from 0 to 31, or blank for no late fee');
  return Number(s);
}
// A typed dollar amount as BigInt cents (src/field/store.js centsOf parses it), null when blank.
export function bigCents(v, label) {
  const n = centsOf(v, label);
  return n == null ? null : BigInt(n);
}
export function leaseStatusOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!LEASE_STATUSES.includes(s)) fail(400, `Lease status must be one of: ${LEASE_STATUSES.join(', ')}`);
  return s;
}
// Flow 5: "the rent step in force (or rent_cents)": the latest step on or before the day.
export function rentInForce(lease, steps, on) {
  let rent = BigInt(String(lease.rent_cents)); let at = '';
  for (const s of steps || []) {
    const d = fmtDate(s.effective_on);
    if (d <= on && d >= at) { at = d; rent = BigInt(String(s.rent_cents)); }
  }
  return rent;
}
// The rent periods a run may charge, oldest first: from the later of the start month and the month the lease went
// active (Eastern), through today's month; a period whose due day falls before the start or after the last day (the end,
// or the move-out day given with notice when that is earlier) is skipped (no proration: RankHub invents no partial
// rent). At most the MAX_PERIODS latest.
export function rentPeriods(lease, today, { max = MAX_PERIODS } = {}) {
  const start = fmtDate(lease.start_on);
  const end = [lease.end_on, lease.move_out_on].map(fmtDate).filter(Boolean).sort()[0] || null;
  const act = lease.activated_at ? businessDay(lease.activated_at instanceof Date ? lease.activated_at : new Date(lease.activated_at)).date : start;
  const last = periodOf(today);
  const out = [];
  let p = [periodOf(start), periodOf(act)].sort().pop();
  for (let guard = 0; p <= last && guard < 1200; guard++, p = nextPeriod(p)) {
    const due = dueOnFor(p, lease.due_day);
    if (due >= start && (!end || due <= end)) out.push({ period: p, due_on: due });
  }
  return out.slice(-max);
}

// ---------- the store ----------
// A lease sits on one unit: draft -> active -> notice -> ended (a draft may end too: withdrawn). One live lease (active or
// notice) per unit, checked under the unit row lock; lock order everywhere: the unit, then the lease, then its turnover.
// Parties are CRM contacts with a role, mirrored into pm_contact_roles so the unit page lists them; a live lease keeps a
// tenant. Rent steps change the rent from a day on (rentInForce). A live lease's rent and start stay; its end, deposit,
// due day, late fee, grace and document change. Writes run under retryTx (MariaDB 11.8 snapshot isolation). The
// listed-properties rule is checked on every read and lock. No amount is written into the Job Log. Nothing is sent.
export const LOG = 'lease';
export const unitText = (l) => (l.unit_label && l.unit_label !== SINGLE_UNIT ? `, unit ${l.unit_label}` : '');

export { contactOf };
export async function lockLease(db, scope, id) {
  const l = await db.get(`SELECT l.*, u.label AS unit_label, p.name AS property_name FROM pm_leases l
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=l.property_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    WHERE l.id=? AND l.workspace_id=? AND l.project_id=? FOR UPDATE`, [idOf(id, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Lease not found');
  await requirePropertyAccess(scope, l.property_id, 'Lease not found');
  return l;
}
export async function insertParty(db, scope, lease, c, role) {
  await requireBedResident(db,scope,lease,c.id,role);
  const r = await db.run('INSERT IGNORE INTO pm_lease_parties (workspace_id, project_id, lease_id, contact_id, role, created_by) VALUES (?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, lease.id, c.id, role, scope.userId ?? null]);
  if (!r.affectedRows) fail(409, `${c.name} is already on this lease`);
  await db.run('INSERT IGNORE INTO pm_contact_roles (workspace_id, project_id, contact_id, role, property_id, unit_id, created_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, c.id, role, lease.property_id, lease.unit_id, scope.userId ?? null]);
  return Number(r.insertId);
}
// The lease's tenants, first added first: the first is the one a charge is invoiced to (Decision 5).
const leaseTenants = `FROM pm_leases l
  JOIN pm_lease_parties x ON x.lease_id=l.id AND x.workspace_id=l.workspace_id AND x.project_id=l.project_id
  JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=l.workspace_id AND c.project_id=l.project_id
  WHERE l.id=? AND x.role='tenant'`;
const tenantCount = (db,id) => db.get(`SELECT COUNT(*) AS n ${leaseTenants}`,[id]);
export async function tenantsOf(db, leaseId) {
  return db.all(`SELECT x.contact_id,c.name,c.email ${leaseTenants} ORDER BY x.id`, [Number(leaseId)]);
}
function lateFeeOf(v) {
  const c = bigCents(v, 'Late fee');
  if (c != null && c <= 0n) fail(400, 'Late fee must be more than zero, or blank for none');
  return c;
}
function rentOf(v) {
  const c = bigCents(v, 'Rent');
  if (c == null) fail(400, 'Rent is required');
  if (c <= 0n) fail(400, 'Rent must be more than zero');
  return c;
}
// A document of this project for the lease (the signed lease, or a renewal offer: customer access, which the tenant portal needs).
export async function documentOf(db, scope, v, { customer = false, unitId = null } = {}) {
  if (blank(v) || String(v).trim() === '0') return null;
  const d = await db.get(`SELECT d.id,d.access FROM field_documents d
    JOIN field_jobs j ON j.id=d.job_id AND j.workspace_id=d.workspace_id AND j.project_id=d.project_id
    WHERE d.id=? AND d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND j.deleted_at IS NULL
      AND (? IS NULL OR j.unit_id=?)`, [idOf(v, 'Document'), scope.workspaceId, scope.projectId, unitId, unitId]);
  if (!d) fail(404, 'Document not found');
  if (customer && d.access !== 'customer') fail(409, "The tenant portal shows customer documents only. Set this document's access to customer first.");
  return Number(d.id);
}

// ---------- reads ----------
const tenantRows = `FROM pm_lease_parties x JOIN crm_contacts c
    ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
    WHERE x.lease_id=l.id AND x.workspace_id=l.workspace_id AND x.project_id=l.project_id AND x.role='tenant'`;
const SELECT = `SELECT l.*, u.label AS unit_label, p.name AS property_name,
    (SELECT c.name ${tenantRows} ORDER BY x.id LIMIT 1) AS tenant_name,
    (SELECT COUNT(*) ${tenantRows}) AS tenants
  FROM pm_leases l
    JOIN pm_units u ON u.id=l.unit_id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=l.property_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id`;
const num = (v) => (v == null ? null : Number(v));
function shape(r) {
  return {
    id: Number(r.id), unit_id: Number(r.unit_id), unit_label: r.unit_label, property_id: Number(r.property_id), property_name: r.property_name,
    start_on: fmtDate(r.start_on), end_on: fmtDate(r.end_on), rent_cents: Number(r.rent_cents), deposit_cents: Number(r.deposit_cents), due_day: Number(r.due_day),
    late_fee_cents: num(r.late_fee_cents), grace_days: num(r.grace_days), status: r.status,
    status_label: r.status === 'draft' && r.activated_at ? `Renewal scheduled from ${fmtDate(r.start_on)}` : (LEASE_LABELS[r.status] || r.status), scheduled: r.status === 'draft' && !!r.activated_at,
    renewal_of_id: Number(r.renewal_of_id || 0), document_id: num(r.document_id), activated_at: r.activated_at || null, move_out_on: fmtDate(r.move_out_on),
    tenant_name: r.tenant_name || '', tenants: Number(r.tenants || 0), revision: Number(r.revision),
  };
}
const scheduledOffer = `EXISTS (SELECT 1 FROM pm_leases offer WHERE offer.workspace_id=l.workspace_id
  AND offer.project_id=l.project_id AND offer.renewal_of_id=l.id AND offer.status='draft' AND offer.activated_at IS NOT NULL)`;
const completedTasks = `(SELECT COUNT(*) FROM pm_lease_move_in t WHERE t.workspace_id=l.workspace_id AND t.project_id=l.project_id
  AND t.lease_id=l.id AND t.task_state IN ('done','skip') AND t.task_key IN (?))`;

export async function listLeases(scope, input = {}, {today=businessDay().date} = {}) {
  const vis = await propertyFilterSql(scope, 'l.property_id');
  let where = 'l.workspace_id=? AND l.project_id=?'; const args = [scope.workspaceId, scope.projectId];
  const st = String(input.status ?? 'live').trim().toLowerCase() || 'live';
  const queue = String(input.queue || '');
  if (queue && !Object.hasOwn(LEASE_QUEUES,queue)) fail(400, 'Choose a lease worklist.');
  if (queue==='renewals' || queue==='expired') {
    where += " AND l.status='active' AND NOT "+scheduledOffer;
    if (queue==='renewals') { where += ' AND l.end_on BETWEEN ? AND ?'; args.push(today,addDays(today,60)); }
    else { where += ' AND l.end_on<?'; args.push(today); }
  } else if (queue==='notice') where += " AND l.status='notice'";
  else if (queue==='scheduled') where += " AND l.status='draft' AND l.renewal_of_id<>0 AND l.activated_at IS NOT NULL";
  else if (queue==='move_in') {
    where += " AND l.status IN ('draft','active') AND l.renewal_of_id=0 AND "+completedTasks+" < ?";
    args.push(moveTasks.map(row=>row[0]), moveTasks.length);
  } else if (st === 'live') { where += ' AND l.status IN (?)'; args.push(LIVE_LEASE); }
  else if (st !== 'all') { where += ' AND l.status=?'; args.push(leaseStatusOf(st)); }
  if (!blank(input.unit_id)) { where += ' AND l.unit_id=?'; args.push(idOf(input.unit_id, 'Unit')); }
  if (!blank(input.property_id)) { where += ' AND l.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  const order = queue==='notice' ? 'l.move_out_on,' : queue==='scheduled' || queue==='move_in' ? 'l.start_on,' : queue ? 'l.end_on,' : '';
  const rows = await q(`${SELECT} WHERE ${where}${vis.sql} ORDER BY ${order} p.name, u.label, l.start_on DESC, l.id DESC LIMIT 500`, [...args, ...vis.args]);
  const leases=rows.map(shape);
  return queue==='move_in' ? moveInWorklist(scope,leases,today) : leases;
}
async function rowOf(scope, id) {
  const r = await one(`${SELECT} WHERE l.id=? AND l.workspace_id=? AND l.project_id=?`, [idOf(id, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Lease not found');
  await requirePropertyAccess(scope, r.property_id, 'Lease not found');
  return r;
}
export async function readLease(scope, id, { today = businessDay().date } = {}) {
  const r = await rowOf(scope, id);
  const parties = await q(`SELECT x.id, x.contact_id, x.role, c.name FROM pm_lease_parties x
    JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
    WHERE x.lease_id=? AND x.workspace_id=? AND x.project_id=?
    ORDER BY FIELD(x.role, 'tenant', 'cosigner', 'occupant'), x.id`, [r.id, scope.workspaceId, scope.projectId]);
  const steps = await q('SELECT id, effective_on, rent_cents FROM pm_rent_steps WHERE lease_id=? AND workspace_id=? AND project_id=? ORDER BY effective_on', [r.id, scope.workspaceId, scope.projectId]);
  const renewal = await one(`${SELECT} WHERE l.renewal_of_id=? AND l.workspace_id=? AND l.project_id=? AND l.unit_id=? AND l.status='draft' ORDER BY l.id DESC LIMIT 1`, [r.id, scope.workspaceId, scope.projectId, r.unit_id]);
  const turnover = await one('SELECT id, status FROM pm_turnovers WHERE lease_id=? AND workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [r.id, scope.workspaceId, scope.projectId]);
  return {
    ...shape(r), move_in:await readMoveIn(scope,r,today),
    parties: parties.map((x) => ({ id: Number(x.id), contact_id: Number(x.contact_id), name: x.name, role: x.role })),
    steps: steps.map((s) => ({ id: Number(s.id), effective_on: fmtDate(s.effective_on), rent_cents: Number(s.rent_cents) })),
    rent_in_force_cents: Number(rentInForce(r, steps, today)),
    renewal: renewal ? shape(renewal) : null,
    turnover: turnover ? { id: Number(turnover.id), status: turnover.status } : null,
  };
}

// ---------- writes ----------
export async function saveMoveInTask(scope,input) {
  return retryTx(async db=>recordMoveIn(db,scope,await lockLease(db,scope,input.lease_id),input));
}
function checkRevision(lease,input) {
  if (!blank(input.revision) && Number(input.revision)!==Number(lease.revision))
    fail(409,'This lease changed. Reload the page.');
}
async function openRenewal(db,scope,id) {
  return db.get(`SELECT id,start_on,activated_at FROM pm_leases WHERE workspace_id=? AND project_id=?
    AND renewal_of_id=? AND status='draft' ORDER BY activated_at DESC,id DESC LIMIT 1 FOR UPDATE`,
    [scope.workspaceId,scope.projectId,id]);
}
// Changes to billing terms or household invalidate an older activate, notice or end form.
function touchLease(db,scope,id) {
  return db.run('UPDATE pm_leases SET revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?',
    [scope.workspaceId,scope.projectId,id]);
}
function requireUnscheduledDraft(l) {
  if (l.status==='draft' && l.activated_at)
    fail(409,'This renewal is scheduled. Withdraw the offer and draft a new one to change its terms or household.');
}

export async function createLease(scope, input) {
  return retryTx(db => createLeaseIn(db, scope, input));
}

// An application handoff must commit its contacts, lease, parties and workflow transition together.
export async function createLeaseIn(db, scope, input) {
  const start = dateOf(input.start_on, 'Start date');
  if (!start) fail(400, 'Start date is required');
  const end = dateOf(input.end_on, 'End date');
  if (end && end < start) fail(400, 'The end date is before the start date');
  const rent = rentOf(input.rent);
  const deposit = bigCents(input.deposit, 'Deposit') ?? 0n;
  const dueDay = dueDayOf(input.due_day);
  const lateFee = lateFeeOf(input.late_fee);
  const grace = graceDaysOf(input.grace_days);
  const u = await lockUnitRow(db, scope, input.unit_id);
  await requireBedDraft(db,scope,u,end);
  const added=await newRentalContact(db,scope,input);
  const tenant = added || (blank(input.tenant_contact_id) ? null : await contactOf(db,scope,input.tenant_contact_id));
  const r = await db.run(`INSERT INTO pm_leases (workspace_id, project_id, unit_id, property_id, start_on, end_on, rent_cents, deposit_cents, due_day, late_fee_cents, grace_days, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, u.id, u.property_id, start, end, rent.toString(), deposit.toString(), dueDay,
    lateFee == null ? null : lateFee.toString(), grace, scope.userId ?? null]);
  const lease = { id: Number(r.insertId), unit_id: Number(u.id), property_id: Number(u.property_id) };
  if (tenant) await insertParty(db, scope, lease, tenant, 'tenant');
  await writeLog(db, scope, null, LOG, `Lease #${lease.id} drafted on "${u.property_name}"${unitText({ unit_label: u.label })}: ${start} to ${end || 'month to month'}${tenant ? `, tenant ${tenant.name}` : ''}`);
  await activity(db, scope, 'pm.lease.created', lease.id, `${u.property_name}: ${u.label}`);
  return { id: lease.id, status: 'draft', unit_id: lease.unit_id };
}
export async function updateLease(scope, input) {
  const has = (k) => input[k] !== undefined;
  return retryTx(async (db) => {
    const l = await lockLease(db, scope, input.lease_id);
    checkRevision(l,input);
    if (l.status === 'ended') fail(409, 'This lease has ended. It cannot change.');
    requireUnscheduledDraft(l);
    const draft = l.status === 'draft';
    let rent = BigInt(String(l.rent_cents));
    if (has('rent') && !blank(input.rent)) {
      const v = rentOf(input.rent);
      if (!draft && v !== rent) fail(409, 'A live lease changes its rent through a rent step from a date on.');
      rent = v;
    }
    let start = fmtDate(l.start_on);
    if (has('start_on') && !blank(input.start_on)) {
      const v = dateOf(input.start_on, 'Start date');
      if (!draft && v !== start) fail(409, 'The start date of a live lease stays as it is.');
      start = v;
    }
    const end = has('end_on') ? dateOf(input.end_on, 'End date') : fmtDate(l.end_on);
    if (end && end < start) fail(400, 'The end date is before the start date');
    if (draft && rent!==BigInt(l.rent_cents)) await guardRateEdit(db,scope,l);
    if (draft && l.renewal_of_id && (start!==fmtDate(l.start_on) || rent!==BigInt(l.rent_cents)))
      await guardLeasePricing(db,scope,l.renewal_of_id,start,rent);
    if (draft && l.renewal_of_id && start!==fmtDate(l.start_on)) {
      const prior=await db.get('SELECT start_on,end_on,status FROM pm_leases WHERE workspace_id=? AND project_id=? AND unit_id=? AND id=? FOR UPDATE',
        [scope.workspaceId,scope.projectId,l.unit_id,l.renewal_of_id]);
      if (!prior || !LIVE_LEASE.includes(prior.status)) fail(409,'The original lease has ended. Withdraw this renewal and draft a new lease.');
      if (start<=fmtDate(prior.end_on || prior.start_on)) fail(409,'A renewal must start after the existing term.');
    }
    if (!draft && end!==fmtDate(l.end_on)) {
      const offer=await openRenewal(db,scope,l.id);
      if (offer && (!end || end>=fmtDate(offer.start_on)))
        fail(409,'This end date conflicts with renewal #'+offer.id+'. Review the offer first.');
    }
    if (start!==fmtDate(l.start_on) || end!==fmtDate(l.end_on)) {
      await requireBedTerm(db,scope,l,start,end);
      const outside=await db.get(`SELECT id FROM pm_rent_steps WHERE workspace_id=? AND project_id=? AND lease_id=?
        AND (effective_on<? OR (? IS NOT NULL AND effective_on>?)) LIMIT 1`,[scope.workspaceId,scope.projectId,l.id,start,end,end]);
      if (outside) fail(409,'Changing these dates would leave a rent step outside the lease. Review the rent steps first.');
    }
    const deposit = has('deposit') ? (bigCents(input.deposit, 'Deposit') ?? 0n) : BigInt(String(l.deposit_cents));
    const dueDay = has('due_day') ? dueDayOf(input.due_day) : Number(l.due_day);
    const lateFee = has('late_fee') ? lateFeeOf(input.late_fee) : (l.late_fee_cents == null ? null : BigInt(String(l.late_fee_cents)));
    const grace = has('grace_days') ? graceDaysOf(input.grace_days) : (l.grace_days == null ? null : Number(l.grace_days));
    // The form posts the current document back unchanged; only a new choice is looked up (an archived current one stays).
    const keep = !has('document_id') || (l.document_id != null && String(input.document_id ?? '').trim() === String(l.document_id));
    const docId = keep ? num(l.document_id) : await documentOf(db, scope, input.document_id, { unitId:l.unit_id });
    await db.run('UPDATE pm_leases SET start_on=?, end_on=?, rent_cents=?, deposit_cents=?, due_day=?, late_fee_cents=?, grace_days=?, document_id=?, revision=revision+1 WHERE id=?',
      [start, end, rent.toString(), deposit.toString(), dueDay, lateFee == null ? null : lateFee.toString(), grace, docId, l.id]);
    await writeLog(db, scope, null, LOG, `Lease #${l.id} on "${l.property_name}"${unitText(l)} saved: ${start} to ${end || 'month to month'}`);
    await activity(db, scope, 'pm.lease.updated', l.id, '');
    return { id: Number(l.id), revision: Number(l.revision) + 1 };
  });
}
export async function addParty(scope, input) {
  const role = String(input.role ?? 'tenant').trim().toLowerCase();
  if (!PARTY_ROLES.includes(role)) fail(400, `Role must be one of: ${PARTY_ROLES.join(', ')}`);
  return retryTx(async (db) => {
    const l = await lockLease(db, scope, input.lease_id);
    if (l.status === 'ended') fail(409, 'This lease has ended. It cannot change.');
    requireUnscheduledDraft(l);
    const c = await contactOf(db, scope, input.contact_id);
    const id = await insertParty(db, scope, l, c, role);
    await touchLease(db,scope,l.id);
    await writeLog(db, scope, null, LOG, `${c.name} added to lease #${l.id} as ${role}`);
    await activity(db, scope, 'pm.lease.party_added', l.id, `${c.name} (${role})`);
    return { id, lease_id: Number(l.id), contact_id: Number(c.id), role };
  });
}
export async function removeParty(scope, input) {
  return retryTx(async (db) => {
    const l = await lockLease(db, scope, input.lease_id);
    if (l.status === 'ended') fail(409, 'This lease has ended. It cannot change.');
    requireUnscheduledDraft(l);
    const p = await db.get(`SELECT x.id, x.role, c.name FROM pm_lease_parties x
      JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
      WHERE x.id=? AND x.lease_id=? AND x.workspace_id=? AND x.project_id=? FOR UPDATE`,
      [idOf(input.party_id, 'Party'), l.id, scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Party not found on this lease');
    if (p.role === 'tenant' && LIVE_LEASE.includes(l.status)) {
      const n = await tenantCount(db,l.id);
      if (Number(n.n) <= 1) fail(409, 'A live lease keeps at least one tenant. Add the new tenant first.');
    }
    if (p.role==='tenant') await requireRemovableTenant(db,scope,l.property_id,p.id);
    await db.run('DELETE FROM pm_lease_parties WHERE id=? AND workspace_id=? AND project_id=?', [p.id,scope.workspaceId,scope.projectId]);
    await touchLease(db,scope,l.id);
    if (p.role==='tenant' && LIVE_LEASE.includes(l.status)) {
      const off=await revokePortal(db,scope,l.id);
      if (off.affectedRows) await writeLog(db,scope,null,LOG,'Tenant removed from lease #'+l.id+' · prior tenant portal link turned off');
    }
    await writeLog(db, scope, null, LOG, `${p.name} removed from lease #${l.id} (${p.role})`);
    await activity(db, scope, 'pm.lease.party_removed', l.id, '');
    return { id: Number(p.id), lease_id: Number(l.id) };
  });
}
export async function addRentStep(scope, input) {
  return retryTx(db => addRentStepIn(db,scope,input));
}
export async function addRentStepIn(db, scope, input, {reviewedOn=null} = {}) {
  const on = dateOf(input.effective_on, 'Step date');
  if (!on) fail(400, 'Step date is required');
  const rent = rentOf(input.rent);
  const l = await lockLease(db, scope, input.lease_id);
  if (l.status === 'ended') fail(409, 'This lease has ended. It cannot change.');
  requireUnscheduledDraft(l);
  const start = fmtDate(l.start_on); const end = fmtDate(l.end_on);
  if (on < start || (end && on > end)) fail(400, `The step date must be inside the lease (${start} to ${end || 'month to month'})`);
  await guardLeasePricing(db,scope,l.id,on,rent,{step:true,reviewedOn});
  const r = await db.run('INSERT IGNORE INTO pm_rent_steps (workspace_id, project_id, lease_id, effective_on, rent_cents, created_by) VALUES (?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, l.id, on, rent.toString(), scope.userId ?? null]);
  if (!r.affectedRows) fail(409, `A rent step already starts on ${on}`);
  await touchLease(db,scope,l.id);
  await writeLog(db, scope, null, LOG, `Rent step from ${on} added to lease #${l.id}`);
  await activity(db, scope, 'pm.lease.rent_step_added', l.id, '');
  return { id: Number(r.insertId), lease_id: Number(l.id), effective_on: on };
}
export async function removeRentStep(scope, input) {
  return retryTx(async (db) => {
    const l = await lockLease(db, scope, input.lease_id);
    if (l.status === 'ended') fail(409, 'This lease has ended. It cannot change.');
    requireUnscheduledDraft(l);
    const ids=[scope.workspaceId,scope.projectId,l.id,idOf(input.step_id,'Rent step')];
    const s = await db.get(`SELECT id,effective_on,rent_cents FROM pm_rent_steps
      WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=? FOR UPDATE`,ids);
    if (!s) fail(404, 'Rent step not found on this lease');
    await guardRateEdit(db,scope,l,s);
    await db.run('DELETE FROM pm_rent_steps WHERE workspace_id=? AND project_id=? AND lease_id=? AND id=?',ids);
    await touchLease(db,scope,l.id);
    await writeLog(db, scope, null, LOG, `Rent step from ${fmtDate(s.effective_on)} removed from lease #${l.id}`);
    await activity(db, scope, 'pm.lease.rent_step_removed', l.id, '');
    return { id: Number(s.id), lease_id: Number(l.id) };
  });
}
function revokePortal(db,scope,id) {
  return db.run(`UPDATE pm_portal_links SET revoked_at=NOW(3) WHERE workspace_id=? AND project_id=?
    AND kind='tenant' AND lease_id=? AND revoked_at IS NULL`, [scope.workspaceId,scope.projectId,id]);
}

async function transferPortal(db,scope,oldId,newId) {
  // A link belongs to the original household. Only carry it across an unchanged set of tenants.
  const rows=await db.all(`SELECT lease_id,contact_id FROM pm_lease_parties WHERE workspace_id=? AND project_id=?
    AND lease_id IN (?,?) AND role='tenant' ORDER BY contact_id`,[scope.workspaceId,scope.projectId,oldId,newId]);
  const members=id=>rows.filter(row=>Number(row.lease_id)===Number(id)).map(row=>row.contact_id).join(',');
  if (members(oldId)!==members(newId)) {
    const off=await revokePortal(db,scope,oldId);
    return off.affectedRows ? ' · household changed, old portal link turned off' : '';
  }
  const moved=await db.run(`UPDATE pm_portal_links SET lease_id=? WHERE workspace_id=? AND project_id=?
    AND kind='tenant' AND lease_id=? AND revoked_at IS NULL`,[newId,scope.workspaceId,scope.projectId,oldId]);
  return moved.affectedRows ? ' · tenant portal link follows the renewal' : '';
}

// Draft -> active. The unit row is locked first, so two activations on one unit cannot both pass. A renewal (renewal_of_id)
// ends the lease it renews in the same transaction, but only from its start day: activated before that while the lease
// it renews is live, it is scheduled (it stays a draft with activated_at set, "scheduled"), the current lease keeps
// billing to its end, and the daily run (runRenewals) puts it live on its start day. The unit becomes occupied unless it
// has an open turnover, whose card then keeps carrying the unit status (src/pm/turnovers.js).
export async function activateLease(scope, input, { today = businessDay().date } = {}) {
  const peek = await one('SELECT unit_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.lease_id, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Lease not found');
  return retryTx(async (db) => {
    const u = await lockUnitRow(db, scope, peek.unit_id);
    const l = await lockLease(db, scope, input.lease_id);
    checkRevision(l,input);
    const bed=await requireRentalUnit(db,scope,u);
    if(bed && !l.renewal_of_id && u.status!=='vacant') fail(409,'Finish the turnover or choose a vacant bed before activating.');
    if (l.status !== 'draft') fail(409, `This lease is ${String(LEASE_LABELS[l.status] || l.status).toLowerCase()}, not a draft.`);
    const t = await tenantCount(db,l.id);
    if (!Number(t.n)) fail(409, 'Add a tenant to the lease first.');
    const other = await db.get('SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) AND id<>? AND id<>? LIMIT 1',
      [scope.workspaceId, scope.projectId, u.id, LIVE_LEASE, l.id, Number(l.renewal_of_id) || 0]);
    if (other) fail(409, `Unit ${u.label} already has a live lease (#${other.id}). End it first, or make this lease its renewal.`);
    if (Number(l.renewal_of_id)) {
      const old = await db.get('SELECT id,status,end_on,start_on FROM pm_leases WHERE id=? AND unit_id=? AND workspace_id=? AND project_id=? FOR UPDATE',
        [l.renewal_of_id,u.id,scope.workspaceId,scope.projectId]);
      if (!old || !LIVE_LEASE.includes(old.status)) fail(409,'The original lease has ended. Withdraw this renewal and draft a new lease.');
      const start = fmtDate(l.start_on);
      if (start <= fmtDate(old.end_on || old.start_on)) fail(409,'A renewal must start after the existing term.');
      // A scheduled renewal is already committed. Recheck today's rules only at first acceptance.
      if (!l.activated_at) await guardLeasePricing(db,scope,old.id,start,l.rent_cents,{draft:l});
      if (start > today) {
        if (!l.activated_at) {
          await db.run('UPDATE pm_leases SET activated_at=NOW(3), revision=revision+1 WHERE id=?', [l.id]);
          await writeLog(db, scope, null, LOG, `Renewal #${l.id} scheduled: it goes live on ${start}; lease #${old.id} runs and bills until then`);
          await activity(db, scope, 'pm.lease.renewal_scheduled', l.id, `renews ${old.id} from ${start}`);
        }
        return { id: Number(l.id), status: 'draft', scheduled: true, starts_on: start, unit_status: u.status };
      }
      await db.run("UPDATE pm_leases SET status='ended', ended_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?",
        [old.id,scope.workspaceId,scope.projectId]);
      const portal=await transferPortal(db,scope,old.id,l.id);
      await writeLog(db, scope, null, LOG, `Lease #${old.id} ended: renewed by lease #${l.id}${portal}`);
      await activity(db, scope, 'pm.lease.renewed', old.id, '');
    }
    // The go-live day is the run's today, not the moment a renewal was scheduled. rentPeriods
    // starts at the later of the start month and this day; a schedule click weeks earlier
    // (or a backdated daily run) must not move that month.
    const wentLive = /^\d{4}-\d{2}-\d{2}$/.test(String(today)) ? `${today} 12:00:00` : null;
    await db.run("UPDATE pm_leases SET status='active', activated_at=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?", [wentLive || new Date(), l.id, scope.workspaceId, scope.projectId]);
    const turn = await db.get('SELECT id FROM pm_turnovers WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) LIMIT 1', [scope.workspaceId, scope.projectId, u.id, OPEN_TURN]);
    if (!turn) await db.run("UPDATE pm_units SET status='occupied', revision=revision+1 WHERE id=?", [u.id]);
    await writeLog(db, scope, null, LOG, `Lease #${l.id} on "${u.property_name}"${unitText({ unit_label: u.label })} is active${turn ? ` (turnover #${turn.id} keeps the unit status)` : '; unit status occupied'}`);
    await activity(db, scope, 'pm.lease.activated', l.id, `${u.property_name}: ${u.label}`);
    return { id: Number(l.id), status: 'active', unit_status: turn ? u.status : 'occupied' };
  });
}
export async function endLease(scope, input) {
  const peek=await one('SELECT unit_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?',
    [idOf(input.lease_id,'Lease'),scope.workspaceId,scope.projectId]);
  if (!peek) fail(404,'Lease not found');
  return retryTx(async (db) => {
    // Serialize with activation. Even on an archived property an existing lease may need closing.
    const ids=[scope.workspaceId,scope.projectId,peek.unit_id];
    const unit=await db.get('SELECT status FROM pm_units WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',ids);
    if (!unit) fail(404,'Lease not found');
    const l = await lockLease(db, scope, input.lease_id);
    checkRevision(l,input);
    if (l.status==='ended') fail(409,'This lease has already ended.');
    const renewal=await openRenewal(db,scope,l.id);
    if (renewal) fail(409,'Withdraw renewal #'+renewal.id+' before ending this lease.');
    await db.run("UPDATE pm_leases SET status='ended', ended_at=NOW(3), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?",
      [l.id,scope.workspaceId,scope.projectId]);
    const off=await revokePortal(db,scope,l.id);
    if (LIVE_LEASE.includes(l.status) && ['occupied','notice'].includes(unit.status)) {
      const turn=await db.get('SELECT id FROM pm_turnovers WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) LIMIT 1 FOR UPDATE',[...ids,OPEN_TURN]);
      const other=await db.get('SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) LIMIT 1 FOR UPDATE',[...ids,LIVE_LEASE]);
      if (!turn && !other) await db.run("UPDATE pm_units SET status='vacant',revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?",ids);
    }
    await writeLog(db, scope, null, LOG, `Lease #${l.id} on "${l.property_name}"${unitText(l)} ended${l.status === 'draft' ? ' (a draft, withdrawn)' : ''}${off.affectedRows ? '; its tenant portal link is turned off' : ''}`);
    await activity(db, scope, 'pm.lease.ended', l.id, `${l.property_name}: ${l.unit_label}`);
    return { id: Number(l.id), status: 'ended' };
  });
}

// ---------- notice: the turnover follows (Flow 2) ----------
// The unit's open turnover takes the lease when it has none (a turnover opened by hand before the notice); one for another
// lease is a 409; with none open, a new turnover is opened with this lease on it (src/pm/turnovers.js openTurnoverIn).
async function turnoverFor(db, scope, u, l, moveOut) {
  const open = await db.get('SELECT id, lease_id, job_id, status FROM pm_turnovers WHERE workspace_id=? AND project_id=? AND unit_id=? AND status IN (?) LIMIT 1 FOR UPDATE',
    [scope.workspaceId, scope.projectId, u.id, OPEN_TURN]);
  if (open) {
    if (Number(open.lease_id) && Number(open.lease_id) !== Number(l.id)) fail(409, `Unit ${u.label} has an open turnover (#${open.id}) for another lease. Move it to Leased first.`);
    if (!Number(open.lease_id)) {
      await db.run('UPDATE pm_turnovers SET lease_id=?, revision=revision+1 WHERE id=?', [l.id, open.id]);
      await writeLog(db, scope, open.job_id, 'turn', `Turnover #${open.id} now belongs to lease #${l.id} (notice given)`);
    }
    const unit = await db.get('SELECT status FROM pm_units WHERE id=?', [u.id]);
    return { id: Number(open.id), job_id: Number(open.job_id), unit_status: unit.status };
  }
  const t = await openTurnoverIn(db, scope, u, { move_out_on: moveOut, lease_id: l.id });
  return { id: t.id, job_id: t.job_id, unit_status: t.unit_status };
}
// Active -> notice, with the move-out day (the lease end when none is typed); the turnover opens in the same transaction.
export async function giveNotice(scope, input) {
  const peek = await one('SELECT unit_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.lease_id, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!peek) fail(404, 'Lease not found');
  const typed = dateOf(input.move_out_on, 'Move-out date');
  return retryTx(async (db) => {
    const u = await lockUnitRow(db, scope, peek.unit_id);
    const l = await lockLease(db, scope, input.lease_id);
    checkRevision(l,input);
    if (l.status === 'notice') fail(409, 'Notice is already given on this lease.');
    if (l.status !== 'active') fail(409, `This lease is ${String(LEASE_LABELS[l.status] || l.status).toLowerCase()}; notice is given on an active lease.`);
    const offer=await openRenewal(db,scope,l.id);
    if (offer?.activated_at) fail(409,'Withdraw scheduled renewal #'+offer.id+' before recording a move-out.');
    const moveOut = typed || fmtDate(l.end_on);
    if (!moveOut) fail(400, 'Move-out date is required (this lease has no end date)');
    if (moveOut < fmtDate(l.start_on)) fail(400, 'The move-out date is before the lease start');
    const turn = await turnoverFor(db, scope, u, l, moveOut);
    await db.run("UPDATE pm_leases SET status='notice', move_out_on=?, revision=revision+1 WHERE id=?", [moveOut, l.id]);
    await writeLog(db, scope, null, LOG, `Lease #${l.id} on "${l.property_name}"${unitText(l)}: notice given, move-out ${moveOut}; turnover #${turn.id}`);
    await activity(db, scope, 'pm.lease.notice', l.id, `move-out ${moveOut}`);
    return { id: Number(l.id), status: 'notice', move_out_on: moveOut, turnover_id: turn.id, job_id: turn.job_id, unit_status: turn.unit_status };
  });
}
// Flow 2 "(or an end date passing)": an active lease whose end date is before today, that has no turnover yet and no
// scheduled renewal, gets notice for its end date. Run daily by src/pm/charges.js runCharges; a refusal (no Turn board, no owner) is listed, never thrown.
// The daily run (runRenewals, runEndDates, src/pm/charges.js runCharges) acts only for a workspace with the Property
// Management app on: once pm is canceled its pages are locked, so staff could not end a lease the run kept renewing or
// billing. One answer per workspace per run; a workspace that turns pm back on is picked up on the next run.
export function pmGate() {
  const seen = new Map();
  return async (workspaceId) => {
    const k = Number(workspaceId);
    if (!seen.has(k)) seen.set(k, (await appsFor(k)).has('pm'));
    return seen.get(k);
  };
}
export async function runEndDates({ today = businessDay().date, projectId = null, pmOn = pmGate() } = {}) {
  const rows = await q(`SELECT l.id, l.workspace_id, l.project_id, l.end_on,l.revision FROM pm_leases l WHERE l.status='active' AND l.end_on IS NOT NULL AND l.end_on < ?
    AND NOT EXISTS (SELECT 1 FROM pm_turnovers x WHERE x.lease_id=l.id)
    AND NOT EXISTS (SELECT 1 FROM pm_leases r WHERE r.renewal_of_id=l.id AND r.status='draft' AND r.activated_at IS NOT NULL)${projectId ? ' AND l.project_id=?' : ''} ORDER BY l.id LIMIT 500`, projectId ? [today, projectId] : [today]);
  const out = { noticed: 0, errors: [] };
  for (const r of rows) {
    if (!(await pmOn(r.workspace_id))) continue;
    try {
      await giveNotice({ workspaceId: r.workspace_id, projectId: r.project_id, userId: null }, { lease_id: r.id, revision:r.revision, move_out_on: fmtDate(r.end_on) });
      out.noticed++;
    } catch (e) { if (!e.crm) throw e; out.errors.push(`lease ${r.id}: ${e.message}`); }
  }
  return out;
}
// A scheduled renewal (activated before its start) goes live on its start day, ending the lease it renews. Run daily by
// src/pm/charges.js runCharges before the rent is made; a refusal is listed, never thrown.
export async function runRenewals({ today = businessDay().date, projectId = null, pmOn = pmGate() } = {}) {
  const rows = await q(`SELECT id, workspace_id, project_id FROM pm_leases WHERE status='draft' AND renewal_of_id<>0 AND activated_at IS NOT NULL AND start_on <= ?${projectId ? ' AND project_id=?' : ''} ORDER BY id LIMIT 500`,
    projectId ? [today, projectId] : [today]);
  const out = { renewed: 0, errors: [] };
  for (const r of rows) {
    if (!(await pmOn(r.workspace_id))) continue;
    try {
      const a = await activateLease({ workspaceId: r.workspace_id, projectId: r.project_id, userId: null }, { lease_id: r.id }, { today });
      if (a.status === 'active') out.renewed++;
    } catch (e) { if (!e.crm) throw e; out.errors.push(`lease ${r.id}: ${e.message}`); }
  }
  return out;
}

// ---------- renewal offers (Flow 5, route 17) ----------
// A renewal offer is a draft lease with renewal_of_id = the live lease, its parties, deposit, due day, late fee and grace
// copied, and the offer document (customer access, so the tenant portal can show it until it is signed). RankHub ships no
// lease template (Decision 10): the owner's own document is uploaded or generated from his template first. One open offer
// per lease. Activating the offer ends the lease it renews on the offer's start day (activateLease, runRenewals).
export async function offerRenewal(scope, input) {
  return retryTx(db => offerRenewalIn(db,scope,input));
}
export async function offerRenewalIn(db, scope, input) {
  const rent = rentOf(input.rent);
  const l = await lockLease(db, scope, input.lease_id);
  checkRevision(l,input);
  if (!LIVE_LEASE.includes(l.status)) fail(409, 'A renewal is offered on an active lease (or one with notice given).');
  const open = await db.get("SELECT id FROM pm_leases WHERE renewal_of_id=? AND status='draft' AND workspace_id=? AND project_id=? LIMIT 1", [l.id, scope.workspaceId, scope.projectId]);
  if (open) fail(409, `Renewal offer #${open.id} is already open on this lease. Change it, or end it first.`);
  const start = dateOf(input.start_on, 'Start date') || (l.end_on ? addDays(fmtDate(l.end_on), 1) : null);
  if (!start) fail(400, 'Start date is required (this lease has no end date)');
  const end = dateOf(input.end_on, 'End date');
  if (end && end < start) fail(400, 'The end date is before the start date');
  if (start <= fmtDate(l.end_on || l.start_on)) fail(409,'A renewal must start after the existing term.');
  await requireBedTerm(db,scope,l,start,end);
  await guardLeasePricing(db,scope,l.id,start,rent);
  const docId = await documentOf(db, scope, input.document_id, { customer:true, unitId:l.unit_id });
  const r = await db.run(`INSERT INTO pm_leases (workspace_id, project_id, unit_id, property_id, start_on, end_on, rent_cents, deposit_cents, due_day, late_fee_cents, grace_days, renewal_of_id, document_id, created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, l.unit_id, l.property_id, start, end, rent.toString(), String(l.deposit_cents), l.due_day,
    l.late_fee_cents == null ? null : String(l.late_fee_cents), l.grace_days, l.id, docId, scope.userId ?? null]);
  await db.run(`INSERT INTO pm_lease_parties (workspace_id, project_id, lease_id, contact_id, role, created_by)
    SELECT x.workspace_id, x.project_id, ?, x.contact_id, x.role, ? FROM pm_lease_parties x
    JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
    WHERE x.lease_id=? AND x.workspace_id=? AND x.project_id=? ORDER BY x.id`,
    [r.insertId, scope.userId ?? null, l.id,scope.workspaceId,scope.projectId]);
  await writeLog(db, scope, null, LOG, `Renewal offer #${r.insertId} drafted for lease #${l.id}: ${start} to ${end || 'month to month'}${docId ? ', with the offer document' : ''}`);
  await activity(db, scope, 'pm.lease.renewal_offered', r.insertId, `renews ${l.id}`);
  return { id: Number(r.insertId), renewal_of_id: Number(l.id), status: 'draft', document_id: docId };
}
