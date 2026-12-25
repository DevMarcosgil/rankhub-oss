import test from 'node:test';
import assert from 'node:assert/strict';
import { PLANNER_MODELS, planGoal, checkedPlan, plannerCostUsd, maxPlannerCostUsd } from '../src/harness/model-planner.js';

const context = {
  brief:{date:'2026-12-17'}, contact:{id:8, name:'Jo', ignored:'private'}, jobs:[{id:22,address:'12 Elm St'}],
  conversations:[{id:3,channel:'email'}], invoices:[{id:50,due_date:'2026-09-01'}],
  templates:[{id:4,name:'Rubber',revision:2}], sops:[{slug:'inspection',version:1}],
};
const task = {operation:'crm/tasks.create',title:'Review roof',contact_id:8};
const draft = {operation:'crm/conversations.draft',title:'Prepare reminder',conversation_id:3,invoice_id:50,body:'Can we confirm the invoice?'};
const job = {operation:'crm/contacts.new-job',title:'Open job',contact_id:8,address:'14 Oak Ave'};
const estimate = {operation:'crm/payments.create-document',title:'Prepare estimate',contact_id:8,field_job_id:22,template_id:4,template_revision:2};
const sop = {operation:'harness/sop-get',title:'Read procedure',slug:'inspection',version:1};
const sample = {tasks:[task,draft,job,estimate,sop],blocked:''};
const secret = 'local-fixture-only';
const input = { ...PLANNER_MODELS[0], apiKey:secret, goal:'Prepare the follow-up and open a job at 14 Oak Ave', context };
const send = value => new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
test('stored proposals revalidate against current bindings with safe errors',()=>{
  const raw=JSON.stringify({...sample,blocked:null});
  assert.deepEqual(checkedPlan(raw,input),{...sample,blocked:null});
  assert.throws(()=>checkedPlan(raw,{...input,context:{...context,templates:[]}}),{code:'planner_invalid'});
  assert.throws(()=>checkedPlan(secret,input),{code:'planner_invalid'});
});
const wire = (provider, plan=sample) => {
  const text = JSON.stringify(plan);
  switch(provider) {
    case 'openai': return {status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text}]}],usage:{input_tokens:200,output_tokens:20}};
    case 'anthropic': return {stop_reason:'end_turn',content:[{type:'text',text}],usage:{input_tokens:200,output_tokens:20}};
    case 'gemini': return {candidates:[{finishReason:'STOP',content:{parts:[{text}]}}],usageMetadata:{promptTokenCount:200,candidatesTokenCount:18,thoughtsTokenCount:2,totalTokenCount:220}};
    default: throw new Error('fixture');
  }
};

for (const entry of PLANNER_MODELS) {
  const {provider, model}=entry;
  test(provider+' transmits only bounded request data and maps provider usage',async()=>{
    const result = await planGoal({...input,provider,model},async(url,init)=>{
      assert.equal(new URL(url).hostname,{anthropic:'api.anthropic.com',openai:'api.openai.com',gemini:'generativelanguage.googleapis.com'}[provider]);
      assert.equal(init.redirect,'error');
      assert.equal(init.method,'POST');
      assert.ok(init.signal);
      assert.ok(!url.includes(secret) && !init.body.includes(secret) && !init.body.includes('private'));
      assert.ok((url+init.body).includes(model));
      assert.ok(JSON.stringify(init.headers).includes(secret));
      assert.match(init.body,/Review|follow-up/);
      return send(wire(provider));
    });
    assert.deepEqual(result,{...sample,blocked:null,usage:{input:200,output:20}});
    const amount=plannerCostUsd({...entry,usage:result.usage});
    assert.equal(amount,Math.ceil(200*entry.inputUsd+20*entry.outputUsd)/1e6);
    assert.ok(maxPlannerCostUsd({...input,provider,model})>amount);
    assert.equal(plannerCostUsd({...entry,usage:{input:1,output:1}}),Math.ceil(entry.inputUsd+entry.outputUsd)/1e6);
  });
  test(provider+' refuses incomplete results and missing usage', async()=>{
    const partial = wire(provider);
    if (provider==='gemini') partial.candidates[0].finishReason='MAX_TOKENS';
    else if (provider==='openai') partial.status='incomplete';
    else partial.stop_reason='max_tokens';
    const missing=wire(provider);
    delete missing.usage;delete missing.usageMetadata;
    for (const fixture of [partial,missing]) await assert.rejects(planGoal({...input,provider,model},async()=>send(fixture)));
  });
}
test('reject foreign ids, stale versions, invented prices, duplicates and extra fields', async()=>{
  for(const bad of [{...task,contact_id:9},{...task,extra:1},{...task,definition_of_done:'Override'},
    {...task,due_date:'2026-02-31'}, {...draft,conversation_id:10}, {...draft,invoice_id:8},
    {...draft,body:'Pay $1,500 today'}, {...draft,body:secret}, {...sop,version:2},
    {...estimate,template_revision:4}, {...estimate,field_job_id:7},{...estimate,price_cents:1},
    {...job,address:'Overseas'}, {...job,address:'12 Elm St'}, {operation:'send'}]) {
    await assert.rejects(planGoal(input,async()=>send(wire(input.provider,{tasks:[bad],blocked:''}))));
  }
  for(const bad of [{...sample,usage:{}},{tasks:[task,task],blocked:''},{tasks:[task],blocked:'Missing'},
    {tasks:[],blocked:''},{tasks:null,blocked:'Missing'}]) {
    await assert.rejects(planGoal(input,async()=>send(wire(input.provider,bad))));
  }
});
test('missing information can yield a bounded blocker with no executable steps',async()=>{
  const result=await planGoal(input,async()=>send(wire(input.provider,{tasks:[],blocked:'Which job?'})));
  assert.deepEqual(result.tasks,[]);
  assert.equal(result.blocked,'Which job?');
});
test('unsafe request input and cancellation never reach transport',async()=>{
  let calls=0;
  const signal=AbortSignal.abort();
  for (const changed of [{apiKey:''},{provider:'custom'},{model:'https://example.net'},{signal},{goal:'X'.repeat(50000)},
    {context:{...context,contact:{id:0}}},{context:{...context,brief:{password:secret}}}]) {
    await assert.rejects(planGoal({...input,...changed},async()=>{ calls++; }));
  }
  assert.equal(calls,0);
});
test('transport failures never return credentials, response body or model content',async()=>{
  for (const fn of [async()=>{throw Error(secret);},async()=>new Response(secret,{status:401}),
    async()=>new Response(secret,{status:302}),async()=>new Response('x'.repeat(200000)),async()=>new Response(secret)]) {
    await assert.rejects(planGoal(input,fn),e=>!!e.code && !e.message.includes(secret) && !JSON.stringify(e).includes(secret) && !e.cause);
  }
});
test('cancellation also interrupts transport and unresponsive body reads',async()=>{
  for(const fn of [()=>new Promise(()=>{}),async()=>new Response(new ReadableStream({start(){}}))]) {
    const ctl=new AbortController();
    const call=planGoal({...input,signal:ctl.signal},fn);
    setTimeout(()=>ctl.abort(),20);
    await assert.rejects(call,{code:'planner_cancelled'});
  }
});
test('budget computation rejects missing, forged or invalid usage',()=>{
  for(const usage of [undefined,{input:-1,output:1},{input:1,output:NaN},{input:0,output:1},{input:1,output:0},{input:3.5,output:4}])
    assert.throws(()=>plannerCostUsd({...input,usage}));
  assert.throws(()=>plannerCostUsd({...input,model:'unapproved',usage:{input:4,output:4}}));
});
test('no model tools, paid extras or provider URLs are accepted in plans',async()=>{
  for (const model of PLANNER_MODELS) {
    const sent=[];
    const result=await planGoal({...input,...model},async(url,init)=>{
      sent.push([url,JSON.parse(init.body),init.headers]);
      return send(wire(model.provider));
    });
    assert.equal(result.tasks.length,5);
    assert.equal(sent.length,1);
    const [url,body,headers]=sent[0];
    assert.equal(body.tools,undefined);
    assert.equal(body.tool_config,undefined);
    if (model.provider==='openai') {
      assert.equal(url,'https://api.openai.com/v1/responses');
      assert.equal(body.store,false);
      assert.equal(body.text.format.strict,true);
      assert.equal(headers.authorization,'Bearer '+secret);
    } else if (model.provider==='anthropic') {
      assert.equal(url,'https://api.anthropic.com/v1/messages');
      assert.equal(body.output_config.format.type,'json_schema');
      assert.equal(headers['x-api-key'],secret);
    } else {
      assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/'+model.model+':generateContent');
      assert.equal(body.generationConfig.responseMimeType,'application/json');
      assert.equal(headers['x-goog-api-key'],secret);
    }
    const bytes=Buffer.byteLength(JSON.stringify(body));
    assert.equal(maxPlannerCostUsd({...input,...model}),Math.ceil((bytes+1024)*model.inputUsd+2048*model.outputUsd)/1e6);
  }
});
test('oversize metadata, task copies and attempted markup are rejected',async()=>{
  for (const changed of [
    {tasks:[task,{...task,title:task.title.toUpperCase()}],blocked:''},
    {tasks:[job,{...job,title:'Different heading'}],blocked:''},
    ...['<b>New</b>','{{secret}}','<% contact %>','https://example.net','Review your estimate at example.net/pay','[button](fake)','[secret]','user@example.com'].map(body=>({tasks:[{...draft,body}],blocked:''})),
  ]) await assert.rejects(planGoal(input,async()=>send(wire(input.provider,changed))));
  const fixture = wire('openai');
  fixture.usage.output_tokens=4096;
  await assert.rejects(planGoal(input,async()=>send(fixture)),{code:'planner_usage'});
});
test('wire operations are distinct and null optional fields never reach managed execution',async()=>{
  const tasks=[{...task,due_date:null},{...draft,invoice_id:null}];
  const result=await planGoal(input,async(url,init)=>{
    const choices=JSON.parse(init.body).text.format.schema.properties.tasks.items.anyOf;
    assert.equal(new Set(choices.map(c=>c.properties.operation.enum[0])).size,choices.length);
    return send(wire(input.provider,{tasks,blocked:''}));
  });
  assert.deepEqual(result.tasks[0],task);
  assert.ok(!Object.hasOwn(result.tasks[1],'invoice_id'));
  for (const extra of [{...task,invoice_id:null},{...draft,due_date:null},{...task,owner:null}]) {
    await assert.rejects(planGoal(input,async()=>send(wire(input.provider,{tasks:[extra],blocked:''}))));
  }
});
test('brief projections remove internal fields and reject nested credentials',async()=>{
  const brief={today:'2026-12-17',constitution_version:3,standing_rules:[{rule:'Ask before sending'}],services:['Roofing'],memo:'extra-internal'};
  const scoped={...input,context:{...context,brief}};
  let body;
  await planGoal(scoped,async(_,init)=>{
    body=JSON.parse(JSON.parse(init.body).input);
    return send(wire(input.provider));
  });
  assert.deepEqual(body.context.brief,{today:brief.today,constitution_version:3,standing_rules:[JSON.stringify(brief.standing_rules[0])],services:['Roofing']});
  assert.deepEqual(body.context.contact,{id:8,name:'Jo'});
  for(const key of ['password','apiKey','client_secret','refresh_token','access_token']){
    const compromised={...brief,standing_rules:[{[key]:'sensitive data'}]};
    assert.throws(()=>maxPlannerCostUsd({...input,context:{...context,brief:compromised}}),{code:'planner_request'});
  }
  for(const body of ['client_secret=do-not-send','token=do-not-send','xoxb-fixture-data-for-test']){
    const raw=JSON.stringify({tasks:[{...draft,body}],blocked:null});
    assert.throws(()=>checkedPlan(raw,input),{code:'planner_invalid'});
  }
});
test('unpriced usage and excess input counts cannot settle a plan',async()=>{
  for(const choice of PLANNER_MODELS){
    const fixture=wire(choice.provider);
    if(choice.provider==='openai') fixture.usage.input_tokens=30000;
    if(choice.provider==='anthropic') fixture.usage.cache_creation_input_tokens=100;
    if(choice.provider==='gemini') fixture.usageMetadata.totalTokenCount=207;
    await assert.rejects(planGoal({...input,...choice},async()=>send(fixture)),{code:'planner_usage'});
  }
});

test('a new job can supply its verified id only to the next estimate for that same customer',async()=>{
  const linked={...estimate,field_job_id:'previous_job'};
  const scope={...input,context:{...context,jobs:[]}};
  const validate=tasks=>checkedPlan(JSON.stringify({tasks,blocked:''}),scope);
  assert.deepEqual(validate([job,linked]).tasks,[job,linked]);
  for (const tasks of [[linked],[job,task,linked],[job,{...linked,contact_id:9}],[job,{...linked,field_job_id:0}],
    [job,{...linked,field_job_id:'latest'}],[job,{...linked,template_revision:4}]]) {
    assert.throws(()=>validate(tasks),{code:'planner_invalid'});
  }
});
