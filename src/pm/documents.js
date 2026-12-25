// src/pm/documents.js — realty field RF6: a type and an expiry date on a document (spec docs/superpowers/specs/2026-10-07-
// realty-field-property-management-design.md, Data model "219_pm_document_expiry", Flow 5 document_expiring, row RF6).
// The two columns sit on field_documents (migration 219); files, folders and access stay src/field/documents.js's. A
// document belongs to a unit when it sits on a (not trashed) job of the unit or a lease of the unit points at it, and to a
// lease when that lease points at it or it was uploaded during that tenancy (src/pm/tenant-portal.js's window). Staff type
// it on /pm/lease and /pm/unit (leases.edit or properties.edit, plus documents.edit); the pages need documents.view to
// read. The listed-properties and assigned-only rules are checked here. An owner-only document is never read or typed here.
// The time trigger is src/crm/time-triggers.js document_expiring. Nothing is sent.
import { q, one } from '../db.js';
import { fail, idOf, txRetry } from '../crm/store.js';
import { dateOf, fmtDate, businessDay, writeLog } from '../field/store.js';
import { requireJobAccess, jobFilterSql } from '../field/team.js';
import { LEASE_EXPIRING_DAYS, daysBetween } from '../crm/time-triggers.js';
import { requirePropertyAccess } from './access.js';
import { LIVE_LEASE } from './leases.js';

export const DOC_TYPES = ['lease', 'addendum', 'renters_insurance', 'owner_insurance', 'warranty', 'other'];
export const DOC_TYPE_LABELS = { lease: 'Lease', addendum: 'Addendum', renters_insurance: 'Renters insurance', owner_insurance: 'Owner insurance', warranty: 'Warranty', other: 'Other' };
// The types document_expiring watches (spec Flow 5: "lease and renters-insurance documents by expires_on").
export const EXPIRY_TYPES = ['lease', 'renters_insurance'];
// "Expiring soon" on the pages, and the trigger's lookahead when a workflow leaves within_days blank: lease_expiring's.
export const EXPIRING_DAYS = LEASE_EXPIRING_DAYS;
export const EXPIRY_LABELS = { none: '', current: 'Current', expiring: 'Expiring soon', expired: 'Expired' };

// '' or null = not typed. Vendor W-9, COI and license documents are Books' (books_vendors), so they are not a type here.
export function docTypeOf(v) {
  const s = String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!s) return null;
  if (!DOC_TYPES.includes(s)) fail(400, `Document type must be one of: ${DOC_TYPES.join(', ')}`);
  return s;
}

// Eastern calendar days from today to the expiry day (src/crm/time-triggers.js daysBetween).
export function expiryOf(expiresOn, today, days = EXPIRING_DAYS) {
  const on = fmtDate(expiresOn);
  if (!on) return { state: 'none', state_label: '', days_left: null };
  const left = daysBetween(today, on);
  const state = left < 0 ? 'expired' : left <= days ? 'expiring' : 'current';
  return { state, state_label: EXPIRY_LABELS[state], days_left: left };
}

// A tenancy's last day: the earliest of move-out, end and ended (src/pm/tenant-portal.js tenantDocuments), null = open.
export const lastDayOf = (l) => [l.move_out_on, l.end_on, l.ended_at].map(fmtDate).filter(Boolean).sort()[0] || null;

// The lease a document belongs to: the lease that points at it (pm_leases.document_id), else the newest non-draft lease
// whose tenancy the upload day falls in (the tenant portal's window). null = none.
export function leaseOfDocument(doc, leases) {
  const byNewest = (a, b) => Number(b.id) - Number(a.id);
  const list = leases || [];
  const own = list.filter((l) => l.document_id != null && Number(l.document_id) === Number(doc.id)).sort(byNewest)[0];
  if (own) return own;
  const day = fmtDate(doc.created_at);
  if (!day) return null;
  return list.filter((l) => {
    if (l.status === 'draft' || fmtDate(l.start_on) > day) return false;
    const last = lastDayOf(l);
    return !last || day <= last;
  }).sort(byNewest)[0] || null;
}

// ---------- reads ----------
const LIVE = new Set(LIVE_LEASE);
const leasesOn = (scope, unitId) => q('SELECT id, status, start_on, end_on, move_out_on, ended_at, document_id FROM pm_leases WHERE workspace_id=? AND project_id=? AND unit_id=? ORDER BY id',
  [scope.workspaceId, scope.projectId, unitId]);
async function unitOf(scope, unitId) {
  const u = await one('SELECT id, property_id FROM pm_units WHERE id=? AND workspace_id=? AND project_id=?', [idOf(unitId, 'Unit'), scope.workspaceId, scope.projectId]);
  if (!u) fail(404, 'Unit not found');
  await requirePropertyAccess(scope, u.property_id, 'Unit not found');
  return u;
}
function shapeDoc(d, leases, today) {
  const lease = leaseOfDocument(d, leases);
  const type = d.doc_type || null;
  return {
    id: Number(d.id), name: d.name, job_id: d.job_id == null ? null : Number(d.job_id), access: d.access,
    doc_type: type, doc_type_label: type ? DOC_TYPE_LABELS[type] || type : '', expires_on: fmtDate(d.expires_on),
    ...expiryOf(d.expires_on, today), watched: EXPIRY_TYPES.includes(type),
    lease_id: lease ? Number(lease.id) : null, lease_live: !!lease && LIVE.has(lease.status),
  };
}
// Every document of the unit (not archived, not owner-only, on a job this login may see), newest first, at most 200.
export async function unitDocuments(scope, unitId, { today = businessDay().date } = {}) {
  const u = await unitOf(scope, unitId);
  const leases = await leasesOn(scope, u.id);
  const own = [...new Set(leases.map((l) => l.document_id).filter((x) => x != null).map(Number))];
  const only = await jobFilterSql(scope, 'd.job_id', { nullable: true });
  const rows = await q(`SELECT d.id, d.name, d.job_id, d.access, d.doc_type, d.expires_on, d.created_at FROM field_documents d
    WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.access<>'owner'
      AND (d.job_id IN (SELECT j.id FROM field_jobs j WHERE j.project_id=? AND j.unit_id=? AND j.deleted_at IS NULL)${own.length ? ' OR d.id IN (?)' : ''})${only.sql}
    ORDER BY d.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId, scope.projectId, u.id, ...(own.length ? [own] : []), ...only.args]);
  return rows.map((d) => shapeDoc(d, leases, today));
}
export async function leaseDocuments(scope, leaseId, { today = businessDay().date } = {}) {
  const l = await one('SELECT id, unit_id, property_id FROM pm_leases WHERE id=? AND workspace_id=? AND project_id=?', [idOf(leaseId, 'Lease'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Lease not found');
  await requirePropertyAccess(scope, l.property_id, 'Lease not found');
  return (await unitDocuments(scope, l.unit_id, { today })).filter((d) => d.lease_id === Number(l.id));
}
// What staff are warned about: a lease or renters-insurance document of the live lease, expiring soon or expired.
export const expiringOf = (rows) => rows.filter((d) => d.watched && d.lease_live && (d.state === 'expiring' || d.state === 'expired'));

// ---------- write ----------
// Type and expiry of one document of the unit. The forms do not pre-fill either field, so a blank field keeps what is
// stored: changing only the type never wipes a watched expiry date. Type "none" clears the type and the date; a truthy
// clear_expiry clears only the date. A date needs a type (the stored one counts).
export const NO_TYPE = 'none';
const truthy = (v) => v === true || ['1', 'on', 'true', 'yes'].includes(String(v ?? '').trim().toLowerCase());
export async function setDocumentExpiry(scope, input = {}) {
  const clearType = String(input.doc_type ?? '').trim().toLowerCase() === NO_TYPE;
  const typeIn = clearType ? null : docTypeOf(input.doc_type);
  const dateIn = dateOf(input.expires_on, 'Expiry date');
  if (clearType && dateIn) fail(400, 'Pick the document type before its expiry date');
  const clearDate = clearType || (!dateIn && truthy(input.clear_expiry));
  const unitId = idOf(input.unit_id, 'Unit');
  const docId = idOf(input.document_id, 'Document');
  return txRetry(async (db) => {
    const u = await db.get('SELECT id, property_id FROM pm_units WHERE id=? AND workspace_id=? AND project_id=?', [unitId, scope.workspaceId, scope.projectId]);
    if (!u) fail(404, 'Unit not found');
    await requirePropertyAccess(scope, u.property_id, 'Unit not found');
    const d = await db.get("SELECT id, name, job_id, doc_type, expires_on FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND access<>'owner' FOR UPDATE",
      [docId, scope.workspaceId, scope.projectId]);
    if (!d) fail(404, 'Document not found');
    const job = d.job_id == null ? null : await db.get('SELECT unit_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [d.job_id, scope.workspaceId, scope.projectId]);
    const onUnit = job != null && job.unit_id != null && Number(job.unit_id) === Number(u.id);
    const ofLease = onUnit ? null : await db.get('SELECT id FROM pm_leases WHERE document_id=? AND unit_id=? AND workspace_id=? AND project_id=? LIMIT 1', [d.id, u.id, scope.workspaceId, scope.projectId]);
    if (!onUnit && !ofLease) fail(404, 'Document not found');
    if (d.job_id != null) await requireJobAccess(scope, d.job_id, 'Document not found');
    const docType = clearType ? null : typeIn ?? (d.doc_type || null);
    const expiresOn = clearDate ? null : dateIn ?? fmtDate(d.expires_on);
    if (expiresOn && !docType) fail(400, 'Pick the document type before its expiry date');
    if ((d.doc_type || null) !== docType || fmtDate(d.expires_on) !== expiresOn) {
      await db.run('UPDATE field_documents SET doc_type=?, expires_on=? WHERE id=? AND workspace_id=? AND project_id=?', [docType, expiresOn, d.id, scope.workspaceId, scope.projectId]);
      await writeLog(db, scope, d.job_id ?? null, 'document', `Document "${d.name}": ${docType ? DOC_TYPE_LABELS[docType] : 'no type'}${expiresOn ? `, expires ${expiresOn}` : ', no expiry date'}`);
    }
    return { id: Number(d.id), unit_id: Number(u.id), job_id: d.job_id == null ? null : Number(d.job_id), doc_type: docType, expires_on: expiresOn };
  });
}
