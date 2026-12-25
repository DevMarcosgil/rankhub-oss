import test, {before,after} from 'node:test';
import assert from 'node:assert/strict';
import {load} from 'cheerio';
import {ensureTestDb,resetTables,createBrowser} from './helpers.js';
process.env.HARNESS_TAB='1';
process.env.ROS_FULL_SUITE='1';
process.env.UI_APP_LIBRARY='1';
await ensureTestDb();
const {q,closePool}=await import('../src/db.js');
const {config}=await import('../src/config.js');
const {setView}=await import('../src/ui/library.js');
const {buildApp}=await import('../src/app.js');
const {createWorkspaceWithOwner,signSession}=await import('../src/auth.js');
const {isPublicPath}=await import('../src/security.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

test('install center has a distinct business manifest, real platform help and no anonymous access to the app',async()=>{
  const client=createBrowser(app);
  assert.equal(isPublicPath('/download'),true);
  for(const path of ['/download/private','/app/start'])assert.equal(isPublicPath(path),false);
  const page=await client.get('/download');
  assert.equal(page.statusCode,200);
  const $=load(page.body);
  assert.equal($('link[rel="manifest"]').length,1);
  assert.equal($('[data-install-prompt][hidden]').length,1);
  assert.equal($('#desktop').length,1);
  assert.equal($('#android').length,1);
  assert.equal($('a[href*="harness"]').length,0);
  assert.equal($('script[src*="android-install"]').length,0);
  const manifest=await client.get($('link[rel="manifest"]').attr('href'));
  assert.equal(manifest.statusCode,200);
  const m=manifest.json();
  assert.deepEqual([m.id,m.start_url,m.scope,m.display],['/app/start','/app/start','/','standalone']);
  for(const i of m.icons)assert.equal((await client.get(i.src)).statusCode,200);
  const start=await client.get(m.start_url);
  assert.equal(start.statusCode,302);
  assert.equal(start.headers.location,'/login?next=%2Fapp%2Fstart');
  assert.ok(load((await client.get('/login')).body)('a[href="/download"]').length);
  const native=await client.get('/download',{'user-agent':'RankHubApp/0.2.0'});
  assert.equal(native.headers.location,'/app/start');
});

test('an installed session resumes onboarding, Classic or ROS and links only to an owned project for model setup',async()=>{
  const {workspaceId,userId}=await createWorkspaceWithOwner({workspaceName:'Install',email:'install@example.org',password:'long-demo-password',plan:'internal'});
  const client=uid=>createBrowser(app,{cookie:'rh_session='+signSession({uid,wid:workspaceId,sv:0,exp:Date.now()+3600000})});
  const owner=client(userId);
  assert.equal((await owner.get('/app/start')).headers.location,'/onboarding');
  const id=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Demo Workspace','')",[workspaceId])).insertId;
  const other=await createWorkspaceWithOwner({workspaceName:'Elsewhere',email:'other@example.org',password:'other-demo-password',plan:'internal'});
  const foreign=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Other private office','')",[other.workspaceId])).insertId;
  for(const [view,prefix,home] of [['classic','','/overview'],['app','/ros','/library']]){
    await setView(workspaceId,userId,view);
    const denied=await owner.get('/app/start?project='+foreign);
    assert.equal(denied.statusCode,404,denied.body.slice(0,120));
    const opened=await owner.get('/app/start?next=https://example.org');
    assert.equal(opened.headers.location,home+'?project='+id);
    const result=await owner.get('/download?project='+id);
    assert.match(result.headers['cache-control'],/no-store/);
    assert.equal(load(result.body)('a[href="'+prefix+'/harness?project='+id+'#models"]').length,1);
    const invalid=await owner.get('/download?project='+foreign);
    assert.doesNotMatch(invalid.body,/Other private office|\/harness\?project=/);
  }
  const member=(await q("INSERT INTO users(workspace_id,email,name,password_hash,role) VALUES (?,'staff@example.org','Member','disabled','member')",[workspaceId])).insertId;
  assert.doesNotMatch((await client(member).get('/download')).body,/\/harness\?project=/);
  const prior=config.harness.tab;
  try{config.harness.tab=false;assert.doesNotMatch((await owner.get('/download')).body,/\/harness\?project=/);}
  finally{config.harness.tab=prior;}
});

test('invitation-only signup has no form or signup action on the installation page',async()=>{
  const prior=config.signupEnabled;
  try{
    config.signupEnabled=false;
    const guest=createBrowser(app);
    const closed=await guest.get('/signup');
    assert.match(closed.body,/invitation only/i);
    assert.equal(load(closed.body)('form[action="/signup"]').length,0);
    assert.equal(load((await guest.get('/download')).body)('a[href="/signup"]').length,0);
  }finally{config.signupEnabled=prior;}
});
