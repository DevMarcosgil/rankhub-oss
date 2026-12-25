// src/field/job-work-orders.js — Roofr lane L4 (RX-w1-37): the Work orders panel on the job page. Read side only: one row per
// work order on THIS job, from the same listWorkOrders the /field/work-orders page uses (same workspace, same project, same
// visibility rules for an assigned-only role or a sub). Every change (status, delete) is posted to /field/work-orders with
// back_job=<job id>, so it runs through setWorkOrderStatus / removeWorkOrder (same permission, same log line, same Concierge
// and PM follow-ups) and the user lands back on the job page. No business logic is copied here.
import * as wo from './work-orders.js';

export const DELETE_BLOCKED = ['in_progress', 'done']; // removeWorkOrder refuses these; the menu hides Delete for them

// One panel row. `assignee` is the crew lead when one is named, else the crew.
export function panelRow(w) {
  return {
    id: w.id, title: w.title, status: w.status, status_label: w.status_label, revision: w.revision,
    assignee: w.crew_lead ? w.crew_lead.name : (w.crew_name || ''),
    scheduled: w.start_local ? w.start_local.slice(0, 10) : '',
    can_delete: !DELETE_BLOCKED.includes(w.status),
  };
}

// scope: { workspaceId, projectId, userId }. canEdit: the login has jobs.edit.
export async function forJob(scope, jobId, { canEdit = false } = {}) {
  const { rows } = await wo.listWorkOrders(scope, { job_id: String(jobId) });
  return { rows: rows.map(panelRow), statuses: wo.WO_STATUSES, status_labels: wo.WO_STATUS_LABELS, can_edit: !!canEdit };
}

// Pure. Where a work-orders POST sends the user back to when it came from the job page (back_job), or '' for the usual page.
export function backToJob(projectId, backJob, action) {
  const id = Number(backJob);
  if (!Number.isInteger(id) || id <= 0) return '';
  return `/field/job?${new URLSearchParams({ project: String(projectId), job: String(id), tab: 'overview', saved: String(action || '') })}#job-work-orders`;
}
