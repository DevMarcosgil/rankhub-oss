// Workflow event outbox (GHL lane batch B4). A business change that a published workflow listens for writes one
// crm_workflow_events row in the SAME transaction as the change, so an event exists only if the change committed.
// After commit a dispatcher job is queued on RankHub's job table (src/jobs.js); the worker enrolls contacts and runs
// steps. Nothing here sends anything.
import { enqueue } from '../jobs.js';
import { currentContext } from '../context.js';
import { resumeWaiters, resumeButtonWaiters, WA_BUTTON_EVENT } from './workflow-resume.js';
import { bridgeCrmEventToFlows } from '../flows/dispatcher.js';
import { stopOnReplyAfterCommit } from './workflow-w45.js'; // W4.5 GHL-406: Stop on response

export const DISPATCH_JOB = 'crm_workflow_dispatch';

// Two-second buckets: a dispatcher that is already running never swallows a later kick.
export async function kickWorkflows(workspaceId) {
  return enqueue(DISPATCH_JOB, { key: `ws:${workspaceId}:${Math.floor(Date.now() / 2000)}` }, { workspaceId, dedupe: true });
}

// `who` is a contact id (every caller before migration 104) or { contactId, jobId, companyId }: a field job may raise an
// event with no contact at all (104), and a contact event may name the job it happened on. A company event (279) names
// the company; a company-based workflow acts on it. Any id may be null.
// 106: an API write sent with skip_automations=1 runs with skipAutomations in its request context (src/context.js
// withFlags): its changes raise no events. Every event records its actor: the context's (key:<api key id>,
// hook:<inbound hook id>), else user:<scope.userId>, else system (the worker, time triggers).
export const actorOf = (scope, ctx = currentContext()) => String(ctx.actor || (scope?.userId ? `user:${scope.userId}` : 'system')).slice(0, 40);
export async function emitEvent(db, scope, type, who, payload = {}) {
  if (currentContext().skipAutomations) return false;
  const ids = who && typeof who === 'object' ? who : { contactId: who };
  // Flows trigger dispatcher bridge (FLOWS_DISPATCHER, default off): the
  // pack event keys (call.missed, invoice.paid, job.completed, ...) are
  // mapped from the real event types emitted here and dispatched
  // post-commit to published Flows in the same project. Fails open — it
  // runs before the CRM-workflow liveness check on purpose, because a
  // project may run Flows without any published CRM workflow.
  bridgeCrmEventToFlows(db, scope, type, ids, payload);
  const contactId = ids.contactId ?? null; const jobId = ids.jobId ?? null; const companyId = ids.companyId ?? null; const recordId = ids.recordId ?? null; // W1.6: a custom record may start a workflow
  // 247: a run waiting for this event (Wait until reply / until event) resumes, whether or not a workflow starts on it.
  await resumeWaiters(db, scope, type, ids);
  // Batch R1 GHL-543/544: a tapped button also wakes the runs waiting for that tap (they wait on 'social_postback').
  // Batch R2 D-A2-124: a WhatsApp button tap wakes runs waiting on 'whatsapp_button' instead (its own event, its own targets).
  if (type === 'customer_replied' && payload?.button_id) await resumeButtonWaiters(db, scope, ids, payload, payload?.channel === 'whatsapp' ? WA_BUTTON_EVENT : undefined);
  if (type === 'customer_replied') await stopOnReplyAfterCommit(db, scope, contactId, payload); // W4.5 GHL-406: after this transaction commits, a reply ends a run of a Stop on response workflow that already wrote to the contact (own transaction, fails open)
  const live = await db.get("SELECT 1 AS x FROM crm_workflows WHERE workspace_id=? AND project_id=? AND status='published' AND trigger_type=? LIMIT 1", [scope.workspaceId, scope.projectId, type]);
  if (!live) return false;
  await db.run('INSERT INTO crm_workflow_events (workspace_id, project_id, event_type, contact_id, job_id, company_id, payload, actor, record_id) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, type, contactId, jobId, companyId, JSON.stringify(payload), actorOf(scope), recordId]);
  const kick = () => kickWorkflows(scope.workspaceId);
  if (typeof db.after === 'function') db.after(kick); else await kick();
  return true;
}
