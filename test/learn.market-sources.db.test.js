import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { marketSources } = await import('../src/learn/market-sources.js');
const { start } = await import('../src/learn/market-engine.js');
const { previewRealty, saveRealty } = await import('../src/ros/realty-sales.js');
const today = new Date().toISOString().slice(0,10);
const month = today.slice(0,7);
const ids = s => [s.workspaceId,s.projectId];
const proof = setup => setup.evidence.map(e=>e.label+' '+e.detail).join('\n');

before(async()=>{ await resetTables(); });
after(closePool);
async function setup(name,apps=['seo']) {
  const s=await createWorkspaceWithOwner({workspaceName:name,email:name+'@example.com',password:'safe-test-password'});
  await setWorkspaceApps(s.workspaceId,apps);
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,'ours.example.org')",[s.workspaceId,name])).insertId;
  return {...s,projectId,role:'owner',canManageTeam:true};
}
function request(s) {
  return {auth:{kind:'session',user:{id:s.userId,role:'owner'},workspace:{id:s.workspaceId}},
    apps:new Set(['field','crm','seo']),ros:{access:{grow:'full',jobs:'full'}},canOpenRelated:()=>true};
}

test('practice defaults are complete, repeatable and require a current owner, project and SEO entitlement',async()=>{
  const s=await setup('starter'), other=await setup('unrelated');
  const result=await marketSources(s);
  assert.deepEqual(result,await marketSources(s,'services'));
  assert.equal(result.asOf,today);
  assert.deepEqual(start(result).setup,result);
  assert.deepEqual(result.player,{name:'starter',cash:12000,staff:1,vans:1,stock:8,seo:25});
  assert.deepEqual(result.areas.map(a=>a.demand),[30,48,22]);
  assert.ok(result.areas.every(a=>a.lat===null&&a.lng===null));
  assert.equal(result.rivals.length,2);
  assert.match(proof(result),/fictional/i);
  assert.deepEqual(JSON.parse(JSON.stringify(result)),result);
  await assert.rejects(marketSources(s,'other'),{statusCode:400});
  await assert.rejects(marketSources({...s,projectId:other.projectId}),{statusCode:404});
  await assert.rejects(marketSources({...s,userId:other.userId}),{statusCode:403});
  await assert.rejects(marketSources({...s,canManageTeam:false}),{statusCode:403});
  const req=request(s);
  req.auth.impersonator=true;
  await assert.rejects(marketSources(s,'services',req),{statusCode:403});
  await setWorkspaceApps(s.workspaceId,['seo'],{status:'canceled'});
  await assert.rejects(marketSources(s),{statusCode:403});
});

test('rankings, office markets, SEO and watched Firecrawl samples are attributed, scoped and read-only',async()=>{
  const s=await setup('research');
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,'Hidden sibling','hidden.org')",[s.workspaceId])).insertId;
  await q("INSERT INTO strategy_areas(workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES(?,?,'Harbor',38,-85,6,?)",[...ids(s),s.userId]);
  const domain='bay.example.org';
  const cells=[2,null].map((position,i)=>({lat:38.01234,lon:-85+i/100,position,top:[
    {title:'Hidden person',domain,rank:1},{domain:'www.ours.example.org',rank:3}]}));
  cells.push({lat:38,lon:-85,error:'Failed',position:1,top:[{rank:2,domain:'hidden.org'}]});
  await q("INSERT INTO map_rank_runs(project_id,keyword,grid,cost,run_at) VALUES(?,'Hidden term',?,0,?)",
    [s.projectId,JSON.stringify({cells}),today]);
  await q('INSERT INTO competitor_watch(project_id,domain) VALUES(?,?),(?,?)',[s.projectId,domain,sibling,'hidden.org']);
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_count,paid_etv) VALUES(?,?,?,36,0),(?,'hidden.org',?,99999,4)",
    [s.projectId,domain,month,sibling,month]);
  const office={lat:38.01,lon:-85,observedOn:today,label:'Hidden site',value:'Hidden office'};
  await q("INSERT INTO company_observations(workspace_id,project_id,domain,kind,observed_on,facts_json,created_by) VALUES(?,?,?,'offices',?,?,?)",
    [...ids(s),domain,today,JSON.stringify({...office,kind:'offices'}),s.userId]);
  const row={domain,page:{status:'observed',url:'https://'+domain+'/',observedAt:today,
    links:[{url:'https://'+domain+'/services/hidden'}],business:{companies:[{name:'Hidden person'}]}}};
  await q('INSERT INTO market_reports(workspace_id,project_id,report_month,report_json) VALUES(?,?,?,?)',
    [...ids(s),month,JSON.stringify({month,rows:[row]})]);
  const writes=()=>one('SELECT (SELECT COUNT(*) FROM jobs WHERE workspace_id=?) jobs,(SELECT COUNT(*) FROM usage_ledger WHERE workspace_id=?) spend',[s.workspaceId,s.workspaceId]);
  const initial=await writes();
  const game=await marketSources(s);
  assert.deepEqual(start(game).setup,game);
  assert.equal(game.player.seo,50);
  assert.equal(game.rivals[0].name,domain);
  assert.ok(game.rivals[0].seo>game.player.seo);
  assert.equal(game.areas[0].name,'Harbor');
  assert.equal(game.areas[0].radiusKm,6);
  assert.equal(game.areas[0].lat,38);
  assert.equal(game.areas[0].lng,-85);
  assert.ok(game.areas[0].competition>70);
  assert.ok(game.areas[0].presence[1]>game.areas[0].presence[0]);
  assert.equal(start(game).players[1].local[0].search,game.areas[0].presence[1]);
  assert.match(proof(game),/36 ranking keywords/);
  assert.match(proof(game),/Firecrawl.*1 service link/);
  assert.match(proof(game),/1 office/);
  assert.doesNotMatch(JSON.stringify(game),/hidden|ours\.example|38\.01234|99999/i);
  assert.deepEqual(await writes(),initial);
  await q('DELETE FROM competitor_watch WHERE project_id=?',[s.projectId]);
  assert.doesNotMatch(proof(await marketSources(s)),/1 service link/);
  const other=await marketSources(s,'realty');
  assert.doesNotMatch(JSON.stringify(other),/Harbor|bay\.example|36 ranking/);
  assert.equal(other.player.seo,25);
});

test('realty starter reads only matching campaign counts, never private plans, service jobs or MLS records',async()=>{
  const s=await setup('broker');
  await q("INSERT INTO contractor_setups(workspace_id,project_id,trade,service_areas,created_by) VALUES(?,?,'realty','Private address',?)",[...ids(s),s.userId]);
  for (const vertical of ['realty','services']) {
    const plan={tactic:vertical==='realty'?'buyer':'search',owner:'Private name',objective:'Private note',stop:'Private stop',goal:5,wins:2,weeks:8,cap:8000,hours:1600,margin:5000};
    const round={day:today,decision:'continue',leads:126,qualified:vertical==='realty'?12:120,won:1,spent:2800,costs:1200,revenue:7900,hours:400,lesson:'Private lesson'};
    await q("INSERT INTO strategy_campaigns(workspace_id,project_id,vertical,market,owner_id,started,revision,state,plan_json,rounds_json) VALUES(?,?,?,'Private market',?,?,1,'active',?,?)",
      [...ids(s),vertical,s.userId,today,JSON.stringify(plan),JSON.stringify([round])]);
  }
  const before=await marketSources(s);
  const csv=['ListingKey,StandardStatus,ListDate,CloseDate,Area,HousingUnits,ListOfficeName,ListAgentFullName',
    'private1,Closed,2024-10-01,2024-12-10,Lexington,1131,Private Brokerage,Private Name'].join('\n');
  const draft=await previewRealty(s,{licensed:'1',publicNames:'1',expiresOn:'2099-12-30',source:'Private MLS',asOf:'2024-12-31',csv});
  await saveRealty(s,{action:'confirm',confirm:'1',token:draft.token});
  const game=await marketSources(s);
  assert.deepEqual(game,before);
  assert.deepEqual(start(game).setup,game);
  assert.equal(game.vertical,'realty');
  assert.equal(game.player.stock+game.player.vans,0);
  assert.ok(game.rivals.every(r=>r.vans===0&&r.stock===0));
  assert.match(proof(game),/MLS/);
  assert.match(proof(game),/12 qualified/);
  assert.doesNotMatch(JSON.stringify(game),/Private|120 qualified/);
});

test('operational proxies require field access and count available vehicles and whole local kits only',async()=>{
  const s=await setup('fleet',['seo','field','crm']);
  await q("INSERT INTO field_workers(workspace_id,project_id,name) VALUES(?,?,'Private technician')",ids(s));
  await q("INSERT INTO field_vehicles(workspace_id,project_id,name,location_id,registration_expires_on) VALUES(?,?,'Private truck',1,'2000-01-01')",ids(s));
  for (const unit of ['kits','kg']) {
    await q("INSERT INTO ros_supply_items(workspace_id,project_id,sku,name,unit,on_hand_milli,minimum_milli) VALUES(?,?,?,'Private material',?,4500,0)",
      [...ids(s),unit,unit]);
  }
  await q("INSERT INTO field_jobs(workspace_id,project_id,job_code,lat,lng,address,date_completed) VALUES(?,?,'JOB',38.012345,-85,'Private address',?)",
    [...ids(s),today]);
  await q("INSERT INTO strategy_areas(workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES(?,?,'Central',38,-85,6,?)",[...ids(s),s.userId]);
  const req=request(s);
  const full=await marketSources(s,'services',req);
  assert.deepEqual(full.player,{name:'fleet',cash:12000,staff:2,vans:0,stock:4,seo:25});
  assert.match(proof(full),/1 completed job/);
  assert.doesNotMatch(JSON.stringify(full),/Private|38\.012345/);
  req.ros.access.jobs='none';
  const restricted=await marketSources(s,'services',req);
  assert.equal(restricted.player.staff,1);
  assert.equal(restricted.player.vans,1);
  assert.equal(restricted.player.stock,8);
  assert.doesNotMatch(proof(restricted),/1 completed job/);
});

test('without a recent map, own ranking counts inform SEO while excess watched domains stay bounded',async()=>{
  const s=await setup('ownreach');
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_count,paid_etv) VALUES(?,'www.ours.example.org',?,99,0)",
    [s.projectId,month]);
  for(let i=0;i<8;i++) {
    await q('INSERT INTO competitor_watch(project_id,domain) VALUES(?,?)',[s.projectId,'competitor'+i+'.example.org']);
  }
  const game=await marketSources(s);
  assert.equal(game.player.seo,45);
  assert.equal(game.rivals.length,6);
  assert.match(proof(game),/99 ranking keywords/);
  assert.doesNotMatch(JSON.stringify(game),/ours\.example/);
  assert.deepEqual(game,await marketSources(s));
});
