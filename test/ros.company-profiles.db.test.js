import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, web, owner, project, sibling, foreign, outsider;
const path = '/ros/grow/companies';
const url = (id = project) => path + '?project=' + id;
const read = async (id = project) => {
  const res = await web.get(url(id) + '&format=json');
  assert.equal(res.statusCode, 200, res.body.slice(0, 180));
  return res.json();
};
const post = input => web.post(url() + '&format=json', input);
const cookie = user => 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 });
before(async () => {
  await resetTables();
  const signup = async name => {
    const user = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    return user;
  };
  owner = await signup('fixturecompany');
  outsider = await signup('another');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'Canyon');
  sibling = await add(owner, 'Shop');
  foreign = await add(outsider, 'Other');
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: cookie(owner) });
});
after(async () => { await app?.close(); await closePool(); });
const domain='summitsample.com';
const entry={action:'add',domain,kind:'identity',label:'Legal form',value:'Public business LLC',source:'State registry',url:'https://example.com/filings',observedOn:'2026-02-02'};
const profile=async(id=project)=> (await web.get(url(id)+'&format=json&domain='+domain)).json();
test('no paid refresh to inspect a company, attributable facts are isolated from sibling projects',async()=>{
  assert.equal((await web.get(url())).statusCode,200);
  assert.equal((await web.get(url(foreign))).statusCode,404);
  assert.equal((await post({...entry,project_id:sibling})).statusCode,404);
  assert.equal((await post({...entry,domain:'127.0.0.1'})).statusCode,400);
  assert.equal((await post({...entry,url:'javascript:alert(1)'})).statusCode,400);
  assert.equal((await post({...entry,url:'https://127.0.0.1/home'})).statusCode,400);
  assert.equal((await post({...entry,observedOn:'2026-02-30'})).statusCode,400);
  assert.equal((await post(entry)).statusCode,200);
  assert.equal((await profile()).facts[0].value,entry.value);
  assert.equal((await profile(sibling)).facts.length,0);
  assert.equal((await one('SELECT count(*) AS n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
});
test('officer cards require publication review, cannot store contact records, and are removable',async()=>{
  const role={...entry,kind:'team',label:'Managing director',value:'Rowan Sample',url:'https://summitsample.com/leadership'};
  assert.equal((await post(role)).statusCode,400);
  assert.equal((await post({...role,publicRole:'yes',value:'rowan@example.org'})).statusCode,400);
  assert.equal((await post({...role,publicRole:'yes',url:'https://random.org/'})).statusCode,400);
  const r=await post({...role,publicRole:'yes'});
  assert.equal(r.statusCode,200,r.body.slice(0,180));
  assert.match((await web.get(url()+'&domain='+domain)).body,/Rowan Sample/);
  const del={action:'remove',domain,id:r.json().id};
  assert.equal((await web.post(url(sibling)+'&format=json',del)).statusCode,404);
  assert.equal((await post(del)).statusCode,200);
  assert.doesNotMatch((await web.get(url()+'&domain='+domain)).body,/Rowan Sample/);
});
test('office region points are rounded, permit lookup requires human authorization and stores aggregate rows only',async()=>{
  const office={...entry,kind:'offices',label:'Office market',value:'Chicago',lat:41.882222,lon:-87.623333,publicOffice:'yes'};
  assert.equal((await post(office)).statusCode,200);
  const map=()=>web.get('/ros/grow/territories?project='+project+'&format=json&month=2026-02');
  const data=(await map()).json();
  assert.equal(data.companies.offices[0].lat,41.88);
  assert.doesNotMatch(JSON.stringify(data.companies),/882222/);
  const lookup={action:'permits',domain,city:'chicago',company:'Public business LLC',month:'2026-02'};
  assert.equal((await post(lookup)).statusCode,400);
  const {profileServices}=await import('../src/ros/company-profiles.js');
  const original=profileServices.permits;
  try {
    profileServices.permits=async()=>[{kind:'permits',label:'2026-02 · Repairs',value:'4 permits',source:'City of Chicago',url:'https://data.cityofchicago.org',observedOn:'2026-03-01',zone:'Loop',count:4,lat:41.88,lon:-87.63}];
    assert.equal((await post({...lookup,confirm:'yes'})).statusCode,200);
    assert.equal((await post({...lookup,confirm:'yes'})).statusCode,200);
    assert.equal((await map()).json().companies.permits.length,1);
    assert.equal((await map()).json().companies.permits[0].count,4);
    assert.equal((await web.get(url()+'&domain='+domain)).statusCode,200);
  } finally {profileServices.permits=original;}
  await setWorkspaceApps(owner.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await post(entry)).statusCode,403);
  assert.equal((await web.get(url())).statusCode,403);
});
