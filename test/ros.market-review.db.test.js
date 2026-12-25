import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { signSession, createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { q, one, closePool } = await import('../src/db.js');
let app;
before(async()=>{ await resetTables(); app = await buildApp({ logger:false }); });
after(async()=>{ await app?.close(); await closePool(); });

const path='/ros/grow/market-review';
async function setup(name){
  const s=await createWorkspaceWithOwner({workspaceName:name,email:name+'@example.com',password:'safe-test-password'});
  await setWorkspaceApps(s.workspaceId,['seo']);
  const project=async()=> (await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,'')",[s.workspaceId,name])).insertId;
  const projectId=await project(),sibling=await project();
  const browser=createBrowser(app,{cookie:'rh_session='+signSession({uid:s.userId,wid:s.workspaceId,sv:0,exp:Date.now()+3600000})});
  const read=(v='services',m='2024-12',id=projectId,format='json')=>browser.get(path+'?project='+id+'&vertical='+v+'&month='+m+'&format='+format);
  return {...s,browser,read,projectId,sibling};
}
let owner;
test('project-scoped direct owner only, current SEO entitlement and valid periods',async()=>{
  owner=await setup('marketfixture');
  const other=await setup('outsider');
  const page=await owner.read('services','2024-12',owner.projectId,'html');
  assert.equal(page.statusCode,200);
  assert.match(page.headers['cache-control'],/no-store/);
  assert.equal(page.headers['referrer-policy'],'no-referrer');
  assert.match(page.body,/Print planning report/);
  assert.equal((await owner.read('services','2024-12',other.projectId)).statusCode,404);
  assert.equal((await owner.read('other')).statusCode,400);
  assert.equal((await owner.read('realty','2024-13')).statusCode,400);
  assert.equal((await owner.read('services','2099-01')).statusCode,400);
  await q("UPDATE users SET role='admin' WHERE id=?",[other.userId]);
  assert.equal((await other.read()).statusCode,403);
  await q("UPDATE users SET role='owner' WHERE id=?",[other.userId]);
  await setWorkspaceApps(other.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await other.read('realty')).statusCode,403);
});
test('matched service leadership, qualified company signals and near wins omit people, query text and coordinates',async()=>{
  const {workspaceId,projectId,sibling}=owner;
  await q('INSERT INTO strategy_areas(workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES(?,?,?,38,-85,6,?)',[workspaceId,projectId,'Private location',owner.userId]);
  for(const [day,positions] of [['2024-11-17',[1,1,3,3,4]],['2024-12-15',[1,2,1,3,3]]]){
    const cells=positions.map((position,i)=>({lat:38.012345,lon:-85+i/100,position,top:[{rank:position===1?2:1,title:'Private person',domain:'market.example.org'}]}));
    await q('INSERT INTO map_rank_runs(project_id,keyword,grid,cost,run_at) VALUES (?,?,?,0,?)',[projectId,'Private keyword',JSON.stringify({cells}),day]);
  }
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_count,paid_etv) VALUES(?,'market.example.org','2024-11',10,0),(?,'market.example.org','2024-12',15,0),(?,'other.org','2024-12',99999,3)",[projectId,projectId,sibling]);
  const response=await owner.read();
  assert.equal(response.statusCode,200);
  const data=response.json();
  assert.equal(data.market.summary.matched,5);
  assert.equal(data.market.summary.taken,1);
  assert.equal(data.market.summary.lost,1);
  assert.equal(data.market.close,3);
  assert.equal(data.market.areas[0].jobs,null);
  assert.equal(data.companies.rows.find(c=>c.domain==='market.example.org').metrics.find(m=>m.metric==='labs_keywords').delta,5);
  const html=await owner.read('services','2024-12',projectId,'html');
  assert.equal(html.statusCode,200);
  assert.doesNotMatch(response.body+html.body,/38\.012345|Private (keyword|person|location)|99999/);
  assert.equal((await owner.read('services','2024-12',sibling)).json().market.summary.matched,0);
  assert.equal((await one('SELECT COUNT(*) n FROM usage_ledger WHERE workspace_id=?',[workspaceId])).n,0);
});
test('separates monthly results, cumulative cap checks, unknowns and industries without copying campaign notes',async()=>{
  const plan={tactic:'search',owner:'Private name',objective:'Private objective',stop:'Private stop',goal:5,wins:2,weeks:8,cap:8000,hours:1600,margin:5000};
  const round={decision:'continue',leads:6,qualified:2,won:1,spent:2800,costs:1200,revenue:7900,hours:400,lesson:'Private lesson'};
  const insert=(v,tactic,rounds)=>q("INSERT INTO strategy_campaigns(workspace_id,project_id,vertical,market,owner_id,started,revision,state,plan_json,rounds_json) VALUES(?,?,?,'Private market',?,'2024-11-10',1,'active',?,?)",
    [owner.workspaceId,owner.projectId,v,owner.userId,JSON.stringify({...plan,tactic}),JSON.stringify(rounds)]);
  await insert('services','search',[{...round,day:'2024-11-21'},{...round,day:'2024-12-11',spent:6200},{...round,day:'2025-01-01',spent:40999}]);
  await insert('realty','buyer',[{...round,day:'2024-12-04',won:0}]);
  const data=(await owner.read()).json();
  assert.equal(data.outcomes.current.spent,6200);
  assert.equal(data.outcomes.current.contribution,500);
  assert.equal(data.outcomes.previous.contribution,3900);
  assert.equal(data.outcomes.rows[0].remaining,-1000);
  assert.equal(data.outcomes.rows[0].constrained,true);
  const other=(await owner.read('realty')).json();
  assert.equal(other.outcomes.current.spent,2800);
  assert.equal(other.outcomes.current.cac,null);
  assert.equal(other.outcomes.previous,null);
  assert.doesNotMatch(JSON.stringify([data,other]),/Private|40999/);
});
test('licensed market figures are visible only on screen, disappear on revocation and never reveal participant names',async()=>{
  const request=body=>owner.browser.post('/ros/grow/realty?project='+owner.projectId+'&format=json',{...body,project:owner.projectId});
  const header='ListingKey,StandardStatus,ListDate,CloseDate,Area,HousingUnits,ListOfficeName,ListAgentFullName';
  const rows=Array.from({length:12},(_,i)=>'secret'+i+',Closed,2024-10-01,2024-12-10,Lexington,1000,Private Brokerage,Private Name');
  const input=await request({action:'preview',licensed:'1',publicNames:'1',expiresOn:'2099-12-30',source:'Secret MLS',asOf:'2024-12-31',csv:[header,...rows].join('\n')});
  assert.equal(input.statusCode,200,input.body.slice(0,144));
  assert.equal((await request({action:'confirm',confirm:'1',token:input.json().token})).statusCode,200);
  const screen=async()=>owner.read('realty','2024-12',owner.projectId,'html');
  const page=await screen();
  assert.equal(page.statusCode,200,page.body.slice(0,140));
  assert.match(page.body,/data-licensed-screen/);
  assert.match(page.body,/Lexington/);
  assert.doesNotMatch(page.body,/Private |Secret MLS|secret1/);
  assert.doesNotMatch((await owner.read('realty')).body,/Lexington|Secret MLS|Private |secret1/);
  await q("UPDATE ros_realty_sources SET expires_on='2020-01-01' WHERE workspace_id=? AND project_id=?",[owner.workspaceId,owner.projectId]);
  const expired=await screen();
  assert.doesNotMatch(expired.body,/Lexington|data-licensed-screen/);
  assert.match(expired.body,/permission expired/i);
});
