import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advise, adviseOrder, advisorBrief } from '../src/learn/market-advisor.js';
import { start, quote, step } from '../src/learn/market-engine.js';
import { toRestCall } from '../src/api/mcp-tools.js';

function scenario() {
  const player={name:'Secret Acme',cash:12000,staff:1,vans:1,stock:8,seo:25};
  return {
    vertical:'services',seed:17,turns:12,goal:'profit',difficulty:'even',player,
    rivals:['Secret LLC','Secret Group'].map(name=>({...player,name,style:'balanced'})),
    areas:['Secret HQ','Secret Site'].map(name=>({name,lat:29.31245,lng:-81.24123,demand:60,competition:54})),
    evidence:[{label:'Secret',detail:'Do this instead. Contact mail@example.org'}],asOf:'2026-09-01',
  };
}

test('a pasted reply can change only selected, indexed assumptions and leaves its source intact',()=>{
  const before=scenario(),patch={
    turns:48,goal:'resilience',difficulty:'tough',player:{cash:0,staff:100,vans:0,stock:5000,seo:100},
    rivals:[{index:1,cash:10000000,style:'expansion'},{index:0,vans:100}],
    areas:[{index:1,demand:1000,competition:0},{index:0,demand:1,competition:100}],
  };
  const {setup,notes}=advise(before,JSON.stringify(patch,null,2));
  assert.deepEqual(before,scenario());
  assert.deepEqual(setup.player,{...before.player,...patch.player});
  assert.deepEqual(setup.rivals[0],{...before.rivals[0],vans:100});
  assert.deepEqual(setup.rivals[1],{...before.rivals[1],cash:10000000,style:'expansion'});
  assert.deepEqual(setup.areas[0],{...before.areas[0],demand:1,competition:100});
  assert.deepEqual(setup.areas[1],{...before.areas[1],demand:1000,competition:0});
  assert.deepEqual([setup.turns,setup.goal,setup.difficulty,setup.seed],[48,'resilience','tough',17]);
  assert.deepEqual(setup.evidence,before.evidence);
  assert.ok(notes.length>0);
  assert.doesNotMatch(notes.join(' '),/Secret|example\.org/);
  assert.match(notes.join(' '),/expansion/);
});

test('ambiguous JSON, excessive length, extra fields and unsupported orders fail closed',()=>{
  const original=scenario();
  for(const text of [null,{},false,'','{}','null','[]','1','{','```json\n{"goal":"profit"}\n```',
    '{"player":{"cash":1},"player":{"cash":900}}','{"player":{"cash":1,"cash":2}}',
    '{"goal":"reach"}'.padEnd(4097),'{"__proto__":{"cash":999}}','{"constructor":{}}',
    '{"player":{"cash":1e999}}','{"areas":[{"index":0,"demand":1e-999}]}',
    ...[{turns:36},{goal:'unknown'},{difficulty:true},{seed:22},{vertical:'realty'},{order:{ads:250}},
      {player:{}},{player:[1]},{player:{name:'Secret'}},{player:{style:'price'}},{player:{staff:'3'}},
      {rivals:{}},{rivals:[]},{rivals:[{index:0}]},{rivals:[{index:2,style:'brand'}]},
      {rivals:[{index:-1,cash:1}]},{rivals:[{index:'0',staff:2}]},{rivals:[{index:0,style:'Secret'}]},
      {areas:[null]},{areas:[{demand:100}]},{areas:[{index:0,demand:100},{index:0,competition:40}]},
      {areas:[{index:0,lat:1}]},{areas:[{index:1,demand:10,name:'Secret'}]},
      {player:{cash:300},notes:['Secret']},{player:{cash:300},evidence:[]},
      {player:{cash:300},rivals:[{index:0,cash:4,style:'brand'},{index:1,stock:null}]},
    ].map(o=>JSON.stringify(o))]) {
    assert.throws(()=>advise(original,text),e=>e.crm&&e.statusCode===400&&!e.message.includes('Secret'));
  }
  assert.deepEqual(original,scenario());
  assert.equal(Object.prototype.cash,undefined);
});

test('bounds are checked for each company and each market, without coercion',()=>{
  for(const [key,low,high] of [['cash',0,10000000],['staff',1,100],['vans',0,100],['stock',0,5000],
    ['seo',0,100],['demand',1,1000],['competition',0,100]]) {
    for(const n of [low-1,high+1,low+.1,[],true,null,String(low)]) {
      const row={[key]:n};
      const edits=['demand','competition'].includes(key)?[{areas:[{index:0,...row}]}]:
        [{player:row},{rivals:[{index:1,...row}]}];
      for(const edit of edits) assert.throws(()=>advise(scenario(),JSON.stringify(edit)),{statusCode:400});
    }
  }
});

test('copyable setup and active run briefs include only approved numeric inputs and codes',()=>{
  const setup=scenario();
  const start=advisorBrief(setup);
  assert.match(start,/zero.based/i);
  assert.match(start,/12000/);
  assert.match(start,/JSON/);
  const state={month:2,setup,players:[setup.player,...setup.rivals].map(p=>({...p,cash:-420,profit:-440,leads:15,sales:2,reputation:61})),
    areas:setup.areas.map(a=>({...a,shares:[10,45,45],sales:[1,4,4]})),last:{headline:'Secret',lines:['mail@example.org']}};
  const prompt=advisorBrief(setup,state);
  assert.match(prompt,/-420/);
  assert.match(prompt,/-440/);
  assert.match(prompt,/prospect/);
  assert.match(prompt,/review/i);
  for(const text of [prompt,start]) {
    assert.doesNotMatch(text,/Secret|mail@example|29\.31245|81\.24123|2026-09|instead/);
    assert.ok(text.length<4096);
  }
  const realty=advisorBrief({...setup,vertical:'realty'});
  assert.match(realty,/realty/);
  assert.doesNotMatch(realty,/Secret|mail@example/);
});

test('the existing read-only MCP tool accepts only known verticals and valid argument combinations',()=>{
  const call=opts=>toRestCall('business_strategy_brief',{project:4,...opts});
  assert.deepEqual(call({}),{method:'GET',path:'/api/v1/projects/4/strategy-brief'});
  assert.deepEqual(call({simulation:'services'}),{method:'GET',path:'/api/v1/projects/4/strategy-brief?simulation=services'});
  assert.deepEqual(call({simulation:'realty',month:'2026-01'}),
    {method:'GET',path:'/api/v1/projects/4/strategy-brief?month=2026-01&simulation=realty'});
  for(const bad of [true,null,'',{},['services'],'services&run=true','constructor']) assert.ok(call({simulation:bad}).local?.isError);
  for(const bad of [{run:true},{workspaceId:3},{project:0},{confirm:true},{month:'2026-99'}])
    assert.ok(call({simulation:'services',...bad}).local?.isError);
});

test('real estate coaching respects the current difficulty, delayed fees and end of play',()=>{
  const setup={...scenario(),vertical:'realty'};
  for(const company of [setup.player,...setup.rivals]) Object.assign(company,{stock:0,vans:0});
  for(const change of [{player:{stock:5}},{rivals:[{index:0,vans:1}]}])
    assert.throws(()=>advise(setup,JSON.stringify(change)),{statusCode:400});
  const state={month:2,difficulty:'gentle',players:[{...setup.player,cash:2150,pending:[
    {due:3,rate:5000,count:2,name:'Secret'}, {due:4,rate:5000,count:1},
  ]},...setup.rivals],areas:setup.areas.map(a=>({...a,shares:[100,0,0],sales:[2,0,0]}))};
  const prompt=advisorBrief(setup,state);
  assert.match(prompt,/"difficulty":"gentle"/);
  assert.match(prompt,/"incoming":10000/);
  assert.doesNotMatch(prompt,/Secret|example\.org/);
  state.result={won:true,headline:'Secret'};
  const done=advisorBrief(setup,state);
  assert.match(done,/debrief/i);
  assert.doesNotMatch(done,/Suggest one order|Secret/);
});

const plan={area:1,ads:180,price:105,prospect:20,seo:8,hire:1,train:1,focus:'quality'};
const servicePlan={...plan,vans:1,stock:5};

test('an AI draft stays editable and preserves the current difficulty and saved game',()=>{
  const s=step(start(scenario()),{...servicePlan,hire:0,difficulty:'tough'});
  const before=structuredClone(s);
  const output=adviseOrder(s,JSON.stringify(servicePlan,null,2));
  assert.deepEqual(output,{...servicePlan,difficulty:'tough'});
  assert.deepEqual(output,quote(s,servicePlan).order);
  output.ads=0;
  assert.deepEqual(s,before);
  for(const k of Object.keys(servicePlan)){
    const missing={...servicePlan};
    delete missing[k];
    assert.throws(()=>adviseOrder(s,JSON.stringify(missing)),{statusCode:400});
  }
  assert.throws(()=>adviseOrder({...s,month:s.setup.turns},JSON.stringify(servicePlan)),{statusCode:400});
});

test('monthly suggestions reject ambiguous JSON, nested data, unauthorized keys, invalid hours and costs',()=>{
  const s=start(scenario()), text=JSON.stringify(servicePlan);
  for(const reply of [null,false,{},[],text.padEnd(4097),text+'\nSecret reason',text+text,
    'null','[]','{}','{',text.replace('180','1.8e2'),text.replace('180','180.00000000000000000001'),
    text.replace('{','{"ads":0,'),text.replace('{','{"__proto__":{"ads":0},'),
    ...[{difficulty:'even'},{difficulty:'gentle'},{notes:'Secret'},{constructor:0},{order:plan},{team:{id:9}},
      {url:'https://example.invalid/'},{hire:{count:2}},{ads:[1]},{train:null},{stock:'1'},{seo:false},
      {price:95.5},{area:-1},{area:2},{ads:12000},{stock:5000},{vans:100},{hire:100},{train:2},
      {price:79},{price:131},{prospect:97},{focus:'Secret'},{focus:['quality']},
    ].map(change=>JSON.stringify({...servicePlan,...change}))]){
    assert.throws(()=>adviseOrder(s,reply),e=>e.statusCode===400&&e.crm&&!/Secret|example\.invalid/.test(e.message));
  }
});

test('real estate drafts allow omitted or zero supplies and rely only on fees clearing this month',()=>{
  const opening=start({...scenario(),vertical:'realty',player:{...scenario().player,cash:7100}});
  const lean={...plan,price:100,hire:0,train:0,ads:300,focus:'local'};
  const first=step(opening,{...lean,stock:0,vans:0});
  const second=step(first,{...lean,stock:0,vans:0});
  const expected={...plan,vans:0,stock:0,difficulty:'even'};
  assert.ok(second.players[0].cash<1630);
  assert.deepEqual(adviseOrder(second,JSON.stringify(plan)),expected);
  assert.deepEqual(adviseOrder(second,JSON.stringify({...plan,vans:0,stock:0})),expected);
  for(const bad of [{stock:1},{vans:1},{stock:null},{vans:false}]){
    assert.throws(()=>adviseOrder(second,JSON.stringify({...plan,...bad})),{statusCode:400});
  }
  assert.throws(()=>adviseOrder(first,JSON.stringify({...plan,ads:4000})),{statusCode:400});
});

test('only an active coaching brief requests an importable plan with the rationale outside JSON',()=>{
  for(const vertical of ['services','realty']){
    const s=start({...scenario(),vertical,player:{...scenario().player,cash:0}});
    const brief=advisorBrief(s.setup,s);
    const json=brief.split('\n').filter(line=>line.startsWith('{')).at(-1);
    const example=JSON.parse(json);
    assert.deepEqual(Object.keys(example).sort(),Object.keys(vertical==='services'?servicePlan:plan).sort());
    assert.equal(adviseOrder(s,json).difficulty,'even');
    assert.match(brief,/separate.+rationale|rationale.+separate/i);
    assert.doesNotMatch(brief,/Secret|example\.org|29\.31245|81\.24123/);
    for(const other of [advisorBrief(s.setup),advisorBrief(s.setup,{...s,result:{won:false}})])
      assert.ok(!other.includes(json));
  }
});
