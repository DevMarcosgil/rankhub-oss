import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty,addOwner,setRoleProperties}=await import('../src/pm/properties.js');
const {createLease,activateLease,addDays}=await import('../src/pm/leases.js');
const {seedPropertyManagement}=await import('../src/pm/seeds.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date;
let app;
const browser=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Moves','')",[workspaceId])).insertId;
  const url='/pm/moves?project='+projectId;
  const s={workspaceId,userId,projectId,url,b:browser(userId,workspaceId)};
  await seedPropertyManagement(s);
  const property=await createProperty(s,{name:'Bay Office',unit_labels:'A,B',address_line1:'12 Test Street',city:'Example',state:'KY'});
  const owner=await createContactTx(s,{name:'Test owner'});
  await addOwner(s,{property_id:property.id,contact_id:owner.id,pct:'100'});
  const units=(await readProperty(s,property.id)).units;
  const leases=[];
  for(const u of units){
    const c=await createContactTx(s,{name:'Renter '+u.label});
    const l=await createLease(s,{unit_id:u.id,tenant_contact_id:c.id,start_on:addDays(today,-30),end_on:today,rent:'900',deposit:'800',due_day:'1'});
    await activateLease(s,{lease_id:l.id});
    leases.push(l.id);
  }
  return {...s,property,units,leases,detail:url+'&property='+property.id};
}
const post=(s,fields)=>s.b.post(s.url,{project:String(s.projectId),property:String(s.property.id),...fields});
const selected=(s,kind='notice',day=today)=>({action:'preview',kind,...Object.fromEntries(s.leases.flatMap(id=>[['pick_'+id,'1'],['date_'+id,day]]))});
async function batch(s,fields){
  const res=await post(s,fields);
  assert.equal(res.statusCode,303,res.body.slice(0,150));
  const url=res.headers.location,detail=await s.b.get(url);
  const $=load(detail.body),stamp=$('input[name=stamp]').val(),batch=$('input[name=batch]').val();
  assert.ok(stamp&&batch);
  return {url,commit:{action:'commit',stamp,batch,confirm:'1'}};
}
test('Classic and ROS move-in appointment changes synchronize the first-lease checklist and protect stale edits',async()=>{
  const s=await setup(),lease=String(s.leases[0]);
  const detail=s.detail+'&lease='+lease;
  const fields={action:'appointment',lease,service:'internet',provider:'Fibre Collective',date:today,time:'14:30',
    reference:'INSTALL-001',state:'confirmed',person:'vendor',revision:'0',taskRevision:'0'};
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.detail);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(page.body,/Bay Office/);
    assert.match((await s.b.get(detail)).body,/Internet/);
  }
  assert.equal((await post(s,fields)).statusCode,303);
  assert.equal((await post(s,fields)).statusCode,409);
  const confirmed=await s.b.get(detail);
  assert.match(confirmed.body,/Fibre Collective/);
  const finish={...fields,state:'done',revision:'1',taskRevision:'1'};
  assert.equal((await post(s,{...finish,date:addDays(today,1)})).statusCode,400);
  assert.equal((await post(s,finish)).statusCode,303);
  const [task]=await q("SELECT task_state,responsible FROM pm_lease_move_in WHERE workspace_id=? AND project_id=? AND lease_id=? AND task_key='internet'",[s.workspaceId,s.projectId,lease]);
  assert.equal(task.task_state,'done');
  assert.equal(task.responsible,'vendor');
  const csv=await s.b.get(s.detail+'&format=csv');
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.match(csv.body,/Fibre Collective/);
});
test('bulk notice opens one turnover per lease, close requires separate review and confirmation, replay never duplicates',async()=>{
  const s=await setup();
  const read=()=>q('SELECT status FROM pm_leases WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id',[s.workspaceId,s.projectId,s.property.id]);
  const first=await batch(s,selected(s));
  assert.ok((await read()).every(l=>l.status==='active'));
  assert.equal((await post(s,{...first.commit,confirm:'0'})).statusCode,400);
  assert.equal((await post(s,{...first.commit,stamp:'wrong'})).statusCode,409);
  assert.equal((await post(s,first.commit)).statusCode,303);
  assert.equal((await post(s,first.commit)).statusCode,409);
  assert.ok((await read()).every(l=>l.status==='notice'));
  assert.equal((await q('SELECT id FROM pm_turnovers WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).length,2);
  assert.match((await s.b.get(first.url)).body,/Recorded/);
  assert.equal((await post(s,selected(s,'close'))).statusCode,409);
  for(const lease of s.leases)await handover(s,lease);
  const second=await batch(s,selected(s,'close'));
  assert.equal((await post(s,{...second.commit,handoff:'1'})).statusCode,303);
  assert.ok((await read()).every(l=>l.status==='ended'));
  assert.equal((await q('SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).length,0);
});
test('foreign leases, stale plans, early closure and restricted staff are denied',async()=>{
  const s=await setup(),foreign=await setup();
  assert.equal((await post(s,{...selected(s),['pick_'+foreign.leases[0]]:'1'})).statusCode,404);
  const review=await batch(s,selected(s,'notice',addDays(today,1)));
  assert.equal((await post(foreign,review.commit)).statusCode,404);
  const uid=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit','jobs.edit','jobs.view']});
  await setUserRole(s,{user_id:uid,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:''});
  assert.ok([403,404].includes((await browser(uid,s.workspaceId).get(review.url)).statusCode));
  await q('UPDATE pm_leases SET revision=revision+1 WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,s.leases[0]]);
  assert.equal((await post(s,review.commit)).statusCode,409);
  const checked=await batch(s,selected(s,'notice',addDays(today,1)));
  assert.equal((await post(s,checked.commit)).statusCode,303);
  assert.equal((await post(s,selected(s,'close'))).statusCode,409);
});

const {createTenantLink,revokeTenantLink}=await import('../src/pm/tenant-portal.js');
async function households(){
  const s=await setup(),links=[];
  await q('UPDATE pm_leases SET end_on=? WHERE workspace_id=? AND project_id=? AND property_id=?',
    [addDays(today,45),s.workspaceId,s.projectId,s.property.id]);
  for(const lease of s.leases)links.push((await createTenantLink(s,{lease_id:lease})).path);
  const lease=String(s.leases[0]),client=createBrowser(app);
  return {s,links,lease,client,url:links[0]+'/moves',other:links[1]+'/moves',
    request:{action:'request',service:'internet',revision:'0',date:addDays(today,4),time:'09:30'},
    offer:{action:'appointment',lease,service:'internet',provider:'Private company',reference:'STAFF-759',
      state:'planned',person:'vendor',revision:'0',taskRevision:'0',date:addDays(today,5),time:'14:00',responseRevision:'1'}};
}
const response=(status,revision)=>({action:status,service:'internet',revision:String(revision)});
async function fromStaff(s,lease){
  const detail=await s.b.get(s.detail+'&lease='+lease);
  assert.equal(detail.statusCode,200);
  const $=load(detail.body),item=$('[data-service=internet]');
  return item.find('input[name=requestId]').first().val();
}
test('household proposes a service time, staff counteroffer, resident accepts, staff confirms with no private reference disclosure',async()=>{
  const {s,links,lease,client,url,other,request,offer}=await households();
  assert.equal(load((await client.get(links[0])).body)('[href="'+url+'"]').length,1);
  const res=await client.get(url);
  assert.equal(res.statusCode,200);
  assert.match(res.headers['cache-control'],/no-store/);
  assert.match(res.headers['referrer-policy'],/no-referrer/);
  assert.doesNotMatch(res.body,/name="(lease|property|project|reference)"/);
  const attempts=await Promise.all([client.post(url,request),client.post(url,request)]);
  assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[303,409]);
  assert.doesNotMatch((await client.get(other)).body,/09:30/);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    assert.match((await s.b.get(s.detail)).body,/09:30/);
    assert.ok(await fromStaff(s,lease));
  }
  const requestId=await fromStaff(s,lease);
  assert.equal((await post(s,{...offer,requestId,state:'confirmed'})).statusCode,409);
  assert.equal((await post(s,{...offer,requestId})).statusCode,303);
  const offered=await client.get(url);
  assert.match(offered.body,/14:00/);
  assert.doesNotMatch(offered.body,/STAFF-759|Private company/);
  assert.equal((await client.post(other,response('accept',2))).statusCode,409);
  assert.equal((await client.post(url,response('accept',1))).statusCode,409);
  assert.equal((await client.post(url,response('accept',2))).statusCode,303);
  const confirmed={...offer,requestId,revision:'1',taskRevision:'1',responseRevision:'3',state:'confirmed'};
  assert.equal((await post(s,{...confirmed,time:'15:15'})).statusCode,409);
  assert.equal((await post(s,confirmed)).statusCode,303);
  assert.match((await client.get(url)).body,/Office confirmed/);
  assert.equal((await client.post(url,response('decline',4))).statusCode,409);
  assert.equal((await post(s,{...confirmed,revision:'2',taskRevision:'2',responseRevision:'4',state:'canceled'})).statusCode,303);
  assert.match((await client.get(url)).body,/Office canceled/);
});
test('revocation, rotation, date bounds, spoofed scope, stale staff responses, declines and lease expiry fail closed',async()=>{
  const {s,lease,client,url,request,offer}=await households();
  for(const invalid of [{lease},{project:'12'},{action:'confirmed'},{time:'24:50'},{date:addDays(today,-1)},
    {date:addDays(today,46)},{service:'other'},{revision:'bad'}]){
    assert.equal((await client.post(url,{...request,...invalid})).statusCode,400);
  }
  assert.equal((await client.post(url,request)).statusCode,303);
  const requestId=await fromStaff(s,lease);
  assert.equal((await post(s,{...offer,requestId})).statusCode,303);
  assert.equal((await client.post(url,response('decline',2))).statusCode,303);
  assert.equal((await post(s,{...offer,requestId,revision:'1',taskRevision:'1',responseRevision:'2'})).statusCode,409);
  assert.equal((await client.post(url,{...request,revision:'3'})).statusCode,303);
  const decline={action:'unavailable',lease,requestId,responseRevision:'4',service:'internet'};
  assert.equal((await post(s,decline)).statusCode,303);
  assert.match((await client.get(url)).body,/Office unavailable/);
  const newUrl=(await createTenantLink(s,{lease_id:lease})).path+'/moves';
  assert.equal((await client.get(url)).statusCode,404);
  assert.equal((await client.post(url,request)).statusCode,404);
  assert.doesNotMatch((await client.get(newUrl)).body,/Office unavailable|14:00|09:30/);
  assert.equal((await client.post(newUrl,{...request,service:'keys'})).statusCode,303);
  assert.equal((await client.post(newUrl,{action:'withdraw',revision:'1',service:'keys'})).statusCode,303);
  await revokeTenantLink(s,{lease_id:lease});
  assert.equal((await client.post(newUrl,request)).statusCode,404);
  const last=(await createTenantLink(s,{lease_id:lease})).path+'/moves';
  await q('UPDATE pm_leases SET end_on=? WHERE workspace_id=? AND project_id=? AND id=?',
    [addDays(today,-1),s.workspaceId,s.projectId,lease]);
  assert.equal((await client.get(last)).statusCode,404);
  assert.equal((await client.post(last,request)).statusCode,404);
});

const {markDone}=await import('../src/pm/inspections.js');
const {addDeduction,removeDeduction}=await import('../src/pm/turnovers.js');
const exitPage=(s,id)=>s.detail+'&exit='+id;
async function evidence(s,id){
  const page=await s.b.get(exitPage(s,id));
  assert.equal(page.statusCode,200,page.body.slice(0,150));
  return load(page.body);
}
async function handover(s,id){
  const lease=String(id);
  const scheduled=await post(s,{action:'walkthrough',lease,day:today});
  assert.equal(scheduled.statusCode,303,scheduled.body.slice(0,150));
  const inspection=new URL(scheduled.headers.location,'http://test').searchParams.get('id');
  assert.ok(inspection);
  await markDone(s,{inspection_id:inspection,performed_on:today});
  const $=await evidence(s,id);
  const fields={action:'handover',lease,stamp:$('[data-handover] input[name=stamp]').val(),
    inspection,keys:'returned',possession:today,due:addDays(today,14),proof:'Unit return '+lease,confirm:'1'};
  assert.equal((await post(s,{...fields,possession:addDays(today,1)})).statusCode,400);
  assert.equal((await post(s,fields)).statusCode,303);
  assert.equal((await post(s,fields)).statusCode,409);
  return fields;
}
test('handover and settlement stay reviewable after closure, match actual receipts and turn deductions, block duplicate evidence',async()=>{
  const s=await setup(),lease=String(s.leases[0]);
  const notices=await batch(s,selected(s));
  assert.equal((await post(s,notices.commit)).statusCode,303);
  for(const id of s.leases)await handover(s,id);
  const [turn]=await q('SELECT id FROM pm_turnovers WHERE workspace_id=? AND project_id=? AND lease_id=?',[s.workspaceId,s.projectId,lease]);
  const deposit=async id=>{
    const $=await evidence(s,id);
    return {action:'disposition',lease:String(id),stamp:$('[data-disposition] input[name=stamp]').val(),
      received:'600.10',ledger:'Resident ledger '+id,confirm:'1'};
  };
  const stale=await deposit(lease);
  const repair=await addDeduction(s,{turnover_id:turn.id,amount:'110.09',text:'Repair estimate'});
  assert.equal((await post(s,stale)).statusCode,409);
  for(const id of s.leases)assert.equal((await post(s,await deposit(id))).statusCode,303);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await evidence(s,lease);
    assert.match($('[data-disposition-review]').text(),/\$490\.01/);
    assert.match($('[data-disposition-review]').text(),/Repair estimate/);
    assert.equal($('[data-remittance]').length,0);
  }
  const closing=await batch(s,selected(s,'close'));
  assert.equal((await post(s,{...closing.commit,handoff:'1'})).statusCode,303);
  assert.match((await s.b.get(s.detail)).body,/Deposit follow-up/);
  const receipt=async id=>{
    const $=await evidence(s,id);
    return {action:'remittance',lease:String(id),stamp:$('[data-remittance] input[name=stamp]').val(),paid:today,
      amount:String(id)===lease?'490.01':'600.10',reference:'Refund #12',statement:'Delivery #'+id,confirm:'1'};
  };
  const paid=await receipt(lease);
  assert.equal((await post(s,{...paid,amount:'800'})).statusCode,400);
  assert.equal((await post(s,{...paid,paid:addDays(today,1)})).statusCode,400);
  assert.equal((await post(s,paid)).statusCode,303);
  assert.equal((await post(s,paid)).statusCode,409);
  assert.equal((await post(s,await receipt(s.leases[1]))).statusCode,409);
  assert.match((await evidence(s,lease))('[data-evidence]').text(),/Refund #12/);
  const csv=await s.b.get(exitPage(s,lease)+'&format=csv');
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.match(csv.body,/490\.01/);
  assert.doesNotMatch(csv.body,new RegExp('Delivery #'+s.leases[1]));
  await addDeduction(s,{turnover_id:turn.id,amount:'1',text:'Late change'});
  assert.match((await evidence(s,lease))('[data-stale]').text(),/changed/);
  assert.equal((await s.b.get(exitPage(s,lease)+'&format=csv')).statusCode,409);
  const queue=async()=>load((await s.b.get(s.detail)).body)('a[href="'+exitPage(s,lease)+'"]').text();
  assert.match(await queue(),/Deductions changed/);
  assert.equal((await post(s,await deposit(lease))).statusCode,303);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const $=await evidence(s,lease);
    assert.match($('[data-disposition-review]').text(),/Earlier refunds\s*\$490\.01/);
    assert.match($('[data-disposition-review]').text(),/Overpayment to review\s*\$1\.00/);
    assert.match($('[data-disposition-review]').text(),/Remaining refund\s*\$0\.00/);
    assert.match(await queue(),/Overpayment/);
    assert.equal($('[data-remittance]').length,0);
  }
  const duplicate={...paid,stamp:(await deposit(lease)).stamp,amount:'489.01',reference:'Repeat',statement:'Separate'};
  assert.equal((await post(s,duplicate)).statusCode,409);
  const corrected=await s.b.get(exitPage(s,lease)+'&format=csv');
  assert.match(corrected.body,/Earlier refunds.*490\.01/);
  assert.match(corrected.body,/Overpayment to review.*1\.00/);
  assert.match(corrected.body,/Remaining refund.*0\.00/);
  await removeDeduction(s,{deduction_id:repair.id});
  assert.equal((await post(s,await deposit(lease))).statusCode,303);
  const due={...await receipt(lease),reference:'Supplement',statement:'Second delivery'};
  assert.ok(due.stamp);
  assert.equal((await post(s,{...due,amount:'599.10'})).statusCode,400);
  assert.equal((await post(s,{...due,amount:'109.09'})).statusCode,303);
  assert.equal((await post(s,{...due,amount:'109.09'})).statusCode,409);
  assert.match((await evidence(s,lease))('[data-disposition-review]').text(),/Remaining refund\s*\$0\.00/);
  const final=await s.b.get(exitPage(s,lease)+'&format=csv');
  assert.match(final.body,/Remaining refund.*0\.00/);
  assert.match(final.body,/Supplement/);
  assert.match(final.body,/Refund #12/);
  assert.equal(Number((await one('SELECT SUM(amount_cents) total FROM pm_move_remittances WHERE workspace_id=? AND project_id=? AND lease_id=?',
    [s.workspaceId,s.projectId,lease])).total),59910);
  assert.equal((await q('SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).length,0);
});
test('bulk close rejects changed handover evidence and restricted staff cannot record or export deposit amounts',async()=>{
  const s=await setup(),lease=String(s.leases[0]);
  const notice=await batch(s,selected(s));
  await post(s,notice.commit);
  for(const id of s.leases)await handover(s,id);
  const plan=await batch(s,selected(s,'close'));
  const uid=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Desk','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Desk',permissions:['properties.view','leases.view','leases.edit','jobs.edit','jobs.view']});
  await setUserRole(s,{user_id:uid,role_id:role.id});
  const other=browser(uid,s.workspaceId);
  const staff=await other.get(exitPage(s,lease));
  assert.doesNotMatch(staff.body,/\$800\.00|data-disposition|Resident ledger/);
  assert.equal((await other.get(exitPage(s,lease)+'&format=csv')).statusCode,403);
  assert.equal((await other.post(s.url,{project:String(s.projectId),property:String(s.property.id),lease,action:'disposition'})).statusCode,403);
  await q("UPDATE pm_inspections SET revision=revision+1 WHERE workspace_id=? AND project_id=? AND lease_id=?",[s.workspaceId,s.projectId,lease]);
  assert.equal((await post(s,{...plan.commit,handoff:'1'})).statusCode,409);
  const foreign=await setup();
  assert.equal((await foreign.b.get(exitPage(foreign,lease))).statusCode,404);
});
