import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,closePool}=await import('../src/db.js');
const {businessDay}=await import('../src/field/store.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {createLease,activateLease}=await import('../src/pm/leases.js');
const {postCharge,addCharge,voidCharge}=await import('../src/pm/charges.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date;
const start=today.slice(0,7)+'-01';
let app;
const browser=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Recoveries','')",[workspaceId])).insertId;
  const url='/pm/recoveries?project='+projectId;
  const scope={workspaceId,userId,projectId,url,b:browser(userId,workspaceId)};
  const property=await createProperty(scope,{name:'Linden Plaza',unit_labels:'Shop A,Shop B',kind:'commercial',city:'Example',state:'KY',address_line1:'12 Fictional Road'});
  const units=(await readProperty(scope,property.id)).units;
  const ids=[];
  for(const unit of units){
    const contact=await createContactTx(scope,{name:unit.label+' resident'});
    const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:contact.id,start_on:start,rent:'800',deposit:'0',due_day:'1'});
    await activateLease(scope,{lease_id:lease.id});
    ids.push(lease.id);
  }
  const common={project:String(projectId),property:String(property.id),start,end:today,method:'utility-even'};
  return {...scope,property,ids,common};
}

async function form(s,method='utility-even'){
  const fields={...s.common,method};
  const res=await s.b.get('/pm/recoveries?'+new URLSearchParams(fields));
  assert.equal(res.statusCode,200,res.body.slice(0,120));
  const $=load(res.body);
  const roster=$('input[name=roster]').val();
  assert.ok(roster);
  return {...fields,action:'review',ref:'Meter 001',due:today,roster,total:'17.03',category:'Cooling',...Object.fromEntries(s.ids.map(id=>['pick_'+id,'1']))};
}
const post=(s,input)=>s.b.post(s.url,{project:String(s.projectId),...input});
async function save(s,input){
  const res=await post(s,input);
  assert.equal(res.statusCode,303,res.body.slice(0,140));
  const link=res.headers.location;
  const detail=await s.b.get(link);
  assert.equal(detail.statusCode,200);
  const $=load(detail.body);
  const batch=$('input[name=batch]').val(),stamp=$('input[name=stamp]').val();
  assert.ok(batch && stamp);
  return {link,approve:{action:'approve',batch,stamp,confirm:'1'}};
}
const rows=s=>q("SELECT id,lease_id,amount_cents,status,seq FROM pm_charges WHERE workspace_id=? AND project_id=? AND kind IN ('fee','utility') ORDER BY lease_id,seq",[s.workspaceId,s.projectId]);

test('both shells review saved utility splits. Concurrent approval adds exactly one draft per lease alongside existing charges',async()=>{
  const s=await setup();
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const index=await s.b.get(s.url);
    assert.equal(index.statusCode,200);
    assert.match(index.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(index.body,/Linden Plaza/);
    await form(s);
  }
  await addCharge(s,{lease_id:s.ids[0],kind:'utility',amount:'1',due_on:today});
  const input=await form(s),{link,approve}=await save(s,input);
  assert.equal((await rows(s)).length,1);
  assert.equal((await post(s,{...input,ref:' meter  001 '})).statusCode,409);
  assert.equal((await post(s,{...approve,confirm:''})).statusCode,400);
  assert.equal((await post(s,{...approve,stamp:'wrong'})).statusCode,409);
  const result=await Promise.all([post(s,approve),post(s,approve)]);
  assert.deepEqual(result.map(x=>x.statusCode).sort(),[303,409]);
  const charges=await rows(s);
  assert.deepEqual(charges.map(r=>Number(r.amount_cents)),[100,852,851]);
  assert.ok(charges.every(c=>c.status==='draft'));
  await voidCharge(s,{charge_id:charges[1].id});
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const result=await s.b.get(link);
    assert.match(result.body,/Voided/);
    assert.match(result.body,/\$17\.03/);
    assert.equal(load(result.body)('button[value=approve]').length,0);
  }
});

test('CAM estimates flow into a reconciliation. Overbilled tenants get a credit task and no negative draft',async()=>{
  const s=await setup();
  const weights=Object.fromEntries(s.ids.map(id=>['weight_'+id,'50']));
  const estimate=await save(s,{...await form(s,'estimate-share'),...weights,total:'20'});
  assert.equal((await post(s,estimate.approve)).statusCode,303);
  for(const c of await rows(s))await postCharge(s,{charge_id:c.id,today});
  const fields=await form(s,'cam-share');
  const prior=Object.fromEntries(s.ids.map(id=>['prior_'+id,'0']));
  const {approve,link}=await save(s,{...fields,...weights,...prior,total:'18',ref:'Annual reconciliation'});
  const detail=load((await s.b.get(link)).body);
  assert.match(detail('[data-credit]').text(),/\$2\.00/);
  assert.equal((await post(s,approve)).statusCode,303);
  assert.equal((await rows(s)).length,2);
  const credit={action:'resolve',batch:approve.batch,lease:String(s.ids[0]),reference:'Memo 120',confirm:'1'};
  assert.equal((await post(s,credit)).statusCode,303);
  assert.equal((await post(s,credit)).statusCode,409);
  assert.match((await s.b.get(link)).body,/Memo 120/);
});

test('stale lease data, mixed scopes and property restrictions block changes. Discarded references may be corrected',async()=>{
  const s=await setup(),other=await setup();
  const input=await form(s),{approve,link}=await save(s,input);
  assert.equal((await other.b.get(other.url+'&batch='+approve.batch)).statusCode,404);
  assert.equal((await post(other,approve)).statusCode,404);
  assert.equal((await post(s,{...input,project:String(other.projectId)})).statusCode,404);
  const second=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Second','')",[s.workspaceId])).insertId;
  assert.equal((await post(s,{...input,project:String(second)})).statusCode,400);
  const staff=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit','money.view','money.edit']});
  await setUserRole(s,{user_id:staff,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:''});
  const assigned=browser(staff,s.workspaceId);
  assert.ok([403,404].includes((await assigned.get(link)).statusCode));
  assert.ok([403,404].includes((await assigned.post(s.url,{...approve,project:String(s.projectId)})).statusCode));
  await q('UPDATE pm_leases SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',[s.ids[0],s.workspaceId,s.projectId]);
  assert.equal((await post(s,approve)).statusCode,409);
  assert.equal((await post(s,input)).statusCode,409);
  assert.equal((await rows(s)).length,0);
  assert.equal((await post(s,{...approve,action:'discard'})).statusCode,303);
  await save(s,await form(s));
});
