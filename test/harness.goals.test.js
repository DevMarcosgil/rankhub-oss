import {test, before, after, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
for (const flag of ['TAB','RUNTIME','GOALS','BRIEF','WORKLOG','POLICY','KEYS','ORG','DELEGATE','SOPS']) process.env['HARNESS_'+flag]='1';
process.env.ROS_FULL_SUITE='1';
process.env.HARNESS_SIGNING_KEY='planner-test-only';
process.env.VAULT_MASTER_KEY=randomUUID();
const {dbAvailable,resetTables,createBrowser}=await import('./helpers.js');
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {goalWorker,submitGoal,saveConnection,disconnect,goalPanel}=await import('../src/harness/goals.js');
const {PLANNER_MODELS,planGoal}=await import('../src/harness/model-planner.js');
const {managedWorker}=await import('../src/harness/delegated-worker.js');
const {changeControl}=await import('../src/harness/controls.js');
const {getRun}=await import('../src/harness/delegation.js');
let app;
const key='test-provider-'+randomUUID();
const settings={model:PLANNER_MODELS[0].model,api_key:key,cap:'10.00',consent:'yes'};
before(async()=>{assert.ok(await dbAvailable());app=await buildApp({logger:false});});
beforeEach(resetTables);
after(async()=>{await app?.close();await closePool();});
async function fixture() {
  const {workspaceId:ws,userId:uid}=await createWorkspaceWithOwner({email:'w'+randomUUID()+'@example.com',password:'longenough123',workspaceName:'Contractor',plan:'agency'});
  await setWorkspaceApps(ws,['seo','crm','field','books','concierge','pm']);
  const pid=Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Central','demo.example')",[ws])).insertId);
  const cid=Number((await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Pat')",[ws,pid])).insertId);
  const owner={kind:'session',workspace:{id:ws},user:{id:uid,role:'owner'}};
  const browser=createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:ws,sv:0,exp:Date.now()+600000})});
  const request={goal:'Create a task to inspect the roof',contact_id:cid,request_id:randomUUID(),revision:1};
  return {ws,uid,pid,cid,owner,browser,request};
}
async function job(ws,type) {
  const row=await one('SELECT * FROM jobs WHERE workspace_id=? AND type=? ORDER BY id DESC LIMIT 1',[ws,type]);
  assert.ok(row,type);
  if(typeof row.payload==='string')row.payload=JSON.parse(row.payload);
  return row;
}
test('both screens share one real connection and goal. A paid plan yields one verified task across repeated deliveries',async()=>{
  const {ws,pid,cid,browser,request,owner}=await fixture();
  const saved=await browser.post('/harness/goal?project='+pid,{...settings,mode:'connect'});
  assert.equal(saved.statusCode,303);
  assert.doesNotMatch(saved.headers.location,/error/);
  const page=await browser.get('/ros/harness?project='+pid);
  assert.match(page.body,/Give your AI a job/);
  assert.ok(!page.body.includes(key));
  const submitted=await browser.post('/ros/harness/goal?project='+pid,{...request,mode:'submit'});
  assert.equal(submitted.statusCode,303);
  assert.doesNotMatch(submitted.headers.location,/error/);
  const id=await submitGoal(owner,pid,request);
  const task=await job(ws,'harness_plan_goal');
  assert.equal(Number(task.payload.goal_id),id);
  assert.ok(!JSON.stringify(task.payload).includes('inspect'));
  let calls=0;
  const plan=async input=>{
    calls++;
    assert.equal(input.apiKey,key);
    assert.equal(input.context.contact.id,cid);
    assert.ok(!JSON.stringify(input.context).includes(key));
    return planGoal(input,async(url,opts)=>{
      assert.equal(url,'https://api.openai.com/v1/responses');
      assert.ok(!opts.body.includes(key));
      const text=JSON.stringify({tasks:[{title:'Inspect the roof',operation:'crm/tasks.create',contact_id:cid}],blocked:''});
      return new Response(JSON.stringify({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}],
        usage:{input_tokens:400,output_tokens:65}}),{headers:{'content-type':'application/json'}});
    });
  };
  const result=await goalWorker(task,{},plan);
  assert.ok(result.result?.run_id,JSON.stringify(result));
  await goalWorker(task,{},plan);
  assert.equal(calls,1);
  const work=await job(ws,'harness_delegate_step');
  await managedWorker(work);await managedWorker(work);
  const run=await getRun(ws,result.result.run_id,pid);
  assert.equal(run.status,'completed',JSON.stringify(run.result));
  assert.equal(run.items[0].evidence.verified,true);
  const records=await q('SELECT title FROM crm_tasks WHERE workspace_id=? AND project_id=?',[ws,pid]);
  assert.deepEqual(records.map(x=>x.title),['Inspect the roof']);
  const usage=await one("SELECT COUNT(*) n FROM spend_reservations WHERE workspace_id=? AND state='settled'",[ws]);
  assert.equal(Number(usage.n),1);
  const classic=await browser.get('/harness?project='+pid);
  assert.equal(classic.statusCode,200);
  assert.match(classic.body,/Verified complete/);
  assert.match(classic.body,/Inspect the roof/);
  for(const prefix of ['','/ros']) {
    const download=await browser.get(prefix+'/harness/export?project='+pid);
    assert.equal(download.statusCode,200);
    assert.match(download.headers['cache-control'],/no-store/);
    assert.match(download.headers['content-disposition'],/attachment/);
    assert.equal(download.json().chain.ok,true);
    assert.ok(!download.body.includes(key));
    assert.equal((await browser.get(prefix+'/harness/export?project='+(pid+111))).statusCode,404);
  }
  for(const table of ['harness_work_log','harness_goal_connections','harness_goals','jobs']) {
    const rows=await q('SELECT * FROM '+table+' WHERE workspace_id=?',[ws]);
    assert.ok(!JSON.stringify(rows).includes(key),table);
  }
});
test('direct owner, project, contact and submission binding are mandatory',async()=>{
  const {owner,pid,cid,request}=await fixture();
  const other=await fixture();
  for(const auth of [{...owner,kind:'api-key'},{...owner,internal:true},{...owner,user:{...owner.user,role:'admin'}},other.owner]) {
    await assert.rejects(saveConnection(auth,pid,settings));
  }
  await saveConnection(owner,pid,settings);
  await assert.rejects(submitGoal(owner,pid,{...request,contact_id:other.cid}));
  await assert.rejects(submitGoal(owner,pid,{...request,goal:'password=donotstore'}));
  await submitGoal(owner,pid,request);
  await assert.rejects(submitGoal(owner,pid,{...request,goal:'Something different'}));
  assert.equal(Number((await goalPanel(owner,pid)).contacts[0].id),cid);
});
test('both shells issue a free-only named tool key, refusing blank scopes, missing caps and invalid names',async()=>{
  const {ws,pid,browser}=await fixture();
  const input={name:'Inspection assistant',scopes:['read','run','write'],max_spend_usd_month:'0',
    tools:['harness/brief','crm/tasks']};
  for(const prefix of ['','/ros']) {
    const url=prefix+'/harness/keys?project='+pid;
    for(const invalid of [{tools:[]},{max_spend_usd_month:''},{tools:['crm/made-up']}]) {
      const err=await browser.post(url,{...input,...invalid});
      assert.equal(err.statusCode,303);
      assert.match(err.headers.location,/error=/);
    }
    const out=await browser.post(url,input);
    assert.equal(out.statusCode,200);
    assert.ok(out.body.includes('crm/tasks'));
    assert.ok(!out.body.includes('Create / rotate the master key'));
  }
  const rows=await q('SELECT scopes,max_spend_usd_month FROM api_keys WHERE workspace_id=?',[ws]);
  assert.equal(rows.length,2);
  for(const row of rows) {
    assert.equal(Number(row.max_spend_usd_month),0);
    assert.deepEqual(Array.isArray(row.scopes)?row.scopes:JSON.parse(row.scopes),['read','run','write','tool:harness/brief','tool:crm/tasks']);
  }
});
test('pause holds work, disconnect revokes queued authority',async()=>{
  const {ws,pid,owner,request}=await fixture();
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,request);
  const task=await job(ws,'harness_plan_goal');
  await changeControl(owner,pid,{kind:'all',target:'',mode:'pause'});
  let calls=0;
  const plan=async()=>{calls++;throw new Error('must not call');};
  assert.equal((await goalWorker(task,{},plan)).done,false);
  await disconnect(owner,pid,1);
  assert.equal((await goalWorker(task,{},plan)).done,true);
  assert.equal(calls,0);
});
test('ambiguous provider interruption is not retried, keeps a spending hold and exposes no provider error',async()=>{
  const {ws,pid,owner,request}=await fixture();
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,request);
  const task=await job(ws,'harness_plan_goal');
  let calls=0;
  const plan=async()=>{calls++;throw new Error(key);};
  await goalWorker(task,{},plan);
  await goalWorker(task,{},plan);
  assert.equal(calls,1);
  const panel=await goalPanel(owner,pid);
  assert.ok(!JSON.stringify(panel).includes(key));
  assert.equal((await one('SELECT state FROM spend_reservations WHERE workspace_id=?',[ws])).state,'uncertain');
  assert.equal(await one('SELECT id FROM harness_delegated_runs WHERE workspace_id=? AND project_id=?',[ws,pid]),null);
});

test('a budget too small to cover maximum usage prevents the model call entirely',async()=>{
  const {ws,pid,owner,request}=await fixture();
  await saveConnection(owner,pid,{...settings,cap:'0.01'});
  await submitGoal(owner,pid,request);
  let calls=0;
  const result=await goalWorker(await job(ws,'harness_plan_goal'),{},async()=>{calls++;});
  assert.equal(calls,0);
  assert.equal(result.result.blocked,'cap_reached');
  assert.equal(await one('SELECT id FROM spend_reservations WHERE workspace_id=?',[ws]),null);
});
test('pause after planning preserves the proposal and never repays when resumed',async()=>{
  const {ws,pid,cid,owner,request}=await fixture();
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,request);
  let calls=0;
  const task=await job(ws,'harness_plan_goal');
  const control={kind:'tool',target:'harness/goal'};
  const plan=async()=>{
    calls++;
    await changeControl(owner,pid,{...control,mode:'pause'});
    return {tasks:[{operation:'crm/tasks.create',title:'Inspect roof',contact_id:cid}],blocked:null,usage:{input:500,output:40}};
  };
  assert.equal((await goalWorker(task,{},plan)).done,false);
  assert.equal((await goalPanel(owner,pid)).goals[0].status,'planned');
  await changeControl(owner,pid,{...control,mode:'resume',revision:1});
  const out=await goalWorker(task,{},plan);
  assert.ok(out.result.run_id,JSON.stringify(out));
  assert.equal(calls,1);
});
test('an owner goal cannot apply an earlier draft proposal to a reassigned conversation',async()=>{
  const {ws,pid,cid,owner,request}=await fixture();
  const convo=Number((await q("INSERT INTO crm_conversations (workspace_id,project_id,contact_id,channel) VALUES (?,?,?,'email')",[ws,pid,cid])).insertId);
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,{...request,goal:'Draft a reply confirming the inspection'});
  const task=await job(ws,'harness_plan_goal');
  const plan=async()=>({tasks:[{operation:'crm/conversations.draft',title:'Confirm inspection',conversation_id:convo,body:'Confirming our inspection.'}],
    blocked:null,usage:{input:100,output:50}});
  const out=await goalWorker(task,{},plan);
  assert.ok(out.result.run_id,JSON.stringify(out));
  const second=Number((await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Lee')",[ws,pid])).insertId);
  await q('UPDATE crm_conversations SET contact_id=? WHERE workspace_id=? AND project_id=? AND id=?',[second,ws,pid,convo]);
  await managedWorker(await job(ws,'harness_delegate_step'));
  const run=await getRun(ws,out.result.run_id,pid);
  assert.equal(run.result?.code,'goal_scope_changed',JSON.stringify(run.result));
  assert.equal(await one('SELECT id FROM crm_messages WHERE workspace_id=? AND project_id=? AND conversation_id=?',[ws,pid,convo]),null);
});
test('a clarification is escaped in both shells and creates no delegated run',async()=>{
  const {ws,pid,owner,request,browser}=await fixture();
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,request);
  const plan=async()=>({tasks:[],blocked:'Which service & date apply?',usage:{input:200,output:15}});
  const result=await goalWorker(await job(ws,'harness_plan_goal'),{},plan);
  assert.equal(result.result.blocked,'clarify');
  for(const prefix of ['','/ros']) {
    const page=await browser.get(prefix+'/harness?project='+pid);
    assert.equal(page.statusCode,200);
    assert.match(page.body,/Which service &amp; date apply/);
  }
  assert.equal(await one('SELECT id FROM harness_delegated_runs WHERE workspace_id=? AND project_id=?',[ws,pid]),null);
});

test('the worker cannot commit a run or enqueue any step without its planned owner assignment',async()=>{
  const {ws,pid,cid,uid,owner}=await fixture();
  await saveConnection(owner,pid,settings);
  const kid=Number((await goalPanel(owner,pid)).connection.api_key_id);
  const {createRun}=await import('../src/harness/delegation.js');
  await assert.rejects(createRun(ws,{projectId:pid,request:'Inspect roof',toolFamilies:['crm'],
    tasks:[{operation:'crm/tasks.create',title:'Inspect roof',contact_id:cid}],
    actor:{kind:'api-key',api_key_id:kid,user_id:uid,owner_goal_id:12345}}),{code:'goal_scope_changed'});
  assert.equal(await one('SELECT id FROM harness_delegated_runs WHERE workspace_id=? AND project_id=?',[ws,pid]),null);
  assert.equal(await one("SELECT id FROM jobs WHERE workspace_id=? AND type='harness_delegate_step'",[ws]),null);
});

test('one owner goal opens a job and prices the correct draft after two distinct decisions',async()=>{
  const {ws,pid,cid,owner,request,browser}=await fixture();
  const {getApproval}=await import('../src/harness/policy.js');
  const template_id=Number((await q('INSERT INTO crm_estimate_templates (workspace_id,project_id,name,`lines`) VALUES (?,?,?,?)',
    [ws,pid,'Patch',JSON.stringify([{description:'Repair',unit:'each',quantity:2,unit_price_cents:12500,taxable:false}])])).insertId);
  await saveConnection(owner,pid,settings);
  await submitGoal(owner,pid,{...request,goal:'Open a job at 12 Main St and prepare a Patch estimate for that job'});
  const tasks=[
    {title:'Open job',operation:'crm/contacts.new-job',address:'12 Main St',contact_id:cid},
    {title:'Roof patch',operation:'crm/payments.create-document',field_job_id:'previous_job',template_id,template_revision:1,contact_id:cid}
  ];
  const result=await goalWorker(await job(ws,'harness_plan_goal'),{},async()=>({tasks,blocked:'',usage:{input:400,output:70}}));
  assert.ok(result.result?.run_id,JSON.stringify(result));
  const next=await job(ws,'harness_delegate_step');
  const read=()=>getRun(ws,result.result.run_id,pid);
  const estimate=()=>one("SELECT id,contact_id,field_job_id,total_cents,status FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='estimate'",[ws,pid]);
  const decisions=[];
  for(const [i,prefix] of ['','/ros'].entries()) {
    const tick=await managedWorker(next);
    const item=(await read()).items[i];
    assert.ok(item.evidence?.approval_id,JSON.stringify(tick));
    const approval=await getApproval(ws,item.evidence.approval_id);
    assert.equal(approval.status,'pending');
    assert.equal(await estimate(),null);
    if(i===1) {
      assert.notEqual(approval.id,decisions[0]);
      assert.equal(Number(approval.payload.args.params.field_job_id),(await read()).items[0].evidence.resource_id);
    }
    decisions.push(approval.id);
    const response=await browser.post(prefix+'/harness/decide?project='+pid,{approval_id:approval.id,review_hash:approval.review_hash,decision:'approve'});
    assert.ok([200,303].includes(response.statusCode),String(response.statusCode));
    assert.equal((await getApproval(ws,approval.id)).status,'executed');
    const advanced=await managedWorker(next);
    assert.equal((await read()).items[i].evidence.verified,true,JSON.stringify(advanced));
  }
  await managedWorker(next);
  await managedWorker(next);
  const finished=await read();
  assert.equal(finished.status,'completed',JSON.stringify(finished.result));
  const doc=await estimate();
  assert.equal(doc.status,'draft');
  assert.equal(Number(doc.field_job_id),finished.items[0].evidence.resource_id);
  assert.equal(Number(doc.contact_id),cid);
  assert.equal(Number(doc.total_cents),25000);
  for(const table of ['field_jobs','crm_documents']) {
    assert.equal(Number((await one('SELECT COUNT(*) n FROM '+table+' WHERE workspace_id=? AND project_id=?',[ws,pid])).n),1);
  }
});
