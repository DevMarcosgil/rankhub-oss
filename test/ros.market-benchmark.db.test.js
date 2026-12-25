import test, {after,before} from 'node:test';
import assert from 'node:assert/strict';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
process.env.FLEXMLS_MCP_TOKEN='operator-only-fixture';
const {q,one,closePool}=await import('../src/db.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {saveProjectConnection}=await import('../src/connections.js');
const {setFlexmlsClientFactory}=await import('../src/integrations/flexmls-mcp.js');
let app,owner,project,foreign,sibling,web;
const calls=[];
const path='/ros/grow/benchmark';
const input={location:'Richmond, KY',month:'2026-02',licensed:'1'};
const url=(id=project)=>path+'?project='+id;
const post=body=>web.post(url()+'&format=json',body);
const cookie=user=>'rh_session='+signSession({uid:user.userId,wid:user.workspaceId,sv:0,exp:Date.now()+3600000});
const privateData='private-fixture <script>address</script>';

function fakeClient(token) {
  return {
    async callTool({name,arguments:args}) {
      calls.push({name,args,correct:token==='fixture-project-mls'});
      if(name==='SemanticSearchListingMetadata') {
        if(args.user_query.includes('Expired')) throw Object.assign(new Error(privateData),{code:401});
        if(args.user_query.includes('Unknown')) return {structuredContent:{standard_fields:{}}};
        const Value=args.user_query.includes('Lexington')?'Lexington':args.user_query.includes('Blank')?'Blank':'Richmond';
        return {structuredContent:{standard_fields:{result:{City:{matched_fields:[{Value}]}}}}};
      }
      if(args.LocationValue==='Blank') return {structuredContent:{Dates:[]}};
      const Dates=['02/01/2026','01/01/2026','03/01/2024'];
      const second=args.LocationValue==='Lexington';
      if(second && name==='MarketStatisticsRatio') return {isError:true,content:[{type:'text',text:privateData}]};
      const record={
        MarketStatisticsInventory:{SoldListings:second?[11,12]:[18,0],ActiveListings:[88,74]},
        MarketStatisticsPrice:{SoldMedianSoldPrice:second?[210000,null]:[215000,200000],PrivateField:[privateData]},
        MarketStatisticsDaysOnMarket:{AverageDom:[37,45]},
        MarketStatisticsAbsorption:{AbsorptionRate:[5.2,4.9]},
        MarketStatisticsVolume:{SoldSaleVolume:[3100000,2800000]},
        MarketStatisticsRatio:{SaleToListPriceRatio:[98,99]},
      }[name];
      assert.ok(record);
      return {structuredContent:{Dates,...record}};
    },
    async close(){},
  };
}

before(async()=>{
  setFlexmlsClientFactory(fakeClient);
  await ensureTestDb(); await resetTables();
  const signup=async name=>{
    const user=await createWorkspaceWithOwner({email:name+'@example.com',workspaceName:name,password:'longenough123'});
    await setWorkspaceApps(user.workspaceId,['seo']);
    return user;
  };
  owner=await signup('bench');
  const outside=await signup('otherbench');
  const add=async(user,name)=>(await q('INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,?)',[user.workspaceId,name,name+'.example'])).insertId;
  project=await add(owner,'Mine');
  sibling=await add(owner,'Second');
  foreign=await add(outside,'Foreign');
  await saveProjectConnection(owner.workspaceId,project,'flexmls',{token:'fixture-project-mls'});
  await saveProjectConnection(outside.workspaceId,foreign,'flexmls',{token:'fixture-foreign-mls'});
  app=await buildApp({logger:false});
  web=createBrowser(app,{cookie:cookie(owner)});
});
after(async()=>{setFlexmlsClientFactory(null);await app?.close();await closePool();});

test('only an explicit licensed, CSRF-protected owner POST with a matching business can request statistics',async()=>{
  assert.equal((await web.get(url())).statusCode,404);
  const forged=await app.inject({method:'POST',url:url(),headers:{cookie:cookie(owner)},payload:input});
  assert.equal(forged.statusCode,403);
  assert.equal((await web.post(url(foreign),input)).statusCode,404);
  assert.equal((await post({...input,project:sibling})).statusCode,404);
  for (const bad of [
    {licensed:''},{licensed:true},{licensed:['1']},{location:'301 Main Street'},{location:'user@example.com'},
    {location:['Town']},{month:'2026-13'},{month:'2099-01'},{compare_location:'RICHMOND, KY'},{token:'submitted-secret'},
  ]) assert.equal((await post({...input,...bad})).statusCode,400);
  assert.equal(calls.length,0);
});

test('a missing connection cannot fall back to another project or operator credentials, even for internal plans',async()=>{
  await q("UPDATE workspaces SET plan='internal' WHERE id=?",[owner.workspaceId]);
  const r=await web.post(url(sibling),input);
  assert.equal(r.statusCode,409);
  assert.match(r.body,/settings\/connections/);
  assert.doesNotMatch(r.body,/operator-only-fixture|fixture-project-mls/);
  assert.equal(calls.length,0);
  await q("UPDATE workspaces SET plan='free' WHERE id=?",[owner.workspaceId]);
});

test('compares the same twelve calendar months and exposes only approved aggregate metrics',async()=>{
  calls.length=0;
  const before=await one('SELECT COUNT(*) n FROM usage_ledger');
  const r=await post({...input,compare_location:'Lexington, KY'});
  assert.equal(r.statusCode,200,r.body.slice(0,180));
  assert.match(r.headers['cache-control'],/no-store/);
  const report=r.json();
  assert.equal(report.markets.length,2);
  const [a,b]=report.markets;
  assert.equal(a.rows.length,12);
  assert.equal(a.rows[0].month,'2026-02');
  assert.equal(a.rows.at(-1).month,'2025-03');
  assert.equal(a.rows[0].SoldListings,18);
  assert.equal(a.rows[1].SoldListings,0);
  assert.equal(a.rows[2].SoldListings,null);
  assert.equal(b.rows[0].SaleToListPriceRatio,null);
  assert.ok(b.unavailable.includes('ratio'));
  assert.equal(report.comparison.SoldListings,7);
  assert.equal(report.comparison.SoldMedianSoldPrice,5000);
  assert.equal(report.comparison.SaleToListPriceRatio,null);
  assert.equal(calls.length,14);
  assert.ok(calls.every(c=>c.correct));
  assert.ok(calls.every(c=>c.name==='SemanticSearchListingMetadata'||(c.name.startsWith('MarketStatistics')&&c.args.ReportDate==='02/2026'&&c.args.PropertyTypeCode==='A')));
  assert.doesNotMatch(r.body,/private-fixture|PrivateField|fixture-project-mls|operator-only-fixture|<script>|2024-/);
  assert.deepEqual(await one('SELECT COUNT(*) n FROM usage_ledger'),before);
});

test('real HTML form renders private results with a back link, context and missing-data treatment',async()=>{
  const res=await web.post(url(),new URLSearchParams({...input,compare_location:'Lexington, KY'}).toString(),{'content-type':'application/x-www-form-urlencoded'});
  assert.equal(res.statusCode,200);
  assert.match(res.body,/Richmond/);
  assert.match(res.body,/Lexington/);
  assert.match(res.body,/\$215,000/);
  assert.match(res.body,/2026-02/);
  assert.match(res.body,/vertical=realty&amp;month=2026-02/);
  assert.match(res.body,/Unavailable/);
  assert.doesNotMatch(res.body,/private-fixture|fixture-project-mls|operator-only-fixture/);
});

test('no match, expired authorization, empty observations and duplicate resolved locations stay explicit',async()=>{
  assert.equal((await post({...input,location:'Unknown'})).statusCode,422);
  const expired=await post({...input,location:'Expired'});
  assert.equal(expired.statusCode,409);
  assert.doesNotMatch(expired.body,/private-fixture|fixture-project-mls/);
  assert.equal((await post({...input,location:'Blank'})).statusCode,422);
  assert.equal((await post({...input,compare_location:'Richmond'})).statusCode,422);
});

test('a single market compares with the previous month and preserves observed zero',async()=>{
  calls.length=0;
  const r=await post(input);
  assert.equal(r.statusCode,200);
  const report=r.json();
  assert.equal(report.markets.length,1);
  assert.equal(report.comparison.SoldListings,18);
  assert.equal(report.comparison.SoldMedianSoldPrice,15000);
  assert.equal(report.comparison.NewListings,null);
  assert.equal(calls.length,7);
});

test('non-owners and SEO-disabled owners never reach the connector',async()=>{
  calls.length=0;
  await q("UPDATE users SET role='member' WHERE id=?",[owner.userId]);
  assert.equal((await post(input)).statusCode,403);
  await q("UPDATE users SET role='owner' WHERE id=?",[owner.userId]);
  await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await post(input)).statusCode,403);
  assert.equal(calls.length,0);
});
