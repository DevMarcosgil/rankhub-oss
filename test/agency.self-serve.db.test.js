import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createBrowser,resetTables,dbAvailable} from './helpers.js';
process.env.AGENCY_SELF_SERVE='1';
process.env.PUBLIC_TRUST_CENTER='1';
const ok=await dbAvailable();
const {tenant,addUser}=await import('./agency.helpers.js');
const {buildApp}=await import('../src/app.js');
const {config}=await import('../src/config.js');
const {one,q,closePool}=await import('../src/db.js');
const {brandFor,brandForHost}=await import('../src/agency/core.js');
let app,a,guest;
const activate={confirm:'yes',brand_name:'Atlas Sample',support_email:'help@example.com',primary_color:'#175455'};
before(async()=>{
  assert.ok(ok);
  await resetTables();
  app=await buildApp({logger:false});
  guest=createBrowser(app);
  a=await tenant(app,'owner@example.com');
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?',[a.workspaceId,a.userId]);
});
after(async()=>{await app?.close();await closePool();});
test('flag off preserves prior agency and trust routes without extra public path access',async()=>{
  config.agencySelfServe=false;
  config.publicTrustCenter=false;
  const dark=await buildApp({logger:false});
  try {
    const d=createBrowser(dark);
    assert.doesNotMatch((await d.get('/trust')).body,/Draft for review/);
    assert.notEqual((await d.get('/trust/dpa')).statusCode,200);
    assert.doesNotMatch((await a.b.get('/agency')).body,/agency\/setup/);
  } finally {await dark.close();config.agencySelfServe=true;config.publicTrustCenter=true;}
});
test('public trust documents disclose draft status and never render opaque platform or workspace data',async()=>{
  for(const path of ['/trust','/trust/terms','/trust/dpa']){
    const res=await guest.get(path);
    assert.equal(res.statusCode,200);
    assert.match(res.body,/href="\/status"/);
    assert.match(res.headers['cache-control'],/no-store/);
    assert.doesNotMatch(res.body,/NEEDS YOUR WORDING|owner@example.com|platform_access_events/);
    if(path!=='/trust') assert.match(res.body,/Draft for review/i);
  }
  config.trustDocuments=JSON.stringify({terms:{approved:true,version:'v3',text:'Approved sample <script>bad()</script>'}});
  try {
    const body=(await guest.get('/trust/terms')).body;
    assert.match(body,/Approved sample &lt;script/);
    assert.doesNotMatch(body,/<script>bad|Draft for review/i);
    assert.match((await guest.get('/trust/dpa')).body,/Draft for review/i);
  } finally {config.trustDocuments='';}
});
test('activation requires a verified owner and an exact paid agency grant, with CSRF and readback',async()=>{
  const wid=a.workspaceId;
  const admin=await addUser(app,wid,'admin@example.com','admin');
  assert.equal((await admin.post('/agency/enable',activate)).statusCode,403);
  assert.equal((await admin.b.get('/agency/setup')).statusCode,403);
  assert.equal((await a.post('/agency/enable',activate)).statusCode,402);
  await q("INSERT INTO billing_accounts (workspace_id,provider,customer_id,active_subscription_id) VALUES (?,'stripe','cus_sample','sub_sample')",[wid]);
  await q("INSERT INTO billing_subscriptions (workspace_id,provider,customer_id,subscription_id,status,plan,last_event_id,last_event_at,current_period_end) VALUES (?,'stripe','cus_sample','sub_sample','active','agency','evt_sample',NOW(),NOW()+INTERVAL 1 MONTH)",[wid]);
  await q("INSERT INTO workspace_apps (workspace_id,app,status,source,provider,subscription_id) VALUES (?,'crm','active','billing','stripe','sub_wrong') ON DUPLICATE KEY UPDATE status='active',source='billing',provider='stripe',subscription_id='sub_wrong'",[wid]);
  assert.equal((await a.post('/agency/enable',activate)).statusCode,402);
  await q("UPDATE workspace_apps SET subscription_id='sub_sample' WHERE workspace_id=? AND app='crm'",[wid]);
  assert.equal((await a.post('/agency/enable',{...activate,confirm:'no'})).statusCode,400);
  const setup=await a.b.get('/agency/setup');
  assert.equal(setup.statusCode,200);
  assert.match(setup.body,/name="_csrf"/);
  const res=await Promise.all([a.post('/agency/enable',activate),a.post('/agency/enable',activate)]);
  assert.deepEqual(res.map(r=>r.statusCode).sort(),[200,409]);
  assert.equal((await one('SELECT brand_name FROM agency_brand WHERE workspace_id=?',[wid])).brand_name,activate.brand_name);
  assert.equal((await one("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND project_id=0 AND action='agency.activated'",[wid])).n,1);
  assert.equal((await brandFor(wid)).brand_name,activate.brand_name);
  await q("INSERT INTO workspace_domains (workspace_id,domain,purpose,verify_token,verified_at) VALUES (?,'portal.example','app',REPEAT('x',32),NOW())",[wid]);
  assert.equal((await brandForHost('portal.example')).brand_name,activate.brand_name);
});
test('owner activity includes only scoped actions, never free text from operator records',async()=>{
  const other=await tenant(app,'elsewhere@example.com');
  for(const [wid,pid,action] of [[a.workspaceId,0,'security.platform.access'],[other.workspaceId,0,'security.support.enter'],[a.workspaceId,a.projectId,'security.support.enter']]){
    await q('INSERT INTO crm_activity(workspace_id,project_id,actor_id,action,detail) VALUES(?,?,?,?,?)',[wid,pid,a.userId,action,'PRIVATE-NOTE']);
  }
  const page=await a.b.get('/agency/setup?workspace_id='+other.workspaceId);
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Platform access changed/);
  assert.match(page.body,/Agency activated/);
  assert.match(page.body,/Atlas Sample/);
  assert.doesNotMatch(page.body,/PRIVATE-NOTE|Support visit started/);
});
test('expired billing, support pauses and plan downgrades cannot keep a cached brand or write through older routes',async()=>{
  const wid=a.workspaceId;
  async function denied(){
    assert.equal(await brandFor(wid),null);
    assert.equal(await brandForHost('portal.example'),null);
    assert.equal((await a.get('/agency')).statusCode,402);
    assert.equal((await a.post('/agency/brand',{brand_name:'Blocked'})).statusCode,402);
    assert.equal((await one('SELECT brand_name FROM agency_brand WHERE workspace_id=?',[wid])).brand_name,activate.brand_name);
  }
  await q("UPDATE billing_subscriptions SET current_period_end=NOW()-INTERVAL 1 DAY WHERE workspace_id=?",[wid]);
  await denied();
  await q("UPDATE billing_subscriptions SET current_period_end=NOW()+INTERVAL 1 DAY WHERE workspace_id=?",[wid]);
  await q("INSERT INTO platform_app_overrides(workspace_id,app,decision,expires_at) VALUES (?,'crm','pause',NOW()+INTERVAL 1 DAY)",[wid]);
  await denied();
  await q("UPDATE platform_app_overrides SET decision='allow' WHERE workspace_id=? AND app='crm'",[wid]);
  await q("UPDATE workspaces SET plan='free' WHERE id=?",[wid]);
  await denied();
});

test('only explicit evidence yields operational status or an approved document',async()=>{
  const {publicService,reviewedDocument}=await import('../src/launch/public-trust.js');
  const valid={ok:true,db:true,worker:{healthy:true},queue:{failed_recent:0}};
  assert.equal(publicService(valid),'Operational');
  assert.equal(publicService({...valid,queue:null}),'Unknown');
  assert.equal(publicService({...valid,queue:{failed_recent:null}}),'Unknown');
  assert.equal(publicService({...valid,worker:{healthy:false}}),'Degraded');
  assert.equal(publicService({...valid,queue:{failed_recent:1}}),'Degraded');
  assert.equal(publicService({...valid,db:false}),'Unavailable');
  for(const raw of ['','{',JSON.stringify({dpa:{approved:'true',version:'v1',text:'unreviewed'}}),
    JSON.stringify({dpa:{approved:true,text:'unversioned'}})]) assert.equal(reviewedDocument('dpa',raw),null);
});

test('support and impersonation cannot activate and verified membership cannot be assumed',async()=>{
  const {operator}=await import('../src/agency/self-serve.js');
  const auth={kind:'session',user:a.user,workspace:{id:a.workspaceId}};
  for (const prop of ['internal','impersonator','support']) {
    await assert.rejects(operator({...auth,[prop]:true},true),e=>e.status===403);
  }
  const internal=await tenant(app,'internal@example.com',{plan:'internal'});
  const params=[internal.workspaceId,internal.userId];
  await q('UPDATE users SET email_verified_at=NULL WHERE workspace_id=? AND id=?',params);
  assert.equal((await internal.post('/agency/enable',activate)).statusCode,403);
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?',params);
  await q("UPDATE workspace_members SET role='admin' WHERE workspace_id=? AND user_id=?",params);
  assert.equal((await internal.post('/agency/enable',activate)).statusCode,403);
  assert.equal((await one('SELECT is_agency FROM workspaces WHERE id=?',[internal.workspaceId])).is_agency,0);
});
