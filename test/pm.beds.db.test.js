import {test, before, after} from 'node:test';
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
const {createRole,setUserRole}=await import('../src/field/team.js');
const {createProperty,readProperty,listProperties,setRoleProperties,updateUnit}=await import('../src/pm/properties.js');
const {readOperations}=await import('../src/pm/operations.js');
const {createLease,activateLease,addDays,endLease,addParty,readLease,updateLease}=await import('../src/pm/leases.js');
const {generateRent,postCharge}=await import('../src/pm/charges.js');
const {openTurnover}=await import('../src/pm/turnovers.js');
const {bedBoard}=await import('../src/pm/beds.js');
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
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Student housing','')",[workspaceId])).insertId;
  const url='/pm/beds?project='+projectId;
  const scope={workspaceId,userId,projectId,url,b:session(userId,workspaceId)};
  const p=await createProperty(scope,{name:'North Hall',unit_labels:'101,102'});
  const [room,second]= (await readProperty(scope,p.id)).units;
  const a=await createContactTx(scope,{name:'Resident A'}),b=await createContactTx(scope,{name:'Resident B'});
  return {...scope,room,second,a,bId:b.id,propertyId:p.id};
}
const post=(s,data,b=s.b)=>b.post(s.url,{project:String(s.projectId),...data});
const split=(s,ch={})=>({action:'split',room:String(s.room.id),revision:String(s.room.revision),count:'2',rate:'450.10',confirm:'1',...ch});
const firstRoom=async s=>(await bedBoard(s)).rooms.find(r=>r.id===s.room.id);
const leaseTerms={start_on:today.slice(0,7)+'-01',end_on:addDays(today,120),due_day:'1',rent:'435.51',deposit:'90'};
const assign=(s,r,ch={})=>({action:'assign',room:String(r.id),bed:String(r.beds[0].id),tenant_contact_id:String(s.a.id),...leaseTerms,...ch});
const restore=r=>({action:'restore',room:String(r.id),revision:String(r.revision),confirm:'1'});

test('split and match requested roommates in Classic and ROS with independent native rent and invoice recipients',async()=>{
  for(const view of ['classic','app']){
    const s=await setup();
    await setView(s.workspaceId,s.userId,view);
    const start=await s.b.get(s.url);
    assert.equal(start.statusCode,200);
    assert.match(start.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(start.headers['cache-control'],/no-store/);
    assert.match(start.body,/North Hall/);
    assert.equal((await post(s,split(s))).statusCode,303);
    const r=await firstRoom(s);
    assert.equal(r.available,2);
    const pair=assign(s,r,{partner:String(r.beds[1].id),partner_contact_id:String(s.bId),partner_rent:'450.10',mutual:'1'});
    const page=await s.b.get(s.url+'&room='+r.id+'&bed='+pair.bed);
    assert.equal(page.statusCode,200);
    const $=load(page.body);
    assert.equal($('[data-pm-beds] h1').text(),'Student housing');
    assert.match($('[data-pm-beds]').text(),/Roommate/);
    assert.equal($('[name=partner] option[value="'+pair.partner+'"]').length,1);
    assert.equal((await post(s,{...pair,mutual:''})).statusCode,400);
    assert.equal((await post(s,{...pair,partner_contact_id:pair.tenant_contact_id})).statusCode,409);
    assert.equal((await post(s,{...pair,partner_rent:'0.001'})).statusCode,400);
    assert.equal((await firstRoom(s)).available,2);
    assert.equal((await post(s,pair)).statusCode,303);
    const held=await firstRoom(s);
    assert.equal(held.available,0);
    assert.deepEqual(held.beds.map(x=>x.lease.status),['draft','draft']);
    const drafts=held.beds.map(x=>x.lease.id);
    assert.equal((await post(s,pair)).statusCode,409);
    assert.equal(Number((await one('SELECT COUNT(*) n FROM pm_charges WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).n),0);
    for(const id of drafts){
      await activateLease(s,{lease_id:id});
      const [charge]=await generateRent(s,id,{today});
      await postCharge(s,{charge_id:charge,today});
    }
    const invoices=await q(`SELECT d.contact_id,c.amount_cents FROM pm_charges c JOIN crm_documents d
      ON d.id=c.document_id AND d.workspace_id=c.workspace_id AND d.project_id=c.project_id
      WHERE c.workspace_id=? AND c.project_id=? ORDER BY c.lease_id`,[s.workspaceId,s.projectId]);
    assert.deepEqual(invoices.map(x=>[Number(x.contact_id),Number(x.amount_cents)]),[[s.a.id,43551],[s.bId,45010]]);
    const live=await s.b.get(s.url);
    assert.match(live.body,/Resident A/);
    assert.match(live.body,/Resident B/);
    assert.match(live.body,/\$435\.51/);
    assert.equal((await firstRoom(s)).occupied,2);
    assert.equal((await post(s,restore(r))).statusCode,409);
    await endLease(s,{lease_id:drafts[0]});
    assert.equal((await firstRoom(s)).available,1);
    assert.equal((await readLease(s,drafts[1])).status,'active');
    await endLease(s,{lease_id:drafts[1]});
    assert.equal((await post(s,restore(await firstRoom(s)))).statusCode,303);
    assert.equal((await bedBoard(s)).rooms.length,0);
    assert.equal((await readLease(s,drafts[0])).status,'ended');
    const whole=await createLease(s,{unit_id:r.id,tenant_contact_id:s.a.id,...leaseTerms});
    await activateLease(s,{lease_id:whole.id});
    await assert.rejects(createLease(s,{unit_id:r.beds[0].id,...leaseTerms}),{statusCode:409});
    await assert.rejects(updateUnit(s,{unit_id:r.beds[0].id,status:'vacant'}),{statusCode:409});
  }
});

test('legacy routes respect room locks and bed capacity, no nested split or duplicate live occupancy',async()=>{
  const s=await setup();
  for(const bad of [{confirm:'0'},{count:'2.5'},{count:'500'},{rate:'0'},{rate:'1e3'}])
    assert.equal((await post(s,split(s,bad))).statusCode,400);
  const results=await Promise.all([post(s,split(s)),post(s,split(s))]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
  const r=await firstRoom(s);
  const [a,b]=r.beds;
  const totals=await readOperations(s,{leases:true});
  assert.equal(Number(totals.units),3);
  assert.equal(Number(totals.vacant),3);
  assert.equal((await listProperties(s))[0].units,3);
  await assert.rejects(createLease(s,{unit_id:r.id,...leaseTerms}),{statusCode:409});
  await assert.rejects(openTurnover(s,{unit_id:r.id,move_out_on:today}),/bed/i);
  await assert.rejects(updateUnit(s,{unit_id:r.id,status:'vacant'}),{statusCode:409});
  assert.equal((await post(s,split(s,{room:String(a.id)}))).statusCode,409);
  const competing=await Promise.all([post(s,assign(s,r)),post(s,assign(s,r,{tenant_contact_id:String(s.bId)}))]);
  assert.deepEqual(competing.map(res=>res.statusCode).sort(),[303,409]);
  const draft=(await firstRoom(s)).beds[0].lease;
  const person=(await readLease(s,draft.id)).parties[0].contact_id;
  const other=person===s.a.id?s.bId:s.a.id;
  await assert.rejects(createLease(s,{unit_id:b.id,tenant_contact_id:person,...leaseTerms}),{statusCode:409});
  await assert.rejects(addParty(s,{lease_id:draft.id,contact_id:other,role:'tenant'}),{statusCode:409});
  await assert.rejects(addParty(s,{lease_id:draft.id,contact_id:other,role:'occupant'}),{statusCode:409});
  await addParty(s,{lease_id:draft.id,contact_id:other,role:'cosigner'});
  await assert.rejects(updateLease(s,{lease_id:draft.id,end_on:''}),{statusCode:400});
  await endLease(s,{lease_id:draft.id});
  assert.equal((await post(s,restore(await firstRoom(s)))).statusCode,303);
  const back=(await readProperty(s,s.propertyId)).units.find(u=>u.id===r.id);
  assert.equal((await post(s,split(s,{revision:String(back.revision),count:'3'}))).statusCode,303);
  assert.equal((await firstRoom(s)).available,3);
  assert.equal((await firstRoom(s)).beds[0].id,a.id);
});

test('a whole-unit lease and conversion cannot win the same race, and labels roll back together',async()=>{
  const s=await setup();
  const results=await Promise.allSettled([post(s,split(s)),createLease(s,{unit_id:s.room.id,...leaseTerms})]);
  assert.equal(results[0].status,'fulfilled');
  if(results[0].value.statusCode===303){
    assert.equal(results[1].reason.statusCode,409);
    assert.equal((await firstRoom(s)).available,2);
  }else{
    assert.equal(results[0].value.statusCode,409);
    assert.equal(results[1].status,'fulfilled');
    assert.equal((await bedBoard(s)).rooms.length,0);
  }
  await updateUnit(s,{unit_id:s.second.id,label:'103'});
  const {createUnit}=await import('../src/pm/properties.js');
  await createUnit(s,{property_id:s.propertyId,label:'103 · Bed B'});
  assert.equal((await post(s,split(s,{room:String(s.second.id),revision:String(s.second.revision+1)}))).statusCode,409);
  const {units}=await readProperty(s,s.propertyId);
  assert.equal(units.some(u=>u.label==='103 · Bed A'),false);
  assert.equal(units.find(u=>u.id===s.second.id).status,'vacant');
});

test('project, property and permission boundaries cover reading, room setup, matching and restoration',async()=>{
  const s=await setup(),other=await setup();
  const p=await createProperty(s,{name:'South Hall',unit_labels:'901'});
  const u=(await readProperty(s,p.id)).units[0];
  const staff=async keys=>{
    const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Editor','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
    const role=await createRole(s,{name:'Editor '+user,permissions:['properties.assigned_only','properties.view','leases.view',...keys]});
    await setUserRole(s,{user_id:user,role_id:role.id});
    await setRoleProperties(s,{role_id:role.id,property_ids:String(p.id)});
    return session(user,s.workspaceId);
  };
  const perms=['money.view','money.edit','properties.edit','leases.edit'];
  const editor=await staff(perms);
  const form=split(s);
  const index=await editor.get(s.url);
  assert.equal(index.statusCode,200);
  assert.match(index.body,/South Hall/);
  assert.doesNotMatch(index.body,/North Hall/);
  assert.equal((await post(s,form,editor)).statusCode,404);
  assert.equal((await post(s,form,other.b)).statusCode,404);
  assert.equal((await post(s,{...form,project:String(other.projectId)})).statusCode,404);
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','')",[s.workspaceId])).insertId;
  assert.equal((await post(s,{...form,project:String(sibling)})).statusCode,400);
  for(const missing of perms){
    const refused=await staff(perms.filter(k=>k!==missing));
    assert.equal((await refused.get(s.url)).statusCode,403);
    assert.equal((await post(s,form,refused)).statusCode,403);
  }
  assert.equal((await post(s,form)).statusCode,303);
  const r=await firstRoom(s);
  assert.equal((await editor.get(s.url+'&room='+r.id)).statusCode,404);
  assert.equal((await post(s,assign(s,r),editor)).statusCode,404);
  assert.equal((await post(s,restore(r),editor)).statusCode,404);
  assert.equal((await post(s,assign(s,r,{tenant_contact_id:String(other.a.id)}))).statusCode,404);
  assert.equal((await post(s,assign(s,r,{bed:String(u.id)}))).statusCode,404);
  assert.equal((await post(s,assign(s,r,{tenant_contact_id:'',new_contact_name:'New resident'}))).statusCode,303);
  assert.match((await s.b.get(s.url)).body,/New resident/);
});
