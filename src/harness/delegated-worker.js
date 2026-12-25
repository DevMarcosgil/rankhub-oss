// Worker for server-verified operations. A queue delivery advances one step.
// Queue payloads carry references only. Neither raw bearer keys nor business data go into jobs.
import { q, one, withAdvisoryLock } from '../db.js';
import { config } from '../config.js';
import { can } from '../security.js';
import { idleKeyClause, keyAllowsTool, parseKeyScopes, rateCheck, runtimeKeyReady } from '../api/keys.js';
import { assertHarnessActive } from './controls.js';
import { assertGoalScope } from './goal-scope.js';
import { envelopeExhaustion, getApproval, getEnvelope, roleOf } from './policy.js';
import { bindJobReceipt, nextStep, normalizeOperations, runStep, verifyReceipt } from './managed-run.js';
import { writeEntry } from './worklog.js';

const fail = code => { throw Object.assign(new Error(code), {code}); };
const done = result => ({done:true, result});
const later = seconds => ({done:false, next:new Date(Date.now() + seconds * 1000)});
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const opTool = step => step.operation.split('.')[0];

async function authorize(ws, actor, steps) {
  const idle = idleKeyClause();
  const key = await one(`SELECT id,workspace_id,created_by,scopes,rate_per_min,max_spend_usd_month,is_master FROM api_keys
    WHERE id=? AND workspace_id=? AND created_by=? AND revoked_at IS NULL
    AND (expires_at IS NULL OR expires_at > NOW())${idle.sql}`, [actor.api_key_id,ws,actor.user_id,...idle.args]);
  const user = await one('SELECT id,workspace_id,role,email_verified_at FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [actor.user_id, ws]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [ws]);
  if (!runtimeKeyReady(key) || !workspace || !user || (config.isProd() && !user.email_verified_at)) fail('authority_revoked');
  const auth = {workspace,user,kind:'api-key',apiKeyId:Number(key.id),apiKey:key,scopes:parseKeyScopes(key.scopes).entries};
  if (!can(auth,'read') || !can(auth,'run') || (steps.some(s => s.operation !== 'harness/sop-get') && !can(auth,'write')) ||
      (roleOf(auth,{}) || null) !== (actor.role_id || null) ||
      ['harness/brief','harness/delegate',...steps.map(opTool)].some(t => !keyAllowsTool(key.scopes,t))) fail('authority_revoked');
  return auth;
}

export async function checkWorkerAccess(ws, actor, steps) {
  if (!config.harness.runtime || !config.harness.delegate || actor.kind !== 'api-key' || !actor.api_key_id || !actor.user_id) fail('managed_runtime_requires_authorized_key');
  return authorize(ws, actor, steps);
}

async function overdueInvoice(ws,pid,step) {
  return one(`SELECT d.id FROM crm_documents d JOIN crm_conversations c
    ON c.workspace_id=d.workspace_id AND c.project_id=d.project_id AND c.contact_id=d.contact_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.id=? AND c.id=?
      AND d.kind='invoice' AND d.status IN ('issued','partial') AND d.due_date < CURRENT_DATE
      AND d.total_cents > d.paid_cents + COALESCE(d.credited_cents,0)`,[ws,pid,step.invoice_id,step.conversation_id]);
}

async function readResource(ws, pid, step, id) {
  const args = [ws,pid,id];
  switch(step.operation) {
    case 'crm/tasks.create':
      return one("SELECT id,contact_id,title,DATE_FORMAT(due_at,'%Y-%m-%d') AS due_on FROM crm_tasks WHERE workspace_id=? AND project_id=? AND id=?", args);
    case 'crm/contacts.new-job':
      return one('SELECT id,contact_id,address FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND deleted_at IS NULL', args);
    case 'crm/payments.create-document':
      return one(`SELECT d.id,d.contact_id,d.field_job_id,d.title,d.status,d.kind,d.template_id,d.subtotal_cents,
        d.discount_cents,d.tax_cents,d.roofr_fee_cents,d.total_cents,t.revision AS revision_at_read,
        (SELECT COUNT(*) FROM crm_document_lines l WHERE l.workspace_id=d.workspace_id AND l.project_id=d.project_id AND l.document_id=d.id) AS line_count,
        (SELECT SUM(l.line_total_cents) FROM crm_document_lines l WHERE l.workspace_id=d.workspace_id AND l.project_id=d.project_id AND l.document_id=d.id) AS line_sum
        FROM crm_documents d JOIN crm_estimate_templates t ON t.id=d.template_id AND t.workspace_id=d.workspace_id AND t.project_id=d.project_id
        WHERE d.workspace_id=? AND d.project_id=? AND d.id=?`, args);
    case 'crm/conversations.draft': {
      const row = await one('SELECT id,conversation_id,direction,status,body FROM crm_messages WHERE workspace_id=? AND project_id=? AND id=?', args);
      if (row && step.invoice_id) row.overdue_invoice_id = (await overdueInvoice(ws,pid,step))?.id;
      return row;
    }
    case 'harness/sop-get':
      return one("SELECT id,slug,version,status FROM brain_documents WHERE workspace_id=? AND project_id=? AND id=? AND collection='procedures'", args);
    default: fail('invalid_plan');
  }
}

async function dispatch(auth, run, step, guard) {
  const { runTool } = await import('../api/tools.js');
  const project = run.project_id;
  const session = 'worker-' + run.id;
  if (!rateCheck(auth.apiKey).ok) fail('rate_limited');
  const brief = await runTool({auth,toolkit:'harness',slug:'brief',args:{project,session}});
  if (!brief.body?.brief_receipt || brief.status !== 200) fail('brief_unavailable');
  await guard();
  const [tool,action] = step.operation.split('.');
  const [toolkit,slug] = tool.split('/');
  const {operation,definition_of_done,title,...params} = step;
  if (operation === 'crm/payments.create-document') Object.assign(params,{kind:'estimate',tab:'estimates',title,tax_options:1});
  if (step.invoice_id) {
    if (!await overdueInvoice(run.workspace_id,project,step)) fail('invoice_not_overdue_for_contact');
    delete params.invoice_id;
  }
  if (operation === 'crm/tasks.create') params.title = title;
  if (!rateCheck(auth.apiKey).ok) fail('rate_limited');
  const out = await runTool({auth,toolkit,slug,args:{project,session,params,run:!!action,action,
    brief_receipt:brief.body.brief_receipt,envelope_id:run.envelope_id,skip_automations:true}});
  if (operation === 'harness/sop-get' && out.status === 200) {
    const sop = out.body?.sop;
    if (sop?.slug !== step.slug || Number(sop?.version) !== step.version || sop.status !== 'current') fail('sop_changed');
    const row = await one("SELECT id FROM brain_documents WHERE workspace_id=? AND project_id=? AND collection='procedures' AND slug=? AND version=? AND status='current'", [run.workspace_id,project,step.slug,step.version]);
    if (!row) fail('sop_changed');
    return {status:200,body:{result:{id:row.id}}};
  }
  return out;
}

async function advance(ws, pid, id, context) {
  const {getRun,completeRun,evaluateRun} = await import('./delegation.js');
  const scope = [ws,pid,id];
  const row = await one('SELECT actor_json FROM harness_delegated_runs WHERE workspace_id=? AND project_id=? AND id=? AND status=\'running\'',scope);
  if (!row) return done({skipped:'inactive'});
  const {operations, ...actor} = parse(row.actor_json) || {};
  if (!operations) return done({skipped:'manual'});
  const run = await getRun(ws,id,pid);
  if (!run || run.status !== 'running' || run.takeover_state === 'human_control') {
    return done({skipped: run?.takeover_state === 'human_control' ? 'human_takeover' : 'inactive'});
  }
  let index = 0;
  let item;
  try {
    index = nextStep(run.items);
    item = run.items[index];
    const plan = normalizeOperations(operations,run.tool_families);
    if (!plan || plan.length !== run.items.length) fail('invalid_plan');
    const step = bindJobReceipt(plan,run.items,index);
    const guard = async () => {
      if (context.signal?.aborted || context.shutdown?.aborted) fail('lease_lost');
      if (actor.owner_goal_id) await assertGoalScope(ws,pid,id,{...actor,operations:plan});
      await assertHarnessActive({workspaceId:ws,projectId:pid,apiKeyId:actor.api_key_id,roleId:actor.role_id,
        tool:'harness/delegate',runId:id,startedAt:run.created_at});
      if (step) await assertHarnessActive({workspaceId:ws,projectId:pid,apiKeyId:actor.api_key_id,roleId:actor.role_id,
        tool:opTool(step),runId:id,startedAt:run.created_at});
      const cur = await one('SELECT status, takeover_state FROM harness_delegated_runs WHERE workspace_id=? AND project_id=? AND id=?',scope);
      if (cur?.takeover_state === 'human_control') fail('human_takeover');
      if (cur?.status !== 'running') fail('run_stopped');
    };
    await guard();
    const auth = await checkWorkerAccess(ws,actor,plan);
    auth.delegatedRunId = id;
    auth.delegatedStartedAt = run.created_at;
    const env = await getEnvelope(ws,run.envelope_id);
    if (env?.project_id !== pid) fail('envelope_missing');
    if (item?.status === 'pending' && envelopeExhaustion(env)) fail('envelope_exhausted');
    // Re-read earlier steps before advancing or declaring the entire run complete.
    for (let i=0; i<index; i++) {
      if (run.items[i].evidence?.source === 'owner_takeover') continue;
      const resource = run.items[i].evidence.resource_id;
      const earlier=bindJobReceipt(plan,run.items,i);
      verifyReceipt(earlier,resource,await readResource(ws,pid,earlier,resource));
    }
    if (!item) {
      if (run.evaluator_required) {
        const result = await evaluateRun(ws,id,{projectId:pid,actor:{kind:'record-verifier',session_label:'verifier-'+id},managed:true});
        if (result.verdict !== 'pass') fail('evaluation_failed');
      }
      await guard();
      await completeRun(ws,id,{projectId:pid,actor,managed:true,summary:plan.length+' operations verified against project records.'});
      return done({verified:plan.length});
    }
    const update = async (from, to, evidence) => {
      const result = await q(`UPDATE harness_delegated_items i JOIN harness_delegated_runs r ON r.workspace_id=i.workspace_id AND r.project_id=i.project_id AND r.id=i.run_id
        SET i.status=?, i.evidence_json=?, i.updated_by_json=?
        WHERE i.workspace_id=? AND i.project_id=? AND i.run_id=? AND i.id=? AND i.status=? AND r.status='running'`,
        [to,JSON.stringify(evidence),JSON.stringify(actor),...scope,item.id,from]);
      if (!result.affectedRows) fail('claim_lost');
      return true;
    };
    const receipt = await runStep(step,item,{
      guard,
      claim:()=>update('pending','in_progress',null),
      dispatch:()=>dispatch(auth,run,step,guard),
      save:e=>update('in_progress','in_progress',e),
      approval:async approvalId => {
        const a = await getApproval(ws,approvalId);
        if (Number(a?.project_id) !== pid || Number(a.requester?.delegated_run_id) !== id || Number(a.envelope_id) !== run.envelope_id || a.tool !== opTool(step) || Number(a.requester?.api_key_id) !== Number(actor.api_key_id)) fail('approval_mismatch');
        return a;
      },
      read:resource => readResource(ws,pid,step,resource),
    });
    if (!receipt.verified) return later(30);
    await guard();
    await writeEntry({workspaceId:ws,projectId:pid,actor,tool:'harness/delegate',request:{run_id:id,item_id:item.id},response:receipt,
      state:'written',summary:'Delegated run #'+id+' verified step '+(index+1),verified:{verified:[receipt.operation],not_checked:[]},callCount:0});
    await update('in_progress','done',receipt);
    return later(0);
  } catch(e) {
    if (e.code === 'human_takeover') return done({skipped:'human_takeover'});
    if (e.code === 'claim_lost' || e.code === 'lease_lost') return later(5);
    if (e.code === 'harness_paused' && e.permanent === false) return later(30);
    const code = /^[a-z_]{1,50}$/.test(e.code || '') ? e.code : 'worker_interrupted';
    const state = ['harness_paused','envelope_exhausted','authority_revoked'].includes(code) ? 'stopped' : 'failed';
    const result = {code,verified_steps:index,step:item?.ordinal ?? null,manual_review_required:true};
    await q("UPDATE harness_delegated_runs SET status=?, result_json=? WHERE workspace_id=? AND project_id=? AND id=? AND status='running'",[state,JSON.stringify(result),...scope]);
    await writeEntry({workspaceId:ws,projectId:pid,actor,tool:'harness/delegate',request:{run_id:id},response:result,
      state:'refused',verified:{verified:[],not_checked:['Run halted; check external state before retrying']},summary:'Delegated run #'+id+' halted: '+code,callCount:0});
    return done(result);
  }
}

export async function managedWorker(job, context = {}) {
  const ws = Number(job.workspace_id), pid = Number(job.payload?.project_id), id = Number(job.payload?.run_id);
  if (![ws,pid,id].every(n => Number.isSafeInteger(n) && n>0)) return done({skipped:'bad_scope'});
  if (!config.harness.runtime || !config.harness.delegate) return later(60);
  const lock = await withAdvisoryLock('managed:'+ws+':'+pid+':'+id, ()=>advance(ws,pid,id,context),{waitSeconds:0});
  return lock.acquired ? lock.value : later(5);
}
