import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { signSession, createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { q, one, closePool } = await import('../src/db.js');
let app;
before(async()=>{ await resetTables(); app = await buildApp({ logger:false }); });
after(async()=>{ await app?.close(); await closePool(); });

const path = '/ros/grow/realty';
const header = 'ListingKey,StandardStatus,ListDate,CloseDate,DaysOnMarket,ListPrice,ClosePrice,Area,AreaLatitude,AreaLongitude,HousingUnits,ListOfficeName,BuyerOfficeName,ListAgentFullName,BuyerAgentFullName';
const expiry = new Date(Date.now()+90*86400000).toISOString().slice(0,10);
const common = { action:'preview', licensed:'1', publicNames:'1', source:'Example MLS',expiresOn:expiry,asOf:'2024-12-31' };
const rows = [
  'r1,Active,2024-12-10,,21,300000,,North Town,38.12345,-85.12345,1000,First Group,,Ana Blue,',
  'r2,Pending,2024-12-11,,4,250000,,North Town,38.12,-85.12,1000,First Group,,,',
  'r3,Closed,2024-11-20,2024-12-18,6,239000,232001.05,North Town,38.12,-85.12,1000,First Group,Elm Realty,Ana Blue,Sam Wells',
  'r4,Closed,2024-11-20,2024-12-25,14,245000,242100,north   town,38.12,-85.12,1000,First Group,Elm Realty,Ana Blue,Sam Wells',
  'r5,Closed,2024-11-01,2024-12-22,9,254000,250000,North Town,38.12,-85.12,1000,East Co,Other Co,Al Brown,',
  'r6,Closed,2023-12-05,2024-01-02,7,100000,99000,North Town,38.12,-85.12,1000,East Co,Elm Realty,Dan Red,Sam Wells',
];
const csv = [header,...rows].join('\n');
async function business(name) {
  const { workspaceId,userId } = await createWorkspaceWithOwner({ email:name+'@example.com',workspaceName:name,password:'test-only-password' });
  await setWorkspaceApps(workspaceId,['seo']);
  const projectId = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')",[workspaceId,name])).insertId;
  const browser = createBrowser(app,{ cookie:'rh_session='+signSession({ uid:userId,wid:workspaceId,sv:0,exp:Date.now()+3600000 }) });
  const url=path+'?project='+projectId+'&month=2024-12';
  const post=body=>browser.post(url+'&format=json',{ project:projectId,...body });
  const read=async()=>{const res=await browser.get(url+'&format=json');assert.equal(res.statusCode,200,res.body.slice(0,110));return res.json();};
  const preview=async (input={})=>{ const res=await post({ ...common,csv,...input });assert.equal(res.statusCode,200,res.body.slice(0,120));return res.json(); };
  const upload=async input=>{ const p=await preview(input);const res=await post({ action:'confirm',token:p.token,confirm:'1' });assert.equal(res.statusCode,200,res.body.slice(0,150)); };
  return {workspaceId,userId,projectId,post,read,browser,url,preview,upload};
}

test('licensed preview is sealed, bound to owner and project, and discloses only allowed aggregates after confirmation',async()=>{
  const a=await business('owner'),b=await business('other');
  const empty=await a.read();
  assert.equal(empty.connected,false);
  const p=await a.preview();
  assert.equal(p.count,6);
  assert.equal((await a.read()).areas.length,0);
  assert.ok(!p.token.includes('North Town'));
  const confirm={action:'confirm',token:p.token,confirm:'1'};
  assert.equal((await b.post(confirm)).statusCode,400);
  assert.equal((await a.post({...confirm,confirm:''})).statusCode,400);
  assert.equal((await a.post(confirm)).statusCode,200);
  assert.equal((await a.post(confirm)).statusCode,409);
  const { readRealtySales } = await import('../src/ros/realty-sales.js');
  const report=await readRealtySales(a,'2024-12');
  assert.equal(report.connected,true);
  assert.deepEqual((await readRealtySales(a,'2025-01')).areas,[]);
  assert.ok(report.authorizedAt);
  assert.equal(report.expiresOn,expiry);
  assert.equal(report.areas.length,1);
  const area=report.areas[0];
  assert.deepEqual([area.lat,area.lon,area.active,area.pending,area.closed,area.stock],[38.12,-85.12,1,1,3,1000]);
  assert.equal(area.medianDays,9);
  assert.equal(area.medianPriceCents,24210000);
  assert.equal(area.turnoverPct,null);
  assert.equal(area.trailingClosed,null);
  assert.deepEqual(area.listLeaders[0],{ name:'Ana Blue',count:2 });
  assert.deepEqual(area.buyOffices[0],{ name:'Elm Realty',count:2 });
  assert.equal((await b.read()).areas.length,0);
  assert.deepEqual((await readRealtySales({ ...a,projectId:b.projectId },'2024-12')).areas,[]);
  assert.equal((await a.post({action:'coverage',month:'2024-12',confirm:'1',version:report.version})).statusCode,200);
  const annual=(await a.read()).areas[0];
  assert.equal(annual.trailingClosed,4);
  assert.equal(annual.turnoverPct,0.4);
  assert.equal(annual.supplyMonths,3);
  const page=await a.browser.get(a.url);
  assert.equal(page.statusCode,200,page.body.slice(0,90));
  assert.match(page.body,/Ana Blue/);
  assert.doesNotMatch(page.body,/r3,Closed/);
  assert.match(page.headers['cache-control'],/no-store/);
});

test('status upserts preserve historical inventory and count each closing once, remove and expiry suppress data',async()=>{
  const a=await business('changes');
  await a.upload();
  const january = { asOf:'2025-01-31',csv:[header,...rows].join('\n').replace('r1,Active','r1,Pending') };
  await a.upload(january);
  await a.upload(january);
  const { readRealtySales }=await import('../src/ros/realty-sales.js');
  assert.equal((await a.read()).areas[0].closed,3);
  assert.equal((await a.read()).areas[0].active,1);
  const jan=await readRealtySales(a,'2025-01');
  assert.equal(jan.areas[0].pending,2);
  assert.equal(jan.areas[0].active,0);
  assert.equal((await a.post({action:'remove',key:'r3',confirm:'1',version:jan.version})).statusCode,200);
  assert.equal((await a.read()).areas[0].closed,2);
  const before=await a.preview();
  await q("UPDATE ros_realty_sources SET expires_on='2020-01-01' WHERE workspace_id=? AND project_id=?",[a.workspaceId,a.projectId]);
  const expired=await a.read();
  assert.equal(expired.expired,true);
  assert.deepEqual(expired.areas,[]);
  assert.doesNotMatch((await a.browser.get(a.url)).body,/Ana Blue/);
  assert.equal((await a.post({action:'disconnect',confirm:'1',version:expired.version})).statusCode,200);
  assert.equal((await a.post({action:'confirm',confirm:'1',token:before.token})).statusCode,409);
  assert.equal((await a.read()).connected,false);
  assert.equal((await one('SELECT COUNT(*) n FROM ros_realty_observations WHERE workspace_id=? AND project_id=?',[a.workspaceId,a.projectId])).n,0);
});

test('reject unauthorized use, extra columns, address and contact data, bad dates, duplicate keys and contradictory records',async()=>{
  const a=await business('reject');
  for(const bad of [{ licensed:'' },{ publicNames:'' },{ expiresOn:'2020-01-01' },{ asOf:'3020-01-01' },
    { csv:csv.replace('ListingKey','UnparsedAddress') },{ csv:csv.replace('AreaLatitude','Latitude') },
    { csv:csv.replace('North Town','123 Main Street') },{ csv:csv.replace('North Town','123 Elm Rd') },
    { csv:csv.replace('Ana Blue','name@example.com') },{ csv:csv.replace('Ana Blue','+15025550121') },
    { csv:csv.replace('2024-12-18','2024-02-31') },{ csv:csv.replace('2024-12-18','2024-09-10') },
    { csv:csv.replace('r2,Pending','r1,Pending') },{ csv:csv.replace('r1,Active','r1,Unknown') },
    { csv:csv.replace('r3,Closed','r3,Pending') },{ csv:csv.replace('300000','12.001') },
    { csv:csv.replace('38.12345','39') },{ csv:csv.replace('38.12345','') }]) {
    assert.equal((await a.post({...common,csv,...bad})).statusCode,400,JSON.stringify(bad).slice(0,60));
  }
  const simple='ListingKey,StandardStatus,ListDate,Area\nZ1,Active,2024-12-07,40507';
  await a.upload({csv:simple,publicNames:''});
  const row=(await a.read()).areas[0];
  assert.equal(row.lat,null);
  assert.equal(row.stock,null);
  assert.deepEqual(row.listLeaders,[]);
  const tmpl=await a.browser.get(a.url+'&format=template');
  assert.equal(tmpl.body.trim(),header);
  assert.equal((await a.browser.get(a.url+'&format=json&month=2025-20')).statusCode,400);
});

test('CSRF, workspace ownership, direct session and active SEO grant are required',async()=>{
  const a=await business('guard'), b=await business('observer');
  assert.equal((await b.browser.get(a.url)).statusCode,404);
  const missing=await app.inject({method:'POST',url:a.url,headers:{cookie:a.browser.cookie()},payload:{...common,csv,project:a.projectId}});
  assert.equal(missing.statusCode,403);
  await setWorkspaceApps(a.workspaceId,['seo'],{status:'canceled'});
  assert.equal((await a.browser.get(a.url)).statusCode,403);
  await q("UPDATE users SET role='admin' WHERE workspace_id=? AND id=?",[b.workspaceId,b.userId]);
  assert.equal((await b.post({...common,csv})).statusCode,403);
  assert.equal((await b.browser.get(b.url)).statusCode,403);
});

test('annual figures need stock and coverage; batches cannot revise newer inventory or share inconsistent centroids',async()=>{
  const a=await business('coverage');
  const small='ListingKey,StandardStatus,ListDate,CloseDate,Area,AreaLatitude,AreaLongitude\nX,Closed,2024-11-01,2024-12-01,Brook Valley,38.123,-82.345';
  await a.upload({csv:small});
  const before=await a.read();
  assert.equal((await a.post({action:'coverage',month:'2025-01',version:before.version,confirm:'1'})).statusCode,409);
  assert.equal((await a.post({action:'coverage',month:'2024-12',version:before.version,confirm:'1'})).statusCode,200);
  const annual=(await a.read()).areas[0];
  assert.equal(annual.trailingClosed,null);
  assert.equal(annual.turnoverPct,null);
  const commit=async input=>a.post({ action:'confirm',confirm:'1',token:(await a.preview(input)).token });
  assert.equal((await commit({csv:small,asOf:'2024-12-30'})).statusCode,409);
  assert.equal((await commit({csv:small.replace('X,Closed','Y,Closed').replace('38.123','22')})).statusCode,409);
  assert.equal((await a.read()).areas[0].closed,1);
  await a.upload({csv:small});
  assert.equal((await a.read()).coverage,false);
  assert.equal((await a.post({ ...common,csv:small.replace('Brook Valley','1234 Short Loop') })).statusCode,400);
  assert.equal((await a.post({ ...common,csv:small.replace('Brook Valley','1234 Elm') })).statusCode,400);
});
