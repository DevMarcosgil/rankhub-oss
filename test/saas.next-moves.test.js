// test/saas.next-moves.test.js: the Briefing aside on Overview (Advanced) marks an action done in place, keeps its
// assignee and lists only sources the page shows.
import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {dbAvailable,resetTables} from './helpers.js';
const ok=await dbAvailable();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
let app;
before(async()=>{assert.ok(ok,'test database required');app=await buildApp({logger:false});});
beforeEach(resetTables);
after(async()=>{await app?.close();await closePool();});

async function tenant(email) {
  const id=await createWorkspaceWithOwner({email,password:'strong-test-password-123',workspaceName:email,plan:'pro'});
  const p=await q('INSERT INTO projects (workspace_id,name,domain,settings) VALUES (?,?,?,?)',[id.workspaceId,'Alpha Roofing','alpha.example.com',JSON.stringify({rank_schedule:'off'})]);
  const token=signSession({uid:id.userId,wid:id.workspaceId,sv:0,exp:Date.now()+3600000});
  const jar=new Map([['rh_session',token]]);
  const cookie=()=>[...jar].map(([k,v])=>`${k}=${v}`).join('; ');
  const receive=res=>{for(const line of [].concat(res.headers['set-cookie']||[])){const [k,...v]=line.split(';')[0].split('=');jar.set(k,v.join('='));}return res;};
  const get=async url=>receive(await app.inject({url,headers:{cookie:cookie()}}));
  const post=async(url,payload={})=>{await get('/login');return receive(await app.inject({method:'POST',url,headers:{cookie:cookie(),'x-csrf-token':decodeURIComponent(jar.get('rh_csrf'))},payload}));};
  return {...id,projectId:p.insertId,get,post};
}

test('Overview Next moves: the number marks the action done, keeps the assignee, returns to Overview', async () => {
  const a=await tenant('moves@example.com');
  await q('UPDATE users SET ui_mode="advanced" WHERE id=?',[a.userId]);
  await q('INSERT INTO customer_actions (workspace_id,project_id,title,priority,status,assigned_user_id,created_by) VALUES (?,?,?,?,?,?,?)',[a.workspaceId,a.projectId,'Fix the title tags','high','open',a.userId,a.userId]);
  const act=await one('SELECT id FROM customer_actions WHERE workspace_id=?',[a.workspaceId]);
  const page=await a.get('/overview');
  assert.equal(page.statusCode,200,page.body);
  assert.match(page.body,new RegExp(`<form method="post" action="/actions/${act.id}" class="bf-move-done">`));
  assert.match(page.body,/name="back" value="\/overview"/);
  assert.match(page.body,new RegExp(`name="assigned_user_id" value="${a.userId}"`));
  assert.match(page.body,/<h6>Sources<\/h6>[\s\S]*Actions saved in this workspace/);
  assert.equal(page.body.includes('Website health: the latest'),false,'no audit yet, so no audit source');
  const res=await a.post(`/actions/${act.id}`,{status:'done',assigned_user_id:String(a.userId),back:'/overview'});
  assert.equal(res.statusCode,302); assert.equal(res.headers.location,'/overview');
  const row=await one('SELECT status,assigned_user_id FROM customer_actions WHERE id=?',[act.id]);
  assert.equal(row.status,'done'); assert.equal(Number(row.assigned_user_id),a.userId);
  assert.equal((await a.get('/overview')).body.includes('Fix the title tags'),false,'a done action leaves Next moves');
  const off=await a.post(`/actions/${act.id}`,{status:'open',back:'https://evil.example.com/'});
  assert.equal(off.headers.location,'/actions','any other back goes to Actions');
});

test('Setup, Connections and Overview each render a Classic page heading', async () => {
  const a=await tenant('band@example.com');
  for (const [url,title] of [['/onboarding','Set up your business'],['/settings/connections','Project connections'],['/overview','Overview']]) {
    const res=await a.get(url); assert.equal(res.statusCode,200,res.body);
    assert.match(res.body,/data-shell="classic"/,url);
    assert.match(res.body,new RegExp('<h1>'+title+'</h1>'),url);
  }
  assert.match((await a.get('/onboarding')).body,/<p class="crumbs">Alpha Roofing · Setup<\/p>/);
});
