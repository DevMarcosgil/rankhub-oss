import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const { createContactTx } = await import('../src/crm/store.js');
const { createRole, setUserRole } = await import('../src/field/team.js');
const { businessDay } = await import('../src/field/store.js');
const pm = await import('../src/pm/properties.js');
const ls = await import('../src/pm/leases.js');
const portal = await import('../src/pm/tenant-portal.js');
const { seedPropertyManagement } = await import('../src/pm/seeds.js');

let app, scope, b, tenant, second, units, propertyId;
const day = businessDay().date;
const later = n => ls.addDays(day,n);
const login = uid => createBrowser(app, {cookie:'rh_session='+signSession({uid,wid:scope.workspaceId,sv:0,exp:Date.now()+3600000})});
const detail = id => '/pm/lease?project='+scope.projectId+'&id='+id;
const list = query => '/pm/leases?project='+scope.projectId+'&'+query;
const renters = async (index, end=30) => {
  const unit_id=units[index].id;
  const {id}=await ls.createLease(scope,{unit_id,tenant_contact_id:tenant.id,start_on:later(-80),end_on:later(end),rent:'1350'});
  await ls.activateLease(scope,{lease_id:id});
  return id;
};
const status = async index => (await pm.readUnit(scope,units[index].id)).unit.status;
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:'lease@example.org',password:'longenough123',workspaceName:'Leases',plan:'pro'});
  await setWorkspaceApps(workspaceId,['pm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Managed properties','')",[workspaceId])).insertId;
  scope={workspaceId,projectId,userId};
  await seedPropertyManagement(scope);
  b=login(userId);
  const property=await pm.createProperty(scope,{name:'Parkside',unit_labels:'A\nB\nC\nD\nE\nF\nG\nH\nI',city:'Richmond',state:'KY'});
  propertyId=property.id;
  tenant=await createContactTx(scope,{name:'Example resident',email:'resident@example.org'});
  second=await createContactTx(scope,{name:'New resident',email:'new@example.org'});
  const owner=await createContactTx(scope,{name:'Example owner',email:'property@example.org'});
  await pm.addOwner(scope,{property_id:propertyId,contact_id:owner.id,pct:'100'});
  units=(await pm.readProperty(scope,propertyId)).units;
});
after(async()=>{await app?.close();await closePool();});

test('ending a lease frees the unit unless an active turnover controls its status', async()=>{
  const a=await renters(0);
  assert.equal(await status(0),'occupied');
  const lease=await ls.readLease(scope,a);
  await ls.updateLease(scope,{lease_id:a,revision:lease.revision,end_on:later(31)});
  await assert.rejects(ls.endLease(scope,{lease_id:a,revision:lease.revision}),{statusCode:409});
  assert.equal(await status(0),'occupied');
  await ls.endLease(scope,{lease_id:a});
  assert.equal(await status(0),'vacant');
  const b=await renters(1);
  await ls.giveNotice(scope,{lease_id:b,move_out_on:later(5)});
  await ls.endLease(scope,{lease_id:b});
  assert.equal(await status(1),'notice');
});

test('a scheduled renewal cannot quietly conflict with notice or survive a withdrawn offer',async()=>{
  const id=await renters(2);
  const offer=await ls.offerRenewal(scope,{lease_id:id,rent:'1500',end_on:later(395)});
  await assert.rejects(ls.updateLease(scope,{lease_id:offer.id,start_on:later(30)}),{statusCode:409});
  await ls.activateLease(scope,{lease_id:offer.id});
  assert.equal((await ls.readLease(scope,offer.id)).scheduled,true);
  await assert.rejects(ls.giveNotice(scope,{lease_id:id,move_out_on:later(2)}),{statusCode:409});
  await assert.rejects(ls.endLease(scope,{lease_id:id}),{statusCode:409});
  await assert.rejects(ls.updateLease(scope,{lease_id:offer.id,rent:'1000'}),{statusCode:409});
  await assert.rejects(ls.updateLease(scope,{lease_id:id,end_on:later(40)}),{statusCode:409});
  await ls.endLease(scope,{lease_id:offer.id});
  assert.equal(await status(2),'occupied');
  await ls.endLease(scope,{lease_id:id});
  assert.equal((await ls.runRenewals({today:later(32),projectId:scope.projectId})).renewed,0);
  assert.equal(await status(2),'vacant');
});

test('old scheduled offers with ended parents never create a replacement tenancy',async()=>{
  const id=await renters(3);
  const offer=await ls.offerRenewal(scope,{lease_id:id,rent:'1500',end_on:later(395)});
  await ls.activateLease(scope,{lease_id:offer.id});
  await q("UPDATE pm_leases SET status='ended' WHERE workspace_id=? AND project_id=? AND id=?",[scope.workspaceId,scope.projectId,id]);
  const run=await ls.runRenewals({today:later(32),projectId:scope.projectId});
  assert.equal(run.renewed,0);
  assert.equal((await ls.readLease(scope,offer.id)).status,'draft');
  await assert.rejects(ls.activateLease(scope,{lease_id:offer.id},{today:later(32)}),{statusCode:409});
  await ls.endLease(scope,{lease_id:offer.id});
});

test('the portal URL expires when the renewed household changes',async()=>{
  const id=await renters(4);
  const link=await portal.createTenantLink(scope,{lease_id:id});
  const offer=await ls.offerRenewal(scope,{lease_id:id,rent:'1500',end_on:later(395)});
  const old=(await ls.readLease(scope,offer.id)).parties[0];
  await ls.addParty(scope,{lease_id:offer.id,contact_id:second.id,role:'tenant'});
  await ls.removeParty(scope,{lease_id:offer.id,party_id:old.id});
  await ls.activateLease(scope,{lease_id:offer.id},{today:later(31)});
  assert.equal(await portal.readTenantLink(link.token),null);
  assert.equal((await ls.readLease(scope,offer.id)).tenant_name,second.name || 'New resident');
});

test('the renewal worklist separates late decisions, scheduled renewals and move-outs',async()=>{
  const future=await renters(5), overdue=await renters(6,-3), moving=await renters(7);
  await ls.giveNotice(scope,{lease_id:moving,move_out_on:later(1)});
  const ids=async queue=>(await ls.listLeases(scope,{queue})).map(x=>x.id);
  assert.deepEqual(await ids('renewals'),[future]);
  assert.deepEqual(await ids('expired'),[overdue]);
  assert.deepEqual(await ids('notice'),[moving]);
  const offer=await ls.offerRenewal(scope,{lease_id:future,rent:'1550',end_on:later(395)});
  await ls.activateLease(scope,{lease_id:offer.id});
  assert.deepEqual(await ids('scheduled'),[offer.id]);
  assert.deepEqual(await ids('renewals'),[]);
  assert.equal((await b.get(list('queue=constructor&format=json'))).statusCode,400);
  assert.equal((await b.get(list('queue=expired&format=json'))).json().extra.leases[0].id,overdue);
  for(const mode of ['classic','app']){
    await setView(scope.workspaceId,scope.userId,mode);
    const r=await b.get(list('queue=notice&property_id='+propertyId));
    assert.equal(r.statusCode,200,r.body.slice(0,150));
    const $=load(r.body);
    assert.equal($('[data-lease-queue=notice]').attr('aria-current'),'page');
    assert.ok($('[data-lease-queue=scheduled]').attr('href').includes('property_id='+propertyId));
    assert.equal($('form[data-form=filter] input[name=property_id]').val(),String(propertyId));
  }
});

test('move-in checks persist across both shells, protect edits and never activate, bill or contact anyone',async()=>{
  const {id}=await ls.createLease(scope,{unit_id:units[8].id,tenant_contact_id:tenant.id,start_on:later(10),rent:'1300'});
  const post=(body,actor=b)=>actor.post(detail(id)+'&format=json',{action:'move-in-task',id,task:'utilities',task_revision:'0',state:'done',...body});
  const cases=[{task:'constructor'},{state:'yes'},{task_revision:''},{due:'2026-02-29'},{responsible:'unknown'},{lease_id:units[0].id+999}];
  for(const bad of cases) assert.equal((await post(bad)).statusCode,400);
  const concurrent=await Promise.all([post({}),post({})]);
  assert.deepEqual(concurrent.map(x=>x.statusCode).sort(),[200,409]);
  assert.equal((await post({task:'internet',state:'skip'})).statusCode,200);
  assert.equal((await post({task:'insurance',state:'open',due:later(-1),responsible:'resident'})).statusCode,200);
  const lease=await ls.readLease(scope,id);
  assert.equal(lease.move_in.done,1);
  assert.equal(lease.move_in.skipped,1);
  assert.equal(lease.move_in.overdue,1);
  assert.equal(lease.status,'draft');
  const work=(await ls.listLeases(scope,{queue:'move_in',unit_id:units[8].id}))[0];
  assert.deepEqual(work.move_in,{remaining:3,overdue:1,next_due:later(-1)});
  assert.equal((await b.get(list('queue=move_in&format=json'))).json().tables[0].rows.find(r=>r.lease==='#'+id).next_due,later(-1));
  for(const mode of ['classic','app']){
    await setView(scope.workspaceId,scope.userId,mode);
    const html=await b.get(detail(id));
    assert.equal(html.statusCode,200,html.body.slice(0,120));
    const $=load(html.body);
    assert.equal($('#move-in form').length,lease.move_in.total);
    assert.equal($('#move-in [data-task=utilities] [name=task_revision]').val(),'1');
    assert.equal($('#move-in [data-task=insurance] [name=responsible]').val(),'resident');
    assert.match($('#move-in').text(),/Overdue/);
    assert.equal($('[data-form=update] [name=start_on]').val(),later(10));
  }
  const readOnly=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role,email_verified_at) VALUES (?,?,'Reader','disabled','member',NOW())",[scope.workspaceId,'reader@example.org'])).insertId;
  const role=await createRole(scope,{name:'Lease reader',permissions:['leases.view','properties.view']});
  await setUserRole(scope,{user_id:readOnly,role_id:role.id});
  const reader=login(readOnly);
  assert.equal((await post({task:'keys'},reader)).statusCode,403);
  assert.equal(load((await reader.get(detail(id))).body)('#move-in form').length,0);
  const restricted=await createRole(scope,{name:'Restricted',permissions:['leases.view','leases.edit','money.edit','money.view','properties.view','properties.assigned_only']});
  await setUserRole(scope,{user_id:readOnly,role_id:restricted.id});
  assert.equal((await post({task:'keys'},reader)).statusCode,404);
  assert.equal((await reader.post(list('format=json'),{action:'run-charges'})).statusCode,403);
  assert.deepEqual((await reader.get(list('queue=move_in&format=json'))).json().extra.leases,[]);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM pm_charges WHERE lease_id=?',[id])).n),0);
  for(const row of lease.move_in.rows.filter(t=>t.state==='open')){
    assert.equal((await post({task:row.key,task_revision:String(row.revision),state:'done'})).statusCode,200);
  }
  assert.equal((await ls.listLeases(scope,{queue:'move_in'})).some(x=>x.id===id),false);
  await ls.endLease(scope,{lease_id:id});
  assert.equal((await post({task:'keys',task_revision:'1',state:'open'})).statusCode,409);
});

test('withdrawing after a rent step change uses the current term and removed tenants lose their link',async()=>{
  const id=await renters(0);
  const lease=await ls.readLease(scope,id);
  const link=await portal.createTenantLink(scope,{lease_id:id});
  await ls.addParty(scope,{lease_id:id,contact_id:second.id,role:'tenant'});
  await ls.removeParty(scope,{lease_id:id,party_id:lease.parties[0].id});
  assert.equal(await portal.readTenantLink(link.token),null);
  await ls.addRentStep(scope,{lease_id:id,effective_on:later(25),rent:'1400'});
  await assert.rejects(ls.updateLease(scope,{lease_id:id,end_on:later(22)}),{statusCode:409});
  await assert.rejects(ls.endLease(scope,{lease_id:id,revision:lease.revision}),{statusCode:409});
  const updated=await ls.readLease(scope,id);
  await ls.endLease(scope,{lease_id:id,revision:updated.revision});
  assert.equal(await status(0),'vacant');
});

test('mismatched contact links cannot surface a tenant from another project',async()=>{
  const id=await renters(0);
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example.org')",[scope.workspaceId])).insertId;
  const outsider=await createContactTx({...scope,projectId},{name:'Other resident',email:'other@example.org'});
  await q("UPDATE pm_lease_parties SET contact_id=? WHERE lease_id=? AND role='tenant'",[outsider.id,id]);
  assert.deepEqual(await ls.tenantsOf({all:q},id),[]);
  assert.deepEqual((await ls.readLease(scope,id)).parties,[]);
  const listed=(await ls.listLeases(scope,{unit_id:units[0].id}))[0];
  assert.equal(listed.tenant_name,'');
  assert.equal(listed.tenants,0);
});
