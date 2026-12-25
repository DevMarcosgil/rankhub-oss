import { q } from '../db.js';
import { requireControlOwner } from './controls.js';

const resourceLabels = new Map([
  ['crm/tasks.create', 'Task'], ['crm/contacts.new-job', 'Job'],
  ['crm/conversations.draft', 'Draft'], ['crm/payments.create-document', 'Estimate'],
  ['harness/sop-get', 'Procedure'],
]);
const reasons = new Map([
  ['outcome_uncertain', 'Outcome uncertain. Check project records before retrying.'],
  ['harness_paused', 'Stopped by the owner.'],
  ['envelope_exhausted', 'Run limit reached.'],
  ['authority_revoked', 'Original permissions no longer valid.'],
  ['goal_scope_changed', 'The customer, connection or assignment changed. Review the records before trying again.'],
  ['approval_not_executed', 'Approval did not result in execution.'],
  ['approval_mismatch', 'Approval did not match this run.'],
  ['dispatch_failed', 'The tool did not confirm success. Check the record before retrying.'],
  ['missing_receipt', 'Missing verification receipt.'],
  ['verification_failed', 'The saved record did not match the request.'],
  ['brief_unavailable', 'The agent could not get a current Brief.'],
  ['invoice_not_overdue_for_contact', 'Invoice was not confirmed overdue for this customer.'],
]);
const validId = v => Number.isSafeInteger(Number(v)) && Number(v) > 0;

// Only server-issued receipts on managed runs count. Caller progress can
// never inject a resource reference, approval or independent verification.
export function summarizeRuns(rows) {
  const runs = new Map();
  for (const row of rows) {
    if (!runs.has(row.id)) {
      const stopped = row.status === 'failed' || row.status === 'stopped';
      let reason = '';
      if (stopped) {
        if (row.stopped_reason === 'Stopped by owner') reason = 'Stopped by the owner.';
        else if (String(row.stopped_reason).startsWith('run envelope exhausted:')) reason = 'Run limit reached.';
        else reason = reasons.get(row.code) || (/^[a-z_]{1,50}$/.test(row.code || '') ? row.code.replaceAll('_',' ') : 'Check the work log for details.');
      }
      runs.set(row.id, { id:row.id, title:row.title, managed:Number(row.managed) === 1, status:row.status,
        reason, total:0, reported:0, verified:0, open_steps:0, resources:[], approvals:[], blocked:0,
        takeover_state: row.takeover_state || null, takeover_note: row.takeover_note || null,
        handback_gate: row.handback_gate || null });
    }
    const run = runs.get(row.id);
    if (!row.item_id) continue;
    run.total++;
    if (row.item_status !== 'done') run.open_steps++;
    if (row.item_status === 'blocked') run.blocked++;
    if (row.item_status === 'done') run.reported++;
    if (!run.managed) continue;
    if (row.item_status === 'done' && String(row.verified) === 'true' && validId(row.resource_id)) {
      run.verified++;
      run.resources.push((resourceLabels.get(row.operation) || 'Record') + ' #' + row.resource_id);
    }
    if (row.item_status === 'in_progress' && validId(row.approval_id) &&
        ['pending','executing','expired','rejected','failed'].includes(row.approval_status)) {
      run.approvals.push('Approval #' + row.approval_id + ' ' + row.approval_status);
    }
  }
  return [...runs.values()];
}

// Project the minimum display fields in SQL. No request body, step argument,
// key, contact information, free-form evidence or error payload reaches HTML.
export async function recentRuns(auth, projectId) {
  requireControlOwner(auth);
  if (!validId(projectId)) throw new Error('Project required');
  const rows = await q(`SELECT r.id, r.title, r.status, r.managed, r.code, r.stopped_reason,
    r.takeover_state, r.takeover_note, r.handback_gate,
    i.id AS item_id, i.status AS item_status,
    JSON_UNQUOTE(JSON_EXTRACT(i.evidence_json,'$.verified')) AS verified,
    JSON_UNQUOTE(JSON_EXTRACT(i.evidence_json,'$.resource_id')) AS resource_id,
    JSON_UNQUOTE(JSON_EXTRACT(i.evidence_json,'$.operation')) AS operation,
    a.id AS approval_id,
    IF(a.status='pending' AND a.expires_at<=CURRENT_TIMESTAMP(3),'expired',a.status) AS approval_status
    FROM (SELECT workspace_id, project_id, id, title, status, envelope_id,
      takeover_state, takeover_note, handback_gate,
      JSON_TYPE(JSON_EXTRACT(actor_json,'$.operations'))='ARRAY' AS managed,
      JSON_UNQUOTE(JSON_EXTRACT(result_json,'$.code')) AS code,
      JSON_UNQUOTE(JSON_EXTRACT(result_json,'$.stopped_reason')) AS stopped_reason
      FROM harness_delegated_runs WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 12) r
    LEFT JOIN harness_delegated_items i ON i.workspace_id=r.workspace_id AND i.project_id=r.project_id AND i.run_id=r.id
    LEFT JOIN harness_approvals a ON a.workspace_id=r.workspace_id AND a.project_id=r.project_id
      AND a.envelope_id=r.envelope_id AND a.id=JSON_EXTRACT(i.evidence_json,'$.approval_id')
      AND JSON_EXTRACT(a.requester_json,'$.delegated_run_id')=r.id
    ORDER BY r.id DESC, i.ordinal, i.id`, [auth.workspace.id, Number(projectId)]);
  return summarizeRuns(rows);
}
