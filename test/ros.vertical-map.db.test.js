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


test('the same map switches business models without mixing job or licensed sales data',async()=>{
 const a=await business('agentnorth');
 const b=await business('agentwest');
 const home='/ros/grow/territories?project='+a.projectId+'&month=2024-12';
 const map=home+'&vertical=realty';
 const json=async()=> (await a.browser.get(map+'&format=json')).json();
 assert.match((await a.browser.get(home)).body,/Real estate sales/);
 assert.equal((await json()).connected,false);
 assert.equal((await b.browser.get(map)).statusCode,404);
 await a.upload();
 const first=await json();
 assert.equal(first.areas.length,1);
 assert.equal(first.areas[0].turnoverPct,null);
 assert.equal(first.areas[0].listLeaders[0].name,'Ana Blue');
 assert.equal(first.areas[0].buyOffices[0].name,'Elm Realty');
 assert.equal(first.areas[0].closed,3);
 assert.equal(first.areas[0].opportunity,false);
 assert.equal((await a.post({action:'coverage',month:'2024-12',confirm:'1',version:first.version})).statusCode,200);
 const marked=await json();
 assert.equal(marked.areas[0].turnoverPct,0.4);
 assert.equal(marked.areas[0].history.length,12);
 assert.deepEqual(marked.areas[0].history.map(h=>h.closed),[1,0,0,0,0,0,0,0,0,0,0,3]);
 assert.equal(marked.areas[0].history[11].month,"2024-12");
 assert.equal(first.areas[0].history[1].closed,null);
 const page=await a.browser.get(map);
 assert.equal(page.statusCode,200,page.body.slice(0,200));
 assert.match(page.body,/Ana Blue/);
 assert.match(page.body,/Elm Realty/);
 assert.match(page.body,/Home services/);
 assert.doesNotMatch(page.body,/38\.12345|ListingKey/);
 assert.doesNotMatch((await a.browser.get(home)).body,/Ana Blue|Elm Realty/);
 assert.equal((await a.browser.get(map+'&month=2024-13')).statusCode,400);
 await q("UPDATE ros_realty_sources SET expires_on='2020-01-01' WHERE workspace_id=? AND project_id=?",[a.workspaceId,a.projectId]);
 assert.equal((await json()).expired,true);
 assert.doesNotMatch((await a.browser.get(map)).body,/Ana Blue/);
});
