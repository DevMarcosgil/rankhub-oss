// src/crm/workflow-contact-history.js - GHL parity W4.6, row D-A3-025: one page that shows every workflow a contact entered, the
// step it reached in each, and what each step did. Read only. Behind config.crm.workflowContactHistory (CRM_WORKFLOW_CONTACT_HISTORY;
// KW Wave 2 F7c flipped it on by default — set the env to 0 to turn it back off). Same limits as the rest of the workflows page: a run of a workflow in a folder the person may not open is not
// shown; an assigned-only login sees the contact only when it is theirs (requireContactOwn); a contact of another workspace or
// project is a 404. A trashed workflow's runs are shown and marked as such.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { hiddenFolders, foldKey } from './workflow-folders.js';
import { readContact, idOf } from './store.js';
import { requireContactOwn } from '../field/job-access.js';

export const contactHistoryOn = () => config.crm?.workflowContactHistory === true;

// KW Wave 2 F7c: the enrollment count the contact record header shows next to the panel.
export async function countEnrollments(scope, contactId) {
  const id = idOf(contactId, 'Contact');
  const row = await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workspace_id=? AND project_id=? AND contact_id=?', [scope.workspaceId, scope.projectId, id]);
  return Number(row?.n || 0);
}
const MAX_RUNS = 200;
const STEPS_SHOWN = 50; // the last steps of each run

export async function contactWorkflowHistory(scope, contactId) {
  const id = idOf(contactId, 'Contact');
  const contact = await readContact(scope, id); // a contact of this project only (404 otherwise)
  await requireContactOwn(scope, id);
  const hidden = new Set(await hiddenFolders(scope));
  const rows = (await q(`SELECT r.id AS run_id, r.workflow_id, w.name AS workflow_name, w.folder, w.deleted_at, r.status, r.current_step, r.trigger_type, r.last_error, r.created_at, r.updated_at
    FROM crm_workflow_runs r JOIN crm_workflows w ON w.id=r.workflow_id AND w.workspace_id=r.workspace_id AND w.project_id=r.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.contact_id=? ORDER BY r.id DESC LIMIT ${MAX_RUNS}`, [scope.workspaceId, scope.projectId, id]))
    .filter((r) => !hidden.has(foldKey(r.folder)));
  const runIds = rows.map((r) => Number(r.run_id));
  const steps = runIds.length ? await q(`SELECT run_id, seq, step_id, step_type, outcome, detail, created_at FROM crm_workflow_step_log
    WHERE workspace_id=? AND project_id=? AND run_id IN (${runIds.map(() => '?').join(',')}) ORDER BY run_id, seq`, [scope.workspaceId, scope.projectId, ...runIds]) : [];
  const byRun = new Map();
  for (const s of steps) { if (!byRun.has(Number(s.run_id))) byRun.set(Number(s.run_id), []); byRun.get(Number(s.run_id)).push(s); }
  const runs = rows.map((r) => {
    const all = byRun.get(Number(r.run_id)) || [];
    const last = all[all.length - 1] || null;
    return {
      run_id: Number(r.run_id), workflow_id: Number(r.workflow_id), workflow_name: r.workflow_name, folder: r.folder || '', in_trash: !!r.deleted_at,
      status: r.status, trigger_type: r.trigger_type, current_step: r.current_step || '', last_error: r.last_error || '',
      started_at: r.created_at, updated_at: r.updated_at,
      last_step: last ? { seq: Number(last.seq), step_id: last.step_id, step_type: last.step_type, outcome: last.outcome, detail: last.detail } : null,
      steps_total: all.length,
      steps: all.slice(-STEPS_SHOWN).map((s) => ({ seq: Number(s.seq), step_id: s.step_id, step_type: s.step_type, outcome: s.outcome, detail: s.detail, at: s.created_at })),
    };
  });
  return { contact: { id: Number(contact.id), name: contact.name || contact.email || `Contact ${contact.id}` }, count: runs.length, runs, truncated: rows.length >= MAX_RUNS };
}
