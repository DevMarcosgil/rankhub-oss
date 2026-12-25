import { one } from '../db.js';
import { canonical } from './worklog.js';
import { assertHarnessActive } from './controls.js';

const changed=()=>{throw Object.assign(new Error('Assignment changed. Review the customer and connection.'),{code:'goal_scope_changed'});};

// Only the internal planner can attach an owner_goal_id. Check this same binding
// at execution and again during approval replay, including after a worker restart.
export async function assertGoalScope(ws,pid,runId,actor,approval=null) {
  const goal=await one(`SELECT g.contact_id,g.created_at,g.plan_json FROM harness_goals g
    JOIN harness_goal_connections c ON c.workspace_id=g.workspace_id AND c.project_id=g.project_id
      AND c.user_id=g.user_id AND c.api_key_id=g.api_key_id AND c.revision=g.revision AND c.credential IS NOT NULL
    JOIN users u ON u.workspace_id=g.workspace_id AND u.id=g.user_id AND u.role='owner' AND u.deactivated_at IS NULL
    JOIN crm_contacts t ON t.workspace_id=g.workspace_id AND t.project_id=g.project_id AND t.id=g.contact_id
      AND t.merged_into_id IS NULL AND t.deleted_at IS NULL
    WHERE g.workspace_id=? AND g.project_id=? AND g.id=? AND g.api_key_id=? AND g.user_id=?
      AND g.status='delegated' AND g.run_id=?`,
    [ws,pid,actor.owner_goal_id,actor.api_key_id,actor.user_id,runId]);
  if(!goal || !Array.isArray(actor.operations) || canonical(JSON.parse(goal.plan_json)?.tasks)!==canonical(actor.operations)) changed();
  await assertHarnessActive({workspaceId:ws,projectId:pid,apiKeyId:actor.api_key_id,
    tool:'harness/goal',startedAt:goal.created_at});
  const scope=[ws,pid,goal.contact_id];
  for(const step of actor.operations) {
    if(step.contact_id && step.contact_id!==Number(goal.contact_id)) changed();
    if(step.conversation_id && !await one('SELECT id FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND id=?',
      [...scope,step.conversation_id])) changed();
    if(step.field_job_id && step.field_job_id!=='previous_job' && !await one(`SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id=?
      AND id=? AND archived_at IS NULL AND deleted_at IS NULL`,[...scope,step.field_job_id])) changed();
    if(step.invoice_id && !await one(`SELECT id FROM crm_documents WHERE workspace_id=? AND project_id=? AND contact_id=?
      AND id=? AND kind='invoice' AND status IN ('issued','partial') AND due_date<CURRENT_DATE
      AND total_cents>paid_cents+COALESCE(credited_cents,0)`,[...scope,step.invoice_id])) changed();
  }
  if(approval?.tool==='crm/payments') {
    const job=Number(approval.payload?.args?.params?.field_job_id);
    if(!Number.isSafeInteger(job) || job<1 || !await one(`SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=?
      AND contact_id=? AND id=? AND archived_at IS NULL AND deleted_at IS NULL`,[...scope,job])) changed();
  }
}
