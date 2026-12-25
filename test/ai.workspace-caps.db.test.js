import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.AI_WORKSPACE_CAPS = '1';
process.env.AI_INPUT_USD_PER_MILLION = '2';
process.env.AI_OUTPUT_USD_PER_MILLION = '10';
process.env.DATA_GLOBAL_DAILY_LIMIT_USD = '25';
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { reserveSpend, settleSpend, markSpendUncertain, releaseSpend } = await import('../src/budgets.js');
const { runLlm, runToolLoop, saveAiSettings, monthUsage } = await import('../src/ai/llm.js');
const original = globalThis.fetch;
let app;
before(async () => {
  await ensureTestDb();
  config.anthropicKey = randomUUID();
  config.anthropicModel = 'claude-sonnet-5-5';
  app = await buildApp({logger:false});
});
beforeEach(resetTables);
after(async () => { globalThis.fetch=original; await app?.close(); await closePool(); });

async function tenant(plan='pro', cap='7.50') {
  const { workspaceId,userId } = await createWorkspaceWithOwner({workspaceName:'Pilot',plan,email:randomUUID()+'@example.com',password:randomUUID()});
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=? AND workspace_id=?',[userId,workspaceId]);
  const {insertId:projectId} = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[workspaceId,'Synthetic',randomUUID()+'.example']);
  const scope = {workspaceId,userId,projectId};
  await saveAiSettings(scope, {enabled:true,plan:cap?'capped':'unlimited',monthly_cap_dollars:cap});
  const cookie='rh_session='+signSession({uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000});
  const b = createBrowser(app,{cookie});
  const reserve = (estimateUsd, provider='openai') => reserveSpend({workspaceId,provider,endpoint:'ai/test',estimateUsd});
  return {scope,b,reserve};
}
const atCap = {code:'ai_cap_reached'};
const path = '/billing/ai-usage';
const call = (t,fetch) => runLlm(t.scope,{feature:'ask',user:randomUUID(),maxTokens:1000,fetch});
const reply = () => Response.json({content:[{type:'text',text:'OK'}],usage:{input_tokens:100,output_tokens:50},model:'claude-sonnet-5-5'});

test('a blocked transport plus 20 simultaneous model requests can use one reservation, isolated from another tenant',async () => {
  const a=await tenant('pro','0.02'), b=await tenant('pro','0.02');
  const arrived = Promise.withResolvers(), release = Promise.withResolvers();
  let attempts=0;
  const transport=async () => { if (++attempts===1) { arrived.resolve(); await release.promise; } return reply(); };
  const first=call(a,transport);
  try {
    await Promise.race([arrived.promise,first.then(()=>assert.fail('transport not reached'))]);
    const burst=await Promise.allSettled(Array.from({length:20},()=>call(a,transport)));
    assert.equal(attempts,1);
    assert.equal(burst.filter(t=>t.status==='rejected' && t.reason.statusCode===402).length,20);
    assert.equal((await call(b,transport)).costMicro,700);
  } finally { release.resolve(); await first; }
  assert.equal((await monthUsage(a.scope.workspaceId)).cost_micro,700);
  const [ledger]=await q('SELECT COUNT(*) AS n, SUM(cost_usd*1000000) AS amount FROM usage_ledger WHERE workspace_id=?',[a.scope.workspaceId]);
  assert.equal(Number(ledger.n),1);
  assert.equal(Number(ledger.amount),700);
});

test('one tool turn spends most of the cap and the next is denied before HTTP',async () => {
  const t=await tenant('pro','0.02');
  let count=0, actions=0;
  globalThis.fetch=async () => {
    count++;
    return Response.json({content:[{type:'tool_use',name:'lookup',id:'t',input:{}}],usage:{input_tokens:100,output_tokens:900}});
  };
  try {
    await assert.rejects(runToolLoop(t.scope,{feature:'agent',user:'Check the schedule',maxTokens:1000,
      tools:[{name:'lookup',description:'Read',input_schema:{type:'object'},run:()=>{actions++;return 'available';}}]}),{statusCode:402});
  } finally { globalThis.fetch=original; }
  assert.equal(count,1);
  assert.equal(actions,1);
});

test('request and day ceilings apply to unlimited, even across AI providers and under load',async () => {
  const t=await tenant('pro','');
  await assert.rejects(t.reserve(0.750001),atCap);
  const results=await Promise.allSettled(Array.from({length:25},(_,i)=>t.reserve(0.5,['openai','anthropic','mistral','gemini'][i%4])));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,10);
  assert.equal(results.filter(r=>r.reason?.code===atCap.code).length,15);
  await t.reserve(0.1,'dataforseo');
  const other=await tenant('agency','');
  await other.reserve(1.50);
  await assert.rejects(other.reserve(1.500001),atCap);
});

test('pending, unresolved and settled charges count once at micro precision, releases restore headroom',async () => {
  const t=await tenant('pro','0.20');
  const hold=await t.reserve(0.10);
  await markSpendUncertain(hold.id);
  const completed=await t.reserve(0.09);
  await settleSpend(completed.id,{actualUsd:0.07});
  await settleSpend(completed.id,{actualUsd:0.07});
  await t.reserve(0.03);
  await assert.rejects(t.reserve(0.000001),atCap);
  await releaseSpend(hold.id,{reason:'Synthetic provider confirmed no charge'});
  await t.reserve(0.10);
  await assert.rejects(t.reserve(0.000001),atCap);
});

test('unknown model cost and absent usage cannot become free successful calls',async () => {
  const t=await tenant('pro','0.02');
  await assert.rejects(t.reserve(0),{code:'bad_cost'});
  await assert.rejects(call(t,async()=>Response.json({content:[{type:'text',text:'missing usage'}]})),{statusCode:502});
  const row=await one("SELECT state FROM spend_reservations WHERE workspace_id=? AND provider='anthropic'",[t.scope.workspaceId]);
  assert.equal(row.state,'uncertain');
  await assert.rejects(call(t,async()=>assert.fail('unconfirmed spend was freed')),{statusCode:402});
});

test('UTC rollovers keep previous settlements out and retain this month’s earlier spend',async () => {
  const t=await tenant('pro','0.10');
  const old=await t.reserve(0.10);
  await q('UPDATE spend_reservations SET created_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 2 MONTH) WHERE workspace_id=? AND id=?',[t.scope.workspaceId,old.id]);
  await settleSpend(old.id,{actualUsd:0.10});
  const current=await t.reserve(0.10);
  await settleSpend(current.id,{actualUsd:0.10});
  await assert.rejects(t.reserve(0.01),atCap);
});

test('workspace owner sees the same spend and limits without prompts or another workspace',async () => {
  const a=await tenant(),b=await tenant();
  const item=await a.reserve(0.07);
  await settleSpend(item.id,{actualUsd:0.05});
  await markSpendUncertain((await a.reserve(0.03)).id,'private reconciliation memo');
  await b.reserve(0.63);
  const page=await a.b.get(path);
  assert.equal(page.statusCode,200);
  for (const label of ['AI usage','$7.50','$5.00','$4.92','$0.05','$0.03']) assert.ok(page.body.includes(label),label);
  assert.doesNotMatch(page.body,/private reconciliation memo|\$0\.63/);
  assert.ok((await a.b.get('/billing')).body.includes('href="/billing/ai-usage"'));
  assert.equal((await a.b.get(path+'?workspace='+b.scope.workspaceId)).statusCode,400);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[a.scope.workspaceId,a.scope.userId]);
  assert.equal((await a.b.get(path)).statusCode,403);
});

test('disabling the flag restores legacy reservation limits and hides the dashboard',async () => {
  assert.equal(config.aiWorkspaceCaps,true);
  config.aiWorkspaceCaps=false;
  let old;
  try {
    old=await buildApp({logger:false});
    const t=await tenant('pro','0.10');
    await t.reserve(1);
    assert.equal(old.hasRoute({method:'GET',url:path}),false);
    assert.ok(!(await t.b.get('/billing')).body.includes('href="/billing/ai-usage"'));
  } finally { await old?.close(); config.aiWorkspaceCaps=true; }
});

test('SEO AI requests draw from the AI cap but ordinary keyword lookups do not',async () => {
  const t=await tenant('pro','0.10');
  const dfs=endpoint=>reserveSpend({workspaceId:t.scope.workspaceId,provider:'dataforseo',endpoint,estimateUsd:0.10});
  await dfs('ai_optimization/chat_gpt/llm_responses/live');
  await assert.rejects(dfs('serp/google/ai_mode/live/advanced'),atCap);
  await assert.rejects(t.reserve(0.01),atCap);
  await dfs('keywords_data/google_ads/search_volume/live');
});

test('a foreign project cannot spend another workspace’s allowance',async () => {
  const a=await tenant(),b=await tenant();
  let sent=0;
  await assert.rejects(call({scope:{...a.scope,projectId:b.scope.projectId}},async()=>{sent++;return reply();}),{statusCode:403});
  assert.equal(sent,0);
});

test('a long system prompt reserves the cache write premium before HTTP',async () => {
  const t=await tenant('pro','0.03');
  let sent=0;
  await assert.rejects(runLlm(t.scope,{feature:'ask',user:'hello',system:'w'.repeat(11200),maxTokens:20,
    fetch:async()=>{sent++;return reply();}}),{statusCode:402});
  assert.equal(sent,0);
});

test('historical recorded AI Employee spend still limits the next reservation without double counting', async () => {
  const t=await tenant('pro','0.10');
  await q("INSERT INTO crm_ai_usage (workspace_id,project_id,feature,provider,cost_micro,status) VALUES (?,?,'ask','anthropic',90000,'ok')",[t.scope.workspaceId,t.scope.projectId]);
  await assert.rejects(t.reserve(0.010001),atCap);
  await t.reserve(0.01);
});

test('the owner page accounts for other services sharing the monthly data allowance',async () => {
  const t=await tenant();
  await t.reserve(14.88,'dataforseo');
  const page=await t.b.get(path);
  assert.equal(page.statusCode,200);
  assert.ok(page.body.includes('$0.12'));
  await assert.rejects(t.reserve(0.13),{code:'cap_reached'});
});
