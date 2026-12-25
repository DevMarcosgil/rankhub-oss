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
const {createRole,setUserRole}=await import('../src/field/team.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {createLease,activateLease,addDays,endLease,addRentStep,removeRentStep,readLease,updateLease,offerRenewal}=await import('../src/pm/leases.js');
const {termEnd}=await import('../src/pm/renewal-desk.js');
const today=businessDay().date;
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'PM renewals','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId,b:session(userId,workspaceId)};
  const p=await createProperty(scope,{name:'Birch Court',unit_labels:'101,102'});
  const leases=[];
  for(const unit of (await readProperty(scope,p.id)).units){
    const lease=await createLease(scope,{unit_id:unit.id,new_contact_name:'Resident '+unit.label,
      start_on:today.slice(0,7)+'-01',end_on:addDays(today,130),due_day:'1',rent:'550'});
    await activateLease(scope,{lease_id:lease.id});
    leases.push(lease.id);
  }
  const url='/pm/renewal-desk?project='+projectId;
  return {...scope,leases,property:p.id,url};
}
const post=(s,input,actor=s.b)=>actor.post(s.url,{project:String(s.projectId),...input});
const policy={action:'policy',confirm:'1',months:'12',increase:'4',cap:'5',notice:'30',spacing:'20',reason:'Board review'};
const offer=s=>({mode:'renewal',leases:s.leases.map(String),months:'12',increase:'4'});
const step=s=>({...offer(s),mode:'step',effective:addDays(today,60)});
const actions=s=>q('SELECT * FROM pm_renewal_actions WHERE workspace_id=? AND project_id=? ORDER BY id',[s.workspaceId,s.projectId]);
async function preview(s,input){
  const page=await post(s,{...input,action:'preview'});
  assert.equal(page.statusCode,200,page.body.slice(0,120));
  const stamp=load(page.body)('input[name=stamp]').val();
  assert.ok(stamp);
  return {...input,stamp,confirm:'1',action:'save'};
}
test('anniversary math handles short months, leap days and first-of-month starts',()=>{
  assert.equal(termEnd('2028-02-29',12),'2029-02-28');
  assert.equal(termEnd('2028-01-31',1),'2028-02-29');
  assert.equal(termEnd('2028-03-01',12),'2029-02-28');
  assert.equal(termEnd('2028-01-05',1),'2028-02-04');
});
test('bulk renewals use effective rent and native drafts in Classic and ROS, stale or duplicate requests leave no partial results',async()=>{
  const s=await setup();
  await addRentStep(s,{lease_id:s.leases[0],effective_on:addDays(today,45),rent:'600.11'});
  assert.equal((await post(s,policy)).statusCode,303);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const index=await s.b.get(s.url);
    assert.match(index.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(index.body,/Birch Court/);
    const form=await preview(s,offer(s));
    assert.equal((await post(s,{...form,confirm:''})).statusCode,400);
    assert.equal((await post(s,{...form,increase:'4.01'})).statusCode,409);
    assert.equal((await actions(s)).length,0);
  }
  const form=await preview(s,offer(s));
  const both=await Promise.all([post(s,form),post(s,form)]);
  assert.deepEqual(both.map(x=>x.statusCode).sort(),[303,409]);
  const records=await actions(s);
  assert.equal(records.length,2);
  const drafts=await Promise.all(records.map(a=>readLease(s,a.result_id)));
  assert.deepEqual(drafts.map(d=>[d.renewal_of_id,d.rent_cents,d.status,d.tenants,d.document_id]),
    [[s.leases[0],62411,'draft',1,null],[s.leases[1],57200,'draft',1,null]]);
  for(const id of s.leases) assert.equal((await readLease(s,id)).status,'active');
  await assert.rejects(updateLease(s,{lease_id:drafts[0].id,rent:'950'}),{statusCode:409});
  await updateLease(s,{lease_id:drafts[0].id,rent:'608'});
  assert.equal((await readLease(s,drafts[0].id)).rent_cents,60800);
});
test('cap and notice controls protect increases, verified proposals apply once with a separate action and leave existing charges intact',async()=>{
  const s=await setup();
  assert.equal((await post(s,policy)).statusCode,303);
  for(const bad of [{increase:'5.01'},{effective:addDays(today,29)},{effective:addDays(today,131)}]){
    assert.equal((await post(s,{...step(s),...bad,action:'preview'})).statusCode,409);
  }
  await assert.rejects(addRentStep(s,{lease_id:s.leases[0],rent:'560',effective_on:addDays(today,60)}),{statusCode:409});
  await assert.rejects(offerRenewal(s,{lease_id:s.leases[0],rent:'599',end_on:addDays(today,400)}),{statusCode:409});
  const saved=await preview(s,step(s));
  assert.equal((await post(s,saved)).statusCode,303);
  const [a,b]=await actions(s);
  assert.equal((await readLease(s,a.lease_id)).steps.length,0);
  const approve={action:'apply',item:String(a.id),confirm:'1',reference:'Receipt 1122',served:today};
  assert.equal((await post(s,{...approve,served:addDays(today,1)})).statusCode,400);
  assert.equal((await post(s,{...approve,reference:''})).statusCode,400);
  const attempts=await Promise.all([post(s,approve),post(s,approve)]);
  assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[303,409]);
  const active=await readLease(s,a.lease_id);
  assert.equal(active.steps.length,1);
  assert.equal(active.steps[0].rent_cents,57200);
  assert.equal(active.rent_in_force_cents,55000);
  assert.equal((await post(s,{...policy,cap:'4.5'})).statusCode,303);
  assert.equal((await post(s,{...approve,item:String(b.id)})).statusCode,409);
  assert.equal((await post(s,{...approve,item:String(b.id),action:'withdraw'})).statusCode,303);
  assert.equal((await readLease(s,b.lease_id)).steps.length,0);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM pm_charges WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).n),0);
});
test('rights and assignment constrain every bulk target, changed leases prevent stale approval',async()=>{
  const s=await setup(),other=await setup();
  const p=await createProperty(s,{name:'South Hall'});
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Editor','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Editor',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit','money.view','money.edit']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:String(p.id)});
  const limited=session(user,s.workspaceId);
  assert.equal((await post(s,policy,limited)).statusCode,403);
  assert.equal((await post(s,policy)).statusCode,303);
  assert.doesNotMatch((await limited.get(s.url)).body,/Birch Court/);
  assert.equal((await post(s,{...offer(s),action:'preview'},limited)).statusCode,404);
  assert.equal((await post(s,{...offer(s),action:'preview',leases:[String(s.leases[0]),String(other.leases[1])]})).statusCode,404);
  const saved=await preview(s,offer(s));
  await endLease(s,{lease_id:s.leases[1]});
  assert.equal((await post(s,saved)).statusCode,409);
  assert.equal((await actions(s)).length,0);
});
test('a stricter policy applies to the first commitment of an editable renewal, not to the daily scheduled transition',async()=>{
  const s=await setup();
  assert.equal((await post(s,policy)).statusCode,303);
  assert.equal((await post(s,await preview(s,offer(s)))).statusCode,303);
  const [first,second]=await actions(s);
  const scheduled=await activateLease(s,{lease_id:first.result_id});
  assert.equal(scheduled.scheduled,true);
  assert.equal((await post(s,{...policy,cap:'2',increase:'2'})).statusCode,303);
  await assert.rejects(activateLease(s,{lease_id:second.result_id}),{statusCode:409});
  assert.equal((await readLease(s,second.result_id)).scheduled,false);
  assert.equal((await readLease(s,second.lease_id)).status,'active');
  await updateLease(s,{lease_id:second.result_id,rent:'561'});
  assert.equal((await activateLease(s,{lease_id:second.result_id})).scheduled,true);
  const live=await activateLease(s,{lease_id:first.result_id},{today:scheduled.starts_on});
  assert.equal(live.status,'active');
  assert.equal((await readLease(s,first.lease_id)).status,'ended');
});
test('renewal history shows the scheduled date, keeps draft actions only on editable renewals and protects scheduled pricing',async()=>{
  const s=await setup();
  const prior=await addRentStep(s,{lease_id:s.leases[0],effective_on:addDays(today,40),rent:'600'});
  assert.equal((await post(s,policy)).statusCode,303);
  assert.equal((await post(s,await preview(s,offer(s)))).statusCode,303);
  const [first,second]=await actions(s);
  const scheduled=await activateLease(s,{lease_id:first.result_id});
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.url);
    const $=load(page.body);
    const section=id=>$('a[href="/pm/lease?project='+s.projectId+'&id='+id+'"]').closest('section');
    assert.ok(section(first.result_id).text().includes('Scheduled from '+scheduled.starts_on));
    assert.doesNotMatch(section(first.result_id).text(),/Find a renewal form/);
    assert.match(section(second.result_id).text(),/Find a renewal form/);
  }
  await assert.rejects(removeRentStep(s,{lease_id:first.lease_id,step_id:prior.id}),{statusCode:409});
  await assert.rejects(addRentStep(s,{lease_id:first.lease_id,effective_on:addDays(today,100),rent:'400'}),{statusCode:409});
  assert.equal((await readLease(s,first.lease_id)).steps.length,1);
});
test('a new discount or deletion cannot rewrite the base or spacing of an approved increase',async()=>{
  const s=await setup();
  const prior=await addRentStep(s,{lease_id:s.leases[0],effective_on:addDays(today,32),rent:'600'});
  assert.equal((await post(s,policy)).statusCode,303);
  assert.equal((await post(s,await preview(s,step(s)))).statusCode,303);
  const [a,b]=await actions(s);
  for(const row of [a,b]){
    assert.equal((await post(s,{action:'apply',item:String(row.id),confirm:'1',reference:'Reviewed',served:today})).statusCode,303);
  }
  await assert.rejects(addRentStep(s,{lease_id:b.lease_id,effective_on:addDays(today,55),rent:'400'}),{statusCode:409});
  await assert.rejects(removeRentStep(s,{lease_id:a.lease_id,step_id:prior.id}),{statusCode:409});
  assert.deepEqual((await readLease(s,a.lease_id)).steps.map(r=>r.rent_cents),[60000,62400]);
  const latest=(await readLease(s,b.lease_id)).steps;
  assert.deepEqual(latest.map(r=>r.rent_cents),[57200]);
  await removeRentStep(s,{lease_id:b.lease_id,step_id:latest[0].id});
  await addRentStep(s,{lease_id:b.lease_id,effective_on:addDays(today,55),rent:'400'});
  assert.deepEqual((await readLease(s,b.lease_id)).steps.map(r=>r.rent_cents),[40000]);
});
test('the latest draft edit controls internal preparation time and an effective discount needs a reviewed increase to end',async()=>{
  const s=await setup();
  for(const lease_id of s.leases) await updateLease(s,{lease_id,end_on:addDays(today,10)});
  const first=await offerRenewal(s,{lease_id:s.leases[0],rent:'560'});
  const second=await offerRenewal(s,{lease_id:s.leases[1],rent:'560'});
  const prepared=addDays(today,-45)+' 12:00:00';
  await q('UPDATE pm_leases SET created_at=?,updated_at=? WHERE workspace_id=? AND project_id=? AND id IN (?)',
    [prepared,prepared,s.workspaceId,s.projectId,[first.id,second.id]]);
  await updateLease(s,{lease_id:second.id,rent:'561'});
  assert.equal((await post(s,policy)).statusCode,303);
  assert.equal((await activateLease(s,{lease_id:first.id})).scheduled,true);
  await assert.rejects(activateLease(s,{lease_id:second.id}),{statusCode:409});
  await endLease(s,{lease_id:second.id});
  const change=await addRentStep(s,{lease_id:s.leases[1],rent:'450',effective_on:today});
  await assert.rejects(removeRentStep(s,{lease_id:s.leases[1],step_id:change.id}),{statusCode:409});
  assert.equal((await readLease(s,s.leases[1])).rent_in_force_cents,45000);
});
test('lowering the draft base cannot turn a later discount into an unreviewed increase',async()=>{
  const s=await setup();
  assert.equal((await post(s,policy)).statusCode,303);
  const offer=await offerRenewal(s,{lease_id:s.leases[0],rent:'560'});
  const discount=await addRentStep(s,{lease_id:offer.id,rent:'550',effective_on:addDays(today,180)});
  await assert.rejects(updateLease(s,{lease_id:offer.id,rent:'400'}),{statusCode:409});
  await removeRentStep(s,{lease_id:offer.id,step_id:discount.id});
  await updateLease(s,{lease_id:offer.id,rent:'400'});
  assert.equal((await readLease(s,offer.id)).rent_cents,40000);
});
