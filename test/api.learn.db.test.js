import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {AjvJsonSchemaValidator} from '@modelcontextprotocol/sdk/validation/ajv';
import {ensureTestDb,resetTables} from './helpers.js';
import {tenant,addProject,member,guardFetch} from './r13-seo.fixture.js';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {one,closePool}=await import('../src/db.js');
const {createKey}=await import('../src/api/keys.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {visibleTools}=await import('../src/api/mcp-tools.js');

let app,owner,project,other,sibling,read,write,staff,noRead,guard,spec;
const token=async(user,scopes=['read'])=>(await createKey({workspaceId:owner.workspaceId,userId:user,scopes,ratePerMin:400,maxSpendUsdMonth:0})).raw;
const both=['read','write'];
const plan={area:0,ads:100,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const market='market-campaign',training='play-learn',preview=market+'/preview';
const request=(path,key=read,body,id=project)=>app.inject({
  method:body?'POST':'GET',url:'/api/v1/projects/'+id+'/'+path,headers:{authorization:'Bearer '+key},payload:body,
});
async function api(...args){
  const r=await request(...args);
  assert.equal(r.statusCode,200,r.body.slice(0,220));
  assert.match(r.headers['cache-control'],/no-store/);
  assert.doesNotMatch(r.body,/private-example|private project|owner-private@|private rival/i);
  return r.json();
}
async function rpc(name,args,key=read){
  const r=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+key,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:name?'tools/call':'tools/list',params:name?{name,arguments:{project,...args}}:{}}});
  assert.equal(r.statusCode,200);
  return r.json().result;
}
async function tool(...args){
  const r=await rpc(...args);
  assert.ok(!r.isError,r.content[0].text.slice(0,180));
  assert.doesNotMatch(r.content[0].text,/private-example|private project|owner-private@|private rival/i);
  return JSON.parse(r.content[0].text);
}
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  owner=await tenant(app,'owner-private@example.org',{domain:'private-example.org',name:'Private project'});
  project=owner.projectId;
  sibling=await addProject(owner,{domain:'',name:'Private sibling'});
  other=(await tenant(app,'other@example.org',{domain:'',name:'Another workspace'})).projectId;
  read=await token(owner.userId);
  write=await token(owner.userId,both);
  noRead=await token(owner.userId,['write']);
  staff=await token((await member(app,owner,'staff@example.org','admin')).userId,both);
  guard=guardFetch();
  spec=(await app.inject({url:'/api/v1/openapi.json'})).json().paths;
});
after(async()=>{guard?.restore();await app?.close();await closePool();});
test('suite discovery matches REST and distinguishes previews from confirmed writes',async()=>{
  for(const [suffix,methods] of [[market,['get','post']],[preview,['post']],[market+'/pilot',['get','post']],[training,['get','post']],['business-operations',['get']],
    ['production-review',['get']],['fence/preview',['post']],['website-health',['get','post']]]){
    for(const method of methods)assert.ok(spec['/api/v1/projects/{id}/'+suffix]?.[method],method+' '+suffix);
  }
  const list=(await rpc()).tools;
  assert.match(list.find(t=>t.name==='play_learn').description,/links\.offlineGame/);
  assert.match(spec['/api/v1/projects/{id}/play-learn'].get.description,/links\.offlineGame/);
  const url='/api/v1/mcp-tools';
  assert.equal((await app.inject({url})).statusCode,401);
  const index=await app.inject({url,headers:{authorization:'Bearer '+read}});
  assert.equal(index.statusCode,200);
  assert.deepEqual(index.json().tools,list);
  assert.match(index.headers['cache-control'],/no-store/);
  assert.ok(spec[url].get);
  const catalog='/api/v1/home-catalog';
  assert.ok(spec[catalog].get);
  assert.equal((await app.inject({url:catalog})).statusCode,401);
  const home=await app.inject({url:catalog,headers:{authorization:'Bearer '+read}});
  assert.equal(home.statusCode,200);
  assert.equal(home.json().widgets.length,40);
  assert.equal(home.json().comingSoon.length,15);
  assert.ok(!home.body.includes('project='));
  const reply=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer '+read,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'home_catalog',arguments:{}}}});
  assert.deepEqual(JSON.parse(reply.json().result.content[0].text),home.json());
  const guide=await app.inject({url:'/api/v1/docs'});
  assert.equal(guide.statusCode,200);
  assert.match(guide.body,/id="api-explorer"/);
  assert.match(guide.body,/market_campaign_compare/);
  for(const name of ['home_catalog','business_operations','production_review','fence_preview','website_health','save_website_action',
    'market_campaign','market_campaign_quote','market_campaign_compare','market_campaign_hiring',
    'market_campaign_coach','market_campaign_outlook','market_campaign_channels','market_campaign_territories','market_campaign_pilot','save_market_pilot','market_campaign_advise','save_market_campaign','play_learn','save_play_learn']){
    const tool=list.find(t=>t.name===name);
    assert.ok(tool,name);
    assert.equal(tool.annotations.readOnlyHint,!name.startsWith('save_'));
    assert.ok(!visibleTools(()=>false).find(t=>t.name===name));
  }
});
test('one private game spans REST, MCP and browser with independent preview, write and replay controls',async()=>{
  const setup=await api(market+'?view=setup&vertical=services');
  const {stamp,vertical,revision}=setup;
  assert.equal(revision,0);
  assert.equal(vertical,'services');
  const settings={player:{staff:1,cash:20000,stock:10,vans:1},goal:'reach'};
  const proposed=await tool('market_campaign_advise',{revision,vertical,stamp,proposal:JSON.stringify(settings)});
  assert.equal(proposed.settings.player.cash,20000);
  const start={action:'start',confirm:true,revision,vertical,stamp,settings};
  assert.equal((await request(market,read,start)).statusCode,403);
  assert.equal((await request(market,write,{...start,stamp:'0'.repeat(64)})).statusCode,409);
  assert.ok((await rpc('save_market_campaign',{...start,confirm:false},write)).isError);
  const opened=await tool('save_market_campaign',start,write);
  assert.equal(opened.state.month,0);
  assert.equal(opened.state.players[0].cash,20000);
  assert.equal((await api(market,read,undefined,sibling)).state,null);
  const input={revision:opened.revision,order:plan};
  const quoted=await tool('market_campaign_quote',input);
  assert.ok(quoted.quote.capacity>0);
  assert.equal((await api(preview,read,{...input,action:'compare'})).comparison.trials,31);
  assert.equal((await tool('market_campaign_compare',input)).comparison.plans.length,3);
  assert.equal((await tool('market_campaign_hiring',input)).hiring.trials,11);
  const scenario=await tool('market_campaign_outlook',{...input,settings:{months:6,reserve:3000}});
  assert.equal(scenario.outlook.plans.length,4);
  assert.equal(scenario.outlook.months,6);
  assert.deepEqual(scenario,await api(preview,read,{action:'outlook',...input,settings:{months:6,reserve:3000}}));
  const mix={...input,settings:{months:6,reserve:3000,goal:'reach'}};
  const marketing=await tool('market_campaign_channels',mix);
  assert.equal(marketing.channels.plans.length,6);
  assert.deepEqual(marketing,await api(preview,read,{action:'channels',...mix}));
  const areas=await tool('market_campaign_territories',input);
  assert.equal(areas.opportunities.rows.length,opened.state.areas.length);
  assert.deepEqual(areas,await api(preview,read,{action:'territories',...input}));
  const coach=await tool('market_campaign_coach',{...input,proposal:JSON.stringify({...plan,ads:250})});
  assert.equal(coach.comparison.plans[3].order.ads,250);
  assert.equal((await api(market)).revision,opened.revision);
  assert.equal((await request(market+'?view=report')).statusCode,409);
  const commit={...input,action:'step',confirm:true};
  assert.ok((await rpc('save_market_campaign',commit)).isError);
  assert.equal((await request(market,write,{...commit,confirm:'true'})).statusCode,400);
  const closed=await api(market,write,commit);
  assert.equal(closed.state.month,1);
  assert.equal((await request(market,write,commit)).statusCode,409);
  assert.equal((await request(preview,read,{...input,action:'hiring'})).statusCode,409);
  const browser=await owner.b.get('/ros/grow/learn?project='+project+'&tab=market&format=json');
  assert.equal(browser.statusCode,200);
  assert.equal(browser.json().revision,closed.revision);
  assert.equal((await tool('market_campaign',{view:'milestones'})).milestones.items.length,12);
  assert.equal((await tool('market_campaign',{view:'map',month:0})).timeline.length,1);
  assert.equal((await tool('market_campaign',{view:'history'})).history.length,1);
  const board=await tool('market_campaign',{view:'report',csv:true});
  assert.match(board.csv,/Financials/);
  assert.equal(board.report.month,1);
  const rewound=await tool('save_market_campaign',{action:'rewind',month:0,revision:closed.revision,confirm:true},write);
  assert.equal(rewound.state.month,0);
  const back=await api(market,write,{action:'fork',id:rewound.archive[0].id,month:1,revision:rewound.revision,confirm:true});
  assert.deepEqual(back.state,closed.state);
  const replay=await api(market,write,{action:'replay',revision:back.revision,confirm:true});
  assert.equal(replay.state.month,0);
});
test('realty has its own evidence, delayed closing and geography history',async()=>{
  const open=await tool('market_campaign',{view:'setup',vertical:'realty'});
  const draft={action:'start',vertical:'realty',stamp:open.stamp,revision:open.revision,confirm:true,settings:{player:{cash:50000}}};
  let game=await api(market,write,draft);
  for(let i=0;i<3;i++){
    game=await tool('save_market_campaign',{action:'step',revision:game.revision,order:plan,confirm:true},write);
    if(i<2)assert.equal(game.state.players[0].sales,0);
  }
  assert.ok(game.state.players[0].sales>0);
  const {timeline}=await api(market+'?view=map');
  assert.equal(timeline.length,4);
  assert.ok(timeline[3].areas.length);
});
test('owners can privately test a lesson and log outcomes across REST, MCP and the game without spending money',async()=>{
  const path=market+'/pilot', before=await api(market);
  const empty=await tool('market_campaign_pilot',{});
  assert.equal(empty.revision,0);
  assert.equal(empty.gameRevision,before.revision);
  assert.equal(empty.vertical,'realty');
  assert.deepEqual(empty,await api(path));
  assert.equal(empty.ideas.length,4);
  assert.ok(empty.ideas.every(idea=>!('tools' in idea)));
  const start={action:'start',revision:0,gameRevision:before.revision,idea:'seller-search',
    baseline:5,target:8,budgetCents:5000,hoursLimit:4,confirm:true};
  for(const key of [read,staff,noRead])assert.equal((await request(path,key,start)).statusCode,403);
  assert.equal((await request(path,write,{...start,arbitrary:'untrusted'})).statusCode,400);
  assert.equal((await request(path,write,{...start,confirm:false})).statusCode,400);
  assert.ok((await rpc('save_market_pilot',{...start,gameRevision:0},write)).isError);
  const cycle=await tool('save_market_pilot',start,write);
  assert.equal(cycle.active.target,8);
  assert.equal((await request(path,write,start)).statusCode,409);
  assert.equal((await api(path,read,undefined,sibling)).active,null);
  assert.deepEqual((await owner.b.get(cycle.href+'&format=json')).json(),cycle);
  const week={action:'record',week:1,count:6,spendCents:245,minutes:61,done:true,revision:cycle.revision,confirm:true};
  const logged=await api(path,write,week);
  assert.equal(logged.active.totals.costPerResultCents,41);
  const review=logged.active.review;
  assert.equal(review.remainingCents,4755);
  assert.equal(review.remainingMinutes,179);
  assert.equal(review.targetGap,2);
  assert.equal(review.week,2);
  assert.equal(review.comparison,null);
  assert.deepEqual(await tool('market_campaign_pilot',{}),logged);
  const ended=await tool('save_market_pilot',{action:'finish',revision:logged.revision,decision:'adjust',confirm:true},write);
  assert.equal(ended.history[0].totals.count,6);
  assert.equal(ended.history[0].review.status,'closed');
  assert.equal(ended.history[0].review.dueDay,null);
  assert.deepEqual(await api(market),before);
});
test('REST and MCP expose the same signed-in browser download to each authorized learner',async()=>{
  for(const key of [read,staff]){
    const rest=await api(training,key);
    const mcp=await tool('play_learn',{track:'roof'},key);
    const link=rest.links.offlineGame;
    assert.equal(link,rest.links.home+'&download=field');
    assert.equal(link,mcp.links.offlineGame);
    assert.ok(link.endsWith('?project='+project+'&download=field'));
    const file=await app.inject({url:link,headers:{authorization:'Bearer '+key}});
    assert.notEqual(file.statusCode,200);
    assert.equal(file.headers['content-disposition'],undefined);
  }
  assert.ok((await rpc('play_learn',{project:other},staff)).isError);
});
test('every short game can start, advance and answer a lesson without exposing another learner',async()=>{
  const catalog=await tool('play_learn',{});
  assert.equal(catalog.courses.length,8);
  for(const c of catalog.courses){
    const track=c.track;
    const initial={track,revision:c.revision,confirm:true,action:'start',workshop:true};
    const started=await tool('save_play_learn',initial,write);
    const choice=started.game.choices.find(c=>!c.disabled).id;
    const choose={action:'choose',track,choice,confirm:true,revision:started.revision};
    const saved=await api(training,write,choose);
    assert.equal((await request(training,write,choose)).statusCode,409);
    assert.equal(saved.revision,started.revision+1);
    const {selected}=await tool('play_learn',{track});
    const l=selected.lessons[0];
    assert.ok(!Object.hasOwn(l,'answer'));
    const answer={action:'answer',track,confirm:true,lesson:l.id,choice:l.choices[0].id,revision:saved.revision};
    assert.equal((await api(training,write,answer)).checks[l.id].attempts,1);
  }
  const independent=await api(training+'?track=roof',staff);
  assert.equal(independent.selected.revision,0);
  assert.equal(independent.selected.game,null);
  assert.equal((await request(training,read,{action:'start',track:'roof',revision:0,confirm:true})).statusCode,403);
  assert.equal((await request(training,write,{action:'choose',track:'roof',revision:0,choice:'no'})).statusCode,400);
});
test('challenge hub and one private run agree across the browser, REST and MCP',async()=>{
  const path='challenges', game='offers', open={game,action:'start',revision:0,confirm:true,workshop:true};
  const catalog=await api(path);
  assert.equal(catalog.games.length,15);
  assert.ok(catalog.games.every(g=>g.revision===0 && !g.playing));
  const targets=catalog.games.map(g=>g.id);
  assert.deepEqual((await tool('business_challenges',{})).games,catalog.games);
  assert.deepEqual((await api(training)).challenges.map(g=>g.id),targets);
  assert.equal((await request(path,read,open)).statusCode,403);
  assert.equal((await request(path,write,{...open,confirm:'true'})).statusCode,400);
  assert.equal((await request(path,write,{...open,score:100})).statusCode,400);
  assert.ok((await rpc('save_business_challenge',{...open,confirm:false},write)).isError);
  assert.equal((await request(path+'?game=toString')).statusCode,400);
  assert.equal((await request(path+'?game=offers',read,undefined,other)).statusCode,404);
  const first=await tool('save_business_challenge',open,write);
  assert.equal(first.revision,1);
  assert.equal(first.board.round,1);
  assert.ok(first.board.choices.length>1);
  assert.equal(first.state,undefined);
  assert.ok(first.actions.includes('choose'));
  const html=await owner.b.get(first.href);
  assert.equal(html.statusCode,200);
  assert.match(html.body,/Offer Night/);
  assert.match(html.body,/data-challenge-choice/);
  assert.equal((await api(path+'?game=offers',read,undefined,sibling)).revision,0);
  assert.equal((await api(path+'?game=offers',staff)).revision,0);
  const choose={game,action:'choose',revision:1,confirm:true,choice:first.board.choices[0].id};
  assert.equal((await request(path,write,{...choose,choice:'__proto__'})).statusCode,400);
  assert.equal((await request(path,write,{...open,revision:1})).statusCode,409);
  assert.equal((await request(path,write,{...open,revision:1,action:'restart'})).statusCode,400);
  const attempts=await Promise.all([request(path,write,choose),request(path,write,choose)]);
  assert.deepEqual(attempts.map(r=>r.statusCode).sort(),[200,409]);
  const next=await tool('business_challenges',{game});
  assert.equal(next.journal.length,1);
  assert.equal(next.revision,2);
  const b=await owner.b.get(first.href+'&format=json');
  assert.equal(b.json().revision,2);
  assert.deepEqual(b.json().board,next.board);
  const replay=await api(path,write,{...open,action:'restart',replace:true,revision:2});
  assert.deepEqual(replay.board,first.board);
  assert.equal(replay.journal.length,0);
  // Keep the full HTTP flow for Offer Night. Exercise the other 14 cases
  // through the transaction service so this test stays inside the shared
  // 120-writes/minute workspace budget. Verify the result via HTTP below.
  const {challengeWrite}=await import('../src/learn/challenges/store.js');
  const scope={workspaceId:owner.workspaceId,projectId:project,userId:owner.userId,canWrite:true,learnPath:'/ros/grow/learn'};
  for(const id of targets){
    const play=body=>id===game?api(path,write,body):challengeWrite(scope,body);
    let run=id===game?replay:await play({...open,game:id});
    const opening=run.board;
    for(let n=0;!run.board.result && n<20;n++){
      run=await play({game:id,action:'choose',confirm:true,choice:run.board.choices[0].id,revision:run.revision});
      assert.equal(run.journal.length,n+1);
      assert.ok(run.journal[n].feedback,id);
    }
    assert.ok(run.board.result,id);
    assert.equal(run.sessions,1);
    assert.equal(run.history.length,1);
    assert.ok(run.debrief.prompts[0].text);
    if(id===game){
      const getPdf=key=>app.inject({method:'GET',url:'/api/v1/projects/'+project+'/challenges?game='+id,
        headers:{accept:'application/pdf',authorization:'Bearer '+key}});
      const pdf=await getPdf(read);
      assert.equal(pdf.statusCode,200);
      assert.match(pdf.headers['cache-control'],/no-store/);
      assert.match(pdf.headers['content-type'],/application\/pdf/);
      assert.equal(pdf.rawPayload.slice(0,4).toString(),'%PDF');
      assert.equal((await getPdf(staff)).statusCode,409);
      assert.deepEqual((await tool('business_challenges',{game})).debrief,run.debrief);
    }
    const again=await play({game:id,action:'replay',confirm:true,revision:run.revision});
    assert.deepEqual(again.board,opening);
    assert.equal(again.history[0].score,run.board.result.score);
  }
  assert.equal((await api(path)).games.filter(g=>g.playing).length,15);
  assert.equal((await api(training)).courses.length,8);
});

test('widget snapshots reject unauthorized seats, unknown or excessive IDs and cross-project access',async()=>{
  const path='widgets?ids=estimates,invoice-review';
  assert.equal((await request(path,staff)).statusCode,403);
  assert.equal((await request(path,noRead)).statusCode,403);
  assert.equal((await request(path,read,undefined,other)).statusCode,404);
  for(const ids of ['','__proto__','made-up','next-visit,next-visit','market-turn','next-visit,crew-route,rain-delay,job-stages,crew-hours,equipment,stock-gaps,site-photos,estimates']){
    assert.equal((await request('widgets?ids='+ids)).statusCode,400,ids);
  }
  const response=await api('widgets?ids=estimates');
  assert.ok(response.widgets.estimates?.value);
  assert.deepEqual((await tool('widget_snapshots',{ids:'estimates'})).widgets,response.widgets);
  assert.match(response.asOf,/^20/);
});

const fence={unit:'ft',panelWidth:8,wastePct:10,closed:false,
  runs:[{label:'Back',length:32,gateWidth:4,gateOffset:10},{length:14,joinPrevious:true}],
  prices:{panelCents:6500,postCents:1800,gateCents:13000,laborCents:225}};
function documented(method,path,result){
  const op=spec['/api/v1/projects/{id}/'+path][method];
  const schema=op.responses[200].content['application/json'].schema;
  const checked=new AjvJsonSchemaValidator().getValidator(schema)(result);
  assert.equal(checked.valid,true,checked.errorMessage);
}
test('field reads are free, project scoped and use identical REST and MCP calculations',async()=>{
  for(const [path,name,body] of [['production-review','production_review'],['fence/preview','fence_preview',fence],
    ['website-health','website_health'],['website-health','save_website_action',{action:'queue',confirm:true,revision:0,site:'a'.repeat(24),check:'crawl'}]]){
    assert.equal((await request(path,staff,body)).statusCode,403);
    assert.equal((await request(path,noRead,body)).statusCode,403);
    assert.equal((await request(path,write,body,other)).statusCode,404);
    assert.equal((await request(path+'?workspaceId=1',write,body)).statusCode,400);
    assert.ok((await rpc(name,body,staff)).isError);
    assert.ok((await rpc(name,{...body,project:other},write)).isError);
  }
  const filters={days:90,staleDays:10,view:'blocked',page:1};
  const report=await api('production-review?'+new URLSearchParams(filters));
  documented('get','production-review',report);
  assert.deepEqual(report.rows,[]);
  assert.equal(report.total,0);
  assert.equal(report.filters.days,90);
  assert.deepEqual((await tool('production_review',filters)).summary,report.summary);
  for(const query of ['days=8','days=30&days=90','staleDays=2.5','crew=a&crew=b','page=1e2','view=unknown'])
    assert.equal((await request('production-review?'+query)).statusCode,400,query);
  const quote=await api('fence/preview',read,fence);
  documented('post','fence/preview',quote);
  assert.equal(quote.totals.orderPanels,8);
  assert.equal(quote.totals.posts,9);
  assert.equal(quote.costs.totalCents,91550);
  assert.deepEqual(await tool('fence_preview',fence),quote);
  for(const extra of [{runs:[{length:2,gateWidth:3}]},{confirm:true},{project}])
    assert.equal((await request('fence/preview',read,{...fence,...extra})).statusCode,400);
});

test('website health exposes saved checks and only confirmed, current owner edits',async()=>{
  const path='website-health';
  const id=await addProject(owner,{name:'Example site',domain:'website-parity.example.org'});
  const {sites}=await api(path,read,undefined,id);
  const site=sites.find(s=>s.host==='website-parity.example.org');
  assert.ok(site);
  const check=site.checks.find(c=>c.status==='unknown');
  assert.ok(check);
  const body={action:'queue',confirm:true,site:site.key,check:check.id,revision:0,note:'Review audit evidence'};
  assert.equal((await request(path,read,body,id)).statusCode,403);
  assert.ok((await rpc('save_website_action',{...body,project:id},read)).isError);
  for(const extra of [{confirm:'true'},{revision:'0'},{due:''},{due:'2026-02-30'},{note:'x'.repeat(501)},{project:id}])
    assert.equal((await request(path,write,{...body,...extra},id)).statusCode,400);
  const queued=await tool('save_website_action',{project:id,...body},write);
  documented('post',path,queued);
  assert.equal(queued.action.revision,1);
  assert.equal((await request(path,write,body,id)).statusCode,409);
  const updated=await api(path,write,{...body,revision:1,action:'update',note:'Collect the next audit'},id);
  assert.equal(updated.action.revision,2);
  const reread=await tool('website_health',{project:id});
  documented('get',path,reread);
  const saved=reread.sites.find(s=>s.key===site.key).checks.find(c=>c.id===check.id).task;
  assert.equal(saved.revision,2);
  assert.equal(saved.note,'Collect the next audit');
});

test('permission, entitlement, input and project boundaries apply equally to discovery calls and writes',async()=>{
  for(const endpoint of [market,market+'/pilot',training,'business-operations']){
    assert.equal((await request(endpoint,read,undefined,other)).statusCode,404);
    assert.equal((await request(endpoint,noRead)).statusCode,403);
    assert.equal((await request(endpoint+'?workspaceId=1')).statusCode,400);
  }
  for(const name of ['business_operations','market_campaign','market_campaign_pilot']){
    assert.ok((await rpc(name,{},staff)).isError);
    assert.ok((await rpc(name,{project:other})).isError);
  }
  for(const body of [{action:'refresh',confirm:true},{action:'step',revision:0,confirm:true,order:plan,userId:1}])
    assert.equal((await request(market,write,body)).statusCode,400);
  assert.equal((await request(market+'?view=setup&vertical=realty&vertical=services')).statusCode,400);
  assert.equal((await request(market+'?run=true',write,{action:'start',confirm:true})).statusCode,400);
  assert.equal((await request(preview,read,{action:'step',confirm:true,revision:0,order:plan})).statusCode,400);
  assert.equal((await request(training+'?track=market')).statusCode,400);
  assert.equal((await request(training,write,{action:'share',track:'studio',revision:1,confirm:true})).statusCode,400);
  const ops=await tool('business_operations',{vertical:'services'});
  assert.equal(ops.readOnly,true);
  assert.equal(Object.keys(ops.sections).length,12);
  for(const section of ['stock','fleet'])assert.equal(ops.sections[section].metrics,null);
  assert.equal(ops.sections.licenses.metrics.total,0);
  assert.ok(ops.decisions.every(d=>d.href.includes('project='+project)));
  const realty=await tool('realty_connections',{});
  assert.equal(realty.connections.flexmls,false);
  assert.equal(realty.routes.length,17);
  for(const confirm of [false,'true']){
    const res=await app.inject({method:'POST',url:'/api/v1/realty/flexmls/share-link',headers:{authorization:'Bearer '+write},
      payload:{project,mls_numbers:['A-101'],confirm}});
    assert.equal(res.statusCode,400);
    assert.equal(res.json().error,'confirm_required');
  }
  assert.deepEqual(guard.calls,[]);
  for(const table of ['jobs','usage_ledger'])assert.equal(Number((await one('SELECT COUNT(*) n FROM '+table+' WHERE workspace_id=?',[owner.workspaceId])).n),0);
  await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
  assert.ok((await rpc('market_campaign',{})).isError);
  assert.equal((await request(market)).statusCode,403);
  assert.equal((await request('website-health')).statusCode,403);
  assert.equal((await request('website-health',write,{})).statusCode,403);
  await setWorkspaceApps(owner.workspaceId,['crm'],{status:'canceled'});
  assert.equal((await request('production-review')).statusCode,403);
  assert.equal((await request('fence/preview',read,fence)).statusCode,200);
  await setWorkspaceApps(owner.workspaceId,['field'],{status:'canceled'});
  assert.equal((await request('fence/preview',read,fence)).statusCode,403);
});
