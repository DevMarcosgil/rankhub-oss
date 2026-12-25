import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { LEARN_MCP_TOOLS, learnPaths, learnRestCall } from '../src/api/learn-spec.js';
import { start } from '../src/learn/market-engine.js';
import { channelOutlook } from '../src/learn/market-channels.js';
import { strategyOutlook } from '../src/learn/market-strategy.js';
import { territoryOutlook } from '../src/learn/market-opportunities.js';

const validator=new AjvJsonSchemaValidator();
const J=schema=>({'application/json':{schema}});
const paths=learnPaths({J,ok:(_,schema)=>({200:{content:J(schema)}}),ERR:{}});
const preview=paths['/api/v1/projects/{id}/market-campaign/preview'].post;
const request=preview.requestBody.content['application/json'].schema;
const result=preview.responses[200].content['application/json'].schema.properties;
const order={area:0,ads:100,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local',difficulty:'tough'};
const revision=0,project=12;

test('the hiring API separates the payroll hurdle from expenses on pending files',()=>{
  const fields=result.hiring.properties;
  assert.match(fields.breakEvenSales.description,/payroll/);
  assert.match(fields.periodBreakEvenSales.description,/pending/);
  assert.match(fields.pendingCosts.description,/USD/);
  for(const key of ['pendingCosts','periodBreakEvenSales']){
    for(const k of ['low','median','high'])assert.equal(fields[key].properties[k].type,'integer');
  }
});

test('outlook, channel and territory tools only accept their matching closed preview requests',()=>{
  const accept=validator.getValidator(request);
  for(const action of ['outlook','channels','territories']){
    const name='market_campaign_'+action;
    const tool=LEARN_MCP_TOOLS.find(t=>t.name===name);
    assert.equal(tool.annotations.readOnlyHint,true);
    assert.equal(tool.annotations.openWorldHint,false);
    assert.equal(tool.inputSchema.additionalProperties,false);
    const rest=request.oneOf.find(v=>v.properties.action.const===action);
    assert.equal(rest.additionalProperties,false);
    assert.deepEqual(rest.properties.order,tool.inputSchema.properties.order);
    const valid=[{}],invalid=[{action:'step'},{confirm:true},{revision:'0'},{order:null},{order:{...order,name:'PRIVATE'}}];
    if(action==='outlook'||action==='channels'){
      assert.equal(tool.inputSchema.properties.settings.additionalProperties,false);
      assert.deepEqual(tool.inputSchema.properties.settings,rest.properties.settings);
      valid.push({settings:{}},{settings:{months:3,reserve:0,goal:'resilience'}},{settings:{months:6,goal:'reach'}},
        {settings:{months:12,reserve:1000000,goal:'profit'}});
      for(const settings of [null,[],{months:'6'},{months:4},{reserve:-1},{reserve:1.2},{reserve:1000001},
        {goal:'cash'},{turns:12},{player:{cash:20000}}])invalid.push({settings});
    }else invalid.push({settings:{}},{settings:{months:3}});
    for(const extra of valid){
      const body={action,revision,order,...extra};
      assert.equal(accept(body).valid,true);
      assert.deepEqual(learnRestCall(name,{project,revision,order,...extra}),
        {method:'POST',path:'/api/v1/projects/12/market-campaign/preview',body});
    }
    for(const extra of invalid){
      assert.equal(accept({action,revision,order,...extra}).valid,false);
      assert.equal(learnRestCall(name,{project,revision,order,...extra})?.local?.isError,true);
    }
  }
});

test('preview response schemas match the simulation engines without exposing source data',async()=>{
  const firm={name:'PRIVATE_FIRM',cash:20000,staff:1,stock:12,vans:1,seo:20};
  const area={name:'PRIVATE_AREA',demand:55,competition:50,lat:37.123456,lng:-99.654321};
  for(const vertical of ['services','realty']){
    const state=start({vertical,turns:12,difficulty:'even',goal:'profit',seed:17,player:firm,
      rivals:[{...firm,style:'brand'}],areas:[area,{...area,demand:30}],evidence:[{label:'PRIVATE_SOURCE',detail:'PRIVATE_CUSTOMER'}]});
    const before=structuredClone(state);
    const channels=await channelOutlook(state,order,{months:3,goal:'reach',reserve:2400});
    for(const [key,output] of [['outlook',await strategyOutlook(state,order,{months:3})],
      ['channels',channels],['opportunities',territoryOutlook(state,order)]]){
      const validate=validator.getValidator(result[key]);
      const verdict=validate(output);
      assert.equal(verdict.valid,true,verdict.errorMessage);
      assert.equal(validate({...output,evidence:[]}).valid,false);
      assert.doesNotMatch(JSON.stringify(output),/PRIVATE_|37\.123456|99\.654321/);
    }
    assert.deepEqual([channels.vertical,channels.requestedMonths,channels.months,channels.goal,channels.reserve],
      [vertical,3,3,'reach',2400]);
    assert.equal(channels.plans.length,6);
    assert.equal(new Set(channels.plans.map(p=>p.id)).size,6);
    const hold=channels.plans.find(plan=>plan.id==='hold');
    assert.ok(hold);
    assert.equal(hold.pending===null,vertical==='services');
    assert.equal(hold.ahead+hold.behind,0);
    assert.deepEqual(hold.deltaProfit,{low:0,median:0,high:0});
    assert.deepEqual(hold.deltaSales,{low:0,median:0,high:0});
    const validate=validator.getValidator(result.channels);
    assert.equal(validate({...channels,recommended:null,tied:['entered','hold']}).valid,true);
    for(const invalid of [{recommended:'unknown'},{tied:['unknown']},{tied:['hold','hold']},
      {trials:16},{plans:channels.plans.slice(1)}])
      assert.equal(validate({...channels,...invalid}).valid,false);
    for(const changed of [{id:'other'},{evidence:[]},{order:{...hold.order,customer:'PRIVATE'}},{behind:16},
      {ahead:-1},{deltaSales:{low:0,median:0}},{lowCash:{low:0,median:1.5,high:2}},
      {searchBookings:{low:0,median:0,high:1,terms:[]}}]){
      const plans=channels.plans.map(p=>p.id==='hold'?{...p,...changed}:p);
      assert.equal(validate({...channels,plans}).valid,false);
    }
    assert.deepEqual(state,before);
  }
});

test('channel schemas explain the hold baseline and distinguish realized profit from pending fees',()=>{
  const tool=LEARN_MCP_TOOLS.find(t=>t.name==='market_campaign_channels');
  assert.match(tool.description,/no new marketing/i);
  assert.equal(tool.annotations.idempotentHint,true);
  assert.equal(learnRestCall(tool.name,{project,revision}).local.isError,true);
  assert.equal(learnRestCall(tool.name,{project,order}).local.isError,true);
  const fields=result.channels.properties.plans.items.properties;
  assert.deepEqual(fields.id.enum.slice().sort(),['balanced','entered','hold','paid','prospect','search']);
  for(const key of ['ahead','behind','deltaProfit','deltaSales'])assert.match(fields[key].description,/hold/i);
  for(const key of ['profit','deltaProfit','adSpend','lowCash'])assert.match(fields[key].description,/USD/);
  for(const key of ['searchBookings','paidBookings','outreachBookings'])assert.match(fields[key].description,/bookings/i);
  for(const key of ['searchBookings','paidBookings','outreachBookings','adSpend','effortHours','pending']){
    assert.deepEqual(fields[key].required,['low','median','high']);
    assert.equal(fields[key].additionalProperties,false);
  }
});
