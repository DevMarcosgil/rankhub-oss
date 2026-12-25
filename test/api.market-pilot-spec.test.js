import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { LEARN_MCP_TOOLS, learnPaths, learnRestCall } from '../src/api/learn-spec.js';
import { pilotIdeas } from '../src/learn/market-pilot.js';

const J=schema=>({'application/json':{schema}});
const paths=learnPaths({J,ok:(_,schema)=>({200:{content:J(schema)}}),ERR:{}});
const pilot=paths['/api/v1/projects/{id}/market-campaign/pilot'];
const validator=new AjvJsonSchemaValidator();
const read='market_campaign_pilot',write='save_market_pilot',project=17;
const path='/api/v1/projects/17/market-campaign/pilot';
const tool=name=>LEARN_MCP_TOOLS.find(t=>t.name===name);
const start={action:'start',gameRevision:9,idea:'service-search',baseline:0,target:1,budgetCents:0,hoursLimit:0};
const record={action:'record',week:1,count:0,spendCents:0,minutes:0,done:false};
const finish={action:'finish',decision:'adjust'};
const command={revision:0,confirm:true};
const day=offset=>new Date(Date.now()+offset*86400000).toISOString().slice(0,10);

test('pilot discovery and closed owner actions agree between OpenAPI and MCP',()=>{
  assert.equal(pilot.get.operationId,'marketCampaignPilot');
  assert.equal(pilot.post.operationId,'saveMarketPilot');
  assert.deepEqual(pilot.get.parameters.map(p=>p.name),['id']);
  assert.equal(tool(read).annotations.readOnlyHint,true);
  assert.equal(tool(write).annotations.readOnlyHint,false);
  assert.deepEqual(learnRestCall(read,{project}),{method:'GET',path});
  assert.equal(learnRestCall(read,{project,revision:0}).local.isError,true);
  for(const name of [read,write]){
    assert.equal(tool(name).inputSchema.additionalProperties,false);
    assert.equal(tool(name).annotations.openWorldHint,false);
  }
  const schema=pilot.post.requestBody.content['application/json'].schema;
  const check=validator.getValidator(schema);
  assert.deepEqual(schema.oneOf.map(v=>v.properties.action.const).sort(),['finish','record','start']);
  for(const variant of schema.oneOf){
    assert.equal(variant.additionalProperties,false);
    for(const field of ['action','revision','confirm'])assert.ok(variant.required.includes(field));
    for(const [key,value] of Object.entries(variant.properties)){
      if(key!=='action')assert.deepEqual(tool(write).inputSchema.properties[key],value);
    }
  }
  for(const data of [start,{...start,baseline:999999,target:1000000,budgetCents:100000000,hoursLimit:720,startDay:day(-29)},
    {...start,startDay:day(0),gameRevision:0xfffffffe},record,{...record,week:4,count:1000000,minutes:12960,spendCents:100000000,done:true},
    finish,{...finish,decision:'stop'},{...finish,decision:'adopt'}]){
    const body={...command,...data};
    assert.equal(check(body).valid,true);
    assert.deepEqual(learnRestCall(write,{project,...body}),{method:'POST',path,body});
  }
  for(const invalid of [{...start,idea:'private'},{...start,gameRevision:'1'},{...start,gameRevision:0xffffffff},
    {...start,startDay:'2026-01-01T00:00:00Z'},{...start,hoursLimit:721},{...start,budgetCents:1.5},{...start,baseline:-1},{...start,target:0},
    {...record,done:'true'},{...record,week:0},{...record,count:1000001},{...record,minutes:12961},
    {...record,spendCents:100000001},{...record,idea:start.idea},{...finish,decision:'skip'},
    {...finish,revision:0xffffffff},{...finish,confirm:false},{...finish,note:'private'}]){
    const body={...command,...invalid};
    assert.equal(check(body).valid,false);
    assert.equal(learnRestCall(write,{project,...body}).local.isError,true);
  }
  // Only the store compares dates against its UTC clock and checks the target
  // against the baseline so REST and MCP return the same validation errors.
  for(const extra of [{baseline:1},{startDay:day(1)},{startDay:day(-30)}]){
    const body={...command,...start,...extra};
    assert.deepEqual(learnRestCall(write,{project,...body}),{method:'POST',path,body});
  }
});

test('weekly minutes use seven days for weeks 1–3 and nine days for week 4 across REST and MCP',()=>{
  const rest=validator.getValidator(pilot.post.requestBody.content['application/json'].schema);
  const mcp=validator.getValidator(tool(write).inputSchema);
  const cycle=pilot.get.responses[200].content['application/json'].schema.properties.active.properties;
  const weekly=validator.getValidator(cycle.weeks.items);
  const total=validator.getValidator(cycle.totals.properties.minutes);
  assert.equal(total(43200).valid,true);
  assert.equal(total(43201).valid,false);
  for(const week of [1,2,3,4]){
    const max=week===4?12960:10080;
    for(const minutes of [0,10081,max,max+1]){
      const expected=minutes<=max;
      const body={...command,...record,week,minutes};
      const input={project,...body};
      const entry={count:0,spendCents:0,minutes,done:false};
      assert.equal(rest(body).valid,expected);
      assert.equal(mcp(input).valid,expected);
      assert.equal(weekly({week,startDay:day(0),endDay:day(week===4?8:6),open:true,entry}).valid,expected);
      const call=learnRestCall(write,input);
      if(expected)assert.deepEqual(call,{method:'POST',path,body});
      else assert.equal(call.local.isError,true);
    }
  }
});

test('pilot responses describe both idea catalogs, four weekly records and closed history without private fields',()=>{
  const response=op=>op.responses[200].content['application/json'].schema;
  assert.deepEqual(response(pilot.get),response(pilot.post));
  const check=validator.getValidator(response(pilot.get));
  const empty={revision:0,gameRevision:0,today:day(0),vertical:null,month:0,ideas:[],active:null,history:[],
    href:'/ros/grow/learn',csvHref:null,calendarHref:null};
  assert.equal(check(empty).valid,true);
  const ids=[];
  for(const vertical of ['services','realty']){
    const player={stock:4,pending:[],last:{leads:5,bookings:3,missed:1,search:1,sales:2,consumed:2}};
    const ideas=pilotIdeas({setup:{vertical},month:1,players:[player]}).map(({tools,...idea})=>idea);
    ids.push(...ideas.map(i=>i.id));
    const weeks=[1,2,3,4].map(week=>({week,startDay:day(7*week-7),endDay:day(week===4?29:7*week-1),
      open:week===1,entry:week===1?{count:0,spendCents:50,minutes:30,done:false}:null}));
    const active={id:1,vertical,month:1,idea:ideas[0],startDay:day(0),endDay:day(29),baseline:1,target:2,budgetCents:150,hoursLimit:4,weeks,
      totals:{count:0,spendCents:50,minutes:30,recorded:1,done:0,delta:-1,costPerResultCents:null,
        overBudget:false,overHours:false,met:false,complete:false},decision:null,closedDay:null};
    active.review={status:'collect',message:'Keep logging.',week:2,dueDay:day(13),
      remainingCents:100,remainingMinutes:210,targetGap:2,comparison:null};
    const current={...empty,revision:2,gameRevision:1,month:1,vertical,ideas,active,csvHref:'/report.csv',calendarHref:'/schedule.ics'};
    const result=check(current);
    assert.equal(result.valid,true,result.errorMessage);
    assert.equal(check({...current,active:null,history:[{...active,decision:'stop',closedDay:day(0)}]}).valid,true);
    assert.equal(check({...current,active:{...active,idea:{...active.idea,tools:[]}}}).valid,false);
    assert.equal(check({...current,active:{...active,weeks:weeks.slice(1)}}).valid,false);
    const comparison={id:11,startDay:day(-30),endDay:day(-1),countDelta:0,spendDeltaCents:-50,minutesDelta:30};
    const withComparison=value=>check({...current,active:{...active,review:{...active.review,comparison:value}}}).valid;
    assert.equal(withComparison(comparison),true);
    assert.equal(withComparison({...comparison,worker:'unrelated'}),false);
  }
  assert.deepEqual(tool(write).inputSchema.properties.idea.enum.slice().sort(),ids.sort());
});
