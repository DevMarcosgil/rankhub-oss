import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';
process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { buildApp } = await import('../src/app.js');
let app, web, project, other, owner, reader, writer;
const path = '/ros/grow/launch';
const url = () => path + '?project=' + project;
const brief = { name:'Blue Oak', idea:'On-site furniture restoration', area:'Dover', services:['Table repair','Chair repair'],
  audience:'Owners of hardwood furniture', email:'hello@example.com', primary:'#036859',
  competitors: [{ domain:'other.example', source:'https://other.example/services', observation:'Shows an estimate process.' }] };
const mcp = async (key, name, args) => {
  const r = await app.inject({ method:'POST', url:'/mcp', headers:{ authorization:'Bearer '+key, accept:'application/json, text/event-stream' },
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name, arguments:args}} });
  assert.equal(r.statusCode,200);
  return r.json().result;
};
const read = async () => JSON.parse((await mcp(reader,'business_launch',{project})).content[0].text);
before(async()=>{
  await resetTables();
  const signup = email=>createWorkspaceWithOwner({ email, password:'valid-test-1234', workspaceName:email.split('@')[0] });
  owner=await signup('launch@example.com');
  const another=await signup('another@example.com');
  const add=async user=>(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Blue Oak','')",[user.workspaceId])).insertId;
  project=await add(owner);
  other=await add(another);
  const key=async scopes=>(await createKey({...owner,scopes,name:'Business test'})).raw;
  reader=await key(['read']);
  writer=await key(['read','write']);
  app=await buildApp({logger:false});
  web=createBrowser(app,{cookie:'rh_session='+signSession({uid:owner.userId,wid:owner.workspaceId,sv:0,exp:Date.now()+3600000})});
});
after(async()=>{ await app?.close(); await closePool(); });

const {setFormActive}=await import('../src/crm/store.js');
const post=(action,revision,body={})=>web.post(url(),{action,revision,...body});
const scope=()=>({...owner,projectId:project});
const download=()=>web.get(path+'/site.zip?project='+project);
const assertCode=(result,code)=>assert.equal(result.statusCode,code,result.body.slice(0,160));

test('one-click launch, local market evidence and a runnable draft handoff without a domain or spend',async()=>{
  assertCode(await post('build',0,{name:brief.name,idea:brief.idea,area:brief.area,services:brief.services.join('\n'),email:brief.email}),303);
  let state=await read();
  assert.ok(state.brief.about && state.brief.title && state.brief.contact);
  assert.match(state.brief.description,/Dover/);
  assertCode(await post('research',1,{query:0,source:'javascript:bad',observed:'2025-11-27',volume:'0'}),400);
  assertCode(await post('research',1,{query:0,source:'https://example.org',observed:'2099-11-27',volume:'0'}),400);
  assertCode(await post('research',1,{query:0,source:'https://example.org',observed:'2025-11-27',volume:'0',note:'private-note'}),303);
  await q("INSERT INTO keywords(project_id, keyword, volume) VALUES (?, 'Table repair Dover', 80)",[project]);
  await q("INSERT INTO keywords(project_id, keyword, volume) VALUES (?, 'Table repair Dover', 985)",[other]);
  state=await read();
  for(const request of state.handoff.reads){
    const response=await mcp(reader,request.name,request.arguments);
    assert.ok(!response.isError,response.content[0].text.slice(0,180));
  }
  assert.deepEqual(state.queries[0].tracked.map(row=>row.volume),[80]);
  assert.equal(state.queries[0].evidence.volume,0);
  assert.equal(state.queries[1].evidence,null);
  const report=JSON.parse((await mcp(reader,'business_market_report',{project})).content[0].text);
  assert.equal(report.prelaunch.researched,1);
  assert.ok(!JSON.stringify(report).includes('private-note'));
  const page=await web.get('/ros/grow/report?project='+project);
  assert.ok(page.body.includes('Before launch') && page.body.includes('Table repair Dover') && !page.body.includes('private-note'));
  const hand=state.handoff.proposal;
  assert.equal(hand.arguments.confirm,false);
  assert.ok((await mcp(writer,hand.name,hand.arguments)).isError);
  assert.ok(!(await mcp(writer,hand.name,{...hand.arguments,confirm:true})).isError);
  assert.equal((await read()).revision,2);
  assert.equal((await one('SELECT COUNT(*) n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
});

test('owner prepares a paused form, manually links a live one, and captures one real opportunity',async()=>{
  await setWorkspaceApps(owner.workspaceId,['seo']);
  await setWorkspaceApps(owner.workspaceId,['crm'],{status:'canceled'});
  assertCode(await post('prepare',2),403);
  await setWorkspaceApps(owner.workspaceId,['seo','crm']);
  assertCode(await post('prepare',2),303);
  assertCode(await post('prepare',2),303);
  const form=await one('SELECT * FROM crm_forms WHERE workspace_id=? AND project_id=?',[owner.workspaceId,project]);
  assert.equal(form.active,0);
  assert.equal((await one('SELECT COUNT(*) n FROM crm_forms WHERE project_id=?',[project])).n,1);
  assertCode(await post('attach',2,{form_id:form.id}),409);
  await setFormActive(scope(),{form_id:form.id,active:true});
  assertCode(await post('attach',2,{form_id:form.id+1}),409);
  assertCode(await post('attach',2,{form_id:form.id}),303);
  assertCode(await post('approve',3,{reviewed:'yes'}),303);
  const zip=await download();
  assertCode(zip,200);
  const files=zip.rawPayload.toString();
  assert.match(files,new RegExp('/f/'+form.token));
  assert.match(files,/application\/ld\+json/);
  assert.match(files,/logo.svg/);
  assert.doesNotMatch(files,/private-note|sitemap.xml/);
  assertCode(await post('site',3),303);
  const page=await one("SELECT content FROM site_pages WHERE project_id=? AND slug='contact'",[project]);
  assert.ok(JSON.stringify(page).includes(form.token));
  const payload={name:'Buyer',email:'buyer@example.com',request_key:crypto.randomUUID(),answers:{service:'Table repair'}};
  for(let i=0;i<2;i++)assertCode(await app.inject({method:'POST',url:'/f/'+form.token,payload}),200);
  const lead=await one('SELECT * FROM crm_submissions WHERE form_id=?',[form.id]);
  assert.ok(lead.opportunity_id && lead.contact_id);
  const tracked=await web.get(url());
  assert.ok(tracked.body.includes('1 unique contact'));
  assert.ok(tracked.body.includes('Review your first deal'));
  assert.ok(tracked.body.includes('0 won'));
  await q("UPDATE crm_opportunities SET status='won' WHERE workspace_id=? AND project_id=? AND id=?",[owner.workspaceId,project,lead.opportunity_id]);
  assert.ok((await web.get(url())).body.includes('1 won'));
  assertCode(await web.get('/crm/opportunities?project='+project),200);
  await q("UPDATE crm_forms SET closes_at=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 DAY) WHERE workspace_id=? AND project_id=? AND id=?",[owner.workspaceId,project,form.id]);
  assertCode(await download(),409);
  await q("UPDATE crm_forms SET closes_at=NULL WHERE workspace_id=? AND project_id=? AND id=?",[owner.workspaceId,project,form.id]);
  const state=JSON.stringify(await read());
  assert.ok(!state.includes(form.token) && !state.includes('buyer@example.com'));
  await setFormActive(scope(),{form_id:form.id,active:false});
  assertCode(await download(),409);
  assertCode(await post('detach',3),303);
  assertCode(await post('approve',4,{reviewed:'yes'}),303);
  assert.ok(!(await download()).rawPayload.toString().includes(form.token));
});

test('portable exports avoid domain assumptions, opt-in exports point to the project host',async()=>{
  await q("UPDATE projects SET domain='river.example.org' WHERE id=? AND workspace_id=?",[project,owner.workspaceId]);
  const portable=await download();
  assertCode(portable,200);
  assert.doesNotMatch(portable.rawPayload.toString(),/rel="canonical"|sitemap\.xml/);
  const res=await web.get(path+'/site.zip?project='+project+'&canonical=1');
  assertCode(res,200);
  const files=res.rawPayload.toString();
  assert.match(files,/<link rel="canonical" href="https:\/\/river\.example\.org\/contact\.html">/);
  assert.match(files,/Sitemap: https:\/\/river\.example\.org\/sitemap\.xml/);
  assert.equal([...files.matchAll(/<loc>/g)].length,4);
  const docs=[...files.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map(m=>JSON.parse(m[1]));
  assert.equal(docs.length,4);
  assert.equal(docs[0].about.hasOfferCatalog.itemListElement[0].itemOffered.name,brief.services[0]);
  assertCode(await post('forget',3,{query:0}),409);
  assertCode(await post('forget',4,{query:0}),303);
  assert.equal((await read()).queries[0].evidence,null);
});

test('an owner may use a form alone and CRM revocation cannot expose a saved connection',async()=>{
  const f=await one('SELECT id,token FROM crm_forms WHERE workspace_id=? AND project_id=?',[owner.workspaceId,project]);
  await setFormActive(scope(),{form_id:f.id,active:true});
  assertCode(await post('build',4,{name:'Blue Oak',area:'Kent',idea:'Furniture care',services:'Table repair'}),303);
  assertCode(await post('approve',5,{reviewed:'yes'}),400);
  assertCode(await post('attach',5,{form_id:f.id}),303);
  assertCode(await post('approve',6,{reviewed:'yes'}),303);
  assertCode(await download(),200);
  await setWorkspaceApps(owner.workspaceId,['crm'],{status:'canceled'});
  assertCode(await download(),409);
  const contact=await web.get(path+'/preview?project='+project+'&page=contact');
  assertCode(contact,200);
  assert.ok(!contact.body.includes(f.token));
  assertCode(await post('site',6),403);
  assertCode(await post('detach',6),303);
  assertCode(await post('approve',7,{reviewed:'yes'}),400);
});
