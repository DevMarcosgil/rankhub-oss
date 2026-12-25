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
const read = readStrategyResources;
const path = s => '/ros/grow/resources?project='+s.projectId;

test('owner-only forms use real scoped project, post-redirect-get and CSRF', async () => {
  const s = await project();
  const page = await browser.get(path(s));
  assert.equal(page.statusCode,200,page.body.slice(0,250));
  assert.match(page.body,/Resource board/);
  const payload = { ...supply,revision:0 };
  assert.equal((await app.inject({ url:path(s),method:'POST',payload,headers:{ cookie:browser.cookie() } })).statusCode,403);
  const res = await browser.post(path(s),payload);
  assert.equal(res.statusCode,303,res.body.slice(0,250));
  assert.match((await browser.get(path(s))).body,/Finish/);
  const replay = await browser.post(path(s),payload,{accept:'text/html'});
  assert.equal(replay.statusCode,409);
  assert.match(replay.body,/The board changed/);
  const data = await browser.get(path(s)+'&format=json');
  assert.match(data.headers['cache-control'],/no-store/);
  assert.equal(data.json().view.inventory.length,1);
  assert.equal((await browser.post(path(s),{ ...payload,project:s.projectId+1 })).statusCode,404);
  await q("UPDATE users SET role='admin' WHERE id=? AND workspace_id=?",[s.userId,s.workspaceId]);
  try {
    assert.equal((await browser.get(path(s))).statusCode,403);
    assert.equal((await browser.post(path(s),payload)).statusCode,403);
    await assert.rejects(read(s),{statusCode:403});
  } finally { await q("UPDATE users SET role='owner' WHERE id=? AND workspace_id=?",[s.userId,s.workspaceId]); }
});

test('stock precision, shortages, restock, fill, use, releases and stale duplicate protection', async () => {
  const s = await project();
  await change(s,0,supply);
  const key = (await read(s)).inventory[0].key;
  const hold = {action:'reserve',key,territory:'  Mesa ',quantity:'2.375'};
  await change(s,1,hold);
  await assert.rejects(change(s,1,hold),{statusCode:409});
  await assert.rejects(change(s,2,hold),{statusCode:409});
  await change(s,2,{...hold,action:'need',territory:'mesa'});
  let board = await read(s);
  assert.equal(board.inventory[0].available,'0.875');
  assert.equal(board.territories.length,1);
  assert.equal(board.territories[0].name,'Mesa');
  assert.equal(board.territories[0].inventory,1);
  assert.ok(board.shortages.length>=2);
  const id = board.allocations.find(a=>a.status==='needed').id;
  await assert.rejects(change(s,3,{action:'fill',id}),{statusCode:409});
  await change(s,3,{action:'restock',key,quantity:'3'});
  await change(s,4,{action:'fill',id});
  await change(s,5,{action:'use',id});
  await assert.rejects(change(s,6,{action:'use',id}),{statusCode:404});
  await change(s,6,{action:'release',id:board.allocations.find(a=>a.status==='active').id});
  board=await read(s);
  assert.equal(board.inventory[0].available,'3.875');
  assert.equal(board.allocations.length,0);
  assert.equal(board.shortages.length,0);
  assert.equal(board.history.length,2);
});

test('real crew, account deduplication, skills, timers, paused equipment, expired fleet and orphan release', async()=>{
  const s=await project();
  const {insertId:id}=await q("INSERT INTO field_workers (workspace_id,project_id,name,user_id,hourly_rate_cents) VALUES (?,?,'Ana',?,91234)",[...params(s),s.userId]);
  await q("INSERT INTO field_facility_assets (workspace_id,project_id,name,category) VALUES (?,?,'Drill','Tool')",params(s));
  await q("INSERT INTO field_vehicles (workspace_id,project_id,name,location_id,registration_expires_on) VALUES (?,?,'Truck',1,'2001-01-01')",params(s));
  let board=await read(s);
  assert.equal(board.people.length,1);
  assert.doesNotMatch(JSON.stringify(board),/91234|example.com/);
  assert.equal(board.equipment.find(e=>e.name==='Truck').available,'0');
  const drill=board.equipment.find(e=>e.name==='Drill').key;
  const key=board.people[0].key;
  await change(s,0,{action:'profile',key,skills:'Dispatch, Roofing'});
  await change(s,1,{action:'profile',key:drill,paused:'1',skills:'Pilot holes'});
  await assert.rejects(change(s,2,{action:'reserve',key:drill,territory:'Boston'}),{statusCode:409});
  await change(s,2,{action:'reserve',key,territory:'Boston'});
  await q('INSERT INTO field_time_entries (workspace_id,project_id,worker_id,job_id,started_at) VALUES (?,?,?,1,NOW())',[...params(s),id]);
  board=await read(s);
  assert.equal(board.people[0].skills,'Dispatch, Roofing');
  assert.equal(board.people[0].available,'0');
  assert.equal(board.territories[0].shortages,1);
  await q('UPDATE field_workers SET active=0 WHERE workspace_id=? AND project_id=? AND id=?',[...params(s),id]);
  await change(s,3,{action:'release',id:board.allocations[0].id});
  assert.equal((await read(s)).allocations.length,0);
});

test('concurrent reservations serialize and adversarial inputs cannot cross scope', async()=>{
  const s=await project(), other=await project();
  await change(s,0,supply);
  const key=(await read(s)).inventory[0].key;
  const hold={action:'reserve',key,territory:'33601',quantity:'3'};
  for(const quantity of ['-1','1.0001','0','1,1',['2'],'1e5']) await assert.rejects(change(s,1,{...hold,quantity}),{statusCode:400});
  for(const territory of [' ', 'A'.repeat(81)]) await assert.rejects(change(s,1,{...hold,territory}),{statusCode:400});
  await assert.rejects(change(other,0,hold),{statusCode:404});
  await assert.rejects(read({...s,workspaceId:s.workspaceId+1}));
  const out=await Promise.allSettled([change(s,1,hold),change(s,1,hold)]);
  assert.equal(out.filter(r=>r.status==='fulfilled').length,1);
  const board=await read(s);
  assert.equal(board.inventory[0].available,'0.25');
  await assert.rejects(change(other,0,{action:'release',id:board.allocations[0].id}),{statusCode:404});
});

test('Books remains authoritative, external depletion shows a deficit and revoked grants hide all details',async()=>{
  const s=await project();
  await q("INSERT INTO books_inventory_items (workspace_id,project_id,name,sku,on_hand_milli,asset_account_id,expense_account_id,receipt_account_id) VALUES (?,?,'Widget','W1',2000,1,2,3)",params(s));
  const key=(await read(s)).inventory[0].key;
  await change(s,0,{action:'reserve',key,territory:'Lake',quantity:'2'});
  await assert.rejects(change(s,1,{action:'restock',key,quantity:'9'}),{statusCode:400});
  assert.equal(Number((await one('SELECT on_hand_milli AS n FROM books_inventory_items WHERE workspace_id=? AND project_id=?',params(s))).n),2000);
  await q('UPDATE books_inventory_items SET on_hand_milli=0 WHERE workspace_id=? AND project_id=?',params(s));
  assert.equal((await read(s)).territories[0].shortages,1);
  assert.doesNotMatch(JSON.stringify(await read({...s,canMoney:false})),/Widget|Lake/);
  await setWorkspaceApps(s.workspaceId,['books'],{status:'canceled'});
  try {
    assert.doesNotMatch(JSON.stringify(await read(s)),/Widget|Lake/);
    await setWorkspaceApps(s.workspaceId,['field'],{status:'canceled'});
    await assert.rejects(read(s),{statusCode:403});
  } finally {await setWorkspaceApps(s.workspaceId,APP_KEYS);}
});

test('time-bound work orders block active crews and vehicles with private details omitted',async()=>{
  const s=await project();
  const {insertId:crewId}=await q("INSERT INTO field_crews (workspace_id,project_id,name) VALUES (?,?,'Launch team')",params(s));
  await q("INSERT INTO field_crew_members (workspace_id,project_id,crew_id,user_id,name,phone) VALUES (?,?,?,?,'Ana','SECRET')",[...params(s),crewId,s.userId]);
  const {insertId:vehicleId}=await q("INSERT INTO field_vehicles (workspace_id,project_id,name,location_id) VALUES (?,?,'Truck',1)",params(s));
  await q("INSERT INTO field_work_orders (workspace_id,project_id,job_id,crew_id,vehicle_id,title,status,scheduled_start,scheduled_end) VALUES (?,?,1,?,?,'SECRET','accepted',NOW()-INTERVAL 1 HOUR,NOW()+INTERVAL 1 HOUR)",[...params(s),crewId,vehicleId]);
  let board=await read(s);
  assert.equal(board.people.length,1);
  assert.equal(board.people[0].available,'0');
  assert.equal(board.equipment[0].available,'0');
  assert.doesNotMatch(JSON.stringify(board),/SECRET/);
  await q("UPDATE field_work_orders SET status='done' WHERE workspace_id=? AND project_id=?",params(s));
  board=await read(s);
  assert.equal(board.people[0].available,'1');
  assert.equal(board.equipment[0].available,'1');
});

test('stock correction preserves existing holds and scoped audit, rejects oversize inputs and invalid IDs', async()=>{
  const s=await project();
  await change(s,0,supply);
  const key=(await read(s)).inventory[0].key;
  await change(s,1,{action:'reserve',key,territory:'<img src=x>',quantity:'3'});
  await change(s,2,{action:'count',key,quantity:'0.8',minimum:'2.5'});
  const b=await read(s);
  assert.equal(b.inventory[0].overbooked,true);
  assert.equal(b.inventory[0].restock,'4.7');
  assert.equal(b.changes[0].delta,'-2.45');
  assert.doesNotMatch((await browser.get(path(s))).body,/<img src=x>/);
  await assert.rejects(change(s,3,{action:'release',id:b.allocations[0].id+'e0'}),{statusCode:400});
  await assert.rejects(change(s,3,{action:'use',id:b.allocations[0].id}),{statusCode:409});
  await assert.rejects(change(s,3,{action:'restock',key,quantity:'100000000000'}),{statusCode:400});
  await assert.rejects(change(s,3,supply),{statusCode:409});
  assert.equal((await read(s)).revision,3);
});

test('resource history and reservations cannot be leaked across workspaces', async()=>{
  const s=await project();
  const other=await createWorkspaceWithOwner({name:'Bea', email:'other@example.com', password:'owner-secret-123', workspaceName:'Other'});
  await setWorkspaceApps(other.workspaceId,APP_KEYS);
  const p=await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[other.workspaceId,'Other','other.example.com']);
  await change(s,0,supply);
  const b=await read(s);
  await assert.rejects(read({...s,projectId:p.insertId}),{statusCode:404});
  await assert.rejects(read({...s,userId:other.userId}),{statusCode:403});
  const scope={...s,workspaceId:other.workspaceId,projectId:p.insertId,userId:other.userId};
  await assert.rejects(change(scope,0,{action:'profile',key:b.inventory[0].key,skills:'x'}),{statusCode:404});
  assert.equal((await read(scope)).inventory.length,0);
  assert.equal((await browser.get(path(scope))).statusCode,404);
});

test('a coordinated field visit reserves every selected resource or rolls the whole visit back',async()=>{
  const s=await project();
  await q("INSERT INTO field_facility_assets (workspace_id,project_id,name) VALUES (?,?,'Drill')",params(s));
  await change(s,0,supply);
  const b=await read(s);
  const visit={action:'visit',territory:'Mesa',people:b.people[0].key,equipment:b.equipment[0].key,inventory:b.inventory[0].key,quantity:'2'};
  await assert.rejects(change(s,1,{...visit,quantity:'4'}),{statusCode:409});
  await assert.rejects(change(s,1,{...visit,equipment:visit.people}),{statusCode:400});
  assert.equal((await read(s)).allocations.length,0);
  await change(s,1,visit);
  const after=await read(s);
  assert.deepEqual(after.territories,[{name:'Mesa',people:1,equipment:1,inventory:1,shortages:0}]);
  assert.equal(after.revision,4);
  assert.equal(after.inventory[0].available,'1.25');
});
