import crypto from 'node:crypto';
import { config } from '../config.js';
import { getPool, one, q, withAdvisoryLock } from '../db.js';
import { registerJob } from '../jobs.js';
import { reserveSpend, settleSpend, markSpendUncertain, releaseSpend } from '../budgets.js';
import { parseSpendLimit, hashKey } from '../api/keys.js';
import { decryptTenantSecret, encryptTenantSecret } from '../security/vault-envelope.js';
import { requireControlOwner, assertHarnessActive } from './controls.js';
import { checkWorkerAccess } from './delegated-worker.js';
import { canonical, writeEntry } from './worklog.js';
import { screenContent } from './brain/ingest.js';

const fail = code => { throw Object.assign(new Error(code), {code}); };
const validId = n => /^[1-9]\d*$/.test(String(n)) && Number.isSafeInteger(Number(n));
const seed = () => process.env.VAULT_MASTER_KEY || process.env.FLOWS_VAULT_KEY;
const scopes = ['read','run','write',...[
  'harness/brief','harness/delegate','harness/delegate-progress',
  'harness/sop-list','harness/sop-get','harness/sop-propose',
  'harness/brain-search','harness/memory-list','harness/memory-update',
  'harness/routines','harness/detectors','harness/approvals','harness/payouts',
  'crm/tasks','crm/contacts','crm/payments','crm/conversations','field/board','field/job',
].map(x=>'tool:'+x)];
export const goalsEnabled = () => process.env.HARNESS_GOALS === '1' && config.harness.runtime;
function readiness() {
  if (!goalsEnabled() || !['brief','worklog','policy','keys','org','delegate','tab'].every(k=>config.harness[k]) ||
      !process.env.HARNESS_SIGNING_KEY) return 'missing_runtime';
  if (!seed() || Buffer.byteLength(seed()) < 32) return 'missing_vault';
  return null;
}
function binding(ws,pid,kid,model) {
  const secret=seed();
  if (!secret || Buffer.byteLength(secret)<32) fail('missing_vault');
  return {workspaceId:ws,connector:'harness-planner-'+pid+'-'+kid+'-'+model,
    keyBuf:crypto.createHash('sha256').update(secret).digest()};
}
function sensitive(text) {
  return screenContent('',text).quarantined || /\b(?:rh_|sk-|AIza|ghp_|Bearer\s)[\w.-]{12,}|(?:token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/i.test(text);
}
async function ownerScope(auth,pid) {
  requireControlOwner(auth);
  const ws=Number(auth.workspace.id), uid=Number(auth.user.id);
  if (!goalsEnabled() || !validId(pid) || !await one(`SELECT p.id FROM projects p JOIN users u ON u.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.id=? AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL`,[ws,pid,uid])) fail('not_found');
  return [ws,Number(pid),uid];
}
async function transaction(fn) {
  const db=await getPool().getConnection();
  try {
    await db.beginTransaction();
    const out=await fn(async(sql,args)=>(await db.query(sql,args))[0]);
    await db.commit();
    return out;
  } catch(e) { await db.rollback(); throw e; }
  finally {db.release();}
}
function audit([ws,pid,uid],state,action,keyId,goalId=null,extra={}) {
  return writeEntry({workspaceId:ws,projectId:pid,tool:'harness/goal',state,
    actor:{kind:goalId?'api-key':'session',user_id:uid,key_id:keyId},
    request:{goal_id:goalId,action},summary:'Owner goal · '+action,
    verified:{verified:[],not_checked:['Business operations have separate receipts']},...extra});
}
const connectorSql='SELECT * FROM harness_goal_connections WHERE workspace_id=? AND project_id=? FOR UPDATE';
export async function saveConnection(auth,pid,body) {
  const scope=await ownerScope(auth,pid);
  const [ws,project,uid]=scope;
  const error=readiness(); if(error) fail(error);
  const {PLANNER_MODELS}=await import('./model-planner.js');
  const choice=PLANNER_MODELS.find(x=>x.model===body.model);
  if (!choice || body.consent!=='yes' || typeof body.api_key!=='string' || !/^[!-~]{16,512}$/.test(body.api_key)) fail('settings');
  if (!/^\d{1,5}(?:\.\d{1,2})?$/.test(String(body.cap)) || !(Number(body.cap)>0) || Number(body.cap)>10000) fail('settings');
  const cap=parseSpendLimit(body.cap);
  await audit(scope,'intent','connect',null);
  const id=await transaction(async sql=>{
    const [prev]=await sql(connectorSql,[ws,project]);
    if (Number(prev?.revision||0)!==Number(body.revision||0)) fail('changed');
    if (prev) await sql('UPDATE api_keys SET revoked_at=NOW() WHERE workspace_id=? AND id=?',[ws,prev.api_key_id]);
    // Dedicated, non-exportable identity. No bearer secret is issued to the client or model.
    const key=await sql(`INSERT INTO api_keys (workspace_id,created_by,name,prefix,key_hash,rate_per_min,scopes,max_spend_usd_month,is_master)
      VALUES (?,?,?,?,?,60,?,?,0)`,[ws,uid,'Project '+project+' · owner goals','internal',hashKey(crypto.randomUUID()),JSON.stringify(scopes),cap]);
    const kid=Number(key.insertId);
    const credential=encryptTenantSecret({...binding(ws,project,kid,choice.model),plaintext:body.api_key,kid:'goal1'});
    await sql(`INSERT INTO harness_goal_connections (workspace_id,project_id,user_id,api_key_id,provider,model,credential)
      VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),api_key_id=VALUES(api_key_id),
      provider=VALUES(provider),model=VALUES(model),credential=VALUES(credential),revision=revision+1`,
      [ws,project,uid,kid,choice.provider,choice.model,credential]);
    return kid;
  });
  await audit(scope,'written','connected',id);
}
export async function disconnect(auth,pid,revision) {
  const scope=await ownerScope(auth,pid);
  const [ws,project]=scope;
  const keyId=await transaction(async sql=>{
    const [prev]=await sql(connectorSql,[ws,project]);
    if(!prev || Number(prev.revision)!==Number(revision)) fail('changed');
    await sql('UPDATE api_keys SET revoked_at=NOW() WHERE workspace_id=? AND id=?',[ws,prev.api_key_id]);
    await sql('UPDATE harness_goal_connections SET credential=NULL,revision=revision+1 WHERE workspace_id=? AND project_id=?',[ws,project]);
    return prev.api_key_id;
  });
  await audit(scope,'written','disconnected',keyId);
}
export async function submitGoal(auth,pid,body) {
  const scope=await ownerScope(auth,pid);
  const [ws,project,uid]=scope;
  const error=readiness(); if(error) fail(error);
  const goal=typeof body.goal==='string'?body.goal.trim():'';
  if (!goal || goal.length>2000 || !validId(body.contact_id) || !/^[a-f0-9-]{36}$/.test(body.request_id) || sensitive(goal)) fail('invalid_goal');
  const contact=Number(body.contact_id);
  const args=[ws,project];
  if (!await one('SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=? AND merged_into_id IS NULL AND deleted_at IS NULL',[...args,contact])) fail('contact_missing');
  await audit(scope,'intent','requested',null);
  return transaction(async sql=>{
    const [link]=await sql(connectorSql,args);
    if(!link?.credential || Number(link.user_id)!==uid || Number(link.revision)!==Number(body.revision)) fail('changed');
    const [prior]=await sql('SELECT id,goal,contact_id,user_id FROM harness_goals WHERE workspace_id=? AND project_id=? AND request_id=?',[...args,body.request_id]);
    if(prior) {
      if(prior.goal!==goal || Number(prior.contact_id)!==contact || Number(prior.user_id)!==uid) fail('request_id_conflict');
      return Number(prior.id);
    }
    const out=await sql(`INSERT INTO harness_goals (workspace_id,project_id,user_id,api_key_id,contact_id,request_id,revision,goal)
      VALUES (?,?,?,?,?,?,?,?)`,[...args,uid,link.api_key_id,contact,body.request_id,link.revision,goal]);
    const id=Number(out.insertId);
    await sql("INSERT INTO jobs (workspace_id,type,payload,run_after) VALUES (?,'harness_plan_goal',?,NOW())",[ws,JSON.stringify({project_id:project,goal_id:id})]);
    return id;
  });
}
export async function goalPanel(auth,pid,search='') {
  const [ws,project,uid]=await ownerScope(auth,pid);
  const params=[ws,project];
  const connection=await one(`SELECT c.model,c.revision,c.api_key_id,k.max_spend_usd_month,
    (c.credential IS NOT NULL AND k.revoked_at IS NULL AND k.id IS NOT NULL AND c.user_id=?) AS connected
    FROM harness_goal_connections c LEFT JOIN api_keys k ON k.workspace_id=c.workspace_id AND k.id=c.api_key_id
    WHERE c.workspace_id=? AND c.project_id=?`,[uid,...params]);
  const {PLANNER_MODELS}=await import('./model-planner.js');
  const contacts=connection?.connected?await q(`SELECT id,name FROM crm_contacts WHERE workspace_id=? AND project_id=?
    AND merged_into_id IS NULL AND deleted_at IS NULL AND LOCATE(?,name)>0 ORDER BY name,id LIMIT 101`,[...params,String(search||'').trim().slice(0,100)]):[];
  const goals=await q(`SELECT g.id,g.status,g.reason,g.clarification,g.run_id,g.goal,g.created_at,r.status AS run_status,
    g.plan_json,s.state AS billing,s.actual_usd,s.estimated_usd
    FROM harness_goals g LEFT JOIN harness_delegated_runs r ON r.id=g.run_id AND r.workspace_id=g.workspace_id AND r.project_id=g.project_id
    LEFT JOIN spend_reservations s ON s.workspace_id=g.workspace_id AND s.id=g.reservation_id
    WHERE g.workspace_id=? AND g.project_id=? AND g.user_id=? ORDER BY g.id DESC LIMIT 8`,[...params,uid]);
  const recent=goals.map(({plan_json,...row})=>{
    let titles=[];
    try { titles=JSON.parse(plan_json)?.tasks?.map(t=>t.title)||[]; } catch { /* status and receipts remain available */ }
    return {...row,titles};
  });
  return {connection,contacts,goals:recent,search,models:PLANNER_MODELS,problem:readiness(),requestId:crypto.randomUUID()};
}

const later = () => ({done:false,next:new Date(Date.now()+30000)});
const done = result => ({done:true,result});
const digest = obj => crypto.createHash('sha256').update(canonical(obj)).digest('hex');

async function selectedContext(ws,pid,cid,version) {
  const {getConstitution}=await import('./constitution.js');
  const {record,version:current}=await getConstitution(ws,pid);
  if(Number(current)!==Number(version)) fail('context_changed');
  const scope=[ws,pid,cid];
  const contact=await one(`SELECT id,name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND id=?
    AND merged_into_id IS NULL AND deleted_at IS NULL`,scope);
  if(!contact) fail('contact_missing');
  const rows=async sql=>(await q(sql,scope)).map(r=>({...r,id:Number(r.id)}));
  const jobs=await rows(`SELECT id,address FROM field_jobs WHERE workspace_id=? AND project_id=? AND contact_id=?
    AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id DESC LIMIT 30`);
  const conversations=await rows(`SELECT id,channel FROM crm_conversations WHERE workspace_id=? AND project_id=?
    AND contact_id=? ORDER BY id DESC LIMIT 20`);
  const invoices=await rows(`SELECT id,DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM crm_documents
    WHERE workspace_id=? AND project_id=? AND contact_id=? AND kind='invoice' AND status IN ('issued','partial')
    AND due_date<CURRENT_DATE AND total_cents>paid_cents+COALESCE(credited_cents,0) ORDER BY id DESC LIMIT 20`);
  const templates=(await q(`SELECT id,name,revision FROM crm_estimate_templates WHERE workspace_id=? AND project_id=?
    AND archived_at IS NULL AND kind IN ('estimate','both') ORDER BY id LIMIT 60`,[ws,pid]))
    .map(t=>({...t,id:Number(t.id),revision:Number(t.revision)}));
  const sops=config.harness.sops?(await (await import('./sops.js')).listSops(ws,pid))
    .map(t=>({slug:t.slug,version:Number(t.version)})).sort((a,b)=>a.slug.localeCompare(b.slug)):[];
  const context={brief:{standing_rules:record.standing_rules||[],services:record.services||[],
    constitution_version:Number(current),today:new Date().toISOString().slice(0,10)},
    contact:{id:cid,name:contact.name},jobs,conversations,invoices,templates,sops};
  if(sensitive(JSON.stringify(context))) fail('planner_request');
  return context;
}

async function authorized(g,steps=[]) {
  const ws=Number(g.workspace_id),pid=Number(g.project_id),kid=Number(g.api_key_id);
  const link=await one(`SELECT credential,provider,model FROM harness_goal_connections
    WHERE workspace_id=? AND project_id=? AND api_key_id=? AND user_id=? AND revision=?`,[ws,pid,kid,g.user_id,g.revision]);
  if(!link?.credential) fail('authority_revoked');
  const actor={kind:'api-key',user_id:Number(g.user_id),api_key_id:kid,role_id:null};
  const auth=await checkWorkerAccess(ws,actor,steps);
  if(auth.user.role!=='owner' || Number(auth.apiKey.is_master) || !(Number(auth.apiKey.max_spend_usd_month)>0)) fail('authority_revoked');
  for(const tool of ['harness/goal','harness/delegate']) {
    await assertHarnessActive({workspaceId:ws,projectId:pid,apiKeyId:kid,tool,startedAt:g.created_at});
  }
  return {link,auth};
}

async function advanceGoal(ids,ctx,planFn) {
  const [ws,pid,id]=ids;
  const g=await one('SELECT * FROM harness_goals WHERE workspace_id=? AND project_id=? AND id=?',ids);
  if(!g || !['queued','planning','planned'].includes(g.status)) return done({skipped:'closed'});
  const scope=[ws,pid,Number(g.user_id)],kid=Number(g.api_key_id),cid=Number(g.contact_id);
  const update=(fields,args=[])=>q(`UPDATE harness_goals SET ${fields} WHERE workspace_id=? AND project_id=? AND id=?
    AND status IN ('queued','planning','planned')`,[...args,...ids]);
  const record=(state,action,extra)=>audit(scope,state,action,kid,id,extra);
  async function block(code,clarification=null) {
    const out=await update("status='blocked',reason=?,clarification=?",[code,clarification]);
    if(!out.affectedRows) {
      const linked=await one("SELECT run_id FROM harness_goals WHERE workspace_id=? AND project_id=? AND id=? AND status='delegated'",ids);
      if(linked?.run_id) return done({run_id:linked.run_id,review_required:true});
    }
    await record('refused',code,{callCount:0});
    return done({blocked:code});
  }
  // A replay after a crash must not call a potentially billable API twice.
  if(g.status==='planning') {
    if(g.reservation_id) await markSpendUncertain(g.reservation_id);
    return block('check_provider');
  }
  let reservation,called=false,settled=false;
  try {
    const {link,auth}=await authorized(g);
    const {runTool}=await import('../api/tools.js');
    const planner=await import('./model-planner.js');
    const args={project:pid,session:'goal-'+id};
    const read=await runTool({auth,toolkit:'harness',slug:'brief',args});
    if(read.status!==200 || !read.body?.brief_receipt) fail('brief_unavailable');
    const version=read.body.brief.snapshot.constitution_version;
    const snapshot=await selectedContext(ws,pid,cid,version);
    const model={provider:link.provider,model:link.model};
    const input={...model,goal:g.goal,context:snapshot};
    const vault=binding(ws,pid,kid,link.model);
    const {plaintext:apiKey}=decryptTenantSecret({...vault,keyring:{goal1:vault.keyBuf},envelope:link.credential});
    let plan;
    if(g.status==='queued') {
      if(await one(`SELECT id FROM harness_delegated_runs WHERE workspace_id=? AND project_id=?
        AND status IN ('running','waiting','evaluating') LIMIT 1`,[ws,pid])) return later();
      const estimateUsd=planner.maxPlannerCostUsd(input);
      await record('intent','planning',{request:{goal_id:id,contact_id:cid,...model,context_hash:digest(snapshot),estimateUsd}});
      await authorized(g);
      if(ctx.signal?.aborted || ctx.shutdown?.aborted) return later();
      reservation=await reserveSpend({workspaceId:ws,provider:link.provider,endpoint:'harness/goal',
        estimateUsd,apiKeyId:kid,idempotencyKey:'goal-'+pid+'-'+id});
      await update("status='planning',reservation_id=?",[reservation.id]);
      called=true;
      const proposal=await (planFn||planner.planGoal)({...input,apiKey,signal:ctx.signal});
      const actualUsd=planner.plannerCostUsd({...model,usage:proposal.usage});
      await settleSpend(reservation.id,{actualUsd});
      settled=true;
      await record('read','planned',{costUsd:actualUsd,tokenCount:proposal.usage.input+proposal.usage.output,
        response:{goal_id:id,...model,usage:proposal.usage}});
      if(actualUsd>estimateUsd) fail('planner_usage');
      const checked=planner.checkedPlan(JSON.stringify({tasks:proposal.tasks,blocked:proposal.blocked}),input,apiKey);
      if(checked.blocked) return block('clarify',checked.blocked);
      plan={context_hash:digest(snapshot),tasks:checked.tasks};
      await update("status='planned',plan_json=?",[JSON.stringify(plan)]);
    } else plan=JSON.parse(g.plan_json);
    if(ctx.signal?.aborted || ctx.shutdown?.aborted) return later();
    if(plan.context_hash!==digest(await selectedContext(ws,pid,cid,version))) fail('context_changed');
    const {tasks}=planner.checkedPlan(JSON.stringify({tasks:plan.tasks,blocked:null}),input,apiKey);
    const refreshed=await authorized(g,tasks);
    const out=await runTool({auth:{...refreshed.auth,ownerGoalId:id},toolkit:'harness',slug:'delegate',
      args:{...args,action:'create',run:true,brief_receipt:read.body.brief_receipt,
        params:{request_id:'goal-'+g.request_id,goal:g.goal,tool_families:['crm','harness'],tasks}}});
    if(['project_run_active','submission_busy'].includes(out.body?.code)) return later();
    const run=out.body?.run;
    if(out.status!==200 || !run?.managed || !validId(run.id)) fail('delegate_refused');
    return done({run_id:run.id});
  } catch(e) {
    if(reservation && !settled) {
      if(called) await markSpendUncertain(reservation.id);
      else await releaseSpend(reservation.id,{reason:'Planner never started'});
    }
    if(e.code==='harness_paused' && e.permanent===false && (!called || settled)) return later();
    const known=['authority_revoked','context_changed','contact_missing','brief_unavailable','planner_request',
      'planner_credentials','planner_model','planner_invalid','planner_usage','planner_rejected','cap_reached',
      'global_cap_reached','delegate_refused','harness_paused','spend_request_exists','planner_timeout','planner_unavailable'];
    const code=known.includes(e.code)?e.code:called&&!settled?'check_provider':'goal_interrupted';
    return block(code);
  }
}

export async function goalWorker(job,ctx={},planFn) {
  const ids=[job.workspace_id,job.payload?.project_id,job.payload?.goal_id];
  if(!ids.every(validId)) return done({skipped:'bad_scope'});
  if(readiness() || ctx.signal?.aborted || ctx.shutdown?.aborted) return later();
  const lock=await withAdvisoryLock('harness-goal:'+ids[0]+':'+ids[1],()=>advanceGoal(ids.map(Number),ctx,planFn),{waitSeconds:0});
  return lock.acquired?lock.value:later();
}
registerJob('harness_plan_goal',(job,ctx)=>goalWorker(job,ctx));
