import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MCP_TOOLS,toolVisible,toRestCall,visibleTools} from '../src/api/mcp-tools.js';
import {openapi} from '../src/api/openapi.js';
import {config} from '../src/config.js';

const names=['business_operations','market_campaign','play_learn',...['quote','compare','hiring','coach','advise'].map(x=>'market_campaign_'+x),
  'save_market_campaign','save_play_learn'];
const project=12,revision=0,stamp='a'.repeat(64);
const base='/api/v1/projects/12/';
const args={project,revision},write={...args,confirm:true};
const order={area:0,ads:0,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const settings={goal:'profit',rivals:[{index:0,staff:2}],areas:[{index:0,demand:20}]};
const denied=(name,input)=>assert.equal(toRestCall(name,input)?.local?.isError,true,name);
const post=(name,input,tail,body)=>assert.deepEqual(toRestCall(name,input),{method:'POST',path:base+tail,body});

test('all training tools share the suite flag, carry closed schemas and distinguish writes',()=>{
  const enabled=visibleTools(k=>k==='businessLaunch');
  for(const name of names){
    assert.equal(toolVisible(name,()=>false),false);
    assert.equal(MCP_TOOLS.filter(t=>t.name===name).length,1);
    const t=enabled.find(t=>t.name===name);
    assert.equal(t.annotations.readOnlyHint,!name.startsWith('save_'));
    assert.equal(t.annotations.openWorldHint,false);
    assert.equal(t.inputSchema.additionalProperties,false);
    assert.ok(t.inputSchema.required.includes('project'));
    for(const id of [0,1.5,'12','1/../2',Number.MAX_SAFE_INTEGER+1,null])denied(name,{project:id});
  }
});

test('read views reject unknown combinations before dispatch',()=>{
  for(const [name,input,path] of [
    ['business_operations',{project},'business-operations'],
    ['business_operations',{project,vertical:'services'},'business-operations?vertical=services'],
    ['market_campaign',{project},'market-campaign'],
    ['market_campaign',{project,view:'setup',vertical:'realty'},'market-campaign?view=setup&vertical=realty'],
    ['market_campaign',{project,view:'map',month:0},'market-campaign?view=map&month=0'],
    ['market_campaign',{project,view:'report',csv:true},'market-campaign?view=report&csv=true'],
    ['play_learn',{project,track:'shop',path:'seller'},'play-learn?track=shop&path=seller'],
  ])assert.deepEqual(toRestCall(name,input),{method:'GET',path:base+path});
  for(const extra of [{view:'bad'},{month:1},{view:'setup',csv:true},{view:'map',month:-1},{view:'state',vertical:'realty'},{run:true}])
    denied('market_campaign',{project,...extra});
  for(const extra of [{path:'../market'},{track:'market'},{path:'shop'},{track:'agency&name=x'},{confirm:true}])
    denied('play_learn',{project,...extra});
  for(const extra of [{vertical:'all'},{month:1},{run:true}])denied('business_operations',{project,...extra});
});

test('each preview fixes its own action, validates drafts and never forwards control flags',()=>{
  const path='market-campaign/preview';
  for(const action of ['quote','compare','hiring']){
    const name='market_campaign_'+action;
    post(name,{...args,order},path,{revision,action,order});
    for(const extra of [{order:null},{order:{...order,days:1}},{order:{...order,stock:false}},{revision:'0'},
      {order:{...order,price:79}},{action:'start'},{confirm:true},{run:true}])denied(name,{...args,order,...extra});
  }
  const proposal=JSON.stringify(order);
  post('market_campaign_coach',{...args,order,proposal},path,{revision,action:'coach',order,proposal});
  const suggested={vertical:'services',stamp,proposal:JSON.stringify(settings)};
  post('market_campaign_advise',{...args,...suggested},path,{revision,action:'advise',...suggested});
  for(const bad of ['{}','null',proposal+'x',JSON.stringify({...order,difficulty:'tough'}),JSON.stringify({...order,note:'secret'})])
    denied('market_campaign_coach',{...args,proposal:bad});
});

test('campaign writes require explicit confirmation, fresh setup stamp and action-specific fields',()=>{
  for(const data of [{action:'start',stamp,vertical:'services',settings},{action:'step',order},
    {action:'replay'},{action:'rewind',month:0},{action:'fork',id:3,month:4}]){
    post('save_market_campaign',{...write,...data},'market-campaign',{revision,confirm:true,...data});
    for(const extra of [{confirm:'true'},{confirm:false},{id:0},{project:0},{run:true},{revision:-1}])
      denied('save_market_campaign',{...write,...data,...extra});
  }
  for(const data of [{action:'start',vertical:'services'},{action:'step'},{action:'replay',order},{action:'fork',month:1},
    {action:'start',stamp,vertical:'services',settings:{player:{name:'secret'}}},{action:'rewind',month:49},
    {action:'replay',revision:0xffffffff},{action:'fork',id:0x100000000,month:2},
    {action:'start',stamp,vertical:'realty',settings:{player:{stock:1}}},
    {action:'start',stamp,vertical:'services',settings:{areas:[{index:0,demand:1},{index:0,demand:2}]}}])
    denied('save_market_campaign',{...write,...data});
});

test('play and learn supports every private action and protects replacement and discard',()=>{
  const plan={action:'plan',vertical:'services',play:'team-1',baseline:0.29,target:4,days:7,note:'Training case'};
  for(const data of [{action:'start',workshop:true},{action:'restart',replace:true},{action:'replay'},
    {action:'choose',choice:'homes'},{action:'answer',lesson:'cash',choice:'cash_1'},plan,
    {action:'review',actual:5,decision:'repeat',evidence:'Training record'},{action:'discardPlan',discard:true}]){
    post('save_play_learn',{...write,track:'agency',...data},'play-learn',{revision,confirm:true,track:'agency',...data});
    denied('save_play_learn',{...args,track:'agency',...data});
    denied('save_play_learn',{...write,track:'agency',...data,share:true});
  }
  for(const extra of [{action:'restart'},{action:'discardPlan'},{action:'choose',choice:'../../bad'},{action:'invite'},
    {...plan,days:92},{...plan,target:2.222},{...plan,note:''},{...plan,note:'name\nline'},{action:'replay',discard:true}])
    denied('save_play_learn',{...write,track:'agency',...extra});
});

test('OpenAPI exposes the suite paths with operation IDs and closed action schemas',()=>{
  const suite=config.rosFullSuite, enabled=suite.enabled;
  try{
    for(const on of [true,false]){
      suite.enabled=on;
      const {paths}=openapi({tools:[],actions:[],jobs:{},version:'1',server:'https://example.invalid'});
      assert.equal(paths['/api/v1/realty'].get.operationId,'realtyIndex');
      const wanted=Object.entries(paths).filter(([k])=>/\/(market-campaign|play-learn|business-operations)(\/preview)?$/.test(k));
      assert.equal(wanted.length,on?4:0);
      if(!on)continue;
      const ops=wanted.flatMap(([,methods])=>Object.values(methods));
      assert.deepEqual(ops.map(op=>op.operationId).sort(),['businessOperations','marketCampaign','playLearn','previewMarketCampaign','saveMarketCampaign','savePlayLearn']);
      for(const op of ops){
        assert.equal(op.parameters[0].name,'id');
        assert.ok(op.responses[200].content['application/json']);
        if(op.requestBody)for(const schema of op.requestBody.content['application/json'].schema.oneOf){
          assert.equal(schema.additionalProperties,false);
          assert.ok(schema.required.includes('revision'));
          assert.equal(schema.required.includes('confirm'),op.operationId.startsWith('save'));
        }
      }
    }
  } finally {suite.enabled=enabled;}
});

test('Launch Studio and the saved market report share the suite gate and draft contract with MCP',()=>{
  const suite=config.rosFullSuite,before=suite.enabled;
  const read=()=>openapi({tools:[],actions:[],jobs:{},version:'1',server:'https://example.invalid'}).paths;
  const launch='/api/v1/projects/{id}/launch', report='/api/v1/projects/{id}/market-report';
  try{
    suite.enabled=false;
    assert.equal(read()[launch],undefined);
    assert.equal(read()[report],undefined);
    suite.enabled=true;
    const paths=read();
    assert.equal(paths[launch].get.operationId,'businessLaunch');
    assert.equal(paths[launch].post.operationId,'saveBusinessLaunch');
    assert.equal(paths[report].get.operationId,'businessMarketReport');
    assert.equal(paths[report].post,undefined);
    const schema=paths[launch].post.requestBody.content['application/json'].schema;
    assert.deepEqual(schema.required,['revision','confirm','brief']);
    assert.equal(schema.properties.confirm.const,true);
    assert.equal(schema.additionalProperties,false);
    const tool=MCP_TOOLS.find(t=>t.name==='save_business_launch');
    assert.deepEqual(schema.properties.brief,tool.inputSchema.properties.brief);
    assert.deepEqual(schema.properties.brief.required,['name','idea','area','services']);
  }finally {suite.enabled=before;}
});

test('business challenges and snapshot reads use closed MCP schemas and documented paths',()=>{
  const game='hire',body={game,revision:0,action:'start',confirm:true};
  post('save_business_challenge',{project,...body},'challenges',body);
  denied('save_business_challenge',{project,...body,replace:true});
  denied('save_business_challenge',{project,...body,action:'restart'});
  denied('business_challenges',{project,game:'__proto__'});
  assert.deepEqual(toRestCall('business_challenges',{project,game}),{method:'GET',path:base+'challenges?game=hire'});
  assert.deepEqual(toRestCall('widget_snapshots',{project,ids:'estimates,next-visit'}),{method:'GET',path:base+'widgets?ids=estimates%2Cnext-visit'});
  for(const name of ['business_challenges','save_business_challenge','widget_snapshots'])assert.equal(toolVisible(name,()=>false),false);
});
