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
const {createRole,setUserRole}=await import('../src/field/team.js');
const today=businessDay().date;
let app;
const browser=(uid,wid)=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000})});
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',password:'longenough123',workspaceName:'PM',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Forecast','')",[workspaceId])).insertId;
  const url='/pm/forecast?project='+projectId;
  const s={workspaceId,userId,projectId,url,b:browser(userId,workspaceId)};
  const property=await createProperty(s,{name:'Rose Court',unit_labels:'A,B',kind:'residential',address_line1:'12 Test Street',city:'Example',state:'KY'});
  const units=(await readProperty(s,property.id)).units;
  await q('UPDATE pm_units SET beds=2,baths=1,sqft=1000,market_rent_cents=130000 WHERE workspace_id=? AND project_id=? AND property_id=?',[workspaceId,projectId,property.id]);
  const contact=await createContactTx(s,{name:'Test tenant'});
  const lease=await createLease(s,{unit_id:units[0].id,tenant_contact_id:contact.id,start_on:today,rent:'800',deposit:'0',due_day:'1'});
  await activateLease(s,{lease_id:lease.id});
  return {...s,property,units,lease,detail:url+'&property='+property.id};
}
const post=(s,fields)=>s.b.post(s.url,{project:String(s.projectId),property:String(s.property.id),...fields});
async function preview(s){
  const fields={action:'preview',name:'Spring',discount:'100',delay:'30',monthly:'200',change:'2.5',collection:'95'};
  const res=await post(s,fields);
  assert.equal(res.statusCode,200,res.body.slice(0,140));
  const $=load(res.body),stamp=$('input[name=stamp]').val();
  assert.ok(stamp);
  return {...fields,action:'save',stamp};
}
test('both shells show live leasing and forward projections, freeze verified scenarios and export twelve monthly rows per case',async()=>{
  const s=await setup();
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const index=await s.b.get(s.url),detail=await s.b.get(s.detail);
    assert.match(index.body,/Rose Court/);
    assert.match(detail.body,view==='classic'?/data-shell="classic"/:/data-shell="ros"/);
    assert.match(detail.body,/\$800\.00/);
    await preview(s);
  }
  const data=await preview(s);
  assert.equal((await post(s,{...data,monthly:'900'})).statusCode,409);
  const saved=await post(s,data);
  assert.equal(saved.statusCode,303);
  const link=saved.headers.location;
  await q('UPDATE pm_units SET market_rent_cents=80000 WHERE workspace_id=? AND project_id=? AND id=?',[s.workspaceId,s.projectId,s.units[1].id]);
  assert.equal((await post(s,data)).statusCode,409);
  const snap=await s.b.get(link);
  assert.match(snap.body,/Spring/);
  assert.match(snap.body,/\$1,300\.00/);
  const csv=await s.b.get(link+'&format=csv');
  assert.match(csv.headers['content-type'],/text\/csv/);
  assert.equal(csv.body.trim().split('\r\n').length,37);
  assert.equal((await q('SELECT id FROM pm_charges WHERE workspace_id=? AND project_id=?',[s.workspaceId,s.projectId])).length,0);
});
test('market observations expire and support correction, acquisition records are attributed without calling an unsigned lease signed',async()=>{
  const s=await setup();
  const obs={action:'listing',rent:'1400',months:'12',offer:'1200',beds:'2',baths:'1',sqft:'1000',day:today,confirm:'1'};
  for(const reference of ['Stone','River','Field'])assert.equal((await post(s,{...obs,reference})).statusCode,303);
  assert.equal((await post(s,{...obs,reference:'Stone'})).statusCode,409);
  assert.equal((await post(s,{...obs,reference:'Bad',offer:'999999'})).statusCode,400);
  const market=await s.b.get(s.detail+'&view=market');
  const $=load(market.body);
  assert.match($('[data-market]').text(),/\$1,300\.00/);
  const record=$('input[name=record]').first().val();
  assert.ok(record);
  assert.equal((await post(s,{action:'retireListing',record,confirm:'1'})).statusCode,303);
  assert.doesNotMatch(load((await s.b.get(s.detail+'&view=market')).body)('[data-market]').text(),/\$1,300\.00/);
  await q("INSERT INTO pm_applications (workspace_id,project_id,property_id,unit_id,created_by,created_on,source_key,lease_id,stage) VALUES (?,?,?,?,?,?,'search',?,'drafted')",
    [s.workspaceId,s.projectId,s.property.id,s.units[0].id,s.userId,today,s.lease.id]);
  const spend={action:'spend',amount:'175.25',day:today,source:'search',reference:'April-001'};
  assert.equal((await post(s,spend)).statusCode,303);
  assert.equal((await post(s,spend)).statusCode,409);
  const leasing=load((await s.b.get(s.detail+'&view=leasing')).body);
  assert.match(leasing('[data-source=search]').text(),/\$175\.25/);
  assert.match(leasing('[data-source=search]').text(),/0 signed/);
  assert.match(leasing('[data-source=search]').text(),/1 started/);
});
test('foreign and assignment-restricted properties do not expose scenarios, market data or spend',async()=>{
  const s=await setup(),t=await setup(),data=await preview(s);
  const saved=await post(s,data);
  const detail=saved.headers.location;
  assert.equal((await t.b.get(t.url+'&property='+s.property.id)).statusCode,404);
  const user=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Reader','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'Assigned',permissions:['properties.assigned_only','properties.view','leases.view','leases.edit','money.view','money.edit']});
  await setUserRole(s,{user_id:user,role_id:role.id});
  await setRoleProperties(s,{role_id:role.id,property_ids:''});
  const staff=browser(user,s.workspaceId);
  for(const url of [detail,detail+'&format=csv',s.detail+'&view=market',s.detail+'&view=leasing']){
    assert.ok([403,404].includes((await staff.get(url)).statusCode));
  }
});

test('staff can switch between nearby listings and the same home in the portfolio without losing the project',async()=>{
  const s=await setup();
  const nearby=s.detail+'&view=market';
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    const market=load((await s.b.get(nearby)).body);
    const links=market('[data-market] a');
    assert.equal(links.length,2);
    for(const unit of s.units){
      const url='/pm/rent-comparison?project='+s.projectId+'&unit='+unit.id;
      const link=market('[data-market] a[href="'+url+'"]');
      assert.equal(link.length,1);
      assert.ok(link.attr('aria-label').includes(unit.label));
      const comparison=await s.b.get(url);
      assert.equal(comparison.statusCode,200);
      const back=load(comparison.body)('.pm-comparison a[href="'+nearby+'#market-unit-'+unit.id+'"]');
      assert.equal(back.length,1);
      assert.equal(market('#market-unit-'+unit.id).length,1);
    }
  }
  const uid=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,?,'Viewer','disabled','member')",[s.workspaceId,randomUUID()+'@example.org'])).insertId;
  const role=await createRole(s,{name:'View only',permissions:['properties.view','leases.view','money.view']});
  await setUserRole(s,{user_id:uid,role_id:role.id});
  const limited=browser(uid,s.workspaceId);
  const compare=await limited.get('/pm/rent-comparison?project='+s.projectId+'&unit='+s.units[0].id);
  assert.equal(compare.statusCode,200);
  assert.equal(load(compare.body)('.pm-comparison a[href*="/pm/forecast"]').length,0);
  assert.equal((await limited.get(nearby)).statusCode,403);
  await q("UPDATE pm_properties SET kind='commercial' WHERE workspace_id=? AND project_id=? AND id=?",[s.workspaceId,s.projectId,s.property.id]);
  assert.equal(load((await s.b.get(nearby)).body)('[data-market] a').length,0);
});
