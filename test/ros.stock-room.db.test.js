import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE='1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { readStrategyResources, changeStrategyResources } = await import('../src/ros/strategy-resources.js');

let app, browser, owner, n = 0;
before(async () => {
  assert.ok(ok);
  await resetTables();
  app = await buildApp({ logger: false });
  owner = await createWorkspaceWithOwner({ name:'Ana', email:'resource@example.com', password:'owner-secret-123', workspaceName:'Workshop' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  browser = createBrowser(app,{ cookie:'rh_session=' + signSession({ uid:owner.userId, wid:owner.workspaceId, sv:0, exp:Date.now()+3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });
async function project() {
  const row = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)', [owner.workspaceId, 'Project '+(++n), 'project'+n+'.example.com']);
  return { workspaceId:owner.workspaceId, userId:owner.userId, role:'owner', projectId:row.insertId };
}
const params = s => [s.workspaceId,s.projectId];
const supply = { action:'create', sku:'F1', name:'Finish', unit:'L', quantity:'3.25', minimum:'1.00' };
const change = (s,revision,body) => changeStrategyResources(s, { ...body,revision });
const route = s => '/ros/grow/stock?project='+s.projectId;
const today = new Date().toISOString().slice(0,10);
const readRoom = async s => {
  const r = await browser.get(route(s)+'&format=json');
  assert.equal(r.statusCode,200,r.body.slice(0,150));
  return r.json().view;
};
async function save(s,data,status=200) {
  const view = await readRoom(s);
  const r = await browser.post(route(s)+'&format=json',{revision:view.revision,...data});
  assert.equal(r.statusCode,status,r.body.slice(0,200));
  const after = await readRoom(s);
  assert.equal(after.revision,view.revision+(status===200 ? 1 : 0));
  return after;
}
const profile = {action:'supplier',supplier:'Finish Supply',supplierSku:'CASE-1',cost:'1.01',leadDays:'3',reviewDays:'7',pack:'0.5',minimumOrder:'1'};
async function seed(quantity='3.25',minimum='1') {
  const s=await project();
  await change(s,0,{...supply,quantity,minimum});
  const key=(await readStrategyResources(s)).inventory[0].key;
  return {s,key};
}

test('stock room uses real shared supply counts and enforces owner, workspace, cost and form scope',async()=>{
  const {s,key}=await seed();
  const page=await browser.get(route(s));
  assert.equal(page.statusCode,200,page.body.slice(0,250));
  assert.match(page.body,/Stock room/);
  assert.match(page.body,/name="_csrf"/);
  assert.match(page.headers['cache-control'],/no-store/);
  const payload={...profile,key,revision:1};
  assert.equal((await app.inject({url:route(s),method:'POST',payload,headers:{cookie:browser.cookie()}})).statusCode,403);
  assert.equal((await browser.post(route(s),payload)).statusCode,303);
  assert.equal((await browser.post(route(s),payload)).statusCode,409);
  const other=await project();
  assert.equal((await readRoom(other)).items.length,0);
  await save(other,{...profile,key},404);
  await save(s,{...profile,key:'books:1'},404);
  await save(s,{...profile,key,cost:'1.001'},400);
  await save(s,{...profile,key,leadDays:'-1'},400);
  await save(s,{...profile,key,pack:'0'},400);
  const {readStockSummary}=await import('../src/ros/stock-room.js');
  await assert.rejects(readStockSummary({...s,canMoney:false}),{statusCode:403});
  await assert.rejects(readStockSummary({...s,workspaceId:s.workspaceId+999}),{statusCode:404});
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[s.workspaceId,s.userId]);
  try {
    assert.equal((await browser.get(route(s))).statusCode,403);
    assert.equal((await browser.post(route(s),payload)).statusCode,403);
    await assert.rejects(readStockSummary(s),{statusCode:403});
  } finally {
    await q("UPDATE users SET role='owner' WHERE workspace_id=? AND id=?",[s.workspaceId,s.userId]);
  }
});

test('thirty-day use drives lead and review demand, excludes count corrections and rounds to the supplier pack',async()=>{
  const {s,key}=await seed('33.25');
  await save(s,{...profile,key});
  await save(s,{action:'issue',key,quantity:'27.5',reason:'Job materials'});
  await save(s,{action:'reserve',key,quantity:'2.5',territory:'Mesa'});
  const allocation=(await readStrategyResources(s)).allocations[0];
  await changeStrategyResources(s,{revision:4,action:'use',id:allocation.id});
  await save(s,{action:'count',key,quantity:'3.125',minimum:'1',reason:'Physical count'});
  await save(s,{action:'reserve',key,territory:'Mesa',quantity:'1'});
  const view=await save(s,{action:'need',key,territory:'Evanston',quantity:'2'});
  const [item]=view.items;
  assert.equal(item.used,'30');
  assert.equal(item.available,'2.125');
  assert.equal(item.needed,'2');
  assert.equal(item.leadDemand,'3');
  assert.equal(item.suggested,'11');
  assert.equal(item.suggestedCostCents,'1111');
  assert.equal(view.summary.suggestions,1);
  assert.equal(view.summary.shortages,1);
  const drafted=await save(s,{action:'draft',key,quantity:'11'});
  assert.equal(drafted.items[0].suggested,'0');
  assert.equal(drafted.items[0].available,'2.125');
  assert.equal(drafted.summary.openOrders,0);
  assert.equal(drafted.summary.incomingCostCents,'0');
  await save(s,{action:'issue',key,quantity:'2.126',reason:'Not enough'},409);
  await save(s,{action:'draft',key,quantity:'1.125'},400);
  await save(s,{action:'draft',key,quantity:'0.5'},400);
});

test('an external order freezes cost and supplier and receives fractions once with cumulative penny rounding',async()=>{
  const {s,key}=await seed('0');
  await save(s,{...profile,key});
  const draft=(await save(s,{action:'draft',key,quantity:'1'})).orders[0];
  const orderId=draft.id;
  await save(s,{action:'receive',orderId,quantity:'0.5',reference:'Packing 1',date:today},409);
  await save(s,{action:'record',orderId,orderedOn:today,expected:today,reference:''},400);
  const ordered=await save(s,{action:'record',orderId,orderedOn:today,expected:today,reference:'PO #204'});
  assert.equal(ordered.summary.openOrders,1);
  assert.equal(ordered.summary.incomingCostCents,'101');
  assert.equal(ordered.items[0].available,'0');
  await save(s,{...profile,key,cost:'45.00',supplier:'Another vendor'});
  const receipt={action:'receive',orderId,quantity:'0.5',reference:'Packing 1',date:today};
  const partial=await save(s,receipt);
  assert.equal(partial.orders[0].status,'partial');
  assert.equal(partial.orders[0].supplier,'Finish Supply');
  assert.equal(partial.orders[0].receivedCostCents,'51');
  assert.equal(partial.summary.incomingCostCents,'50');
  assert.equal((await readStrategyResources(s)).inventory[0].available,'0.5');
  await save(s,receipt,409);
  await save(s,{...receipt,reference:'Packing 2',quantity:'0.501'},409);
  const received=await save(s,{...receipt,reference:'Packing 2'});
  assert.equal(received.summary.openOrders,0);
  assert.equal(received.summary.incomingCostCents,'0');
  assert.equal(received.items[0].onHand,'1');
  assert.deepEqual(received.history.filter(e=>e.action==='receive').map(e=>e.costCents),['50','51']);
  await save(s,{...receipt,reference:'Packing 3'},409);
  const {readStockSummary}=await import('../src/ros/stock-room.js');
  assert.deepEqual(await readStockSummary(s),received.summary);
  assert.match((await browser.get(route(s))).body,/Packing 2/);
});

test('stale resource and receipt writes serialize, cancellation preserves received stock and the pending request',async()=>{
  const {s,key}=await seed('0');
  await save(s,{...profile,key});
  const waiting=await save(s,{action:'need',key,territory:'Mesa',quantity:'2'});
  const allocation=waiting.items[0].allocations[0];
  const draft=(await save(s,{action:'draft',key,quantity:'3'})).orders[0];
  const orderId=draft.id;
  const placed=await save(s,{action:'record',orderId,orderedOn:'2020-01-01',expected:'2020-01-15',reference:'PO 10'});
  assert.equal(placed.orders[0].late,true);
  assert.equal(placed.summary.lateOrders,1);
  assert.ok((await browser.get('/ros/grow/strategy?project='+s.projectId)).body.includes('1 late delivery'));
  const newEta=await save(s,{action:'reschedule',orderId,expected:today,reason:'Supplier delay'});
  assert.equal(newEta.orders[0].late,false);
  assert.equal(newEta.summary.lateOrders,0);
  const body={action:'receive',orderId,quantity:'2',reference:'Delivery',date:today,revision:newEta.revision};
  const results=await Promise.all([browser.post(route(s)+'&format=json',body),browser.post(route(s)+'&format=json',body)]);
  assert.deepEqual(results.map(r=>r.statusCode).sort(),[200,409]);
  await assert.rejects(changeStrategyResources(s,{action:'fill',id:allocation.id,revision:newEta.revision}),{statusCode:409});
  await save(s,{action:'cancel',orderId,reason:''},400);
  const closed=await save(s,{action:'cancel',orderId,reason:'Discontinued'});
  assert.equal(closed.items[0].onHand,'2');
  assert.equal(closed.items[0].needed,'2');
  assert.equal(closed.summary.openOrders,0);
  assert.equal(closed.items[0].incoming,'0');
  await save(s,{action:'fill',id:allocation.id});
  const final=await save(s,{action:'use',id:allocation.id});
  assert.equal(final.items[0].available,'0');
  assert.equal(final.items[0].used,'2');
  assert.equal(final.items[0].allocations.length,0);
});

test('low stock, aging usage and supplier totals stay catalog specific and supplier drafts never count as available',async()=>{
  const {s,key} = await seed('50','10');
  await save(s,{...profile,key});
  const issued=await save(s,{action:'issue',key,quantity:'40',reason:'Materials'});
  assert.equal(issued.items[0].used,'40');
  await q("UPDATE ros_resource_changes SET created_at='2020-01-01' WHERE workspace_id=? AND project_id=? AND action='issue'",params(s));
  const old=await readRoom(s);
  assert.equal(old.items[0].used,'0');
  assert.equal(old.items[0].suggested,'0');
  await save(s,{action:'create',name:'Sealer',sku:'F2',unit:'Pack',quantity:'1',minimum:'2'});
  const second=(await readRoom(s)).items.find(i=>i.sku==='F2');
  const configured=await save(s,{...profile,key:second.key,cost:'2.30'});
  assert.equal(configured.suppliers.length,1);
  assert.equal(configured.suppliers[0].items,2);
  assert.equal(configured.suppliers[0].onHandCostCents,'1240');
  assert.equal(configured.suppliers[0].suggestedCostCents,'230');
  const draft=await save(s,{action:'draft',key:second.key,quantity:'1'});
  assert.equal(draft.suppliers[0].draftCostCents,'230');
  assert.equal(draft.suppliers[0].suggestedCostCents,'0');
  assert.equal(draft.items.find(i=>i.key===second.key).available,'1');
  const foreign=await project();
  await save(foreign,{action:'cancel',orderId:draft.orders[0].id,reason:'Wrong business'},404);
  await changeStrategyResources(s,{revision:draft.revision,action:'profile',key:second.key,paused:'1'});
  await save(s,{action:'draft',key:second.key,quantity:'1'},409);
  await save(s,{action:'issue',key:second.key,quantity:'0.5',reason:'Paused item'},409);
});

test('inventory math keeps integer precision across very large quantity and currency amounts',async()=>{
  const {s,key}=await seed('100000000000','1');
  const view=await save(s,{...profile,key,cost:'9999999999.99'});
  assert.equal(view.items[0].onHandCostCents,'99999999999900000000000');
  const draft=await save(s,{action:'draft',key,quantity:'1'});
  const orderId=draft.orders[0].id;
  await save(s,{action:'record',orderId,orderedOn:today,expected:today,reference:'Large'});
  await save(s,{action:'receive',orderId,quantity:'1',date:today,reference:'Too many'},400);
  const current=await readRoom(s);
  assert.equal(current.orders[0].received,'0');
  assert.equal(current.items[0].onHand,'100000000000');
});

test('several large territory requests cannot overflow the aggregate or make stock unavailable', async()=>{
  const {s,key}=await seed('0','0');
  await save(s,{...profile,key});
  for (const territory of ['West','East']) await changeStrategyResources(s,{
    action:'need',key,territory,quantity:'100000000000',revision:(await readStrategyResources(s)).revision,
  });
  const room=await readRoom(s);
  assert.equal(room.items[0].needed,'200000000000');
  assert.equal(room.items[0].suggested,'100000000000');
  assert.equal(room.items[0].split,true);
});
