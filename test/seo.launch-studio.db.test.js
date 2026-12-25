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
const call = (args, key=writer) => mcp(key,'save_business_launch', {project,revision:0,confirm:true,brief,...args});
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

test('a free owner starts without a domain from either Grow, with no paid data or auto-publish',async()=>{
  for(const p of ['/ros/grow','/library/app/grow']) assert.ok((await web.get(p+'?project='+project)).body.includes(url()),p);
  const page=await web.get(url());
  assert.equal(page.statusCode,200);
  assert.match(page.body,/\/settings\/api-keys/);
  assert.match(page.body,/business_launch/);
  assert.equal((await read()).revision,0);
  assert.equal((await web.get(path+'?project='+other)).statusCode,404);
  assert.equal((await mcp(reader,'business_launch',{project:other})).isError,true);
  assert.equal((await call({confirm:false})).isError,true);
  assert.equal((await call({},reader)).isError,true);
  assert.equal((await call({project:other})).isError,true);
  assert.equal((await read()).revision,0);
});

test('an approved MCP brief generates research, brand and editable site copy with provenance',async()=>{
  const result=await call({});
  assert.ok(!result.isError,result.content[0].text.slice(0,200));
  const state=await read();
  assert.equal(state.revision,1);
  assert.equal(state.brief.services[0],'Table repair');
  assert.ok(state.queries.some(q=>q.term==='Table repair Dover'));
  assert.equal(state.brief.competitors[0].observation,brief.competitors[0].observation);
  assert.match(state.site.title,/Dover/);
  assert.equal((await call({})).isError,true);
  const p=await web.get(url());
  assert.match(p.body,/other.example/);
  assert.match(p.body,/Table repair/);
  assert.doesNotMatch(p.body,/rh_[A-Za-z0-9_-]{32}/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
  assert.equal((await one('SELECT COUNT(*) AS n FROM site_sites WHERE workspace_id=? AND project_id=?',[owner.workspaceId,project])).n,0);
});

test('invalid links, arbitrary markup, cross-project writes and API approval bypasses fail closed',async()=>{
  for(const extra of [{primary:'red;display:none'},{email:'a@a.com\nBcc:b@a.com'},{services:[]},{publish:true},{competitors:[{domain:'bad.example',source:'javascript:alert(1)'}]}]) {
    assert.equal((await call({revision:1,brief:{...brief,...extra}})).isError,true);
  }
  assert.equal((await web.post(url(),{action:'approve',revision:1,project:other})).statusCode,404);
  assert.equal((await web.get(path+'/site.zip?project='+project)).statusCode,409);
  const attack='</title><script>window.bad=1</script>';
  const change=await call({revision:1,brief:{...brief,headline:attack}});
  assert.equal(change.isError,true);
  assert.ok(!(await call({revision:1,brief:{...brief,headline:'Tables & chairs'}})).isError);
  const preview=await web.get(path+'/preview?project='+project);
  assert.equal(preview.statusCode,200);
  assert.doesNotMatch(preview.body,/window.bad=1<\/script>/);
  assert.match(preview.body,/Tables &amp; chairs/);
  assert.equal((await web.post(url(),{action:'approve',revision:2})).statusCode,400);
  assert.equal((await web.post(url(),{action:'approve',revision:2,reviewed:'yes'})).statusCode,303);
  const zip=await web.get(path+'/site.zip?project='+project);
  assert.equal(zip.statusCode,200);
  assert.equal(zip.rawPayload.readUInt32LE(),0x04034b50);
  assert.match(zip.rawPayload.toString(),/index.html/);
  assert.doesNotMatch(zip.rawPayload.toString(),/other\.example|rh_csrf|private-note/);
  assert.equal((await read()).approved,true);
  const saved=await call({revision:2,brief});
  assert.ok(!saved.isError);
  assert.equal((await read()).approved,false);
  assert.equal((await web.get(path+'/site.zip?project='+project)).statusCode,409);
});

test('an owner restores an earlier version without losing history, revoking SEO blocks API and web',async()=>{
  assert.equal((await web.post(url(),{action:'restore',revision:3,target:1})).statusCode,303);
  assert.equal((await read()).revision,4);
  assert.equal((await read()).approved,false);
  await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await web.get(url())).statusCode,403);
  assert.equal((await mcp(reader,'business_launch',{project})).isError,true);
});

test('approved owner handoff creates exactly one editable, unpublished site for a version',async()=>{
  await setWorkspaceApps(owner.workspaceId,['seo','crm']);
  assert.equal((await web.post(url(),{action:'site',revision:4})).statusCode,409);
  assert.equal((await web.post(url(),{action:'approve',revision:4,reviewed:'yes'})).statusCode,303);
  for(let i=0;i<2;i++) {
    const r=await web.post(url(),{action:'site',revision:4});
    assert.equal(r.statusCode,303,r.body.slice(-800));
    assert.ok(r.headers.location.startsWith('/crm/sites'));
  }
  const sites=await q('SELECT id FROM site_sites WHERE workspace_id=? AND project_id=?',[owner.workspaceId,project]);
  assert.equal(sites.length,1);
  assert.equal((await read()).siteId,sites[0].id);
});

test('the connected AI can read the scoped competitor report without running any providers', async()=>{
  const response = await mcp(reader,'business_market_report',{project});
  assert.ok(!response.isError,response.content[0].text.slice(0,150));
  assert.equal(JSON.parse(response.content[0].text).project.name, 'Blue Oak');
  assert.equal((await mcp(reader,'business_market_report',{project:other})).isError,true);
  assert.equal((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
});
