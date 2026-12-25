// src/field/portal-client-hub.js — Jobber parity gap 2:
// 1. Client-wide requests & upcoming appointments for the public Client Hub
//    (strictly scoped to one customer within one workspace/project; never leaks internal notes or costs).
// 2. Customer-facing Quote Change-Request workflow + staff resolution helpers
//    (records request, logs on job, creates office task, never sends outbound email/SMS).

import { q } from '../db.js';
import { txRetry, fail, str, idOf } from '../crm/store.js';

import { requireJobAccess } from './job-access.js';
import { writeLog } from './store.js';
import { arrivalText } from './visit-rules.js';
import { localLabel } from '../crm/calendar.js';
import { requestsOn } from './requests.js';

export const CHANGE_REQUEST_ALLOWED_PROPOSAL_STATUSES = Object.freeze(['sent', 'viewed']);
export const CHANGE_REQUEST_STATUSES = Object.freeze(['open', 'reviewed', 'resolved', 'dismissed']);

export function sanitizePublicRequestRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    title: String(row.title || row.name || row.service_name || 'Service request'),
    status: String(row.status || 'open'),
    requested_at: row.created_at || null,
    preferred_date: row.preferred_date || null,
  };
}

export function sanitizePublicAppointmentRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    title: String(row.title || (row.kind === 'assessment' ? 'Scheduled assessment' : 'Scheduled visit')),
    kind: String(row.kind || 'visit'),
    status: String(row.status || 'scheduled'),
    starts_at: row.starts_at || row.scheduled_start || null,
    ends_at: row.ends_at || row.scheduled_end || null,
    arrival_window: String(row.arrival_window_label || row.arrival_window || ''),
  };
}

export function validateChangeRequestInput(input = {}) {
  const proposalId = Number(input.proposal_id ?? input.proposalId);
  if (!Number.isSafeInteger(proposalId) || proposalId <= 0) fail(400, 'Valid quote id is required');

  const message = str(input.message ?? '', { max: 2000, label: 'Message' });
  if (message.length < 3) fail(400, 'Please describe the changes you would like to request.');

  const requesterName = str(input.requester_name ?? input.requesterName ?? '', { max: 160, label: 'Name' });
  return { proposalId, message, requesterName };
}

/**
 * Loads client-wide requests, upcoming appointments (with arrival windows),
 * and previously submitted quote change requests for a Client Hub session.
 * Never returns internal notes, staff comments, amounts, or other customers' rows.
 */
export async function loadClientHubActivity(scope, { contactId, fieldJobId, proposalIds = [] }) {
  const args = [scope.workspaceId, scope.projectId];
  const requests = contactId && requestsOn() ? await q(
    `SELECT id, service AS title, status, preferred_times AS preferred_date, created_at
       FROM field_requests WHERE workspace_id=? AND project_id=? AND contact_id=?
       ORDER BY created_at DESC, id DESC LIMIT 25`, [...args, contactId]) : [];
  const appointments = await q(
    `SELECT a.id, a.start_ms, a.end_ms, k.timezone, l.link_kind AS kind, l.arrival_window_label, v.arrival_window_minutes
       FROM crm_appointments a JOIN crm_calendars k ON k.id=a.calendar_id AND k.workspace_id=a.workspace_id AND k.project_id=a.project_id
       LEFT JOIN field_booking_job_links l ON l.booking_id=a.id AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id
       LEFT JOIN field_visit_settings v ON v.workspace_id=a.workspace_id AND v.project_id=a.project_id
       WHERE a.workspace_id=? AND a.project_id=? AND a.status='confirmed' AND a.end_ms>=?
         AND (a.contact_id=? OR (a.job_id=? AND ? IS NULL))
       ORDER BY a.start_ms, a.id LIMIT 25`, [...args, Date.now(), contactId, fieldJobId, contactId]);
  const changes = proposalIds.length ? await q(
    `SELECT id, proposal_id, message, status, created_at FROM field_quote_change_requests
       WHERE workspace_id=? AND project_id=? AND field_job_id=? AND proposal_id IN (${proposalIds.map(() => '?').join(',')})
       ORDER BY created_at DESC, id DESC LIMIT 25`, [...args, fieldJobId, ...proposalIds]) : [];
  return {
    requests: requests.map(sanitizePublicRequestRow),
    appointments: appointments.map(a => {
      const startsAt = new Date(Number(a.start_ms)).toISOString();
      const endsAt = new Date(Number(a.end_ms)).toISOString();
      const arrival = a.arrival_window_label || arrivalText(a.start_ms, a.arrival_window_minutes, a.timezone);
      return {
        ...sanitizePublicAppointmentRow({ id: a.id, kind: a.kind, starts_at: startsAt, ends_at: endsAt, arrival_window_label: arrival.replace(/^Arrives between /i, '') }),
        when: localLabel(startsAt, a.timezone), until: localLabel(endsAt, a.timezone),
      };
    }),
    changeRequests: changes,
  };
}

// The link identity comes from the token lookup. Recheck it and lock the quote before writing.
export async function submitQuoteChangeRequest(link, input) {
  const { proposalId, message, requesterName } = validateChangeRequestInput(input);
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id };
  const args = [scope.workspaceId, scope.projectId];
  return txRetry(async db => {
    const proposal = await db.get(
      `SELECT p.id, p.job_id, p.status, j.contact_id FROM field_portal_links l
       JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id AND j.deleted_at IS NULL
       JOIN field_proposals p ON p.job_id=j.id AND p.workspace_id=j.workspace_id AND p.project_id=j.project_id
       JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
       WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND l.token_hash=? AND l.revoked_at IS NULL AND p.id=? FOR UPDATE`,
      [...args, link.id, link.token_hash, proposalId]);
    if (!proposal || !['sent','viewed','signed','declined','expired'].includes(proposal.status)) fail(404, 'Quote not found');
    if (!CHANGE_REQUEST_ALLOWED_PROPOSAL_STATUSES.includes(proposal.status)) fail(409, 'This quote is no longer open for change requests.');
    const prior = await db.get(
      "SELECT id FROM field_quote_change_requests WHERE workspace_id=? AND project_id=? AND proposal_id=? AND portal_link_id=? AND status='open' AND BINARY message=? AND BINARY requester_name=? LIMIT 1",
      [...args, proposalId, link.id, message, requesterName]);
    if (prior) return { id: Number(prior.id) };
    const task = await db.run(
      'INSERT INTO crm_tasks (workspace_id, project_id, job_id, contact_id, title, description) VALUES (?,?,?,?,?,?)',
      [...args, proposal.job_id, proposal.contact_id, `Review changes to quote #${proposal.id}`, message]);
    const change = await db.run(
      `INSERT INTO field_quote_change_requests (workspace_id, project_id, proposal_id, field_job_id, portal_link_id, requester_name, message, task_id)
       VALUES (?,?,?,?,?,?,?,?)`, [...args, proposalId, proposal.job_id, link.id, requesterName, message, task.insertId]);
    await writeLog(db, scope, proposal.job_id, 'update_job', `Customer requested changes to quote #${proposalId}.`);
    return { id: Number(change.insertId) };
  });
}

export async function resolveQuoteChangeRequest(scope, requestId, { status, resolutionNote = '' } = {}) {
  if (!['reviewed','resolved','dismissed'].includes(status)) fail(400, 'Choose reviewed, resolved or dismissed.');
  const id = idOf(requestId, 'Change request');
  const note = str(resolutionNote, { max: 500, label: 'Resolution note' });
  const args = [scope.workspaceId, scope.projectId];
  return txRetry(async db => {
    const row = await db.get(
      `SELECT c.* FROM field_quote_change_requests c
       JOIN field_proposals p ON p.id=c.proposal_id AND p.job_id=c.field_job_id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id
       JOIN field_jobs j ON j.id=p.job_id AND j.workspace_id=p.workspace_id AND j.project_id=p.project_id AND j.deleted_at IS NULL
       WHERE c.workspace_id=? AND c.project_id=? AND c.id=? FOR UPDATE`, [...args, id]);
    if (!row) fail(404, 'Change request not found');
    await requireJobAccess(scope, row.field_job_id, 'Change request not found', db);
    if (row.status === status) return { proposal_id: row.proposal_id, status };
    if (['resolved','dismissed'].includes(row.status)) fail(409, 'This change request is already closed.');
    const closed = status !== 'reviewed';
    await db.run(`UPDATE field_quote_change_requests SET status=?, resolution_note=?, resolved_at=IF(?,NOW(),NULL), resolved_by=?
                  WHERE workspace_id=? AND project_id=? AND id=?`, [status, note, closed, closed ? scope.userId : null, ...args, id]);
    if (closed && row.task_id) await db.run(
      'UPDATE crm_tasks SET completed_at=COALESCE(completed_at,NOW()) WHERE workspace_id=? AND project_id=? AND job_id=? AND id=?',
      [...args, row.field_job_id, row.task_id]);
    await writeLog(db, scope, row.field_job_id, 'update_job', `Quote #${row.proposal_id} change request #${id} marked ${status}.`);
    return { proposal_id: row.proposal_id, status };
  });
}

export async function listQuoteChangeRequests(scope, proposalId) {
  return q(
    `SELECT id, proposal_id, field_job_id, requester_name, message, status, resolution_note, task_id, created_at, resolved_at
       FROM field_quote_change_requests
      WHERE workspace_id=? AND project_id=? AND proposal_id=?
      ORDER BY created_at DESC`,
    [scope.workspaceId, scope.projectId, Number(proposalId)],
  );
}

export async function listOpenChangeRequestsForJob(scope, fieldJobId) {
  return q(
    `SELECT id, proposal_id, field_job_id, requester_name, message, status, created_at
       FROM field_quote_change_requests
      WHERE workspace_id=? AND project_id=? AND field_job_id=? AND status IN ('open', 'reviewed')
      ORDER BY created_at DESC`,
    [scope.workspaceId, scope.projectId, Number(fieldJobId)],
  );
}
