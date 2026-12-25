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
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createCompany}=await import('../src/crm/depth.js');
const {setWorkOrderStatus}=await import('../src/field/work-orders.js');
const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
const {readStockRoom,changeStockRoom}=await import('../src/ros/stock-room.js');
const {createRole,setUserRole}=await import('../src/field/team.js');
let app;
const session=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'Repairs',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm','field'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Property repairs','')",[workspaceId])).insertId;
  const s={workspaceId,projectId,userId};
  const b=session(s.userId,s.workspaceId);
  const base='/pm/equipment?project='+projectId;
  const contact=await createContactTx(s,{name:'Janet Hero'});
  const property=async (name,ownership={contact_id:contact.id})=>{
    const {id}=await createProperty(s,{name,unit_labels:'A',address_line1:'77 Example Road'});
    await addOwner(s,{property_id:id,...ownership,pct:'100'});
    const unit=(await readProperty(s,id)).units[0].id;
    const url=base+'&property='+id;
    const post=fields=>b.post(url,{project:String(projectId),property:String(id),...fields});
    const save=async fields=>{
      const res=await post(fields);
      assert.equal(res.statusCode,303,res.body.slice(0,250));
      return new URL(res.headers.location,'https://app.example.org').searchParams.get('asset');
    };
    const form={action:'register',name:'Air handler',unit:String(unit),reference:'AH-6',task:'Replace filter',due:'2025-01-31',months:'1'};
    const asset=await save(form);
    assert.ok(asset);
    return {id,unit,url,post,save,asset,form,href:url+'&asset='+asset};
  };
  return {...s,b,base,property,contact};
}

test('property register in both shells creates one draft and preserves service history and cadence',async()=>{
  const s=await setup(),p=await s.property('Cedar House');
  const {asset}=p;
  await setView(s.workspaceId,s.userId,'classic');
  const summary=await s.b.get(s.base);
  assert.match(summary.body,/data-shell="classic"/);
  assert.match(summary.body,/Cedar House/);
  assert.match(summary.body,/Air handler/);
  assert.equal((await p.post(p.form)).statusCode,409);
  const service={action:'service',asset,revision:'1',date:'2024-01-31',summary:'Spring filter and inspection',vendor:'On site'};
  await p.save(service);
  assert.equal((await p.post(service)).statusCode,409);
  await setView(s.workspaceId,s.userId,'app');
  const body=(await s.b.get(p.href)).body;
  assert.match(body,/data-shell="ros"/);
  assert.match(body,/2024-02-29/);
  assert.match(body,/Spring filter/);
  const fields={action:'draft',asset,revision:'2'};
  const results=await Promise.all([p.post(fields),p.post(fields)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[303,409]);
  const rows=await q('SELECT * FROM field_work_orders WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  assert.equal(rows.length,1);
  assert.equal(rows[0].status,'draft');
  assert.equal(rows[0].show_customer,0);
  assert.equal(rows[0].create_event,0);
  assert.equal((await p.post({...service,revision:'3'})).statusCode,409);
  await setWorkOrderStatus(s,{id:rows[0].id,status:'done',revision:rows[0].revision});
  await p.save({...service,date:'2024-03-15',revision:'3'});
  assert.match((await s.b.get(p.href)).body,/2024-04-15/);
  await p.save({action:'retire',asset,revision:'4',summary:'Replaced old unit'});
  assert.equal((await p.post({...fields,revision:'5'})).statusCode,409);
});

test('a company-owned building can use a job contact in either view without changing ownership',async()=>{
  const s=await setup(),other=await setup();
  const company=await createCompany(s,{name:'Cedar Housing LLC'});
  const archived=await createContactTx(s,{name:'Past manager'});
  const ids=[s.workspaceId,s.projectId];
  await q('UPDATE crm_contacts SET archived_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?',[...ids,archived.id]);
  for(const mode of ['classic','app']){
    await setView(s.workspaceId,s.userId,mode);
    const p=await s.property('Cedar '+mode,{company_id:company.id});
    const draft={action:'draft',asset:p.asset,revision:'1'};
    const $=load((await s.b.get(p.href)).body);
    assert.equal($('select[name=contact_id] option[value="'+s.contact.id+'"]').text().includes('Janet Hero'),true);
    for(const invalid of [archived.id,other.contact.id]){
      assert.equal($('select[name=contact_id] option[value="'+invalid+'"]').length,0);
      assert.equal((await p.post({...draft,contact_id:String(invalid)})).statusCode,404);
    }
    assert.equal((await p.post(draft)).statusCode,400);
    await p.save({...draft,contact_id:String(s.contact.id)});
    const where='WHERE workspace_id=? AND project_id=? AND property_id=?';
    const jobs=await q('SELECT contact_id FROM field_jobs '+where,[...ids,p.id]);
    assert.deepEqual(jobs.map(job=>job.contact_id),[s.contact.id]);
    const owners=await q('SELECT company_id,pct_bp FROM pm_ownerships '+where,[...ids,p.id]);
    assert.deepEqual(owners.map(o=>[o.company_id,o.pct_bp]),[[company.id,10000]]);
  }
});

test('two properties share stock, a shortage produces a supplier draft, a stale reservation cannot duplicate it',async()=>{
  const s=await setup(),a=await s.property('Lake Court'),b=await s.property('Ridge Court');
  for(const p of [a,b]) await p.save({action:'draft',asset:p.asset,revision:'1'});
  const item=await changeStockRoom(s,{revision:'0',action:'create',sku:'F8',name:'Filter',unit:'each',minimum:'0',quantity:'1'});
  await changeStockRoom(s,{revision:'1',action:'supplier',key:item.key,supplier:'Shop',supplierSku:'FLT',cost:'5.25',leadDays:'2',reviewDays:'4',pack:'2',minimumOrder:'2'});
  const request=(p,rev)=>({action:'reserve',asset:p.asset,revision:'2',stockRevision:String(rev),key:item.key,quantity:'1',auto:'1'});
  await a.save(request(a,2));
  assert.equal((await b.post(request(b,2))).statusCode,409);
  await b.save(request(b,3));
  const room=await readStockRoom(s);
  assert.equal(room.items[0].available,'0');
  assert.equal(room.items[0].held,'1');
  assert.equal(room.items[0].needed,'1');
  assert.equal(room.orders.length,1);
  assert.equal(room.orders[0].quantity,'2');
  assert.equal(room.orders[0].status,'draft');
  const allocation=room.items[0].allocations.find(r=>r.status==='active').id;
  const action={action:'release',allocation:String(allocation),stockRevision:String(room.revision),revision:'2'};
  assert.equal((await b.post({...action,asset:b.asset})).statusCode,404);
  await a.save({...action,asset:a.asset});
  const room2=await readStockRoom(s);
  const needed=room2.items[0].allocations[0].id;
  const fill={asset:b.asset,action:'fill',allocation:String(needed),stockRevision:String(room2.revision),revision:'2'};
  await b.save(fill);
  const html=(await s.b.get(b.href)).body;
  const $=load(html);
  const stockRevision=$('input[name=stockRevision]').val();
  assert.ok(stockRevision);
  await b.save({...fill,action:'use',stockRevision});
  assert.equal((await readStockRoom(s)).items[0].onHand,'0');
});

test('equipment cannot cross properties, workspaces or job access boundaries',async()=>{
  const s=await setup(),a=await s.property('West'),b=await s.property('East');
  const other=await setup();
  assert.equal((await other.b.get(a.href)).statusCode,404);
  assert.equal((await s.b.get(a.url+'&asset='+b.asset)).statusCode,404);
  assert.equal((await a.post({...a.form,unit:String(b.unit),reference:'Different'})).statusCode,404);
  assert.equal((await a.post({action:'draft',asset:b.asset,revision:'1'})).statusCode,404);
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Reader',permissions:['properties.view','properties.edit','jobs.view','jobs.edit','jobs.assigned_only']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  assert.equal((await session(user,s.workspaceId).get(a.href)).statusCode,403);
  const restricted=await createRole(s,{name:'Scoped contacts',permissions:['properties.view','properties.edit','jobs.view','jobs.edit','crm.assigned_only']});
  await setUserRole(s,{user_id:user,role_id:restricted.id});
  const limited=session(user,s.workspaceId);
  assert.equal((await limited.get(a.href)).statusCode,403);
  assert.equal((await limited.post(a.url,{project:s.projectId,property:a.id,action:'draft',asset:a.asset,revision:'1',contact_id:s.contact.id})).statusCode,403);
});

test('stock room and resource board cannot consume, fill or release a property order outside equipment',async()=>{
  const s=await setup(),p=await s.property('Tower');
  await setView(s.workspaceId,s.userId,'app');
  await p.save({action:'draft',asset:p.asset,revision:'1'});
  const item=await changeStockRoom(s,{revision:'0',action:'create',sku:'P1',name:'Pump',unit:'each',minimum:'0',quantity:'1'});
  const reserve={asset:p.asset,revision:'2',action:'reserve',key:item.key,quantity:'1'};
  for(const stockRevision of ['1','2']) await p.save({...reserve,stockRevision});
  await changeStockRoom(s,{revision:'3',action:'count',key:item.key,quantity:'3',minimum:'0',reason:'Delivery'});
  const room=await readStockRoom(s);
  const [held,needed]=room.items[0].allocations;
  const order=await one('SELECT id,revision FROM field_work_orders WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId]);
  await setWorkOrderStatus(s,{...order,status:'canceled'});
  const propertyMove=(allocation,action,revision=room.revision)=>({
    asset:p.asset,revision:'2',action,allocation:String(allocation.id),stockRevision:String(revision),
  });
  assert.equal((await p.post(propertyMove(held,'use'))).statusCode,409);
  const canceled=load((await s.b.get(p.href)).body);
  assert.doesNotMatch(canceled('[data-equipment]').text(),/Mark the work order done/);
  assert.equal(canceled('button[value=release]').length,2);
  assert.equal(canceled('button[value=use],button[value=fill]').length,0);
  for(const page of ['stock','resources']){
    const href='/ros/grow/'+page+'?project='+s.projectId;
    for(const [allocation,action] of [[held,'use'],[needed,'fill'],[held,'release']]){
      const move={action,id:String(allocation.id),revision:String(room.revision)};
      const result=await s.b.post(href,move);
      assert.equal(result.statusCode,409,page+' '+action);
      assert.match(result.body,/equipment/i);
    }
    const html=await s.b.get(href);
    assert.equal(html.statusCode,200);
    const $=load(html.body);
    assert.ok($('a[href="'+p.href+'"]').length);
    for(const a of [held,needed]) assert.equal($('input[name=id][value="'+a.id+'"]').length,0);
  }
  const unchanged=await readStockRoom(s);
  assert.equal(unchanged.revision,room.revision);
  assert.equal(unchanged.items[0].onHand,'3');
  assert.equal(unchanged.items[0].held,'1');
  assert.equal(unchanged.items[0].needed,'1');
  await p.save(propertyMove(held,'release'));
  await p.save(propertyMove(needed,'release',room.revision+1));
  await p.save({asset:p.asset,revision:'2',action:'detach',summary:'Canceled by owner'});
  const released=await readStockRoom(s);
  assert.equal(released.items[0].allocations.length,0);
  assert.equal(released.items[0].available,'3');
});

test('staff can find a contact beyond the first 500 without exposing another business or using a stale default',async()=>{
  const s=await setup(),other=await setup(),p=await s.property('Many contacts');
  const ids=[s.workspaceId,s.projectId];
  const filler=Array.from({length:502},(_,i)=>[...ids,'Example '+i]);
  await q('INSERT INTO crm_contacts (workspace_id,project_id,name) VALUES ?',[filler]);
  const target=await createContactTx(s,{name:'Zebra representative'});
  const outsider=await createContactTx(other,{name:'Zebra representative'});
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const start=load((await s.b.get(p.href)).body);
    assert.equal(start('input[name=findContact]').length,1);
    assert.equal(start('select[name=contact_id] option[value="'+target.id+'"]').length,0);
    assert.equal(start('input[name=ownerShown]').val(),String(s.contact.id));
    for(const query of ['Zebra','%23'+target.id]){
      const page=load((await s.b.get(p.href+'&findContact='+query)).body);
      const options=page('select[name=contact_id] option');
      assert.equal(options.length,2);
      assert.equal(options.last().val(),String(target.id));
      assert.equal(page('option[value="'+outsider.id+'"]').length,0);
    }
  }
  await q("UPDATE pm_ownerships SET to_on='2026-01-01' WHERE workspace_id=? AND project_id=? AND property_id=?",[...ids,p.id]);
  await addOwner(s,{property_id:p.id,contact_id:target.id,pct:'100'});
  const draft={action:'draft',asset:p.asset,revision:'1',ownerShown:String(s.contact.id)};
  assert.equal((await p.post(draft)).statusCode,409);
  await p.save({...draft,contact_id:String(target.id)});
  const jobs=await q('SELECT contact_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND property_id=?',[...ids,p.id]);
  assert.deepEqual(jobs.map(j=>j.contact_id),[target.id]);
});
