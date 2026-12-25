// src/leads/store.js — Lead Tracking storage (migration 530). Thin MySQL layer over the pure
// classification/counting in src/leads/tracking.js. Every read/write is scoped by
// workspace_id + project_id.
//
// Capture discipline: the public surfaces (estimator, booking pages, AI Receptionist) call
// captureLead / captureBookingLead, which are BEST-EFFORT by contract — they no-op while
// CRM_LEAD_TRACKING is off (config.crm.leadTracking, default off) and swallow every error,
// because a measurement insert must never cost a visitor their submission, booking or call.
// recordLead is the strict form (validates, throws) used by tests and staff-side writes.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { normalizeLead, validStatus } from './tracking.js';

export const trackingOn = () => !!config.crm?.leadTracking;

const rowOf = (r) => (r ? {
  ...r,
  id: Number(r.id),
  contact_id: r.contact_id != null ? Number(r.contact_id) : null,
  opportunity_id: r.opportunity_id != null ? Number(r.opportunity_id) : null,
  job_id: r.job_id != null ? Number(r.job_id) : null,
  ref_id: r.ref_id != null ? Number(r.ref_id) : null,
} : null);

// Insert one lead. With a ref (refType + refId) the insert is idempotent: a replay returns the
// existing row instead of counting the lead twice. Without a ref it always inserts.
export async function recordLead(scope, input = {}) {
  const v = normalizeLead(input);
  const r = await q(`INSERT IGNORE INTO lead_events
      (workspace_id, project_id, source, source_detail, town, channel, contact_id, opportunity_id, job_id, ref_type, ref_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [scope.workspaceId, scope.projectId, v.source, v.sourceDetail, v.town, v.channel, v.contactId, v.opportunityId, v.jobId, v.refType, v.refId]);
  if (r.insertId) return getLead(scope, Number(r.insertId));
  if (v.refType && v.refId) return one('SELECT * FROM lead_events WHERE project_id = ? AND ref_type = ? AND ref_id = ?', [scope.projectId, v.refType, v.refId]).then(rowOf);
  return null;
}

export async function getLead(scope, id) {
  return rowOf(await one('SELECT * FROM lead_events WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, scope.workspaceId, scope.projectId]));
}

// The hook every public surface calls. Flag off or any failure -> null, never a throw.
export async function captureLead(scope, input = {}) {
  if (!trackingOn()) return null;
  try { return await recordLead(scope, input); } catch { return null; }
}

// The booking pages' capture: the receipt names the appointment; the contact hangs off the
// appointment row. Same best-effort contract as captureLead.
export async function captureBookingLead(calendarRow, receipt, input = {}) {
  if (!trackingOn() || !receipt?.id) return null;
  try {
    const scope = { workspaceId: calendarRow.workspace_id, projectId: calendarRow.project_id };
    const appt = await one('SELECT contact_id FROM crm_appointments WHERE id = ? AND workspace_id = ?', [Number(receipt.id), scope.workspaceId]);
    return await recordLead(scope, { ...input, contactId: appt?.contact_id ?? null, refType: 'appointment', refId: Number(receipt.id) });
  } catch { return null; }
}

export async function listLeads(scope, limit = 50) {
  const rows = await q(`SELECT l.*, c.name AS contact_name FROM lead_events l
      LEFT JOIN crm_contacts c ON c.id = l.contact_id AND c.workspace_id = l.workspace_id
      WHERE l.workspace_id = ? AND l.project_id = ? ORDER BY l.id DESC LIMIT ?`,
  [scope.workspaceId, scope.projectId, Math.min(200, Math.max(1, Number(limit) || 50))]);
  return rows.map(rowOf);
}

// Rows inside the widest dashboard window; the pure counter buckets them per window.
export async function leadsSince(scope, days = 90) {
  const rows = await q('SELECT * FROM lead_events WHERE workspace_id = ? AND project_id = ? AND created_at >= (NOW() - INTERVAL ? DAY) ORDER BY id DESC', [scope.workspaceId, scope.projectId, Math.max(1, Number(days) || 90)]);
  return rows.map(rowOf);
}

export async function setLeadStatus(scope, id, status) {
  if (!validStatus(status)) throw new Error(`Unknown lead status "${status}". Use new, contacted, booked or lost.`);
  const r = await q('UPDATE lead_events SET status = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [status, Number(id) || 0, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) throw new Error('Lead not found.');
  return getLead(scope, id);
}
