import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {dbAvailable,resetTables} from './helpers.js';
const ok=await dbAvailable();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {withContext}=await import('../src/context.js');
const {saveProjectConnection,connectionFor}=await import('../src/connections.js');
const {saasDeps}=await import('../src/routes/saas.js');
const google=await import('../src/integrations/google.js');
const {config}=await import('../src/config.js');
const claude=await import('../src/integrations/claude.js');
let app;
before(async()=>{assert.ok(ok,'test database required');app=await buildApp({logger:false});});
beforeEach(resetTables);
after(async()=>{await app?.close();await closePool();});

async function tenant(email,plan='pro') {
  const id=await createWorkspaceWithOwner({email,password:'strong-test-password-123',workspaceName:email,plan});
  const p=await q('INSERT INTO projects (workspace_id,name,domain,settings) VALUES (?,?,?,?)',[id.workspaceId,email,email.split('@')[0]+'.example.com',JSON.stringify({rank_schedule:'off'})]);
  const token=signSession({uid:id.userId,wid:id.workspaceId,sv:0,exp:Date.now()+3600000});
  const jar=new Map([['rh_session',token]]);
  const cookie=()=>[...jar].map(([k,v])=>`${k}=${v}`).join('; ');
  const receive=res=>{for(const line of [].concat(res.headers['set-cookie']||[])){const [k,...v]=line.split(';')[0].split('=');jar.set(k,v.join('='));}return res;};
  const get=async url=>receive(await app.inject({url,headers:{cookie:cookie()}}));
  const post=async(url,payload={})=>{await get('/login');return receive(await app.inject({method:'POST',url,headers:{cookie:cookie(),'x-csrf-token':decodeURIComponent(jar.get('rh_csrf'))},payload}));};
  return {...id,projectId:p.insertId,get,post};
}

test('overview, onboarding, connections and actions render with saved tenant data',async()=>{
  const a=await tenant('alpha@example.com'),b=await tenant('private@example.com');
  for(const url of ['/overview','/onboarding','/actions','/settings/connections']){
    const res=await a.get(url);assert.equal(res.statusCode,200,res.body);assert.equal(res.body.includes('private@example.com'),false);
  }
  const count=await one('SELECT COUNT(*) n FROM jobs');assert.equal(Number(count.n),0,'opening views cannot enqueue work');
  assert.equal((await a.get(`/overview?project=${b.projectId}`)).statusCode,404);
  assert.equal((await a.post('/actions',{project:b.projectId,title:'cross-tenant'})).statusCode,404);
  assert.equal((await a.post('/actions',{project:a.projectId,title:'Check the homepage',source_url:'https://example.com'})).statusCode,302);
  const action=await one('SELECT * FROM customer_actions WHERE workspace_id=?',[a.workspaceId]);assert.equal(action.title,'Check the homepage');
  assert.equal((await b.post(`/actions/${action.id}`,{status:'done'})).statusCode,404);
  assert.equal((await a.post(`/actions/${action.id}`,{status:'done',assigned_user_id:b.userId})).statusCode,400);
  assert.equal((await a.post(`/actions/${action.id}`,{status:'done',assigned_user_id:a.userId})).statusCode,302);
  assert.match((await a.get('/actions?format=csv')).body,/Check the homepage/);
});

test('project connectors encrypt credentials and cannot cross workspaces',async()=>{
  const a=await tenant('alpha@example.com'),b=await tenant('bravo@example.com');
  const saved=await a.post('/settings/connections',{project:a.projectId,kind:'meta',pageId:'1234',token:'private-meta-token'});assert.equal(saved.statusCode,302,saved.body);
  const row=await one('SELECT encrypted_config FROM project_connections WHERE workspace_id=?',[a.workspaceId]);assert.equal(JSON.stringify(row).includes('private-meta-token'),false);
  assert.equal((await a.get('/settings/connections')).body.includes('private-meta-token'),false);
  await withContext({workspaceId:a.workspaceId,projectId:a.projectId},()=>assert.equal(connectionFor('meta').pageId,'1234'));
  await withContext({workspaceId:b.workspaceId,projectId:b.projectId},()=>assert.equal(connectionFor('meta'),null));
  await assert.rejects(saveProjectConnection(b.workspaceId,a.projectId,'meta',{token:'bad'}),/Project not found/);
});

test('schedules require consent and manual work is deduplicated',async()=>{
  const a=await tenant('alpha@example.com');
  assert.equal((await a.post('/onboarding/schedule',{project:a.projectId,frequency:'daily'})).statusCode,400);
  assert.equal((await a.post('/onboarding/schedule',{project:a.projectId,frequency:'weekly',confirm:'yes'})).statusCode,302);
  const row=await one('SELECT settings FROM projects WHERE id=?',[a.projectId]);const settings=typeof row.settings==='string'?JSON.parse(row.settings):row.settings;assert.equal(settings.rank_schedule,'weekly');
  for(let n=0;n<2;n++) assert.equal((await a.post('/onboarding/run',{project:a.projectId,kind:'audit'})).statusCode,302);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM jobs WHERE workspace_id=?',[a.workspaceId])).n),1);
});

test('Google choices belong to one project and public connector state contains no tokens',async()=>{
  const a=await tenant('alpha@example.com');
  const second=await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',[a.workspaceId,'Second','second.example.com']);
  await google.saveConnector(a.workspaceId,{access_token:'private-access',refresh_token:'private-refresh',expires_at:Date.now()+3600000,properties:[{id:'123'},{id:'456'}],sites:[{url:'sc-domain:example.com'},{url:'sc-domain:second.example.com'}]});
  await google.selectTargets(a.workspaceId,{projectId:a.projectId,propertyId:'123',siteUrl:'sc-domain:example.com'});
  await google.selectTargets(a.workspaceId,{projectId:second.insertId,propertyId:'456',siteUrl:'sc-domain:second.example.com'});
  assert.equal((await google.getConnector(a.workspaceId,{projectId:a.projectId})).propertyId,'123');
  assert.equal((await google.getConnector(a.workspaceId,{projectId:second.insertId})).propertyId,'456');
  // state() only reads the connector when OAuth client env is set; set a dummy pair for this check (no network).
  const prevGoogle={...config.google};config.google.clientId='test-client';config.google.clientSecret='test-secret';
  let state;try{state=await withContext({workspaceId:a.workspaceId,projectId:second.insertId},()=>google.state(a.workspaceId));}finally{Object.assign(config.google,prevGoogle);}
  assert.equal(state.connector.siteUrl,'sc-domain:second.example.com');assert.equal(JSON.stringify(state).includes('private-'),false);
  await assert.rejects(google.selectTargets(a.workspaceId,{projectId:a.projectId,propertyId:'999'}),/not available/);
});

test('AI needs explicit authorization and settles measured token usage',async()=>{
  const a=await tenant('alpha@example.com');
  const original=config.anthropicKey;const input=process.env.AI_INPUT_USD_PER_MILLION,output=process.env.AI_OUTPUT_USD_PER_MILLION;
  config.anthropicKey='mock-key';process.env.AI_INPUT_USD_PER_MILLION='3';process.env.AI_OUTPUT_USD_PER_MILLION='15';let calls=0;
  const http=async()=>{calls++;return new Response(JSON.stringify({content:[{type:'text',text:'A measured draft'}],usage:{input_tokens:100,output_tokens:50},stop_reason:'end_turn'}),{status:200});};
  try {
    await withContext({workspaceId:a.workspaceId,projectId:a.projectId,allowPaid:false},()=>assert.rejects(claude.complete({user:'Draft',fetch:http}),{code:'run_required'}));
    const response=await withContext({workspaceId:a.workspaceId,projectId:a.projectId,allowPaid:true},()=>claude.complete({user:'Draft',fetch:http}));
    assert.equal(response.text,'A measured draft');assert.equal(calls,1);
    const ledger=await one('SELECT SUM(cost_usd) cost FROM usage_ledger WHERE workspace_id=?',[a.workspaceId]);assert.ok(Math.abs(Number(ledger.cost)-0.00105)<0.000001);
  } finally {
    config.anthropicKey=original;
    if(input===undefined)delete process.env.AI_INPUT_USD_PER_MILLION;else process.env.AI_INPUT_USD_PER_MILLION=input;
    if(output===undefined)delete process.env.AI_OUTPUT_USD_PER_MILLION;else process.env.AI_OUTPUT_USD_PER_MILLION=output;
  }
});

test('WordPress sends drafts only and keeps an ambiguous request from being resent',async()=>{
  const a=await tenant('alpha@example.com');
  await saveProjectConnection(a.workspaceId,a.projectId,'wordpress',{url:'https://example.com',username:'editor',password:'application-password'});
  await a.post('/actions',{project:a.projectId,title:'New article'});const action=await one('SELECT id FROM customer_actions WHERE workspace_id=?',[a.workspaceId]);
  const original=saasDeps.wordpressFetch;let calls=0;
  try {
    saasDeps.wordpressFetch=async(url,opts)=>{calls++;assert.equal(JSON.parse(opts.body).status,'draft');assert.equal(opts.redirect,'manual');throw new Error('timeout after send');};
    assert.equal((await a.post(`/actions/${action.id}/wordpress-draft`,{confirm:'yes',content:'Draft body'})).statusCode,502);
    assert.equal((await a.post(`/actions/${action.id}/wordpress-draft`,{confirm:'yes',content:'Draft body'})).statusCode,409);
    assert.equal(calls,1);assert.equal((await one('SELECT state FROM external_actions WHERE action_id=?',[action.id])).state,'uncertain');
  } finally {saasDeps.wordpressFetch=original;}
});
