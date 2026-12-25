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
const {createLease,activateLease,addDays,endLease,readLease,addParty,removeParty}=await import('../src/pm/leases.js');
const {runCharges,addCharge,postCharge,voidCharge,updateCharge}=await import('../src/pm/charges.js');
const {feeDates,generateFees}=await import('../src/pm/fee-plans.js');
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
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'PM fees','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId,b:session(userId,workspaceId)};
  const p=await createProperty(scope,{name:'Birch Court',unit_labels:'101,102'});
  const leases=[];
  for(const unit of (await readProperty(scope,p.id)).units){
    const lease=await createLease(scope,{unit_id:unit.id,new_contact_name:'Resident '+unit.label,
      start_on:today.slice(0,7)+'-01',end_on:addDays(today,130),due_day:'1',rent:'550'});
    await activateLease(scope,{lease_id:lease.id});
    leases.push(lease.id);
  }
  const url='/pm/fee-plans?project='+projectId+'&property='+p.id;
  return {...scope,leases,property:p.id,url};
}
const post=(s,input,actor=s.b)=>actor.post(s.url,{project:String(s.projectId),property:String(s.property),...input});
const terms=s=>({leases:s.leases.map(String),first:today,every:'7',unit:'days',count:'3',amount:'10.03',kind:'fee',label:'Reserved parking'});
const chargeIds=s=>q("SELECT * FROM pm_charges WHERE workspace_id=? AND project_id=? AND kind='fee' ORDER BY due_on,id",[s.workspaceId,s.projectId]);
async function preview(s,input=terms(s)){
  const page=await post(s,{action:'preview',...input});
  assert.equal(page.statusCode,200,page.body.slice(0,130));
  const $=load(page.body);
  const stamp=$('[name=stamp]').val();
  assert.ok(stamp);
  return {...input,action:'schedule',confirm:'1',stamp};
}
async function editor(s,property=s.property,perms=['money.view','money.edit','leases.edit']){
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Editor','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Reviewer '+user,permissions:['properties.assigned_only','properties.view','leases.view',...perms]});
  await setUserRole(s,{user_id:user,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:String(property)});
  return session(user,s.workspaceId);
}
test('month-end recurrence recovers the original day, supports custom intervals and rejects impossible dates',()=>{
  const first='2028-01-31';
  const dates=extra=>feeDates({first,every:'1',unit:'months',count:'3',...extra},first);
  assert.deepEqual(dates({}),['2028-01-31','2028-02-29','2028-03-31']);
  assert.deepEqual(dates({unit:'days',every:'14'}),['2028-01-31','2028-02-14','2028-02-28']);
  for(const bad of [{first:'2028-02-30'},{first:'2027-01-01'},{every:'0'},{count:'0.5'},{unit:'never'},{count:'99'}])
    assert.throws(()=>dates(bad),{statusCode:400});
});
test('both shells preview bulk drafts with no posting, prevent duplicate plans and preserve earlier drafts on repricing and cancellation',async()=>{
  const s=await setup();
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.url);
    assert.match(page.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(page.body,/Recurring fees/);
    const form=await preview(s);
    assert.equal((await post(s,{...form,confirm:''})).statusCode,400);
    assert.equal((await post(s,{...form,amount:'10.04'})).statusCode,409);
    assert.equal((await chargeIds(s)).length,0);
  }
  await addCharge(s,{lease_id:s.leases[0],kind:'fee',due_on:today,amount:'5'});
  const saved=await preview(s);
  const results=await Promise.all([post(s,saved),post(s,saved)]);
  assert.deepEqual(results.map(x=>x.statusCode).sort(),[303,409]);
  const first=await chargeIds(s);
  assert.deepEqual(first.map(x=>[Number(x.amount_cents),x.status]),[[500,'draft'],[1003,'draft'],[1003,'draft']]);
  const plan=await one('SELECT id FROM pm_fee_plans WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  const action={plan:String(plan.id),revision:'1',reason:'Revised agreement',confirm:'1'};
  assert.equal((await post(s,{...action,action:'reprice',amount:'9.99'})).statusCode,303);
  assert.equal((await post(s,{...action,action:'cancel'})).statusCode,409);
  await Promise.all([generateFees(s,{today:addDays(today,7)}),generateFees(s,{today:addDays(today,7)})]);
  assert.deepEqual((await chargeIds(s)).map(x=>Number(x.amount_cents)),[500,1003,1003,999,999]);
  assert.equal((await post(s,{...action,action:'cancel',revision:'2'})).statusCode,303);
  await runCharges({projectId:s.projectId,today:addDays(today,15)});
  assert.equal((await chargeIds(s)).length,5);
  assert.match((await s.b.get(s.url)).body,/Revised agreement/);
});
test('daily run honors lease expiration and creates only drafts for active opted-in leases',async()=>{
  const s=await setup();
  assert.equal((await post(s,{...terms(s),action:'preview',unit:'months',count:'8'})).statusCode,409);
  const saved=await preview(s,{...terms(s),first:addDays(today,1)});
  assert.equal((await post(s,saved)).statusCode,303);
  await endLease(s,{lease_id:s.leases[0]});
  await runCharges({projectId:s.projectId,today:addDays(today,1)});
  await runCharges({projectId:s.projectId,today:addDays(today,1)});
  const made=await chargeIds(s);
  assert.equal(made.length,1);
  assert.equal(made[0].status,'draft');
  assert.equal(Number(made[0].lease_id),s.leases[1]);
  assert.equal(Number(made[0].document_id),0);
});
test('waivers apply property limits, pause direct draft edits, require independent approval, audit denials and never change posted invoices',async()=>{
  const s=await setup(),staff=await editor(s);
  const ids=[s.workspaceId,s.projectId];
  async function late(amount,period){
    return (await q(`INSERT INTO pm_charges(workspace_id,project_id,lease_id,kind,period,due_on,amount_cents,status)
      VALUES (?,?,?,'late',?,?,?,'draft')`,[...ids,s.leases[0],period,today,amount])).insertId;
  }
  const charge=await late(5000,'2026-01');
  const request=id=>({action:'request',charge:String(id),revision:'1',reason:'Bank processing delay',confirm:'1'});
  const policy={action:'policy',max_amount:'50',limit:'1',terms:'One documented processing delay per lease year',confirm:'1'};
  assert.equal((await post(s,policy,staff)).statusCode,403);
  assert.equal((await post(s,policy)).statusCode,303);
  assert.equal((await post(s,request(await late(5001,'2026-02')),staff)).statusCode,409);
  const posted=await late(2000,'2026-03');
  const invoice=await postCharge(s,{charge_id:posted,today});
  assert.equal((await post(s,request(posted),staff)).statusCode,409);
  assert.equal((await post(s,request(charge),staff)).statusCode,303);
  const pending=async()=>String((await one("SELECT id FROM pm_fee_waivers WHERE workspace_id=? AND project_id=? AND state='pending'",ids)).id);
  const decide=async action=>({action,waiver:await pending(),reason:'Checked the lease and bank record',confirm:'1'});
  for(const apply of [updateCharge,postCharge,voidCharge])
    await assert.rejects(apply(s,{charge_id:charge,amount:'9.99'}),{statusCode:409,message:/pending waiver/});
  assert.equal((await post(s,await decide('approve'),staff)).statusCode,403);
  assert.equal((await post(s,await decide('deny'))).statusCode,303);
  assert.equal((await post(s,request(charge),staff)).statusCode,303);
  const approve=await decide('approve');
  const result=await Promise.all([post(s,approve),post(s,approve)]);
  assert.deepEqual(result.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal((await one('SELECT status FROM pm_charges WHERE id=?',[charge])).status,'void');
  assert.equal((await post(s,request(await late(500,'2026-04')),staff)).statusCode,409);
  assert.equal(Number((await one('SELECT total_cents FROM crm_documents WHERE id=?',[invoice.document_id])).total_cents),2000);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const page=await s.b.get(s.url);
    assert.match(page.body,/Bank processing delay/);
    assert.match(page.body,/Checked the lease/);
  }
});
test('fee controls require editing rights, assigned property and an unmixed project',async()=>{
  const s=await setup(),other=await setup();
  const wrong=await createProperty(s,{name:'Restricted'});
  const limited=await editor(s,wrong.id);
  assert.equal((await limited.get(s.url)).statusCode,404);
  assert.equal((await post(s,{action:'preview',...terms(s)},limited)).statusCode,404);
  assert.equal((await post(s,{action:'preview',...terms(s),leases:[String(other.leases[0])]})).statusCode,404);
  assert.equal((await post(s,{action:'preview',...terms(s)},await editor(s,s.property,['money.view']))).statusCode,403);
  assert.equal((await post(s,{action:'preview',...terms(s)},other.b)).statusCode,404);
});

test('posting refuses stale drafts, invalid issue dates leave the claim open and a changed household cannot inherit a scheduled charge',async()=>{
  const s=await setup();
  const current=await preview(s,{...terms(s),count:'1'});
  assert.equal((await post(s,current)).statusCode,303);
  const [fee]=await chargeIds(s);
  await updateCharge(s,{charge_id:fee.id,amount:'19.50'});
  await assert.rejects(postCharge(s,{charge_id:fee.id,revision:'1'}),{statusCode:409});
  await assert.rejects(postCharge(s,{charge_id:fee.id,today:'invalid'}),{statusCode:400});
  const original=(await readLease(s,s.leases[0])).parties[0];
  const replacement=(await readLease(s,s.leases[1])).parties[0];
  await addParty(s,{lease_id:s.leases[0],contact_id:replacement.contact_id,role:'tenant'});
  await removeParty(s,{lease_id:s.leases[0],party_id:original.id});
  await assert.rejects(postCharge(s,{charge_id:fee.id}),{statusCode:409,message:/resident changed/});
  const [saved]=await chargeIds(s);
  assert.equal(saved.posting_at,null);
  assert.equal(Number(saved.document_id),0);
  assert.equal(saved.status,'draft');
});
