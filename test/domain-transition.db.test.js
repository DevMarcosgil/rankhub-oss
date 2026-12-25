import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
process.env.VERTICAL_AGENT_LANDING = '1';
process.env.VERTICAL_AGENT_HOME = '1';
process.env.VERTICAL_AGENT_REDIRECT = '1';
process.env.APP_COMMIT = 'e'.repeat(40);
process.env.APP_URL = 'https://verticalagent.app';
const ok = await dbAvailable();
const {config} = await import('../src/config.js');
const {buildApp} = await import('../src/app.js');
const {createWorkspaceWithOwner,signSession} = await import('../src/auth.js');
const {closePool} = await import('../src/db.js');
const {auditDomainCutover} = await import('../src/platform/domain-cutover.js');
const old = 'ops.example.com';
const target = 'verticalagent.app';
const receipt = { commit:process.env.APP_COMMIT, origin:process.env.APP_URL, verifiedAt:new Date().toISOString(),
  home:true, tls:true, oauth:true, cookies:true, ios:true, boards:true, health:true, migrations:true, expectedMigrations:469, facility:true, callbacks:true, releaseApproved:true };
let app, session;
const get = (host,url='/',headers={},method='GET')=>app.inject({method,url,headers:{host,...headers}});
before(async()=>{
  assert.ok(ok);
  await resetTables();
  app=await buildApp({logger:false});
  const o = await createWorkspaceWithOwner({ email:'operator@example.com',password:'longenough123',workspaceName:'Domain fixture' });
  session = 'rh_session='+signSession({uid:o.userId,wid:o.workspaceId,sv:0,exp:Date.now()+3600000});
});
after(async()=>{ await app?.close(); await closePool(); });
test('non-booleans and unapproved domains cannot give false readiness',()=>{
  const settings={sslValid:'false',oauthCallbacksUpdated:'1',cookieDomainUpdated:'true',iosAssociatedDomainsUpdated:[]};
  assert.equal(auditDomainCutover(settings).ready,false);
  assert.throws(()=>auditDomainCutover({targetDomain:'verticalagent.app@invalid.example'}));
});
test('target starts with a guest home and old site remains available without a release receipt',async()=>{
  const res=await get(target);
  assert.equal(res.statusCode,200);
  assert.match(res.body,/data-launch-brief/);
  assert.match(res.headers['cache-control'],/no-store/);
  assert.equal((await get(old)).statusCode,200);
  config.verticalAgentHome=false;
  try {assert.doesNotMatch((await get(target)).body,/data-launch-brief/);} finally {config.verticalAgentHome=true;}
});
test('no guest transfer without recent, exact release evidence including customer and facility tests',async()=>{
  for(const delta of [{commit:'a'.repeat(40)},{verifiedAt:'bad'},{verifiedAt:new Date(Date.now()-86400000).toISOString()},
    {verifiedAt:new Date(Date.now()+50000).toISOString()},{origin:'https://other.example'},{home:false},{boards:'yes'},{facility:false},{releaseApproved:false}]){
    config.domainHomeReceipt=JSON.stringify({...receipt,...delta});
    assert.equal((await get(old)).statusCode,200);
  }
});
test('301 is fixed to guest homepage only and can be disabled without moving sessions',async t=>{
  let ready = false;
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(opts.redirect,'error');
    assert.ok(['https://verticalagent.app/','https://verticalagent.app/healthz'].includes(url));
    if (!ready) return Response.redirect('https://ops.example.com/');
    return url.endsWith('/') ? new Response('<main data-launch-brief><script src="/static/launch-brief.js"></script></main>',{headers:{'content-type':'text/html'}})
      : Response.json({ok:true,db:true,worker:{healthy:true},commit:'eeeeeee',migrations:469});
  });
  config.domainHomeReceipt=JSON.stringify(receipt);
  try {
    assert.equal((await get(old)).statusCode,200);
    ready = true;
    for(const method of ['GET','HEAD']){
      const r=await get(old,'/',{},method);
      assert.equal(r.statusCode,301);
      assert.equal(r.headers.location,'https://verticalagent.app/');
      assert.match(r.headers['cache-control'],/no-store/);
    }
    for(const h of [old,target]){
      const member=await get(h,'/',{cookie:session});
      assert.equal(member.statusCode,302);
      assert.match(member.headers.location,/^\/(?:library|overview)$/);
    }
    for(const r of [await get(old,'/?code=example'),await get(old,'/login'),await get(old,'/healthz'),
      await get(old,'/',{cookie:'keep=1'}),await get(old,'/',{'user-agent':'RankHubApp/1.0'}),
      await get(old,'/',{},'POST'),await get('other.example','/',{'x-forwarded-host':old}),
      await get('facility.example.com'),await get('acmeroofing.example')]){
      assert.notEqual(r.statusCode,301);
      assert.notEqual(r.headers.location,'https://verticalagent.app/');
    }
    config.verticalAgentRedirect=false;
    assert.equal((await get(old)).statusCode,200);
  } finally {config.domainHomeReceipt='';}
});
