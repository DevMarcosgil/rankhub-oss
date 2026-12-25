import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb, resetTables, createBrowser} from './helpers.js';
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
const {createProperty,readProperty,setRoleProperties}=await import('../src/pm/properties.js');
const {addDays,createLease,activateLease}=await import('../src/pm/leases.js');
const {createTenantLink,revokeTenantLink}=await import('../src/pm/tenant-portal.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date, day=addDays(today,2);
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Shared spaces',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Community','')",[workspaceId])).insertId;
  const scope={workspaceId,userId,projectId},url='/pm/amenities?project='+projectId;
  const b=session(userId,workspaceId);
  const property=await createProperty(scope,{name:'Lake Park',unit_labels:'Blue door\nGreen door'});
  const members=[];
  for(const unit of (await readProperty(scope,property.id)).units){
    const contact=await createContactTx(scope,{name:unit.label+' resident'});
    const lease=await createLease(scope,{unit_id:unit.id,tenant_contact_id:contact.id,start_on:addDays(today,-1),rent:'900'});
    await activateLease(scope,{lease_id:lease.id});
    const link=await createTenantLink(scope,{lease_id:lease.id});
    members.push({id:lease.id,portal:link.path,base:link.path+'/amenities',client:createBrowser(app)});
  }
  const staff=(fields,client=b)=>client.post(url,{project:String(projectId),...fields});
  const config={action:'create',property:String(property.id),name:'Gathering room',opens:'08:00',closes:'18:00',minutes:'60',
    capacity:'8',daily:'1',window:'14',days:'daily',deposit:'40.05'};
  const created=await staff(config);
  assert.equal(created.statusCode,303,created.body.slice(0,200));
  const amenity=new URL(created.headers.location,'http://test').searchParams.get('amenity');
  assert.ok(amenity);
  const book={action:'reserve',amenity,day,start:'09:00',guests:'3',deposit:'4005'};
  const detail=url+'&amenity='+amenity+'&day='+day;
  return {scope,url,b,staff,config,amenity,members,property,book,detail};
}
const reserve=(m,body)=>m.client.post(m.base,body);
const records=(s)=>q('SELECT * FROM pm_amenity_bookings WHERE workspace_id=? AND project_id=? ORDER BY id',[s.workspaceId,s.projectId]);

test('both shells manage the same calendar, the resident sees public events only, and a blackout releases cleanly',async()=>{
  const {scope,b,detail,staff,members:[m],book,amenity}=await setup();
  for(const view of ['classic','app']){
    await setView(scope.workspaceId,scope.userId,view);
    const r=await b.get(detail);
    assert.equal(r.statusCode,200);
    assert.match(r.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    const $=load(r.body);
    assert.match($('[data-amenities]').text(),/Gathering room/);
    assert.equal($('[data-amenities] input[name=_csrf]').length>0,true);
    assert.equal((await staff({action:'block',amenity,day,start:'09:00'})).statusCode,303);
    assert.equal((await reserve(m,book)).statusCode,409);
    const block=(await records(scope)).at(-1);
    assert.equal((await staff({action:'cancel',amenity,booking:String(block.id)})).statusCode,303);
  }
  assert.equal((await staff({action:'event',amenity,day,start:'10:00',title:'Potluck <cookies>'})).statusCode,303);
  assert.equal((await staff({...book,lease:String(m.id)})).statusCode,303);
  const page=await m.client.get(m.portal);
  assert.equal(load(page.body)('[href="'+m.base+'"]').length,1);
  const publicPage=await m.client.get(m.base+'?amenity='+amenity+'&day='+day);
  assert.equal(publicPage.statusCode,200);
  assert.match(publicPage.headers['cache-control'],/no-store/);
  assert.match(publicPage.body,/Potluck &lt;cookies&gt;/);
  assert.match(publicPage.body,/Your reservations/);
  assert.doesNotMatch(publicPage.body,/Blue door|Green door|name="lease"|name="reference"/);
  assert.equal((await reserve(m,{action:'block',amenity,day,start:'11:00'})).statusCode,403);
});

test('competing leases cannot double book, spoof another lease, cancel another booking or exceed capacity or day limits',async()=>{
  const {scope,members,book,amenity}=await setup();
  const result=await Promise.all(members.map(m=>reserve(m,book)));
  assert.deepEqual(result.map(r=>r.statusCode).sort(),[303,409]);
  const [r]=await records(scope);
  const winner=members.find(m=>m.id===r.lease_id),other=members.find(m=>m!==winner);
  assert.ok(winner);
  const cancel={action:'cancel',amenity,booking:String(r.id)};
  const page=await other.client.get(other.base+'?amenity='+amenity+'&day='+day);
  assert.doesNotMatch(page.body,/name="booking"|Blue door|Green door/);
  assert.equal((await reserve(other,cancel)).statusCode,404);
  assert.equal((await reserve(winner,{...book,start:'10:00'})).statusCode,409);
  assert.equal((await reserve(other,{...book,start:'10:00',lease:String(winner.id)})).statusCode,400);
  assert.equal((await reserve(winner,cancel)).statusCode,303);
  for(const change of [{guests:'9'},{guests:'0'},{start:'09:15'},{start:'18:00'},{day:addDays(today,-1)},{day:addDays(today,15)},{day:'2026-02-30'}]){
    assert.equal((await reserve(other,{...book,...change})).statusCode,400);
  }
  assert.equal((await reserve(other,{...book,deposit:'0'})).statusCode,409);
  assert.equal((await reserve(other,book)).statusCode,303);
  assert.equal((await records(scope)).length,2);
  await revokeTenantLink(scope,{lease_id:other.id});
  assert.equal((await reserve(other,book)).statusCode,404);
  assert.equal((await other.client.get(other.base)).statusCode,404);
});

test('deposit references stay with staff, returns survive cancellation, receipts cannot be booked twice',async()=>{
  const {scope,staff,members:[m],book,amenity,b,detail}=await setup();
  assert.equal((await reserve(m,book)).statusCode,303);
  const [r]=await records(scope);
  assert.equal(Number(r.deposit_cents),4005);
  const hold={action:'hold',amenity,booking:String(r.id),reference:'Private receipt 041'};
  const giveBack={...hold,action:'refund',reference:'Return 043'};
  assert.equal((await staff(giveBack)).statusCode,409);
  assert.equal((await staff(hold)).statusCode,303);
  assert.equal((await staff(hold)).statusCode,409);
  assert.equal((await reserve(m,giveBack)).statusCode,403);
  assert.equal((await reserve(m,{action:'cancel',amenity,booking:String(r.id)})).statusCode,303);
  const tenant=await m.client.get(m.base);
  assert.match(tenant.body,/40\.05/);
  assert.doesNotMatch(tenant.body,/Private receipt/);
  assert.match((await b.get(detail)).body,/Private receipt 041/);
  assert.equal((await staff(giveBack)).statusCode,303);
  assert.equal((await staff(giveBack)).statusCode,409);
  const [returned]=await records(scope);
  assert.equal(returned.deposit_state,'returned');
  assert.equal(returned.refund_ref,'Return 043');
  const counts=await one('SELECT COUNT(*) n FROM pm_charges WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId]);
  assert.equal(Number(counts.n),0);
});

test('access follows staff assignments, workspace and lease eligibility including move-out and disabled apps',async()=>{
  const s=await setup(),other=await setup(),[resident]=s.members;
  assert.equal((await other.b.get(s.detail)).statusCode,404);
  assert.equal((await reserve(other.members[0],s.book)).statusCode,404);
  const {scope,config,staff,amenity,book}=s;
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Assistant','disabled','member')",[scope.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(scope,{name:'Community host',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit']});
  await setUserRole(scope,{user_id:user,role_id:role.id});
  const member=session(user,scope.workspaceId);
  assert.equal((await member.get(s.detail)).statusCode,404);
  assert.equal((await staff(config,member)).statusCode,404);
  await setRoleProperties(scope,{role_id:role.id,property_ids:config.property});
  assert.equal((await member.get(s.detail)).statusCode,200);
  assert.equal((await staff({...config,name:'Lobby'},member)).statusCode,403);
  assert.equal((await staff({action:'pause',amenity})).statusCode,303);
  assert.equal((await reserve(resident,book)).statusCode,409);
  assert.equal((await staff({action:'resume',amenity})).statusCode,303);
  await q("UPDATE pm_leases SET status='notice',move_out_on=? WHERE workspace_id=? AND project_id=? AND id=?",[addDays(today,1),scope.workspaceId,scope.projectId,resident.id]);
  assert.equal((await reserve(resident,book)).statusCode,409);
  await setWorkspaceApps(scope.workspaceId,['pm'],{status:'canceled',source:'owner'});
  assert.equal((await reserve(s.members[1],book)).statusCode,404);
});
