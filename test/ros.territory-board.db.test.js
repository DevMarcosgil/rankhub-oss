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
const path = '/ros/grow/territories';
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
  owner = await signup('atlas');
  outsider = await signup('another');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'BlueOak');
  sibling = await add(owner, 'Shop');
  foreign = await add(outsider, 'Other');
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: cookie(owner) });
});
after(async () => { await app?.close(); await closePool(); });

const area={action:'claim',name:'Highlands',lat:38.23,lon:-85.72,radiusKm:6};
const month=new Date().toISOString().slice(0,7);
const places=[
 [38.237,-85.72],[38.226,-85.734],[38.245,-85.74],[38.23,-85.71],[38.216,-85.708],
 [38.225,-85.72],[38.215,-85.73],[38.217,-85.741],[38.23,-85.744],
];
test('owner chooses a city without a domain or paid refresh, guarded against duplicates and cross-project reads',async()=>{
 assert.equal((await read()).areas.length,0);
 assert.equal((await web.get(url(foreign))).statusCode,404);
 assert.equal((await post({...area,lat:89})).statusCode,400);
 assert.equal((await post({...area,lon:''})).statusCode,400);
 assert.equal((await post({...area,radiusKm:0})).statusCode,400);
 assert.equal((await post({...area,project:sibling})).statusCode,404);
 assert.equal((await post(area)).statusCode,200);
 assert.equal((await post(area)).statusCode,409);
 assert.equal((await read()).areas[0].tier,'unknown');
 assert.equal((await read(sibling)).areas.length,0);
});
test('point evidence, filters and job heat stay scoped and hide customer records',async()=>{
 const cells=places.map(([lat,lon],i)=>({lat,lon,position:i<6?1:5,top:[
    {rank:i<6?2:1,title:'Summit Roofing',domain:'summit.example'},
    {rank:3,title:'Slate and Co',domain:'slate.example'}
 ]}));
 for(const term of ['Roof repair','Gutters']) {
    await q('INSERT INTO map_rank_runs (project_id,keyword,grid,cost) VALUES (?,?,?,0)',[project,term,JSON.stringify({cells:[...cells,{note:'quota'}]})]);
 }
 await q('INSERT INTO map_rank_runs (project_id,keyword,grid,cost) VALUES (?,?,?,0)',[sibling,'private test',JSON.stringify({cells})]);
 for(const i of [1,2,3]) {
   await q("INSERT INTO field_jobs (workspace_id,project_id,job_code,lat,lng,address,date_completed) VALUES (?,?,?,38.231456,-85.724567,'Do not share',CURDATE())",[owner.workspaceId,project,'job-'+i]);
 }
 const data=await read();
 assert.equal(data.areas[0].jobs,3);
 assert.equal(data.areas[0].leads,2);
 assert.equal(data.areas[0].rivals[0].first,6);
 assert.equal(data.points.length,9);
 assert.equal(data.diagnostics.failed,2);
 assert.doesNotMatch(JSON.stringify(data),/Do not share|231456|724567|private test/);
 assert.equal((await web.get(url()+'&format=json&month='+month+'&term=Gutters')).json().areas[0].measurements,9);
 assert.equal((await web.get(url()+'&format=json&month=2026-13')).statusCode,400);
 assert.equal((await web.get(url())).statusCode,200);
 assert.equal((await one('SELECT count(*) AS n FROM usage_ledger WHERE workspace_id=?',[owner.workspaceId])).n,0);
});
test('time-boxed experiments have a frozen baseline, one decision and a review log',async()=>{
 const id=(await read()).areas[0].id;
 const input={action:'plan',id,owner:'Casey',hypothesis:'Compare service page title',stopRule:'No increase in calls',budget:'150.50',days:14,goal:'7'};
 assert.equal((await post({...input,budget:'0.001'})).statusCode,400);
 assert.equal((await post({...input,goal:'-1'})).statusCode,400);
 assert.equal((await web.post(url(sibling)+'&format=json',input)).statusCode,404);
 const replies=await Promise.all([post(input),post(input)]);
 assert.deepEqual(replies.map(r=>r.statusCode).sort(),[200,409]);
 const campaign=(await read()).areas[0].turns[0];
 assert.equal(campaign.budgetCents,15050);
 assert.equal(campaign.baseline.first,12);
 assert.equal((await post({action:'archive',id})).statusCode,409);
 const review={action:'review',id,turn:campaign.id,outcome:'adjust',lesson:'Test in just one area',actual:'75.10',qualified:4};
 assert.equal((await post(review)).statusCode,200);
 assert.equal((await post(review)).statusCode,409);
 assert.equal((await read()).areas[0].turns[0].actualCents,7510);
 assert.equal((await post({action:'archive',id})).statusCode,200);
 assert.equal((await read()).areas.length,0);
 assert.equal((await post({action:'restore',id})).statusCode,200);
 assert.equal((await read()).areas[0].turns.length,1);
});
test('revoking Field leaves an SEO board with no job or resource data',async()=>{
 await setWorkspaceApps(owner.workspaceId,['field'],{status:'canceled'});
 const data=await read();
 assert.equal(data.areas[0].jobs,null);
 assert.equal(data.jobs,null);
 assert.equal(data.areas[0].resources,null);
});
