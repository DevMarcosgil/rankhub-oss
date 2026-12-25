import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb,resetTables,createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const { buildApp }=await import('../src/app.js');
const { q,one,closePool }=await import('../src/db.js');
const { signSession,createWorkspaceWithOwner }=await import('../src/auth.js');
const { setWorkspaceApps }=await import('../src/entitlements.js');
const { createContactTx }=await import('../src/crm/store.js');
const { createJobTx }=await import('../src/field/store.js');
const { createRole,setUserRole }=await import('../src/field/team.js');
const { createProperty,addOwner,readProperty }=await import('../src/pm/properties.js');
const { saveTargets,readRequest,createRequest,makeWorkOrder }=await import('../src/pm/requests.js');
const { createRosStoreAdapter }=await import('../src/ros/ros-store-adapter.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

const login=(wid,uid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
async function setup(name,apps=['pm','field']){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:name+'@example.org',password:'temporary123-test',workspaceName:name,plan:'pro'});
  await setWorkspaceApps(workspaceId,apps,{source:'owner'});
  // The pro bundle already includes Field. setWorkspaceApps is an upsert.
  if (!apps.includes('field')) await setWorkspaceApps(workspaceId,['field'],{source:'owner',status:'canceled'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,?,'')",[workspaceId,name])).insertId;
  const scope={workspaceId,userId,projectId,role:'owner'};
  const property=await createProperty(scope,{name:'Oak & Ash',address_line1:'45 Ash St',unit_labels:'4B\n5C',approval_limit:'100'});
  const units=(await readProperty(scope,property.id)).units;
  const owner=await createContactTx(scope,{name:'Owner One',email:'landlord@example.org'});
  await addOwner(scope,{property_id:property.id,contact_id:owner.id,pct:'100'});
  const form={project:projectId,property_id:property.id,unit_id:units[0].id,title:'Replace faucet',priority:'routine'};
  return {scope,property,units,form,b:login(workspaceId,userId),url:'/ros/properties?project='+projectId,
    post:'/ros/properties/work-order?project='+projectId,api:'/api/ros/v2/pm/work-orders/quick'};
}

test('ROS drafts real orders on one maintenance job, visible from Classic with unit, priority, SLA and owner approval',async()=>{
  const {scope,form,b,url,post,api,property}=await setup('maint-draft');
  const {workspaceId,projectId}=scope;
  await createJobTx(scope,{customer_name:'Unrelated',description:'Do not show this job',type:'Reroof'});
  await saveTargets(scope,{target_emergency:'2',target_routine:'48'});
  const page=await b.get(url);
  assert.equal(page.statusCode,200,page.body.slice(0,140));
  const $=load(page.body);
  assert.equal($('[name=unit_id] option[value="'+form.unit_id+'"]').text().trim(),'4B');
  assert.equal($('[name=unit_label]').length,0);
  assert.equal($('[name=priority] option[value=emergency]').length,1);
  assert.equal($('[name=nte]').length,1);
  assert.doesNotMatch(page.body,/Do not show this job/);
  assert.equal($('form[action*="/ros/properties/work-order"] [name=_csrf]').length,1);
  const draft=await b.post(post,new URLSearchParams({...form,notes:'Sample note'}).toString(),
    {'content-type':'application/x-www-form-urlencoded'});
  assert.equal(draft.statusCode,303,draft.body.slice(0,140));
  assert.match(draft.headers.location,/saved=/);
  const answer=await b.post(api,{...form,unit_id:undefined,unit_label:'5C',title:'Burst pipe',priority:'emergency',nte:'101.01'});
  assert.equal(answer.statusCode,200,answer.body.slice(0,135));
  const saved=answer.json().work_order;
  assert.equal(saved.status,'draft');
  assert.equal(saved.priority,'emergency');
  assert.equal(saved.approval,'pending');
  const request=await readRequest(scope,saved.request_id);
  assert.equal(request.work_order_id,saved.id);
  assert.equal(request.job_id,saved.job_id);
  assert.equal(request.status,'waiting_owner');
  assert.equal(request.unit_label,'5C');
  const orders=await q('SELECT * FROM field_work_orders WHERE workspace_id=? AND project_id=? ORDER BY id',[workspaceId,projectId]);
  assert.equal(orders.length,2);
  assert.match(orders[0].instructions,/Sample note/);
  assert.equal(orders[0].unit_id,form.unit_id);
  assert.equal(orders[0].job_id,orders[1].job_id);
  assert.equal(orders[1].sla_target_hours,2);
  assert.equal(orders[1].nte_cents,10101);
  assert.equal(orders[1].status,'draft');
  assert.equal(orders[1].unit_id,saved.unit_id);
  const approvals=await createRosStoreAdapter(scope).listOwnerApprovals({projectId});
  assert.match(approvals[0].title,/Oak & Ash/);
  assert.match(approvals[0].title,/Burst pipe/);
  const classic=await b.get('/pm/maintenance-request?project='+projectId+'&id='+saved.request_id);
  assert.equal(classic.statusCode,200);
  assert.match(classic.body,/Burst pipe/);
  const vm=(await b.get(url+'&format=json')).json();
  assert.equal(vm.cards[0].open_work_orders_count,2);
  assert.equal(vm.open_work_orders[0].id,saved.id);
  assert.equal(vm.open_work_orders[0].href,'/ros/jobs/'+saved.job_id+'?project='+projectId);
  assert.equal(vm.open_work_orders[0].property_id,property.id);
  assert.equal(vm.open_work_orders[0].request_id,saved.request_id);
  assert.equal(vm.open_work_orders[0].unit_label,'5C');
  assert.doesNotMatch(JSON.stringify(vm),/qr_token|Sample note|landlord@example/);
  const screen=load((await b.get(url)).body);
  const link=screen('[data-work-order-id="'+saved.id+'"] a[href*="maintenance-request"]').attr('href');
  assert.ok(link?.includes('id='+saved.request_id));
  assert.equal((await b.get(link)).statusCode,200);
  const field=screen('[data-work-order-id="'+saved.id+'"] a[href*="/field/work-orders"]').attr('href');
  assert.equal(field,'/field/work-orders?project='+projectId+'&wo='+saved.id);
  for (const language of ['en','es']) {
    const order = await b.get(field+'&lang='+language);
    assert.equal(order.statusCode,200);
    assert.match(load(order.body)('.r11-wo h3').first().text(),/Burst pipe/);
  }
});

test('bad locations, invalid urgency and missing prerequisites fail atomically without orphan jobs or requests',async()=>{
  const {scope,form,b,url,post,api}=await setup('maint-validation');
  const missing=await createProperty(scope,{name:'No owner'});
  const unit=(await readProperty(scope,missing.id)).units[0].id;
  const foreign=await setup('maint-foreign');
  for(const [extra,status] of [
    [{unit_id:unit},404],[{unit_id:foreign.form.unit_id},404],
    [{property_id:foreign.property.id,unit_id:foreign.form.unit_id},404],
    [{unit_id:undefined},400],[{unit_id:undefined,unit_label:'Unknown'},404],
    [{unit_label:'5C'},400],[{unit_id:['3']},400],[{priority:'bad'},400],
    [{property_id:missing.id,unit_id:unit},400],[{title:'x'.repeat(161)},400],[{nte:'2.121'},400],
  ]) {
    const result=await b.post(api,{...form,...extra});
    assert.equal(result.statusCode,status,JSON.stringify(extra)+' '+result.body.slice(0,95));
  }
  const problem=await b.post(post,{...form,property_id:missing.id,unit_id:unit});
  assert.equal(problem.statusCode,400);
  assert.match(problem.body,/role="alert"/);
  assert.match(problem.body,/owner/i);
  assert.doesNotMatch(problem.body,/INSERT INTO|ER_[A-Z_]+/);
  const where=[scope.workspaceId,scope.projectId];
  await q('UPDATE pm_properties SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',[...where,form.property_id]);
  assert.equal((await b.post(api,form)).statusCode,409);
  const vm=(await b.get(url+'&format=json')).json();
  assert.equal(vm.cards.length,1);
  assert.equal(vm.cards[0].id,missing.id);
  assert.equal(vm.cards[0].ready,false);
  for(const name of ['field_jobs','pm_requests','field_work_orders']){
    assert.equal((await one('SELECT COUNT(*) AS n FROM '+name+' WHERE workspace_id=? AND project_id=?',where)).n,0);
  }
});

test('unrelated and closed orders stay hidden, matching searches and over 25 open orders have accurate counts',async()=>{
  const {scope,b,url,api,form}=await setup('maint-filter');
  const {workspaceId,projectId}=scope;
  const created=await b.post(api,form);
  assert.equal(created.statusCode,200,created.body.slice(0,150));
  const {job_id}=created.json().work_order;
  const rows=Array.from({length:26},(_,i)=>[workspaceId,projectId,job_id,form.unit_id,'Follow-up '+i,i===25?'done':'draft']);
  await q('INSERT INTO field_work_orders(workspace_id,project_id,job_id,unit_id,title,status) VALUES ?',[rows]);
  const vm=(await b.get(url+'&format=json&q=4B')).json();
  assert.equal(vm.count,1);
  assert.equal(vm.open_work_orders.length,26);
  assert.equal(vm.cards[0].open_work_orders_count,26);
  assert.ok(vm.open_work_orders.every(w=>w.stage!=='done'));
  const none=(await b.get('/api/ros/v2/pm/properties?project='+projectId+'&q=unknown')).json();
  assert.equal(none.count,0);
  assert.equal(none.open_work_orders.length,0);
});

test('ROS surfaces waiting requests, excludes private details and follows Classic triage without duplicating an order',async()=>{
  const {scope,form,b,url}=await setup('maint-triage');
  await saveTargets(scope,{target_emergency:'1'});
  const request=await createRequest(scope,{unit_id:form.unit_id,priority:'emergency',description:'Sensitive instructions',pets:'private note'});
  await q('UPDATE pm_requests SET created_at=DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 HOUR) WHERE workspace_id=? AND project_id=? AND id=?',[scope.workspaceId,scope.projectId,request.id]);
  const data=(await b.get(url+'&format=json')).json();
  assert.equal(data.waiting_requests.length,1);
  assert.equal(data.waiting_requests[0].unit_label,'4B');
  assert.equal(data.waiting_requests[0].overdue,true);
  assert.equal(data.cards[0].waiting_requests_count,1);
  assert.equal(data.emergency_count,1);
  assert.equal(data.overdue_count,1);
  assert.doesNotMatch(JSON.stringify(data),/Sensitive instructions|private note/);
  const page=load((await b.get(url)).body);
  const link=page('[data-request-id="'+request.id+'"] a[href*="maintenance-request"]').attr('href');
  assert.ok(link?.includes('id='+request.id));
  assert.equal((await b.get(link)).statusCode,200);
  const created=await makeWorkOrder(scope,{request_id:request.id,title:'Check water pressure'});
  const refresh=(await b.get(url+'&format=json')).json();
  assert.equal(refresh.waiting_requests.length,0);
  assert.equal(refresh.open_work_orders.length,1);
  assert.equal(refresh.open_work_orders[0].id,created.work_order_id);
  assert.equal(refresh.open_work_orders[0].request_id,request.id);
});

test('PM-only and read-only seats get useful links without a broken write action and property restrictions fail closed',async()=>{
  const {scope,b,url,form,post}=await setup('maint-seats',['pm']);
  const page=await b.get(url);
  assert.equal(page.statusCode,200);
  assert.doesNotMatch(page.body,/action="\/ros\/properties\/work-order/);
  assert.match(page.body,/\/pm\/maintenance\?project=/);
  assert.equal((await b.post(post,form)).statusCode,403);
  const {workspaceId}=scope;
  await setWorkspaceApps(workspaceId,['pm','field'],{source:'owner'});
  const member=async (name,grants)=>{
    const account=await q("INSERT INTO users(workspace_id,email,name,password_hash,role,email_verified_at) VALUES (?,?,'Pat','disabled','member',NOW())",[workspaceId,name+'@example.org']);
    const role=await createRole(scope,{name,permissions:grants});
    await setUserRole(scope,{user_id:account.insertId,role_id:role.id});
    return login(workspaceId,account.insertId);
  };
  const read=['properties.view','jobs.view','money.view'];
  const viewer=await member('Viewer',read);
  const res=await viewer.get(url);
  assert.equal(res.statusCode,200,res.body.slice(0,118));
  assert.doesNotMatch(res.body,/action="\/ros\/properties\/work-order/);
  assert.equal((await viewer.post(post,form)).statusCode,403);
  const editor=await member('Editor',[...read,'jobs.edit','properties.edit']);
  const formPage=load((await editor.get(url)).body);
  assert.equal(formPage('form[action*="/ros/properties/work-order"]').length,1);
  assert.equal(formPage('[name=nte]').length,0);
  assert.equal((await editor.post(post,{...form,nte:'4.25'})).statusCode,403);
  assert.equal((await editor.post('/api/ros/v2/pm/work-orders/quick',{...form,nte:'4.25'})).statusCode,403);
  assert.equal((await editor.post(post,form)).statusCode,303);
  const queue=load((await editor.get(url)).body);
  assert.equal(queue('[data-work-order-id] a[href*="/field/work-orders"]').length,1);
  assert.equal(queue('[data-work-order-id] a[href*="/ros/jobs/"]').length,0);
  assert.equal((await editor.get(url+'&format=json')).json().open_work_orders[0].href,null);
  assert.equal((await editor.get('/api/ros/v2/pm/properties?project='+scope.projectId)).json().open_work_orders[0].href,null);
  const limited=await member('Scoped',[...read,'properties.assigned_only','properties.edit','jobs.edit']);
  assert.ok([403,404].includes((await limited.get(url)).statusCode));
  assert.equal((await limited.post(post,form)).statusCode,403);
});
