import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {ensureTestDb,resetTables} from './helpers.js';
import {tenant,addProject,member,guardFetch} from './r13-seo.fixture.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {one,closePool}=await import('../src/db.js');
const {createKey}=await import('../src/api/keys.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {visibleTools}=await import('../src/api/mcp-tools.js');

let app,owner,project,other,sibling,read,write,staff,noRead,guard,spec;
const token=async(user,scopes=['read'])=>(await createKey({workspaceId:owner.workspaceId,userId:user,scopes,ratePerMin:400,maxSpendUsdMonth:0})).raw;
const both=['read','write'];
const request=(path,key=read,body,id=project)=>app.inject({
  method:body?'POST':'GET',url:'/api/v1/projects/'+id+'/'+path,headers:{authorization:'Bearer '+key},payload:body,
});
async function api(...args){
  const r=await request(...args);
  assert.equal(r.statusCode,200,r.body.slice(0,220));
  assert.match(r.headers['cache-control'],/no-store/);
  assert.doesNotMatch(r.body,/private-example|private project|owner-private@|private rival/i);
  return r.json();
}
async function rpc(name,args,key=read){
  const r=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+key,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:{project,...args}}:{}}});
  assert.equal(r.statusCode,200);
  return r.json().result;
}
async function tool(...args){
  const r=await rpc(...args);
  assert.ok(!r.isError,r.content[0].text.slice(0,180));
  assert.doesNotMatch(r.content[0].text,/private-example|private project|owner-private@|private rival/i);
  return JSON.parse(r.content[0].text);
}
// Keep independent scenarios in separate workspaces. The real workspace
// write limit stays active, including for rejected REST and MCP requests.
async function selectWorkspace(label){
  owner=await tenant(app,'owner-private@'+label+'.example.org',{domain:'private-example.org',name:'Private project'});
  project=owner.projectId;
  sibling=await addProject(owner,{domain:'',name:'Private sibling'});
  read=await token(owner.userId);
  write=await token(owner.userId,both);
  noRead=await token(owner.userId,['write']);
  staff=await token((await member(app,owner,'staff@'+label+'.example.org','admin')).userId,both);
}
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  await selectWorkspace('general');
  other=(await tenant(app,'other@example.org',{domain:'',name:'Another workspace'})).projectId;
  guard=guardFetch();
  spec=(await app.inject({url:'/api/v1/openapi.json'})).json().paths;
});
after(async()=>{guard?.restore();await app?.close();await closePool();});
test('property operations have one schema and authorization path across REST and MCP',async()=>{
  const {q}=await import('../src/db.js');
  const path='property-operations';
  await setWorkspaceApps(owner.workspaceId,['pm']);
  const scope=[owner.workspaceId,project];
  const property=(await q("INSERT INTO pm_properties (workspace_id,project_id,name) VALUES (?,?,'Redacted building')",scope)).insertId;
  const task=(await q("INSERT INTO pm_calendar_tasks (workspace_id,project_id,property_id,title,due_on,created_by) VALUES (?,?,?,'Confirm access','2026-12-14',?)",[...scope,property,owner.userId])).insertId;
  const result=await api(path);
  const schema=spec['/api/v1/projects/{id}/property-operations'];
  assert.ok(schema?.get&&schema.post);
  const valid=new AjvJsonSchemaValidator().getValidator(schema.get.responses[200].content['application/json'].schema);
  assert.equal(valid(result).valid,true);
  assert.equal(result.metrics.properties,1);
  assert.equal(result.tasks[0].id,task);
  assert.deepEqual((await tool('pm_operations',{})).tasks,result.tasks);
  assert.equal((await request(path,staff)).statusCode,403);
  assert.equal((await request(path,read,null,other)).statusCode,404);
  assert.equal((await api(path,read,null,sibling)).tasks.length,0);
  const update={action:'complete',property,task,revision:result.tasks[0].revision,confirm:true};
  assert.equal((await request(path,read,update)).statusCode,403);
  assert.equal((await request(path,write,{...update,confirm:false})).statusCode,400);
  assert.equal((await request(path,write,{...update,hidden:'extra'})).statusCode,400);
  assert.equal((await rpc('pm_task_update',{...update,confirm:false},write)).isError,true);
  assert.equal((await tool('pm_task_update',update,write)).saved,true);
  assert.equal((await request(path,write,update)).statusCode,409);
  assert.equal((await api(path)).tasks.length,0);
  const reopened=await tool('pm_task_update',{...update,action:'reopen',revision:update.revision+1},write);
  const changed=await tool('pm_task_update',{...update,action:'change-date',due:'2027-05-08',revision:reopened.revision},write);
  assert.equal(changed.saved,true);
  assert.equal((await api(path)).tasks[0].due,'2027-05-08');
  const create={action:'create',property,title:'Confirm turnover date',due:'2027-05-10',request_id:'d378ca32-3f1d-4e6a-a184-94b556bf79c6',confirm:true};
  assert.equal((await request(path,read,create)).statusCode,403);
  assert.equal((await request(path,write,{...create,confirm:false})).statusCode,400);
  assert.equal((await request(path,write,{...create,request_id:'no'})).statusCode,400);
  assert.equal((await request(path,write,{...create,task})).statusCode,400);
  assert.equal((await request(path,write,create,sibling)).statusCode,404);
  const [created,retry]=await Promise.all([api(path,write,create),tool('pm_task_update',create,write)]);
  assert.deepEqual(created,retry);
  assert.equal(created.revision,1);
  assert.equal((await api(path)).tasks.filter(t=>t.title===create.title).length,1);
  assert.equal((await request(path,write,{...create,title:'Different task'})).statusCode,409);
  assert.equal((await tool('pm_task_update',{...update,task:created.task,revision:created.revision},write)).saved,true);
  assert.equal((await request(path,write,create)).statusCode,409);
  await setWorkspaceApps(owner.workspaceId,['pm'],{status:'canceled'});
  assert.equal((await request(path,read)).statusCode,403);
});

test('owner work queues omit identities and support confirmed guest follow-up and move-in tasks with revisions',async()=>{
  const {q}=await import('../src/db.js');
  const {createProperty,readProperty}=await import('../src/pm/properties.js');
  const {createLease}=await import('../src/pm/leases.js');
  const {createCard}=await import('../src/pm/applications.js');
  const {tx}=await import('../src/crm/store.js');
  const scope={workspaceId:owner.workspaceId,projectId:project,userId:owner.userId};
  await setWorkspaceApps(owner.workspaceId,['pm']);
  const prop=await createProperty(scope,{name:'Private project',unit_labels:'Suite 4'});
  const unit=(await readProperty(scope,prop.id)).units[0];
  const card=await tx(db=>createCard(db,scope,{unit:unit.id,name:'Private rival',email:'owner-private@example.org',source:'website',due:'2026-10-10'}));
  const lease=await createLease(scope,{unit_id:unit.id,start_on:'2026-11-01',end_on:'2027-04-01',rent:'1452.73'});
  const route='property-worklist';
  const schema=spec['/api/v1/projects/{id}/property-worklist'];
  assert.ok(schema?.get&&schema.post);
  const validator=new AjvJsonSchemaValidator().getValidator(schema.get.responses[200].content['application/json'].schema);
  const query={queue:'applications',property:prop.id};
  for(const queue of ['applications','leases','move-in','repairs','inspections','turnovers','visits','listings','equipment','events','documents','approvals','community']){
    const response=await api(route+'?queue='+queue);
    assert.equal(validator(response).valid,true,queue);
    const mcp=await tool('pm_worklist',{queue});
    assert.deepEqual(mcp,response);
    assert.doesNotMatch(JSON.stringify(response),/145273|Suite 4|@example|\/share\//i);
  }
  const requestBody={action:'follow',id:card.id,revision:1,property:prop.id,step:'documents',due:'2027-01-30',confirm:true};
  const open=await tool('pm_worklist',query);
  assert.equal(open.items[0].id,card.id);
  assert.equal((await request(route+'?queue=applications',staff)).statusCode,403);
  assert.equal((await request(route+'?queue=events&property='+prop.id,read)).statusCode,400);
  assert.equal((await request(route+'?queue=leases&show=secrets',read)).statusCode,400);
  assert.equal((await request(route+'?queue=leases&property='+prop.id,read,null,sibling)).statusCode,404);
  assert.equal((await request(route,write,{...requestBody,confirm:false})).statusCode,400);
  assert.equal((await request(route,write,{...requestBody,step:'call'})).statusCode,400);
  assert.equal((await request(route,write,{...requestBody,property:prop.id+1000})).statusCode,404);
  assert.equal((await request(route,read,requestBody)).statusCode,403);
  assert.equal((await request(route,staff,requestBody)).statusCode,403);
  assert.equal((await request(route,write,requestBody,sibling)).statusCode,404);
  assert.equal((await tool('pm_worklist_update',requestBody,write)).revision,2);
  assert.equal((await request(route,write,requestBody)).statusCode,409);
  assert.equal((await tool('pm_worklist',query)).items[0].date,'2027-01-30');
  assert.equal((await api(route,write,{action:'toured',property:prop.id,id:card.id,revision:2,date:'2026-10-11',confirm:true})).revision,3);
  const item=(await tool('pm_worklist',{queue:'move-in',property:prop.id})).items[0];
  assert.equal(item.id,lease.id);
  assert.equal(item.checklist.length,5);
  const fields={action:'move-in',task:'keys',state:'done',responsible:'manager',property:prop.id,id:item.id,
    revision:item.revision,task_revision:0,confirm:true};
  assert.equal((await request(route,write,{...fields,revision:fields.revision+1})).statusCode,409);
  const saved=await api(route,write,fields);
  assert.equal(saved.task_revision,1);
  assert.equal((await rpc('pm_worklist_update',fields,write)).isError,true);
  const next=(await tool('pm_worklist',{queue:'move-in'})).items.find(r=>r.id===lease.id);
  assert.equal(next.checklist.find(c=>c.key==='keys').state,'done');
  assert.equal((await request(route,write,{...fields,task_revision:1,field:'ignored'})).statusCode,400);
  await q("UPDATE pm_properties SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?",[owner.workspaceId,project,prop.id]);
  assert.equal((await request(route,write,{...fields,task_revision:1})).statusCode,404);
  assert.equal((await tool('pm_worklist',{queue:'applications'})).items.length,0);
});

test('turnover target planning changes only an open target with scoped, confirmed owner access in both transports',async()=>{
  const {q}=await import('../src/db.js');
  const {randomUUID,createHash}=await import('node:crypto');
  const {setView}=await import('../src/ui/library.js');
  const {createProperty,addOwner,readProperty}=await import('../src/pm/properties.js');
  const {openTurnover,setTurnoverStatus}=await import('../src/pm/turnovers.js');
  const {seedPropertyManagement}=await import('../src/pm/seeds.js');
  const {createContactTx}=await import('../src/crm/store.js');
  const scope={workspaceId:owner.workspaceId,projectId:project,userId:owner.userId};
  const ids=[owner.workspaceId,project];
  await setWorkspaceApps(owner.workspaceId,['pm','crm']);
  await seedPropertyManagement(scope);
  const property=(await createProperty(scope,{name:'Private project duplex',unit_labels:'Suite 99'})).id;
  const wrong=(await createProperty(scope,{name:'Private rival'})).id;
  const unit=(await readProperty(scope,property)).units[0].id;
  const contact=await createContactTx(scope,{name:'Private rival'});
  await addOwner(scope,{property_id:property,contact_id:contact.id,pct:'100'});
  const move='2027-03-02';
  const turn=await openTurnover(scope,{unit_id:unit,move_out_on:move});
  const path='property-worklist',query={queue:'turnovers',property};
  const get=()=>api(path+'?queue=turnovers&property='+property);
  const {items:[item]}=await get();
  assert.deepEqual(item,{property,unit,id:turn.id,status:'notice',date:null,revision:1,detail:null});
  assert.deepEqual((await tool('pm_worklist',query)).items,[item]);
  const body={action:'turnover-target',id:item.id,property,revision:item.revision,due:'2027-03-15',confirm:true};
  const post=spec['/api/v1/projects/{id}/property-worklist'].post;
  const validator=new AjvJsonSchemaValidator().getValidator(post.requestBody.content['application/json'].schema);
  assert.equal(validator(body).valid,true);
  assert.equal(validator({...body,state:'done'}).valid,false);
  const integrations='/pm/integrations?project='+project,hook='https://example.org/test-endpoint';
  const event='pm.turnover.rescheduled';
  const endpoint=(await q("INSERT INTO crm_webhook_endpoints(workspace_id,project_id,name,url,secret,created_by) VALUES (?,?,'Isolated',?,?,?)",
    [...ids,hook,randomUUID(),scope.userId])).insertId;
  for(const mode of ['classic','app']){
    await setView(owner.workspaceId,owner.userId,mode);
    const page=await owner.b.get(integrations);
    assert.equal(page.statusCode,200);
    assert.match(page.body,mode==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(page.body,/turnover-target/);
    const sample=page.body.match(/<textarea[^>]*data-turnover-example[^>]*>([^<]+)<\/textarea>/);
    assert.ok(sample);
    assert.equal(validator(JSON.parse(sample[1])).valid,true);
    assert.match(page.body,/pm\.turnover\.rescheduled/);
  }
  const sub=await owner.b.post(integrations,{project,action:'publish-subscription',event,confirm:'yes',
    endpoint:endpoint+'-'+createHash('sha256').update(hook).digest('hex')});
  assert.equal(sub.statusCode,303);
  for(const key of [staff,read,noRead]) assert.equal((await request(path,key,body)).statusCode,403);
  for(const projectId of [other,sibling]) assert.equal((await request(path,write,body,projectId)).statusCode,404);
  assert.equal((await request(path,write,{...body,property:wrong})).statusCode,404);
  assert.equal((await rpc('pm_worklist_update',{...body,property:wrong},write)).isError,true);
  for(const invalid of [{due:'2027-03-01'},{due:'2027-02-29'},{due:null},{due:'03/09/2027'},{due:''},{status:'leased'},
    {move_out_on:'2027-03-10'},{confirm:false},{revision:'1'},{revision:0},{amount:'45'},{step:'terms'}])
    assert.equal((await request(path,write,{...body,...invalid})).statusCode,400,JSON.stringify(invalid));
  assert.equal((await rpc('pm_worklist_update',{...body,confirm:false},write)).isError,true);
  assert.deepEqual((await get()).items,[item]);
  const result=await api(path,write,body);
  assert.deepEqual(result,{id:item.id,revision:2,saved:true});
  assert.equal((await rpc('pm_worklist_update',body,write)).isError,true);
  const next={...body,revision:2,due:move};
  assert.deepEqual(await tool('pm_worklist_update',next,write),{id:item.id,revision:3,saved:true});
  assert.equal((await request(path,write,next)).statusCode,409);
  assert.equal((await get()).items[0].date,move);
  const race={...body,revision:3};
  const [http,mcp]=await Promise.all([request(path,write,race),rpc('pm_worklist_update',race,write)]);
  assert.deepEqual([http.statusCode,!!mcp.isError],http.statusCode===200?[200,true]:[409,false]);
  assert.deepEqual((await get()).items,[{...item,revision:4,date:body.due}]);
  await setView(owner.workspaceId,owner.userId,'classic');
  const board=await owner.b.get('/pm/turns?project='+project+'&id='+item.id);
  assert.equal(board.statusCode,200);
  assert.match(board.body,/name="target_ready_on" value="2027-03-15"/);
  const live=await one(`SELECT DATE_FORMAT(t.move_out_on,'%Y-%m-%d') move_out,t.status,u.status unit_state
    FROM pm_turnovers t JOIN pm_units u ON u.workspace_id=t.workspace_id AND u.project_id=t.project_id AND u.id=t.unit_id
    WHERE t.workspace_id=? AND t.project_id=? AND t.id=?`,[...ids,item.id]);
  assert.deepEqual(live,{move_out:move,status:'notice',unit_state:'notice'});
  const rows=await q(`SELECT payload FROM jobs WHERE workspace_id=? AND type='crm_webhook_deliver'
    AND JSON_EXTRACT(payload,'$.projectId')=? AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.event'))=? ORDER BY id`,[...ids,event]);
  assert.equal(rows.length,3);
  const observed=(await tool('pm_worklist',{queue:'events'})).items.filter(r=>r.status===event);
  assert.equal(observed.length,3);
  for(const row of rows){
    const payload=typeof row.payload==='string'?JSON.parse(row.payload):row.payload;
    const data=JSON.parse(payload.body);
    assert.deepEqual(data,{event_id:data.event_id,event,project_id:project,entity_id:item.id});
    assert.ok(observed.some(r=>r.id===data.event_id&&r.record===item.id));
  }
  const writeLatest=()=>request(path,write,{...body,revision:4,due:'2027-03-18'});
  await q("UPDATE pm_properties SET status='inactive' WHERE workspace_id=? AND project_id=? AND id=?",[...ids,property]);
  assert.equal((await writeLatest()).statusCode,404);
  assert.equal((await get()).items.length,0);
  await q("UPDATE pm_properties SET status='managed',archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?",[...ids,property]);
  assert.equal((await writeLatest()).statusCode,404);
  await q('UPDATE pm_properties SET archived_at=NULL WHERE workspace_id=? AND project_id=? AND id=?',[...ids,property]);
  await setTurnoverStatus(scope,{turnover_id:item.id,status:'leased'});
  assert.equal((await get()).items.length,0);
  assert.equal((await request(path,write,{...body,revision:5})).statusCode,409);
});

async function worklistFixture(name){
  await selectWorkspace(name);
  const {q}=await import('../src/db.js');
  const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
  const {createContactTx}=await import('../src/crm/store.js');
  const {seedPropertyManagement}=await import('../src/pm/seeds.js');
  const s={workspaceId:owner.workspaceId,userId:owner.userId,projectId:project};
  await setWorkspaceApps(owner.workspaceId,['pm','crm','field']);
  await seedPropertyManagement(s);
  const property=(await createProperty(s,{name:'Private project '+name,unit_labels:'Unit secret'})).id;
  const wrong=(await createProperty(s,{name:'Other '+name})).id;
  const unit=(await readProperty(s,property)).units[0].id;
  const ownerContact=await createContactTx(s,{name:'Private rival'});
  await addOwner(s,{property_id:property,contact_id:ownerContact.id,pct:'100'});
  const path='property-worklist';
  const post=(fields,key=write,pid=project)=>request(path,key,fields,pid);
  const schema=spec['/api/v1/projects/{id}/property-worklist'];
  const validate=new AjvJsonSchemaValidator().getValidator(schema.post.requestBody.content['application/json'].schema);
  const list=async queue=>{
    const data=await api(path+'?queue='+queue+'&property='+property);
    assert.deepEqual(data,await tool('pm_worklist',{queue,property}));
    assert.doesNotMatch(JSON.stringify(data),/Unit secret|Secret work|example.org|\/share\//i);
    assert.ok(new AjvJsonSchemaValidator().getValidator(schema.get.responses[200].content['application/json'].schema)(data).valid);
    return data.items;
  };
  const ids=[s.workspaceId,s.projectId];
  const check=async fields=>{
    assert.equal(validate(fields).valid,true,fields.action);
    for(const key of [read,noRead,staff]) assert.equal((await post(fields,key)).statusCode,403);
    for(const pid of [other,sibling]) assert.equal((await post(fields,write,pid)).statusCode,404);
    assert.equal((await post({...fields,property:wrong})).statusCode,404);
    assert.equal((await rpc('pm_worklist_update',{...fields,confirm:false},write)).isError,true);
    for(const bad of [{confirm:false},{revision:0},{id:'2'},{note:'Override'},{dispatch:true}])
      assert.equal((await post({...fields,...bad})).statusCode,400);
    assert.equal((await post({...fields,revision:fields.revision+7})).statusCode,409);
    await q("UPDATE pm_properties SET status='inactive' WHERE workspace_id=? AND project_id=? AND id=?",[...ids,property]);
    assert.equal((await post(fields)).statusCode,404);
    await q("UPDATE pm_properties SET status='managed',archived_at=NOW(3) WHERE workspace_id=? AND project_id=? AND id=?",[...ids,property]);
    assert.equal((await post(fields)).statusCode,404);
    await q('UPDATE pm_properties SET archived_at=NULL WHERE workspace_id=? AND project_id=? AND id=?',[...ids,property]);
  };
  const base=(action,id,revision=1)=>({action,id,property,revision,confirm:true});
  return {s,ids,unit,property,base,post,list,check,q};
}

test('owner priority reviews preserve repair details and block emergency downgrades, linked work and closed cases',async()=>{
  const {s,ids,unit,base,post,list,check}=await worklistFixture('repairs');
  const {createRequest,makeWorkOrder,closeRequest}=await import('../src/pm/requests.js');
  const details={unit_id:unit,description:'Secret work on sink',category:'plumbing',entry_ok:'1',pets:'Dog',availability:'Tuesday'};
  const {id}=await createRequest(s,details);
  const review={...base('repair-priority',id),priority:'urgent'};
  await check(review);
  for(const change of [{priority:'high'},{priority:''},{category:'roofing'},{summary:'Replace'},{unit_id:unit}])
    assert.equal((await post({...review,...change})).statusCode,400);
  const outcome=await tool('pm_worklist_update',review,write);
  assert.deepEqual(outcome,{saved:true,id,revision:2});
  assert.equal((await post(review)).statusCode,409);
  const item=(await list('repairs')).find(row=>row.id===id);
  assert.deepEqual([item.status,item.detail,item.revision],['triaged','urgent',2]);
  const saved=await one('SELECT description,category,entry_ok,pets,availability,work_order_id FROM pm_requests WHERE workspace_id=? AND project_id=? AND id=?',[...ids,id]);
  assert.deepEqual(saved,{description:details.description,category:'plumbing',entry_ok:1,pets:'Dog',availability:'Tuesday',work_order_id:null});
  assert.equal((await post({...review,revision:2,priority:'routine'})).statusCode,409);
  const danger=await createRequest(s,{...details,description:'Secret work — gas leak'});
  assert.equal((await post({...review,id:danger.id})).statusCode,409);
  assert.equal((await post({...review,id:danger.id,priority:'emergency'})).statusCode,200);
  await closeRequest(s,{request_id:danger.id,note:'Handled'});
  assert.equal((await post({...review,id:danger.id,priority:'emergency',revision:3})).statusCode,409);
  const order=await makeWorkOrder(s,{request_id:id});
  assert.equal((await post({...review,revision:3,priority:'emergency'})).statusCode,409);
  const wo=await one('SELECT status,priority FROM field_work_orders WHERE workspace_id=? AND project_id=? AND id=?',[...ids,order.work_order_id]);
  assert.deepEqual(wo,{status:'draft',priority:'urgent'});
  const events=(await tool('pm_worklist',{queue:'events'})).items.filter(e=>e.status==='pm.request.triaged');
  assert.deepEqual(events.map(e=>e.record),[id,danger.id]);
});

test('staff inspection dates and follow-up checklists use the existing job, preserve notes and prevent duplicate schedules',async()=>{
  const {s,ids,unit,base,post,list,check,q}=await worklistFixture('inspection');
  const {scheduleInspection,markDone}=await import('../src/pm/inspections.js');
  const first=await scheduleInspection(s,{unit_id:unit,performed_on:'2034-04-01',kind:'periodic'});
  const original=first.checklist_id;
  const date={...base('inspection-date',first.id),due:'2034-04-12'};
  await check(date);
  for(const due of ['2020-02-29','2034-02-29',null,'12/23/2034'])
    assert.equal((await post({...date,due})).statusCode,400);
  const update=await post(date);
  assert.equal(update.statusCode,200,update.body.slice(0,160));
  assert.deepEqual(update.json(),{saved:true,id:first.id,revision:2});
  assert.equal((await rpc('pm_worklist_update',date,write)).isError,true);
  assert.equal((await list('inspections'))[0].date,date.due);
  const names=()=>one('SELECT name FROM field_checklists WHERE workspace_id=? AND project_id=? AND id=?',[...ids,original]);
  assert.match((await names()).name,/2034-04-12/);
  await q("UPDATE field_checklists SET name='Secret work custom title' WHERE workspace_id=? AND project_id=? AND id=?",[...ids,original]);
  assert.equal((await tool('pm_worklist_update',{...date,revision:2,due:'2034-04-13'},write)).revision,3);
  assert.equal((await names()).name,'Secret work custom title');
  const follow={...base('inspection-followup',first.id,4),due:'2035-03-30'};
  assert.equal((await post({...follow,revision:3})).statusCode,409);
  await markDone(s,{inspection_id:first.id,performed_on:'2026-03-30'});
  assert.equal((await post({...date,revision:4})).statusCode,409);
  await check(follow);
  const race=await Promise.all([post(follow),rpc('pm_worklist_update',follow,write)]);
  assert.deepEqual([race[0].statusCode,!!race[1].isError],race[0].statusCode===200?[200,true]:[409,false]);
  const next=race[0].statusCode===200?race[0].json():JSON.parse(race[1].content[0].text);
  assert.ok(next.saved&&next.id!==first.id&&next.revision===1);
  assert.equal((await post(follow)).statusCode,409);
  const results=await list('inspections');
  assert.deepEqual(results.map(r=>[r.status,r.date]),[['done','2026-03-30'],['scheduled',follow.due]]);
  const copy=await one('SELECT checklist_id,job_id FROM pm_inspections WHERE workspace_id=? AND project_id=? AND id=?',[...ids,next.id]);
  assert.equal(copy.job_id,first.job_id);
  assert.notEqual(copy.checklist_id,original);
  const events=(await tool('pm_worklist',{queue:'events'})).items;
  assert.equal(events.filter(e=>e.record===first.id&&e.status==='pm.inspection.rescheduled').length,2);
  assert.equal(events.filter(e=>e.record===next.id&&e.status==='pm.inspection.scheduled').length,1);
  // A backdated correction cannot make the original request safe to replay.
  await markDone(s,{inspection_id:next.id,performed_on:'2026-03-29'});
  assert.equal((await post(follow)).statusCode,409);
  const resident=await scheduleInspection(s,{unit_id:unit,performed_on:'2034-04-01',kind:'move_in'});
  assert.equal((await post({...date,id:resident.id})).statusCode,409);
  await q("UPDATE pm_inspections SET status='signed' WHERE workspace_id=? AND project_id=? AND id=?",[...ids,next.id]);
  assert.equal((await post({...date,id:next.id,revision:2})).statusCode,409);
});

test('preventive service queue keeps asset names, task text, cadence and work orders private',async()=>{
  const {s,ids,unit,property,base,post,list,check}=await worklistFixture('equipment');
  const {equipmentChange}=await import('../src/pm/equipment.js');
  const asset=await equipmentChange(s,new Set(),{action:'register',property,name:'Private rival',reference:'Secret work',
    unit,months:'6',task:'Secret work on condenser',due:'2034-06-02'},false);
  const fields={...base('equipment-due',asset),due:'2034-06-15'};
  await check(fields);
  assert.deepEqual((await list('equipment')),[{id:asset,property,unit,status:'planned',date:'2034-06-02',detail:null,revision:1}]);
  assert.equal((await post({...fields,months:7})).statusCode,400);
  assert.equal((await post({...fields,due:'2020-01-01'})).statusCode,400);
  assert.equal((await tool('pm_worklist_update',fields,write)).revision,2);
  assert.equal((await post(fields)).statusCode,409);
  assert.equal((await list('equipment'))[0].date,fields.due);
  const events=(await tool('pm_worklist',{queue:'events'})).items;
  assert.equal(events.filter(e=>e.record===asset&&e.status==='pm.equipment.plan').length,1);
  const plan=await one('SELECT task,cadence_months,work_order_id FROM pm_equipment WHERE workspace_id=? AND project_id=? AND id=?',[...ids,asset]);
  assert.deepEqual(plan,{task:'Secret work on condenser',cadence_months:6,work_order_id:null});
  await equipmentChange(s,new Set(),{action:'draft',asset,property,revision:2},false);
  assert.equal((await list('equipment'))[0].status,'work-order');
  assert.equal((await post({...fields,revision:3})).statusCode,409);
  const {setView}=await import('../src/ui/library.js');
  for(const mode of ['classic','app']){
    await setView(owner.workspaceId,owner.userId,mode);
    const page=await owner.b.get('/pm/integrations?project='+project);
    assert.match(page.body,mode==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    for(const action of ['repair-priority','inspection-date','inspection-followup','equipment-due']) assert.ok(page.body.includes(action));
  }
  assert.equal(guard.calls.length,0);
});

const followupDate='2032-04-13';
async function confirmPlanning(f,fields){
  const path=spec['/api/v1/projects/{id}/property-worklist'].post;
  const valid=schema=>new AjvJsonSchemaValidator().getValidator(schema.content['application/json'].schema);
  assert.equal(valid(path.requestBody)(fields).valid,true);
  for(const key of [read,noRead,staff]) assert.equal((await f.post(fields,key)).statusCode,403);
  for(const pid of [other,sibling]) assert.equal((await f.post(fields,write,pid)).statusCode,404);
  for(const bad of [{confirm:false},{id:'1'},{dispatch:true},{decision:'approved'}])
    assert.equal((await f.post({...fields,...bad})).statusCode,400);
  assert.equal((await rpc('pm_worklist_update',{...fields,confirm:false},write)).isError,true);
  assert.equal((await f.post({...fields,revision:fields.revision+1})).statusCode,409);
  const result=await tool('pm_worklist_update',fields,write);
  assert.equal(valid(path.responses[200])(result).valid,true);
  assert.ok(result.saved&&result.id===fields.id&&result.task>0);
  return result;
}

test('approval follow-up is an internal task, with no permission to approve or send',async()=>{
  const f=await worklistFixture('approval-review');
  const {createRequest,makeWorkOrder}=await import('../src/pm/requests.js');
  const request=await createRequest(f.s,{unit_id:f.unit,description:'Secret work on drain',category:'plumbing'});
  await makeWorkOrder(f.s,{request_id:request.id,nte:'932.21'});
  const [record]=await f.list('approvals');
  assert.equal(record.status,'pending');
  assert.doesNotMatch(JSON.stringify(record),/93221|owner_contact/);
  const fields={...f.base('approval-followup',record.id,record.revision),due:followupDate};
  const result=await confirmPlanning(f,fields);
  const next=(await f.list('approvals'))[0];
  assert.equal(next.task,result.task);
  assert.equal(next.due,followupDate);
  assert.equal(next.status,'pending');
  assert.equal((await api('property-worklist',write,fields)).task,result.task);
  const {items}=await tool('pm_worklist',{queue:'events'});
  assert.ok(items.some(e=>e.status==='pm.approval.followup'&&e.record===record.id));
});

test('document queue requires the current snapshot and never returns a file or a recipient',async()=>{
  const f=await worklistFixture('folder-review');
  const {createContactTx}=await import('../src/crm/store.js');
  const {createLease,activateLease}=await import('../src/pm/leases.js');
  const resident=await createContactTx(f.s,{name:'Private rival'});
  const lease=await createLease(f.s,{unit_id:f.unit,tenant_contact_id:resident.id,start_on:'2026-04-01',rent:'1937.14'});
  await activateLease(f.s,{lease_id:lease.id});
  const [record]=await f.list('documents');
  assert.equal(record.id,lease.id);
  assert.match(record.snapshot,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(record),/193714|\.pdf|@/);
  const fields={...f.base('document-review',lease.id,record.revision),due:followupDate,snapshot:record.snapshot};
  assert.equal((await f.post({...fields,snapshot:'ab'})).statusCode,400);
  assert.equal((await f.post({...fields,snapshot:'0'.repeat(64)})).statusCode,409);
  const result=await confirmPlanning(f,fields);
  const next=(await f.list('documents'))[0];
  assert.deepEqual([next.date,next.detail],[followupDate,'review-scheduled']);
  assert.equal((await api('property-worklist',write,fields)).task,result.task);
});

test('community automation prepares a case and schedules a reminder without casting a ballot',async()=>{
  const f=await worklistFixture('board-review');
  const {updateAssociation}=await import('../src/pm/association.js');
  const {createContactTx}=await import('../src/crm/store.js');
  const {randomUUID}=await import('node:crypto');
  await f.q("UPDATE pm_properties SET kind='association' WHERE workspace_id=? AND project_id=? AND id=?",[...f.ids,f.property]);
  const c=await createContactTx(f.s,{name:'Private rival'});
  await updateAssociation(f.s,{property:f.property,action:'add',role:'chair',contact:c.id});
  const {item}=await updateAssociation(f.s,{property:f.property,action:'open',kind:'motion',title:'Private rival',
    description:'Secret work on roof',token:randomUUID(),due:'2032-05-01'});
  const [record]=await f.list('community');
  assert.equal(record.id,item);
  assert.equal(record.detail,'motion');
  const fields={...f.base('association-reminder',item,record.revision),due:followupDate};
  const result=await confirmPlanning(f,fields);
  assert.equal((await f.post(fields)).statusCode,409);
  const next=(await f.list('community'))[0];
  assert.equal(next.status,'scheduled');
  assert.equal(next.revision,result.revision);
  const ready=f.base('association-prepared',item,next.revision);
  assert.equal((await f.post({...ready,choice:'yes'})).statusCode,400);
  await api('property-worklist',write,ready);
  assert.equal((await f.list('community'))[0].status,'prepared');
  assert.equal((await one('SELECT choice FROM pm_association_ballots WHERE workspace_id=? AND project_id=? AND case_id=?',
    [...f.ids,item])).choice,null);
  const {items}=await tool('pm_worklist',{queue:'events'});
  for(const name of ['pm.association.reminder','pm.association.prepared'])
    assert.ok(items.some(e=>e.status===name&&e.record===f.property));
});
