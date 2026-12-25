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
const post = input => web.post(url() + '&format=json', input);
const cookie = user => 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 });
before(async () => {
  await resetTables();
  const signup = async name => {
    const user = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    return user;
  };
  owner = await signup('fixturemetrics');
  outsider = await signup('othermetrics');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'Canyon');
  sibling = await add(owner, 'Shop');
  foreign = await add(outsider, 'Other');
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: cookie(owner) });
});
after(async () => { await app?.close(); await closePool(); });
const domain='builder-sample.org';
const today='2026-03-29';
const profile=async (month='2026-03', id=project, extra='')=>{
  const r=await web.get(url(id)+'&domain='+domain+'&format=json&month='+month+extra);
  assert.equal(r.statusCode,200,r.body.slice(0,220));
  return r.json();
};
const ok=async(input)=>{
  const r=await post(input);
  assert.equal(r.statusCode,200,r.body.slice(0,220));
  return r.json();
};
const measure={action:'measure',domain,metric:'reviews',channel:'Google',market:'Louisville, KY',value:'70',
  observedOn:today,source:'Licensed listing index',url:'https://provider.org/listings/sample',confirm:'yes'};
const permits={action:'permitFile',domain,company:'Sample Contractors LLC',basis:'issued',source:'Authorized city compilation',
  url:'https://provider.org/data/construction',version:'2026 April',observedOn:'2026-04-01',confirm:'yes',
  csv:'city,month,trade,count\r\nlouisville,2026-02,roofing,2\r\nlouisville,2026-03,roofing,5\r\nlexington,2026-03,electrical,0'};
test('preview and apply city aggregates with one explicit authorization, exact company and whole-file rollback',async()=>{
  const preview=await ok({...permits,action:'previewPermits'});
  assert.equal(preview.batches.length,3);
  assert.equal((await profile()).batches.length,0);
  for(const invalid of [{confirm:''},{company:'Rowan Example'},{url:'https://provider.org?access_token=hush'},
    {csv:permits.csv+'\nlouisville,2026-02,roofing,1'},{csv:permits.csv+'\nlouisville,2026-05,roofing,4'},
    {csv:permits.csv+'\nunknown,2026-02,roofing,3'},{csv:permits.csv.replace('trade','address')},
    {csv:permits.csv.replace('roofing','123 West Street')},{csv:permits.csv.replace('roofing,2','roofing,-1')}]){
    assert.equal((await post({...permits,...invalid})).statusCode,400);
  }
  assert.equal((await profile()).batches.length,0);
  assert.equal((await ok(permits)).imported,3);
  assert.equal((await post({...permits,csv:permits.csv+'\nnashville,2026-03,roofing,1'})).statusCode,409);
  const data=await profile();
  assert.equal(data.batches.length,3);
  const row=data.current.permits.find(p=>p.city==='Louisville, KY');
  assert.deepEqual([row.count,row.previous,row.delta,row.basis],[5,2,3,'issued']);
  const zero=data.current.permits.find(p=>p.city==='Lexington, KY');
  assert.deepEqual([zero.count,zero.previous,zero.delta],[0,null,null]);
  const map=(await web.get('/ros/grow/territories?project='+project+'&format=json&month=2026-03')).json();
  assert.equal(map.companies.permits.length,1);
  assert.equal(map.companies.permits[0].zone,'Louisville, KY');
  assert.equal(map.companies.permits[0].version,permits.version);
  assert.equal((await profile('2026-03',sibling)).batches.length,0);
  await ok({...permits,replace:'yes',basis:'active',csv:'city,month,trade,count\nlouisville,2026-03,roofing,6'});
  const changed=(await profile()).current.permits.find(p=>p.city==='Louisville, KY');
  assert.equal(changed.delta,null);
  assert.equal(changed.basis,'active');
});
test('numeric observations retain provenance and zero, compare like sources only and isolate projects',async()=>{
  for(const bad of [{confirm:''},{metric:'invoices'},{metric:'rating',value:5.01},{value:-1},{value:'2e3'},
    {metric:'reviews',value:'1.5'},{market:'123 Main Street'},{url:'https://api.example.org?%74oken=secret'}]){
    assert.equal((await post({...measure,...bad})).statusCode,400);
  }
  const past={...measure,value:0,observedOn:'2026-02-28'};
  await ok(past);
  await ok({...past,value:'99',market:'Lexington, KY'});
  await ok({...past,value:'55',channel:'Yelp'});
  await ok({...past,value:'44',source:'Different provider'});
  await ok({...measure,value:'20',observedOn:'2026-03-10'});
  await ok(measure);
  await ok({...measure,value:71});
  await ok({...measure,domain:'other-builder.org',value:80});
  const data=await profile('2026-03',project,'&peer=other-builder.org');
  const current=data.current.metrics.find(m=>m.label==='Review count');
  assert.deepEqual([current.value,current.previous,current.delta,current.peer],[71,0,71,80]);
  assert.equal(current.observedOn,today);
  assert.equal(current.url,measure.url);
  assert.equal(current.previousOn,past.observedOn);
  const siblingData=await profile('2026-03',sibling);
  assert.equal(siblingData.current.metrics.length,0);
  assert.equal((await web.get(url(foreign)+'&format=json&domain='+domain)).statusCode,404);
  assert.equal((await web.get(url()+'&domain='+domain+'&format=json&month=2026-13')).statusCode,400);
});
test('role cards require exact company pages, licensed BBB access is explicit, registry and ad checks are dated',async()=>{
  const entry={action:'add',domain,kind:'team',label:'General manager',value:'Rowan Sample',source:'Company website',url:'https://'+domain+'/about',observedOn:today,publicRole:'yes',department:'Operations'};
  for(const bad of [{publicRole:''},{value:'name@personal.example'},{department:'Home address'},{url:'https://'+domain+'/about#key=secret'}]){
    assert.equal((await post({...entry,...bad})).statusCode,400);
  }
  const role=await ok(entry);
  const bbb={...measure,metric:'bbb_grade',channel:'BBB',value:'A+',source:'BBB',url:'https://www.bbb.org/company'};
  assert.equal((await post(bbb)).statusCode,400);
  assert.equal((await post({...entry,kind:'other',source:'BBB',url:bbb.url})).statusCode,400);
  assert.equal((await post({...bbb,permission:'yes',rights:'Business use license',value:'A++'})).statusCode,400);
  await ok({...bbb,permission:'yes',rights:'Business use license'});
  await ok({...measure,metric:'registration',channel:'State registry',value:'Active'});
  await ok({...measure,metric:'ads',channel:'Meta',value:'7'});
  const data=await profile();
  assert.equal(data.current.roles,1);
  assert.equal(data.roles[0].department,'Operations');
  assert.ok(data.facts.some(f=>f.value==='A+'&&f.rights==='Business use license'));
  assert.ok(data.facts.some(f=>f.value==='Active'&&f.kind==='identity'));
  assert.ok(data.current.metrics.some(m=>m.channel==='Meta'&&m.value===7));
  const {companyBoard}=await import('../src/ros/company-profiles.js');
  const scope={...owner,projectId:project};
  const board=await companyBoard(scope,'2026-03');
  assert.equal(board.companies.find(c=>c.domain===domain).roles,1);
  assert.doesNotMatch(JSON.stringify(board),/Rowan|General manager|Business use license/);
  await assert.rejects(companyBoard({...scope,projectId:foreign},'2026-03'),{statusCode:404});
  assert.equal((await companyBoard(scope,'2026-02')).companies.find(c=>c.domain===domain).roles,0);
  await ok({action:'remove',id:role.id,domain});
  assert.equal((await profile()).current.roles,0);
});
test('saved third-party domain metrics automatically contribute to historical views, with no network request',async()=>{
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_etv,organic_count,paid_etv) VALUES (?,?,'2026-02',11,50,2),(?,?,'2026-03',12,53,0),(?,?,'2026-03',99999,99999,99999)",
    [project,domain,project,domain,sibling,domain]);
  await q("INSERT INTO backlink_snapshots(workspace_id,project_id,domain,domains_count,taken_at) VALUES(?,?,?,?,?),(?,?,?,?,?)",
    [owner.workspaceId,project,domain,32,'2026-02-20',owner.workspaceId,project,domain,19,'2026-03-01']);
  const before=(await one('SELECT COUNT(*) AS n FROM usage_ledger')).n;
  const data=await profile();
  assert.ok(data.current.metrics.some(m=>m.kind==='backlinks'&&m.delta===-13));
  assert.ok(data.current.metrics.some(m=>m.kind==='organic'&&m.value===53&&m.previous===50));
  assert.ok(data.current.metrics.some(m=>m.kind==='ads'&&m.value===0&&m.delta===-2));
  assert.doesNotMatch(JSON.stringify(data),/99999/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n,before);
  const html=await web.get(url()+'&domain='+domain+'&month=2026-03');
  assert.equal(html.statusCode,200,html.body.slice(0,220));
  for(const s of ['Review count','Monthly comparison','Authorized permit file','Referring domains','Business roles','Licensed listing index']) assert.ok(html.body.includes(s),s);
});
test('CSV review never persists data, imports all or nothing, and repeated uploads are idempotent',async()=>{
  const header='observed_on,metric,channel,market,value,source,url';
  const metricsFile={domain,action:'measureFile',confirm:'yes',csv:header+
    '\n2026-02-18,followers,YouTube,"Lexington, KY",30,Published accounts,https://www.youtube.com/@buildersample'+
    '\n2026-03-18,followers,YouTube,"Lexington, KY",38,Published accounts,https://www.youtube.com/@buildersample'};
  const count=async()=>Number((await one('SELECT COUNT(*) AS n FROM company_observations WHERE workspace_id=? AND project_id=?',[owner.workspaceId,project])).n);
  const initial=await count();
  const template=await web.get(url()+'&template=metrics');
  assert.equal(template.body.trim(),header);
  assert.match(template.headers['content-disposition'],/attachment/);
  const review=await web.post(url(),{...metricsFile,action:'previewMetrics'});
  assert.equal(review.statusCode,200);
  assert.match(review.body,/Review before import/);
  const permitReview=await web.post(url(),{...permits,action:'previewPermits'});
  assert.match(permitReview.body,/Save 3 city months/);
  for(const csv of [metricsFile.csv.replace(',38,',',-2,'),metricsFile.csv+'\n'+metricsFile.csv.split('\n')[2],
    metricsFile.csv.replace('2026-02-18','2026-02-30'),metricsFile.csv.replace('youtube.com/@buildersample','linkedin.com/in/someone')]){
    assert.equal((await post({...metricsFile,csv})).statusCode,400);
  }
  assert.equal(await count(),initial);
  assert.equal((await ok(metricsFile)).imported,2);
  assert.equal((await ok(metricsFile)).imported,0);
  assert.equal(await count(),initial+2);
  assert.ok((await profile()).current.metrics.some(m=>m.channel==='YouTube'&&m.delta===8));
});
test('workspace history is limited to qualified project domains, territory helpers deny disabled access',async()=>{
  await q("INSERT INTO domain_snapshots(workspace_id,domain,snapshot_date,paid_keywords,referring_domains) VALUES (?,?,?,7,15),(?,?,?,9,23),(?,?,?,99999,99999)",
    [owner.workspaceId,domain,'2026-02-02',owner.workspaceId,domain,'2026-03-01',outsider.workspaceId,domain,'2026-03-10']);
  const watch=async()=> (await profile()).current.metrics.filter(m=>m.source==='DataForSEO domain history');
  assert.equal((await watch()).length,0);
  await q('INSERT INTO competitor_watch(project_id,domain) VALUES(?,?)',[project,domain]);
  const values=await watch();
  assert.ok(values.some(x=>x.value===9&&x.delta===2));
  assert.ok(values.some(x=>x.value===23&&x.delta===8));
  assert.doesNotMatch(JSON.stringify(values),/99999/);
  const {companyBoard}=await import('../src/ros/company-profiles.js');
  await setWorkspaceApps(outsider.workspaceId,['seo'],{status:'canceled'});
  await assert.rejects(companyBoard({...outsider,projectId:foreign},'2026-03'),{statusCode:403});
});
test('matched advertising samples count searches showing a business, ignoring failed runs and copy or keyword details',async()=>{
  const row=async(day,records,keyword='private test query',error=false)=>{
    const meta={checked:[{keyword,ads:error?null:records.length,...(error?{error:'private'}:{})}],
      ads:records.map(domain=>({domain,keyword,title:'restricted ad copy',url:'https://advertiser.org/private'}))};
    await q("INSERT INTO ads_history(workspace_id,project_id,kind,domain,location_code,ads_captured,created_at,meta) VALUES(?,?,'copies','our-site.org',2840,?,?,?)",
      [owner.workspaceId,project,records.length,day,JSON.stringify(meta)]);
  };
  await row('2026-02-02',['other-site.org']);
  await row('2026-03-03',[domain,domain,'other-site.org']);
  await row('2026-03-04',[],'private test query',true);
  const ads=async()=> (await profile()).current.metrics.filter(m=>m.metric==='ad_appearances');
  const observed=await ads();
  assert.equal(observed.length,1);
  assert.deepEqual([observed[0].value,observed[0].previous,observed[0].delta],[1,0,1]);
  assert.doesNotMatch(JSON.stringify(observed),/private test query|restricted ad copy/);
  await row('2026-03-05',[domain],'changed query');
  assert.equal((await ads())[0].previous,null);
});
test('distinct organization credentials stay separate even on the same search page',async()=>{
  const license={...measure,metric:'license',channel:'Trade board',value:'Active',recordRef:'HVAC-33781',expiresOn:'2027-03-11'};
  assert.equal((await post({...license,recordRef:'Private personal name'})).statusCode,400);
  await ok(license);
  await ok({...license,recordRef:'PL-1223',value:'Expired',expiresOn:'2026-02-11'});
  await ok({...license,value:'Pending',observedOn:'2026-02-01'});
  const current=(await profile()).current.checks.filter(c=>c.metric==='license');
  assert.equal(current.length,2);
  assert.equal(current.find(x=>x.recordRef==='HVAC-33781').previous,'Pending');
  assert.equal(current.find(x=>x.recordRef==='PL-1223').previous,null);
});

test('the territory report pairs sourced company movements with the selected project and month',async()=>{
  await ok({...measure,domain:'new-builder.org',value:'31'});
  await ok({...measure,domain:'new-builder.org',observedOn:'2026-02-25',value:'24'});
  const page=await web.get('/ros/grow/territories?project='+project+'&month=2026-03');
  assert.equal(page.statusCode,200,page.body.slice(0,110));
  assert.match(page.body,/Company movement/);
  assert.match(page.body,/new-builder\.org/);
  assert.match(page.body,/\+7 vs\. prior/);
  const separate=await web.get('/ros/grow/territories?project='+sibling+'&month=2026-03');
  assert.doesNotMatch(separate.body,/new-builder\.org/);
});
