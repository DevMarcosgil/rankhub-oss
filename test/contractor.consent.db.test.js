import { test, before, beforeEach, after, afterEach } from 'node:test';
import { randomUUID, createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { q, one, closePool } = await import('../src/db.js');
const { contractorGoogle } = await import('../src/saas/contractor-google.js');
const { openTokens } = await import('../src/field/gcal-sync.js');
const base='/onboarding/contractor';
const original=contractorGoogle.http;
let app,b,project,wid,uid,cookie,seen,respond,challenge;
const stored=()=>one('SELECT * FROM field_gcal_accounts WHERE workspace_id=? AND project_id=? AND user_id=?',[wid,project,uid]);
const launch=()=>b.post(base+'/google',{project,profile:'1'});
async function begin() {
  const res=await launch();
  assert.equal(res.statusCode,303);
  const u=new URL(res.headers.location);
  challenge=u.searchParams.get('code_challenge');
  const state=u.searchParams.get('state');
  return { url:'/connect/google/callback?state='+encodeURIComponent(state), scope:u.searchParams.get('scope'), u };
}
before(async()=>{ app=await buildApp({logger:false}); });
beforeEach(async()=>{
  await resetTables();
  config.contractorOnboarding=true;
  config.contractorGoogleProfile=true;
  config.google.clientId='fixture-id';
  config.google.clientSecret=randomUUID();
  const owner=await createWorkspaceWithOwner({email:randomUUID()+'@example.com',password:randomUUID(),workspaceName:'Shop',plan:'pro'});
  wid=owner.workspaceId;
  uid=owner.userId;
  await q('UPDATE users SET email_verified_at=NOW() WHERE workspace_id=? AND id=?',[wid,uid]);
  cookie='rh_session='+signSession({uid,wid,sv:0,exp:Date.now()+3600000});
  b=createBrowser(app,{cookie});
  const started=await b.post(base+'/start',{name:'Test business',trade:'roofing',areas:'Lexington'});
  assert.equal(started.statusCode,303);
  project=Number(new URL(started.headers.location,'https://example.com').searchParams.get('project'));
  seen=[];
  respond=null;
  contractorGoogle.http=async(url,opts)=>{
    seen.push(new URL(url).hostname);
    if (respond) return respond(url,opts);
    throw Error('No network expected');
  };
});
afterEach(()=>{ contractorGoogle.http=original; });
after(async()=>{ await app?.close(); await closePool(); });

function allow(attempt, {during,extra={},calendar=true}={}) {
  const secret=randomUUID();
  respond=async(url,opts)=>{
    if (url.includes('oauth2.googleapis.com')) {
      if (during) await during();
      return Response.json({access_token:randomUUID(),refresh_token:secret,scope:attempt.scope,expires_in:3600,...extra});
    }
    if (url.includes('calendarList')) return Response.json({items:calendar?[{id:'work@example.com',summary:'Work',primary:true}]:[]});
    if (url.includes('mybusinessaccountmanagement')) return Response.json({accounts:[{name:'accounts/100'}]});
    throw Error('Unexpected provider');
  };
  return secret;
}
test('private setup has only first-party resources and cannot turn a URL into a verified status', async()=>{
  const page=await b.get(base+'?project='+project+'&google=connected');
  assert.equal(page.statusCode,200);
  assert.doesNotMatch(page.body,/Business Profile access verified|Calendar connected|https:\/\/(?:fonts\.googleapis|cdn\.jsdelivr|unpkg\.)/);
});
test('consent is bound to the initiating browser and consumed on denial without contacting Google',async()=>{
  const a=await begin();
  assert.equal((await createBrowser(app,{cookie}).get(a.url+'&code=other')).statusCode,400);
  assert.match((await b.get(a.url+'&error=access_denied')).headers.location,/google=denied/);
  assert.equal((await b.get(a.url+'&code=replay')).statusCode,400);
  assert.equal(seen.length,0);
});
test('newer attempt wins, PKCE is verified and a successful callback cannot be replayed',async()=>{
  const old=await begin(), current=await begin();
  assert.equal((await b.get(old.url+'&code=old')).statusCode,400);
  assert.equal(seen.length,0);
  assert.equal(current.u.searchParams.get('code_challenge_method'),'S256');
  const secret=allow(current);
  const send=respond;
  let proof;
  respond=async(url,opts)=>{
    if (url.includes('oauth2.googleapis.com')) proof=new URLSearchParams(opts.body).get('code_verifier');
    return send(url,opts);
  };
  assert.match((await b.get(current.url+'&code=ok')).headers.location,/google=connected/);
  assert.equal(createHash('sha256').update(proof).digest('base64url'),challenge);
  const account=await stored();
  assert.equal(openTokens(account).refresh_token,secret);
  assert.ok(!JSON.stringify(account).includes(secret));
  assert.equal(account.sync_enabled,0);
  assert.equal((await b.get(current.url+'&code=replay')).statusCode,400);
  assert.equal(seen.length,3);
});
test('loss of owner membership or Field during consent leaves no connected account',async()=>{
  for (const change of ["UPDATE workspace_members SET role='member' WHERE workspace_id=? AND user_id=?",
      "UPDATE workspace_apps SET status='past_due' WHERE workspace_id=? AND app='field'"]) {
    const a=await begin();
    allow(a,{during:()=>q(change,change.includes('user_id')?[wid,uid]:[wid])});
    const result=await b.get(a.url+'&code=changed');
    assert.doesNotMatch(result.headers.location || '',/google=connected/);
    assert.equal(await stored(),null);
    await q("UPDATE workspace_members SET role='owner' WHERE workspace_id=? AND user_id=?",[wid,uid]);
  }
});
test('superseded exchange cannot replace a newer pending attempt',async()=>{
  const a=await begin();
  let newer;
  allow(a,{during:async()=>{ newer=await begin(); }});
  const first=await b.get(a.url+'&code=early');
  assert.doesNotMatch(first.headers.location || '',/google=connected/);
  assert.equal(await stored(),null);
  allow(newer);
  assert.match((await b.get(newer.url+'&code=later')).headers.location,/google=connected/);
});
test('unrequested permissions, expired refresh tokens and failed calendar reads preserve the previous connection',async()=>{
  const a=await begin();
  const first=allow(a);
  assert.match((await b.get(a.url+'&code=first')).headers.location,/google=connected/);
  for (const options of [{extra:{scope:a.scope+' https://www.googleapis.com/auth/drive'}},{extra:{refresh_token_expires_in:0}},{calendar:false}]) {
    const next=await begin();
    allow(next,options);
    const result=await b.get(next.url+'&code=again');
    assert.doesNotMatch(result.headers.location || '',/google=connected/);
    assert.equal(openTokens(await stored()).refresh_token,first);
  }
});
test('only a verified direct owner can begin consent, even if an earlier session still exists',async()=>{
  await q('UPDATE users SET email_verified_at=NULL WHERE workspace_id=? AND id=?',[wid,uid]);
  assert.equal((await launch()).statusCode,403);
  assert.equal(seen.length,0);
});
