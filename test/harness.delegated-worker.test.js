import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_RUNTIME = process.env.HARNESS_KEYS = process.env.HARNESS_ORG = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_DELEGATE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w5';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey } = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const D = await import('../src/harness/delegation.js');
let seq = 0;
async function tenant() {
  seq += 1;
  const email = `w5d-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `W5D Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w5d-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes = ['read', 'run', 'write','toolkit:harness','toolkit:crm']) => {
  const k = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w5d test', scopes,maxSpendUsdMonth:10 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes, apiKeyId: k.id, apiKey: row }, keyId: k.id };
};

const { managedWorker } = await import('../src/harness/delegated-worker.js');
before(async () => assert.ok(ok, 'isolated test database required'));
after(async () => closePool());
beforeEach(async () => resetTables());

async function fixture(custom = null) {
  const t = await tenant();
  const {auth} = await keyAuth(t);
  const project = t.projectId;
  const ws = t.workspaceId;
  const contact_id = Number((await q("INSERT INTO crm_contacts (workspace_id,project_id,name,phone) VALUES (?,?, 'Sam','8595550111')",[ws,project])).insertId);
  const conversation_id = Number((await q("INSERT INTO crm_conversations (workspace_id,project_id,contact_id,channel) VALUES (?,?,?,'sms')",[ws,project,contact_id])).insertId);
  const tasks = custom ? await custom(contact_id,{ws,project,conversation_id}) : [
    {operation:'crm/tasks.create',title:'Call Sam',contact_id,due_date:'2027-01-08'},
    {operation:'crm/conversations.draft',title:'Prepare follow-up',conversation_id,body:'Is Friday a good time?'}
  ];
  const call = (slug,args) => runTool({auth,toolkit:'harness',slug,args:{project,...args}});
  const brief = await call('brief',{});
  assert.ok(brief.body?.brief_receipt, String(brief.body?.error));
  const created = await call('delegate',{run:true,action:'create',brief_receipt:brief.body.brief_receipt,params:{goal:'Follow up',checklist:tasks,tool_families:['crm']}});
  assert.ok(created.body?.run?.managed,JSON.stringify(created.body).slice(0,500));
  const run = created.body.run;
  const job = await one("SELECT * FROM jobs WHERE workspace_id=? AND type='harness_delegate_step'",[ws]);
  if (typeof job.payload === 'string') job.payload = JSON.parse(job.payload);
  return {ws,project,auth,run,job,call,read:()=>D.getRun(ws,run.id,project)};
}

test('managed workflow survives delivery boundaries, verifies CRM rows and never replays completed actions', async () => {
  const {ws,project,run,job,call,read} = await fixture();
  assert.equal(run.request,'Follow up');
  assert.equal(run.items[0].title,'Call Sam');
  assert.equal((await call('delegate-progress',{params:{run_id:run.id}})).body.run.id,run.id);
  assert.equal(await D.getRun(ws,run.id,project+1000),null);
  const first = await managedWorker(job);
  assert.equal(first.done,false,JSON.stringify(first));
  const partial = await read();
  assert.equal(partial.items[0].evidence?.verified,true,JSON.stringify(partial.result));
  assert.equal(partial.items[1].status,'pending');
  const second = await managedWorker(job);
  assert.equal(second.done,false,JSON.stringify(second));
  const last = await managedWorker(job);
  assert.equal(last.result?.verified,2,JSON.stringify(last));
  assert.equal((await read()).status,'completed');
  assert.equal((await managedWorker(job)).result.skipped,'inactive');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_tasks WHERE workspace_id=? AND project_id=?',[ws,project])).n),1);
  assert.equal((await one('SELECT status FROM crm_messages WHERE workspace_id=? AND project_id=?',[ws,project])).status,'draft');
});

test('a revoked key cannot continue a queued run',async () => {
  const {ws,project,auth,job,read} = await fixture();
  await q('UPDATE api_keys SET revoked_at=NOW() WHERE workspace_id=? AND id=?',[ws,auth.apiKeyId]);
  assert.equal((await managedWorker(job)).result.code,'authority_revoked');
  assert.equal((await read()).status,'stopped');
  assert.equal(await one('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=?',[ws,project]),null);
});

test('owner pause parks a queued task; stop invalidates it before side effects',async () => {
  const {changeControl} = await import('../src/harness/controls.js');
  const {ws,project,auth,job,read,run} = await fixture();
  const owner = {kind:'session',user:auth.user,workspace:auth.workspace};
  await changeControl(owner,project,{kind:'run',target:run.id,mode:'pause'});
  assert.equal((await managedWorker(job)).done,false);
  assert.equal((await read()).items[0].status,'pending');
  await changeControl(owner,project,{kind:'run',target:run.id,mode:'stop'});
  assert.equal((await managedWorker(job)).result.skipped,'inactive');
  assert.equal((await read()).status,'stopped');
  assert.equal(await one('SELECT id FROM crm_tasks WHERE workspace_id=? AND project_id=?',[ws,project]),null);
});

test('new job waits for its owner and verifies the approved job against the correct contact',async () => {
  const {getApproval,executeApproval} = await import('../src/harness/policy.js');
  const {ws,project,auth,job,read} = await fixture(contact_id => [{title:'Open job',operation:'crm/contacts.new-job',contact_id,address:'12 Main St'}]);
  const pending = await managedWorker(job);
  assert.equal(pending.done,false,JSON.stringify(pending));
  const item = (await read()).items[0];
  assert.equal(item.status,'in_progress');
  assert.ok(item.evidence?.approval_id);
  const approval = await getApproval(ws,item.evidence.approval_id);
  assert.equal(approval.status,'pending');
  assert.equal((await managedWorker(job)).done,false);
  assert.equal(await one('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=?',[ws,project]),null);
  const owner = {kind:'session',user:auth.user,workspace:auth.workspace};
  await executeApproval(ws,approval.id,{auth:owner,projectId:project,reviewHash:approval.review_hash});
  const verified = await managedWorker(job);
  assert.equal(verified.done,false,JSON.stringify(verified));
  assert.equal((await managedWorker(job)).result.verified,1);
  assert.equal((await read()).items[0].evidence.verified,true);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE workspace_id=? AND project_id=?',[ws,project])).n),1);
});

test('strict manual checklist requires scoped ordered evidence, wake consumes a real SQL job envelope', async () => {
  const t = await tenant();
  const {auth} = await keyAuth(t);
  const ws = t.workspaceId, projectId = t.projectId;
  const actor = {kind:'api-key', user_id:t.userId, api_key_id:auth.apiKeyId};
  const run = await D.createRun(ws,{projectId,actor,request:'Inspect documents',tasks:['Check file','Record finding']});
  const progress = (patch) => D.updateProgress(ws,run.id,{projectId,actor,status:'done',ordinal:0,...patch});
  await assert.rejects(progress({projectId:projectId+1}),{code:'not_found'});
  await assert.rejects(progress({actor:{...actor,api_key_id:auth.apiKeyId+1}}),{code:'not_found'});
  await assert.rejects(progress({ordinal:1}),{code:'out_of_order'});
  await assert.rejects(progress({}),{code:'evidence_required'});
  const changed = await progress({evidence:{verified:true,source:'forged'}});
  assert.equal(changed.items[0].evidence.verified,false);
  const waiting = await D.requestWait(ws,run.id,{projectId,actor,seconds:30});
  const job = {workspace_id:ws,id:waiting.wake_job_id,payload:{project_id:projectId,run_id:run.id}};
  await q('UPDATE harness_delegated_runs SET wait_until=NOW()-INTERVAL 1 MINUTE WHERE workspace_id=? AND project_id=? AND id=?',[ws,projectId,run.id]);
  assert.equal((await D.harnessDelegateWakeHandler({...job,workspace_id:ws+1})).result.skipped,'run_not_found');
  assert.equal((await D.harnessDelegateWakeHandler(job)).result.woke,run.id);
  await progress({ordinal:1,evidence:{record:'caller-provided'}});
  const report = await D.completeRun(ws,run.id,{projectId,actor,summary:'Reported by caller'});
  assert.equal(report.status,'reported');
  assert.equal(report.result.verified,false);
  assert.equal(report.sop_proposal_id,null);
});

test('leased SQL queue advances and finishes an unattended task on separate ticks', async () => {
  const {tick} = await import('../src/jobs.js');
  const {job,ws,read} = await fixture(contact_id => [{title:'Inspect roof',operation:'crm/tasks.create',contact_id}]);
  for (let i=0; i<2; i++) {
    await q("UPDATE jobs SET run_after=NOW()-INTERVAL 1 MINUTE WHERE id=? AND workspace_id=?",[job.id,ws]);
    const result = await tick({limit:1});
    assert.equal(result.failed,0);
    assert.equal(i === 0 ? result.requeued : result.done,1,JSON.stringify(result));
  }
  assert.equal((await read()).status,'completed');
  assert.equal((await one('SELECT state FROM jobs WHERE id=? AND workspace_id=?',[job.id,ws])).state,'done');
});

test('managed estimate stays a draft with catalog-derived cents on the right job', async () => {
  const {ws,project,auth,job,read} = await fixture(async (contact_id,{ws,project}) => {
    const field_job_id = Number((await q("INSERT INTO field_jobs (workspace_id,project_id,job_code,status,company,contact_id) VALUES (?,?,'26-01','Needs Bid','Sam',?)",[ws,project,contact_id])).insertId);
    const template_id = Number((await q('INSERT INTO crm_estimate_templates (workspace_id,project_id,name,`lines`) VALUES (?,?,?,?)',
      [ws,project,'Repair',JSON.stringify([{description:'Repair',unit:'each',quantity:2,unit_price_cents:12500,taxable:false}])])).insertId);
    return [{title:'Roof repair',operation:'crm/payments.create-document',contact_id,field_job_id,template_id,template_revision:1}];
  });
  const pending = await managedWorker(job);
  const item = (await read()).items[0];
  assert.ok(item.evidence?.approval_id,JSON.stringify(pending));
  const {getApproval,executeApproval} = await import('../src/harness/policy.js');
  const approval = await getApproval(ws,item.evidence.approval_id);
  const owner = {kind:'session',user:auth.user,workspace:auth.workspace};
  await executeApproval(ws,approval.id,{auth:owner,projectId:project,reviewHash:approval.review_hash});
  const outcome = await managedWorker(job);
  assert.equal((await read()).items[0].evidence.verified,true,JSON.stringify(outcome));
  const doc = await one("SELECT status,total_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='estimate'",[ws,project]);
  assert.equal(doc.status,'draft');
  assert.equal(Number(doc.total_cents),25000);
});

test('invoice paid before dispatch leaves no reminder',async () => {
  const {ws,project,job} = await fixture(async (contact_id,{ws,project,conversation_id}) => {
    const invoice_id = Number((await q("INSERT INTO crm_documents (workspace_id,project_id,contact_id,kind,status,due_date,total_cents,paid_cents) VALUES (?,?,?,'invoice','paid',DATE_SUB(CURRENT_DATE,INTERVAL 1 DAY),100,100)",[ws,project,contact_id])).insertId);
    return [{title:'Follow-up',operation:'crm/conversations.draft',conversation_id,invoice_id,body:'Checking in'}];
  });
  const outcome = await managedWorker(job);
  assert.equal(outcome.result?.code,'invoice_not_overdue_for_contact',JSON.stringify(outcome));
  assert.equal(await one('SELECT id FROM crm_messages WHERE workspace_id=? AND project_id=?',[ws,project]),null);
});

test('a retried managed request returns its original run and mismatched reuse never creates a second job',async () => {
  const t = await tenant();
  const {auth} = await keyAuth(t);
  const call = args => runTool({auth,toolkit:'harness',slug:'delegate',args:{...args,project:t.projectId}});
  const brief = await runTool({auth,toolkit:'harness',slug:'brief',args:{project:t.projectId}});
  const params = {goal:'Prepare',request_id:'work-2026-12-17-01',tool_families:['crm'],
    tasks:[{operation:'crm/tasks.create',title:'Inspect',contact_id:1}]};
  const args = {run:true,action:'create',brief_receipt:brief.body.brief_receipt,params};
  const a = await call(args);
  const b = await call(args);
  assert.ok(a.body?.run?.id);
  assert.equal(b.body?.run?.id,a.body.run.id);
  const changed = await call({...args,params:{...params,goal:'Replace'}});
  assert.equal(changed.body.code,'request_id_conflict');
  const rows = await q("SELECT id FROM jobs WHERE workspace_id=? AND type='harness_delegate_step'",[t.workspaceId]);
  assert.equal(rows.length,1);
});
