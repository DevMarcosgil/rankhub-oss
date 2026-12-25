import test from 'node:test';
import assert from 'node:assert/strict';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { learnPaths } from '../src/api/learn-spec.js';
import { MCP_TOOLS, toRestCall, toolVisible } from '../src/api/mcp-tools.js';
import { productionFilters, productionSummary } from '../src/field/production-review-model.js';

const J=schema=>({'application/json':{schema}});
const paths=learnPaths({J,ok:(_,schema)=>({200:{content:J(schema)}}),ERR:{}});
const endpoint=path=>paths['/api/v1/projects/{id}/'+path];
const response=op=>op.responses[200].content['application/json'].schema;
const validator=new AjvJsonSchemaValidator();
const bodyValidator=op=>validator.getValidator(op.requestBody.content['application/json'].schema);
const project=12,base='/api/v1/projects/12/';
const spec=name=>MCP_TOOLS.find(t=>t.name===name);
const reject=(name,args)=>assert.equal(toRestCall(name,args)?.local?.isError,true,name);
const site='abc123'.repeat(4);

test('owner tools follow the suite flag and only the website queue can change data',()=>{
  for(const name of ['production_review','fence_preview','website_health','save_website_action']){
    assert.equal(MCP_TOOLS.filter(t=>t.name===name).length,1);
    assert.equal(toolVisible(name,()=>false),false);
    assert.equal(toolVisible(name,k=>k==='businessLaunch'),true);
    const {annotations,inputSchema,description}=spec(name);
    assert.match(description,/owner/i);
    assert.equal(annotations.readOnlyHint,name!=='save_website_action');
    assert.equal(annotations.openWorldHint,false);
    assert.equal(inputSchema.additionalProperties,false);
    assert.ok(inputSchema.required.includes('project'));
    for(const bad of [0,-3,'12','1/../2',null,Number.MAX_SAFE_INTEGER+1])reject(name,{project:bad});
  }
});

test('production review exposes the same typed, encoded filters in REST and MCP',()=>{
  const name='production_review',path=base+'production-review';
  const {get}=endpoint('production-review');
  const filters=Object.fromEntries(get.parameters.filter(p=>p.in==='query').map(p=>[p.name,p.schema]));
  const {project:projectField,...fields}=spec(name).inputSchema.properties;
  assert.equal(projectField.type,'integer');
  assert.deepEqual(filters,fields);
  assert.equal(response(get).properties.rows.type,'array');
  assert.equal(response(get).properties.summary.type,'object');
  assert.deepEqual(toRestCall(name,{project}),{method:'GET',path});
  const data={days:90,staleDays:10,crew:'Crew A & B',rep:'Alex',source:'Google+',type:'A/B',view:'blocked',page:2};
  assert.deepEqual(toRestCall(name,{project,...data}),{method:'GET',
    path:path+'?days=90&staleDays=10&crew=Crew+A+%26+B&rep=Alex&source=Google%2B&type=A%2FB&view=blocked&page=2'});
  for(const extra of [{days:8},{days:'7'},{staleDays:366},{staleDays:0},{crew:['name']},{rep:'x'.repeat(161)},
    {view:'unknown'},{format:'csv'},{page:0},{page:1000001},{page:1.5},{workspaceId:1}])reject(name,{project,...extra});
});

test('production response accepts missing and signed labor comparisons',()=>{
  const filters=productionFilters();
  const rows=[120,140,180,220].map((minutes,i)=>({
    id:i+1,code:'F-'+i,type:'Fence',stage:'Completed',kind:'done',finished:'2026-11-12',minutes,
  }));
  const validate=validator.getValidator(response(endpoint('production-review').get));
  const report=productionSummary(rows,filters,'2026-11-30');
  const check=validate(report);
  assert.equal(check.valid,true,check.errorMessage);
  assert.ok(report.rows.some(r=>r.laborDeltaMinutes<0));
  assert.ok(report.rows.some(r=>r.laborDeltaMinutes>0));
  const small=productionSummary(rows.slice(0,3),filters,'2026-11-30');
  assert.equal(validate(small).valid,true);
  assert.equal(small.rows[0].referenceMinutes,null);
  assert.equal(small.rows[0].laborDeltaMinutes,null);
});

test('production response separates the internal estimate from the historical median',()=>{
  const validate=validator.getValidator(response(endpoint('production-review').get));
  const estimate={estimateState:'locked',estimateId:7,estimateLines:1,estimatedLines:1,estimatedMinutes:180};
  const report=productionSummary([{id:1,stage:'Sold',minutes:120,estimate}],productionFilters(),'2026-11-30');
  assert.equal(validate(report).valid,true);
  assert.equal(report.rows[0].estimateDeltaMinutes,-60);
  assert.equal(report.rows[0].referenceMinutes,null);
  assert.equal(report.summary.estimateCompared,1);
  report.rows[0].estimateState='accepted';
  assert.equal(validate(report).valid,false);
});

test('fence preview posts only the takeoff plan with no save action or billing flags',()=>{
  const name='fence_preview',path=base+'fence/preview';
  const {post}=endpoint('fence/preview');
  const validate=bodyValidator(post);
  const body={unit:'ft',panelWidth:8,wastePct:10,closed:false,
    runs:[{label:'Back',length:32,gateWidth:4,gateOffset:10},{length:14,joinPrevious:true}],
    prices:{panelCents:6500,postCents:1800,gateCents:13000,laborCents:225}};
  assert.equal(validate(body).valid,true);
  assert.deepEqual(toRestCall(name,{project,...body}),{method:'POST',path,body});
  assert.ok(response(post).properties.totals);
  assert.ok(response(post).properties.costs);
  for(const extra of [{runs:[]},{runs:Array(25).fill({length:10})},{runs:[{length:2,extra:1}]},{panelWidth:0},
    {unit:'cm'},{wastePct:51},{prices:{...body.prices,panelCents:2.5}},{run:true},{confirm:true},{action:'save'}]){
    assert.equal(validate({...body,...extra}).valid,false);
    reject(name,{project,...body,...extra});
  }
});

test('website actions require explicit consent, a stable check ID and the current revision',()=>{
  const name='save_website_action',path=base+'website-health';
  const {get,post}=endpoint('website-health');
  const validate=bodyValidator(post);
  assert.deepEqual(toRestCall('website_health',{project}),{method:'GET',path});
  reject('website_health',{project,site});
  assert.ok(response(get).properties.sites);
  assert.ok(response(post).properties.action);
  const required={site,check:'robots_txt-1',revision:0,confirm:true};
  for(const action of ['queue','start','update','resolve','dismiss','reopen']){
    const body={...required,action,note:'Check the next audit.'};
    if(action==='queue'||action==='update')body.due='2028-02-29';
    assert.equal(validate(body).valid,true,action);
    assert.deepEqual(toRestCall(name,{project,...body}),{method:'POST',path,body});
  }
  const clear={...required,action:'update',due:null,note:''};
  assert.equal(validate(clear).valid,true);
  assert.deepEqual(toRestCall(name,{project,...clear}),{method:'POST',path,body:clear});
  for(const extra of [{action:'publish'},{action:'update'},{confirm:false},{confirm:'true'},{revision:-1},{revision:'0'},{revision:1.5},
    {site:site.toUpperCase()},{site:site.slice(1)},{site:'z'.repeat(24)},{check:''},{check:'../script'},{check:'a'.repeat(61)},
    {note:'n'.repeat(501)},{due:''},{due:'2026-02-29'},{due:'2026-01-11T00:00:00Z'},{workspaceId:1},{run:true}]){
    const body={...required,action:'queue',...extra};
    assert.equal(validate(body).valid,false,JSON.stringify(extra));
    reject(name,{project,...body});
  }
  for(const key of Object.keys(required)){
    const body={...required,action:'queue'};
    delete body[key];
    assert.equal(validate(body).valid,false);
    reject(name,{project,...body});
  }
});
