import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {ensureTestDb,resetTables} from './helpers.js';
const {q,one,closePool} = await import('../src/db.js');
const {createWorkspaceWithOwner} = await import('../src/auth.js');
const {setWorkspaceApps} = await import('../src/entitlements.js');
const domain='pro-roofing.com';
const url='https://'+domain+'/';
const unsafe='private-person@hidden.net <script>leak-token</script>';
const json = JSON.stringify;
let scope, other, sibling;
async function create(name) {
  const {workspaceId}=await createWorkspaceWithOwner({email:name+'@example.com',workspaceName:name,password:'longenough123'});
  await setWorkspaceApps(workspaceId,['seo']);
  const {insertId:projectId}=await q('INSERT INTO projects(workspace_id,name,domain) VALUES(?,?,?)',[workspaceId,name,name+'.example']);
  return {workspaceId,projectId};
}

before(async()=>{
  await ensureTestDb();
  await resetTables();
  scope=await create('evidence');
  other=await create('outside');
  const {insertId:projectId}=await q("INSERT INTO projects(workspace_id,name,domain) VALUES(?,'Sibling','sibling.com')",[scope.workspaceId]);
  sibling={workspaceId:scope.workspaceId,projectId};
});
after(async()=>{await closePool();});

test('invalid inputs, foreign projects and arbitrary domains return no company evidence',async()=>{
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  assert.deepEqual(await readCompanyEvidence(scope,domain),[]);
  for(const raw of ['https://'+domain+'/','owner@'+domain,domain+'/private','192.168.1.1','x.internal',[domain],null]){
    assert.deepEqual(await readCompanyEvidence(scope,raw),[]);
  }
  assert.deepEqual(await readCompanyEvidence({...scope,projectId:other.projectId},domain),[]);
  assert.deepEqual(await readCompanyEvidence({...scope,workspaceId:[scope.workspaceId]},domain),[]);
});

test('watchlist, Labs, backlink and ad figures require matching workspace, project and exact host',async()=>{
  const w=scope.workspaceId,p=scope.projectId;
  await q("INSERT INTO competitor_watch(project_id,domain) VALUES (?,?)",[p,domain]);
  await q("INSERT INTO competitor_snapshots(project_id,domain,month,organic_etv,organic_count,paid_etv) VALUES (?,?,'2026-11',128,30,0),(?,?,'2026-11',99999,99999,99999)",[p,domain,p,'other.'+domain]);
  await q("INSERT INTO domain_snapshots(workspace_id,domain,snapshot_date,organic_keywords,paid_keywords,referring_domains) VALUES (?,?,'2026-11-02',300,105,55),(?,?,'2026-12-01',99999,99999,99999)",[w,domain,other.workspaceId,domain]);
  await q("INSERT INTO page_snapshots(workspace_id,domain,snapshot_date,page,page_hash,organic_keywords) VALUES(?,?,'2026-11-02',?,'hash',12)",[w,domain,url+'?secret='+unsafe]);
  await q("INSERT INTO ads_history(workspace_id,project_id,domain,ads_captured,paid_keywords,meta) VALUES(?,?,?,77,33,?),(?,?,?,99999,99999,?)",[w,p,domain,json({title:unsafe}),w,sibling.projectId,domain,json({})]);
  await q("INSERT INTO backlink_snapshots(workspace_id,project_id,domain,domains_count) VALUES(?,?,?,22)",[w,p,domain]);
  for(const [i,state] of ['live','lost','unverified'].entries()) {
    await q("INSERT INTO backlinks(workspace_id,target,source_url,url_hash,source_domain,origin,status,last_checked) VALUES (?,?,?,?,?,'seed',?,'2026-11-03')",
      [w,domain,url+'?secret='+unsafe,String(i).repeat(64),'facebook.com',state]);
  }
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  const list=await readCompanyEvidence(scope,'WWW.PRO-ROOFING.COM.');
  assert.ok(list.some(r=>r.kind==='organic' && r.value.includes('128')));
  assert.ok(list.some(r=>r.kind==='ads' && r.value.includes('77')));
  assert.ok(list.some(r=>r.kind==='backlinks' && r.value.includes('22')));
  assert.ok(list.some(r=>r.kind==='backlinks' && r.value.includes('55')));
  assert.ok(list.some(r=>r.kind==='social' && r.value.includes('1')));
  assert.doesNotMatch(json(list),/99999|leak-token|hidden\.net/);
  assert.deepEqual(await readCompanyEvidence(sibling,domain).then(rows=>rows.filter(r=>r.kind==='backlinks')),[]);
  assert.deepEqual(await readCompanyEvidence(other,domain),[]);
});

test('search observations distinguish engines and map review joins require domain or matching CID, never names',async()=>{
  const w=scope.workspaceId,p=scope.projectId;
  const top=[{rank:1,domain:'sub.'+domain},{rank:2,domain,url:url+'?'+unsafe},{rank:3,domain}];
  await q("INSERT INTO rank_runs(project_id,keyword_id,run_date,keyword,top10) VALUES (?,42,'2026-11-01',?,?)",[p,unsafe,json(top)]);
  await q("INSERT INTO rank_engine_runs(workspace_id,project_id,keyword_id,run_date,engine,keyword,top10) VALUES (?,?,42,'2026-11-01','bing',?,?)",[w,p,unsafe,json(top)]);
  await q("INSERT INTO rank_serp_rows(workspace_id,project_id,keyword_id,run_date,rank_group,domain) VALUES (?,?,77,'2026-11-02',31,?)",[w,p,domain]);
  await q("INSERT INTO serp_snapshots(workspace_id,project_id,keyword,location_code,results) VALUES (?,?,?,2840,?)",[w,p,unsafe,json([{domain,position:11,type:'organic'}])]);
  const mapHit={domain:'www.'+domain,cid:'1234567',title:unsafe,rank:1,votes:39,rating:4.7};
  await q("INSERT INTO map_rank_runs(project_id,keyword,grid) VALUES (?,?,?)",[p,unsafe,json({cells:[
    {results:[mapHit]},{top:[{...mapHit,rank:2}]},{note:'timeout',results:[mapHit]},{results:[{...mapHit,domain:'other.'+domain,cid:'789'}]},
  ]})]);
  await q("INSERT INTO local_rival_reviews(project_id,rival_key,name,status,reviews_count,rating) VALUES (?,'cid:1234567',?,'done',102,4.8),(?,'cid:789',?,'done',99999,4.9)",[p,unsafe,p,domain]);
  await q("INSERT INTO gbp_snapshots(project_id,data) VALUES (?,?)",[p,json({profile:{domain,phone:unsafe,rating:{value:4.7,votes_count:57}}})]);
  await q("INSERT INTO ai_runs(project_id,prompt_id,engine,prompt,cited_domains,answer) VALUES (?,2,'provider',?,?,?)",[p,unsafe,json([domain]),unsafe]);
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  const list=await readCompanyEvidence(scope,domain);
  const from = needle=>list.filter(row=>row.source.includes(needle));
  assert.ok(from('Google organic').some(r=>r.value.includes('#2')));
  assert.ok(from('Bing').some(r=>r.value.includes('#2')));
  assert.ok(from('Rank history').some(r=>r.value.includes('#31')));
  assert.ok(from('SERP Checker').some(r=>r.value.includes('#11')));
  assert.ok(from('Map Rank').some(r=>r.kind==='maps' && r.value.includes('2 of 3')));
  assert.ok(from('Google Business Profile').some(r=>r.value.includes('57')));
  assert.ok(list.some(r=>r.kind==='reviews'&&r.value.includes('102')));
  assert.ok(list.some(r=>r.source.includes('AI')&&r.value.includes('1')));
  assert.doesNotMatch(json(list),/99999|leak-token|hidden\.net|1234567/);
});

test('historical monthly captures and sitemap discovery yield dated counts only, with no paid work',async()=>{
  const w=scope.workspaceId,p=scope.projectId;
  const report={rows:[{domain,page:{status:'observed',observedAt:'2026-11-30T21:00:00Z',url,title:unsafe,heading:unsafe,
    links:[{url:url+'?'+unsafe,label:unsafe},{url:'https://other.'+domain+'/path',label:unsafe}]},observations:[{url:url+'?'+unsafe,keyword:unsafe,position:2}]},
    {domain:'sub.'+domain,page:{status:'observed',title:unsafe}}]};
  await q("INSERT INTO market_reports(workspace_id,project_id,report_month,report_json) VALUES(?,?,'2026-11',?)",[w,p,json(report)]);
  await q("INSERT INTO competitor_pages(project_id,domain,url,url_hash,baseline) VALUES (?,?,?,'a',1),(?,?,?,'b',0)",[p,domain,url,p,domain,url+'?token='+unsafe]);
  await q("INSERT INTO competitor_sitemap_runs(project_id,domain,sitemaps,urls,new_urls) VALUES(?,?,2,305,29)",[p,domain]);
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  const before=await one('SELECT COUNT(*) n FROM usage_ledger');
  const requests=[];
  const original=globalThis.fetch;
  globalThis.fetch=async(url)=>{requests.push(url);throw Error('No network');};
  let list;
  try { list=await readCompanyEvidence(scope,domain); } finally { globalThis.fetch=original; }
  assert.deepEqual(requests,[]);
  assert.deepEqual(await one('SELECT COUNT(*) n FROM usage_ledger'),before);
  assert.ok(list.some(r=>r.source.includes('Firecrawl')&&r.observedOn==='2026-11-30'&&r.value.includes('1')));
  assert.ok(list.some(r=>r.kind==='content'&&r.value.includes('305')));
  assert.doesNotMatch(json(list),/99999|leak-token|hidden\.net|script|1234567/);
  for(const r of list){
    assert.deepEqual(Object.keys(r).sort(),['kind','label','observedOn','source','url','value']);
    assert.ok(Object.values(r).every(v=>typeof v==='string'));
    assert.match(r.observedOn,/^\d{4}-\d{2}-\d{2}$/);
    assert.ok(r.url===''||r.url===url);
  }
  await setWorkspaceApps(w,['seo'],{status:'canceled'});
  assert.deepEqual(await readCompanyEvidence(scope,domain),[]);
});

test('never attribute all sampled ads to one advertiser, and omit unverified personal details from additional sources',async()=>{
  const w=scope.workspaceId,p=scope.projectId;
  await setWorkspaceApps(w,['seo']);
  await q("INSERT INTO ads_history(workspace_id,project_id,domain,kind,ads_captured,meta) VALUES (?,?,?,'copies',99999,?)",
    [w,p,'ours.com',json({ads:[{domain,title:unsafe},{domain:'other.'+domain,title:unsafe}]})]);
  await q("INSERT INTO competitor_pages(project_id,domain,url,url_hash) VALUES (?,?,?,'c'),(?,?,?,'d'),(?,?,?,'e')",
    [p,domain,url+'careers/'+unsafe,p,domain,url+'locations/'+unsafe,p,domain,'https://sub.'+domain+'/team/private']);
  await q("INSERT INTO gbp_audits(workspace_id,cid,state,raw,result,finished_at) VALUES (?,'0123','done',?,?,NOW())",
    [w,json({monitorProjectId:p,info:{url}}),json({score:83,profile:{title:unsafe}})]);
  await q("INSERT INTO seo_ai_sov_snapshots(workspace_id,project_id,leaderboard) VALUES(?,?,?)",
    [w,p,json([{domain:domain,brand:unsafe,mentions:17,share_pct:31}])]);
  await q("INSERT INTO mentions(project_id,term,url,url_hash,domain) VALUES(?,?,?,'f',?)",[p,unsafe,url,domain]);
  await q("INSERT INTO va_link_edges(workspace_id,project_id,scan_run_id,source_url,target_url,anchor_text) VALUES(?,?,1,'https://source.com',?,?)",[w,p,url,unsafe]);
  await q("INSERT INTO seo_launch_versions(workspace_id,project_id,revision,brief,origin,author_id) VALUES(?,?,1,?,'owner',1)",
    [w,p,json({competitors:[{domain,source:url,observation:unsafe}]})]);
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  const list=await readCompanyEvidence(scope,domain);
  assert.ok(list.some(r=>r.kind==='ads'&&r.value.includes('1 matching ad')));
  assert.ok(list.some(r=>r.kind==='team'&&r.value.includes('1 distinct')));
  assert.ok(list.some(r=>r.kind==='offices'&&r.value.includes('1 distinct')));
  assert.ok(list.some(r=>r.source==='GBP audit'&&r.value.includes('83')));
  assert.ok(list.some(r=>r.source==='AI share of voice'&&r.value.includes('17')));
  assert.ok(list.some(r=>r.source==='Link repository'));
  assert.ok(list.some(r=>r.source==='Launch brief'));
  assert.ok(list.some(r=>r.source==='News monitor'));
  assert.doesNotMatch(json(list),/99999|leak-token|hidden\.net|script|1234567|careers/);
});

test('exclude conflicting CID matches and a superseded direct hit when a competitor disappears',async()=>{
  const p=scope.projectId;
  await q("INSERT INTO map_rank_runs(project_id,keyword,grid) VALUES (?,?,?)",[p,unsafe,json({cells:[
    {results:[{rank:1,domain:'other.'+domain,cid:'1234567'}]},
  ]})]);
  await q("INSERT INTO rank_runs(project_id,keyword_id,run_date,keyword,top10) VALUES (?,42,'2026-11-15',?,?)",
    [p,unsafe,json([{domain:'other.'+domain,rank:1}])]);
  const {readCompanyEvidence}=await import('../src/seo/company-evidence.js');
  const list=await readCompanyEvidence(scope,domain);
  assert.equal(list.some(r=>r.source==='Local review comparison'),false);
  assert.equal(list.some(r=>r.source==='Google organic tracking'),false);
});
