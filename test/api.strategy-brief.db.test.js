import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {ensureTestDb,resetTables} from './helpers.js';
import {tenant,addProject,member,guardFetch} from './r13-seo.fixture.js';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {advise}=await import('../src/learn/market-advisor.js');
const {one,q,closePool}=await import('../src/db.js');
const {createKey}=await import('../src/api/keys.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {changeCampaign}=await import('../src/ros/campaign-store.js');
const {visibleTools}=await import('../src/api/mcp-tools.js');
const tool='business_strategy_brief';
const month=new Date().toISOString().slice(0,7);
const earlier=new Date(month+'-01T00:00:00Z');
earlier.setUTCMonth(earlier.getUTCMonth()-1);
const previous=earlier.toISOString().slice(0,7);
let app,owner,project,other,sibling,key,guard;
const access=async(id,scopes=['read'])=>(await createKey({...id,scopes,maxSpendUsdMonth:0})).raw;
const api=(id=project,query='',token=key,method='GET')=>app.inject({method,url:'/api/v1/projects/'+id+'/strategy-brief'+query,headers:{authorization:'Bearer '+token}});
async function mcpRequest(args,token=key) {
  const result=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:args?'tools/call':'tools/list',params:args?{name:tool,arguments:args}:{}}});
  return result;
}
async function rpc(args,token=key) {
  const result=await mcpRequest(args,token);
  assert.equal(result.statusCode,200);
  return result.json().result;
}
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  owner=await tenant(app,'owner@example.org',{domain:'',name:'Confidential-project'});
  project=owner.projectId;
  sibling=await addProject(owner,{domain:'',name:'Confidential-sibling'});
  other=await tenant(app,'elsewhere@example.org',{domain:'',name:'Other'});
  key=await access(owner);
  guard=guardFetch();
});
after(async()=>{guard?.restore();await app?.close();await closePool();});

test('discoverable only with the suite on. Empty metrics stay unknown and decisions have review paths',async()=>{
  assert.ok(!visibleTools(()=>false).find(t=>t.name===tool));
  const entry=(await rpc()).tools.find(t=>t.name===tool);
  assert.ok(entry?.annotations.readOnlyHint);
  assert.deepEqual(entry.inputSchema.required,['project']);
  assert.deepEqual(entry.inputSchema.properties.simulation.enum,['services','realty']);
  const {simulation}=JSON.parse((await rpc({project,simulation:'realty'})).content[0].text);
  assert.equal(simulation.vertical,'realty');
  assert.equal(simulation.evidence.topThreePct,null);
  assert.equal(simulation.evidence.inquiries,null);
  assert.equal(simulation.starter.player.seo,25);
  assert.equal(simulation.starter.player.vans,0);
  assert.equal(simulation.starter.player.stock,0);
  const response=await api();
  assert.equal(response.statusCode,200);
  assert.match(response.headers['cache-control'],/no-store/);
  const brief=response.json();
  assert.equal(brief.map.firstPct,null);
  assert.equal(brief.map.movement.gained,null);
  assert.equal(brief.campaigns.services.period.wins,null);
  assert.equal(brief.competitors.organic.growing,null);
  assert.ok(brief.decisions.some(d=>d.code==='define_territory'));
  for(const role of ['owner','marketing','sales','operations','finance','strategy']) assert.ok(brief.decisions.some(d=>d.role===role));
  assert.ok(brief.decisions.every(d=>d.href.includes('project='+project)&&d.metric&&d.stopWhen));
  const spec=(await app.inject({url:'/api/v1/openapi.json'})).json().paths['/api/v1/projects/{id}/strategy-brief'].get;
  assert.deepEqual(spec.parameters.find(p=>p.name==='simulation').schema.enum,['services','realty']);
});

test('monthly observations and current campaign reviews agree through real MCP and API, with no personal data or writes',async()=>{
  const area=(await q("INSERT INTO strategy_areas(workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES (?,?,'Confidential-area',38.123456,-85.567891,5,?)",[owner.workspaceId,project,owner.userId])).insertId;
  for(const [pid,day,first] of [[project,previous,4],[project,month,2],[sibling,month,6],[other.projectId,month,6]]){
    const cells=Array.from({length:6},(_,i)=>({lat:38.123456+i*.001,lon:-85.567891,position:i<first?1:2,
      top:[{rank:i<first?2:1,title:'Confidential-listing',domain:'private.example'}]}));
    await q('INSERT INTO map_rank_runs(project_id,keyword,grid,cost,run_at) VALUES (?,?,?,0,?)',[pid,'Confidential-service',JSON.stringify({cells}),day+'-01 00:00:00']);
    await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_etv) VALUES (?,'private.example',?,?)",[pid,day,day===month?1234:650]);
  }
  await q("INSERT INTO competitor_watch(project_id,domain) VALUES (?,'private.example'),(?,'untested.example'),(?,'sibling.example')",[project,project,sibling]);
  const plan={action:'start',tactic:'search',area,owner:'Confidential-lead',objective:'Confidential-test',stop:'Confidential-stop',goal:'3',wins:'2',weeks:'3',cap:'80.09',hours:'30',margin:'50.40'};
  const record={action:'record',revision:1,leads:5,qualified:3,won:1,spent:'90.01',revenue:'160',costs:'35.15',hours:'4.5',lesson:'Confidential-note',decision:'continue'};
  const {id}=await changeCampaign(owner,'services',plan);
  await changeCampaign(owner,'services',{id,...record});
  await changeCampaign(owner,'realty',{...plan,tactic:'seller',market:'Confidential-neighborhood'});
  const outcome=await rpc({project,month});
  assert.ok(!outcome.isError);
  const text=outcome.content[0].text;
  assert.doesNotMatch(text,/confidential|private\.example|untested\.example|38\.123|85\.567|9001|8009|3515|1234|authorization|@example|approval|owner_id|latitude|longitude/i);
  const result=JSON.parse(text);
  assert.deepEqual(result,(await api(project,'?month='+month)).json());
  assert.equal(result.simulation,undefined);
  assert.equal(result.map.samples,6);
  assert.equal(result.map.firstPct,33.3);
  assert.equal(result.map.movement.lost,2);
  assert.equal(result.map.movement.gained,0);
  assert.equal(result.map.territories.contested,1);
  assert.equal(result.competitors.watched,2);
  assert.equal(result.competitors.organic.growing,1);
  assert.equal(result.competitors.organic.comparable,1);
  assert.equal(result.campaigns.services.period.wins,1);
  assert.equal(result.campaigns.services.period.qualified,3);
  assert.equal(result.campaigns.services.current.overLimit,1);
  assert.deepEqual(result.campaigns.services.byTactic,[{tactic:'search',campaigns:1,rounds:1,inquiries:5,qualified:3,wins:1}]);
  assert.equal(result.campaigns.services.lifetime.closePct,33.3);
  for(const d of result.decisions) assert.equal(d.value,d.metric.split('.').reduce((p,k)=>p[k],result));
  assert.equal(result.campaigns.realty.current.active,1);
  assert.equal(result.campaigns.realty.period.inquiries,null);
  assert.equal(result.decisions[0].code,'review_limits');
  const options={project,month,simulation:'services'};
  const sidecar=await rpc(options);
  assert.ok(!sidecar.isError);
  assert.doesNotMatch(sidecar.content[0].text,/confidential|private\.example|untested\.example|38\.123|85\.567|9001|8009|3515|1234|authorization|@example|owner_id|latitude|longitude|projectId|href|domain/i);
  const packet=JSON.parse(sidecar.content[0].text);
  assert.deepEqual(packet,(await api(project,'?month='+month+'&simulation=services')).json());
  assert.deepEqual(Object.keys(packet).sort(),['month','monthToDate','readOnly','schemaVersion','simulation']);
  assert.equal(packet.readOnly,true);
  const {evidence,starter}=packet.simulation;
  assert.equal(evidence.inquiries,5);
  assert.equal(evidence.wins,1);
  assert.equal(evidence.topThreePct,100);
  assert.equal(evidence.watchedSites,2);
  assert.equal(evidence.growingSites,1);
  assert.equal(starter.player.seo,80);
  const base={vertical:'services',player:{name:'Solo'},rivals:[{}],areas:[{}]};
  const preview=advise(base,JSON.stringify(starter));
  assert.equal(preview.setup.player.seo,80);
  assert.equal(base.player.seo,undefined);
  const property=(await api(project,'?month='+month+'&simulation=realty')).json();
  assert.equal(property.simulation.evidence.inquiries,null);
  assert.equal(property.simulation.evidence.wins,null);
  const historical=(await api(project,'?month='+previous)).json();
  assert.equal(historical.map.samples,6);
  assert.equal(historical.campaigns.services.period.wins,null);
  assert.equal(historical.campaigns.services.current.overLimit,1);
  assert.equal((await one('SELECT COUNT(*) n FROM strategy_campaign_events WHERE workspace_id=?',[owner.workspaceId])).n,3);
  assert.equal((await one('SELECT COUNT(*) n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
  assert.deepEqual(guard.calls,[]);
});

test('read scope, owner, feature entitlement and strict parameters all apply to REST and MCP',async()=>{
  assert.equal((await api(other.projectId)).statusCode,404);
  assert.equal((await api(other.projectId,'?simulation=services')).statusCode,404);
  assert.ok((await rpc({project:other.projectId,simulation:'realty'})).isError);
  for(const query of ['?simulation=','?simulation=realty&simulation=services','?simulation=constructor','?simulation=realty&run=true'])
    assert.equal((await api(project,query)).statusCode,400);
  assert.ok((await rpc({project:other.projectId})).isError);
  for(const query of ['?month=2025-13','?month=2099-01','?project='+sibling,'?run=true','?month='+month+'&month='+previous])assert.equal((await api(project,query)).statusCode,400);
  for(const bad of [{project,confirm:true},{project,month:'2099-01'},{project,workspaceId:1},{project:true},{}])assert.ok((await rpc(bad)).isError);
  assert.ok((await api(project,'',key,'POST')).statusCode>=400);
  const account=await member(app,owner,'staff@example.org','admin');
  const admin=await access({...owner,userId:account.userId});
  assert.equal((await api(project,'',admin)).statusCode,403);
  assert.ok((await rpc({project},admin)).isError);
  assert.ok((await rpc({project,simulation:'services'},admin)).isError);
  const withoutRead=await access(owner,['write']);
  assert.equal((await api(project,'',withoutRead)).statusCode,403);
  assert.equal((await mcpRequest({project},withoutRead)).statusCode,403);
  assert.equal((await mcpRequest({project,simulation:'services'},withoutRead)).statusCode,403);
  await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await api()).statusCode,403);
  assert.equal((await api(project,'?simulation=realty')).statusCode,403);
  assert.ok((await rpc({project})).isError);
});
