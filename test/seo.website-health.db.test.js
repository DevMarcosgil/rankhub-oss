import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';
import { createWorkspaceWithOwner } from '../src/auth.js';
import { closePool, q } from '../src/db.js';
import { websiteHealth } from '../src/seo/website-health.js';

let workspaceId, outside;
before(async () => {
  await ensureTestDb();
  await resetTables();
  const owner = name => createWorkspaceWithOwner({ email: name + '@example.com', workspaceName: name, password: 'longenough123' });
  ({ workspaceId } = await owner('sitehealth'));
  outside = (await owner('external')).workspaceId;
});
after(closePool);

const checks = site => Object.fromEntries(site.checks.map(c => [c.id, c]));
async function project(domain) {
  const { insertId } = await q("INSERT INTO projects(workspace_id,name,domain,settings) VALUES (?,'Project',?,'{}')", [workspaceId,domain]);
  return { workspaceId, projectId: insertId };
}

async function crawl(scope, home, options = {}) {
  const { status = 200, final = home, age = 0, state = 'done', summary = {}, noindex = 0, delay = 320 } = options;
  const when = new Date(Date.now() - age * 86400000);
  const { insertId } = await q(`INSERT INTO crawls(workspace_id,project_id,state,finished_at,summary)
    VALUES (?,?,?,?,?)`, [scope.workspaceId,scope.projectId,state,when,JSON.stringify({
    home, tls: {ok:true}, sitemap:'present', sitemapUrls:3, robotsTxt:'present', provider:'private-value', ...summary,
  })]);
  await q(`INSERT INTO crawl_pages(crawl_id,url,url_hash,final_url,status,content_type,title,meta_description,
    noindex,load_ms,fetched_at) VALUES (?,?,?, ?,?,'text/html','private-value',' ',?,?,?)`,
  [insertId,home,'1'.repeat(64),final,status,noindex,delay,when]);
  return insertId;
}

test('empty setup, invalid scope and unmeasured sites do not manufacture evidence', async () => {
  const empty = await project('');
  assert.deepEqual((await websiteHealth(empty)).sites, []);
  await assert.rejects(websiteHealth({ ...empty, workspaceId: outside }), {statusCode:404});
  await assert.rejects(websiteHealth({ ...empty, projectId: [empty.projectId] }), {statusCode:404});
  const scope = await project('Fresh.Example');
  const { sites } = await websiteHealth(scope);
  assert.equal(sites.length, 1);
  assert.equal(sites[0].host, 'fresh.example');
  assert.match(sites[0].key, /^[a-f0-9]{24}$/);
  assert.ok(sites[0].checks.every(c => c.status !== 'pass' && c.status !== 'urgent' && c.action && c.detail && c.source));
  assert.equal(checks(sites[0]).uptime.status, 'unknown');
  assert.equal(checks(sites[0]).uptime.observedAt, null);
});

test('uses only completed homepage evidence from the right project, workspace and host', async () => {
  const scope = await project('doors.example');
  const url = 'https://doors.example/';
  await crawl(scope, url, {age:1, delay:4300, noindex:1, summary:{robotsStar:{disallow:['/'],allow:[]}}});
  await crawl(scope, url, {state:'running'});
  await crawl({...scope, workspaceId:outside}, url);
  await crawl(await project('nearby.example'), url);
  await crawl(scope, 'https://other.example/');
  await crawl(scope, url + 'unrelated');
  const { sites } = await websiteHealth(scope);
  assert.equal(sites.length, 1);
  const c = checks(sites[0]);
  assert.equal(c.uptime.status, 'pass');
  assert.match(c.uptime.observedAt, /Z$/);
  assert.equal(c.https.status, 'pass');
  assert.equal(c.speed.status, 'review');
  assert.equal(c.title.status, 'pass');
  assert.equal(c.description.status, 'review');
  assert.equal(c.indexability.status, 'urgent');
  assert.equal(c.robots.status, 'urgent');
  assert.equal(c.sitemap.status, 'pass');
  assert.doesNotMatch(JSON.stringify(sites), /private-value|other\.example/);
});

test('stale results, failed pages and third-party redirects cannot pass homepage checks', async () => {
  const scope = await project('ages.example');
  const url = 'https://ages.example/';
  const read = async () => checks((await websiteHealth(scope)).sites[0]);
  await crawl(scope, url, {age:45});
  const stale = await read();
  assert.equal(stale.uptime.status, 'unknown');
  assert.match(stale.title.detail, /old|stale|30 days/i);
  await crawl(scope, url, {age:1, status:503, summary:{tls:{ok:false,error:'private-value'}}});
  const failed = await read();
  assert.equal(failed.uptime.status, 'urgent');
  assert.notEqual(failed.https.status, 'pass');
  assert.equal(failed.title.status, 'unknown');
  await crawl(scope, url, {final:'https://elsewhere.example/?secret=private-value'});
  const moved = await read();
  assert.equal(moved.uptime.status, 'review');
  assert.equal(moved.title.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(moved), /private-value|elsewhere/);
});

test('separates Google project settings, scoped domain matches and WordPress version uncertainty', async () => {
  const scope = await project('roofer.example');
  const params = [workspaceId,scope.projectId];
  await q("INSERT INTO connectors(workspace_id,kind,status,config) VALUES (?,'google','connected',?) ON DUPLICATE KEY UPDATE status='connected'", [workspaceId,JSON.stringify({token:'private-value'})]);
  await q("INSERT INTO google_project_targets(workspace_id,project_id,site_url,property_id) VALUES (?,?,'sc-domain:roofer.example','123456789')", params);
  await q(`INSERT INTO seo_site_connections(workspace_id,project_id,site_url,auth_ref,last_status,last_tested_at)
    VALUES (?,?,'https://anotherroofer.example/?secret=private-value','private-value','error',UTC_TIMESTAMP())`, params);
  const { sites } = await websiteHealth(scope);
  assert.equal(sites.length, 2);
  const primary = checks(sites.find(s => s.host === 'roofer.example'));
  const secondary = checks(sites.find(s => s.host === 'anotherroofer.example'));
  assert.equal(primary['search-console'].status, 'pass');
  assert.equal(primary.analytics.status, 'pass');
  assert.notEqual(secondary['search-console'].status, 'pass');
  assert.notEqual(secondary.analytics.status, 'pass');
  assert.equal(primary.wordpress.status, 'unknown');
  assert.equal(secondary.wordpress.status, 'review');
  assert.doesNotMatch(JSON.stringify(sites), /private-value|123456789/);
});

test('reads the published RankHub homepage, excluding drafts, archived sites and foreign domains', async () => {
  const scope = await project('');
  const params = [workspaceId, scope.projectId];
  const { insertId } = await q(`INSERT INTO site_sites(workspace_id,project_id,name,slug,status,published_settings,published_at)
    VALUES (?,?,'private-value','health-live','published',?,UTC_TIMESTAMP())`,
  [...params, JSON.stringify({seo:{description:'private-value'}})]);
  await q(`INSERT INTO site_pages(workspace_id,project_id,site_id,slug,title,published_title,content,published_content)
    VALUES (?,?,?,'home','private-value','Home',?,?)`, [...params,insertId,JSON.stringify({seo:{noindex:true}}),
    JSON.stringify({seo:{noindex:false},sections:[{columns:[{elements:[
      {type:'button',href:'tel:+18005550101',action:'link'},
      {type:'testimonial',items:[{quote:'private-value',name:'private-value'}]},
    ]}]}]})]);
  await q(`INSERT INTO site_domains(workspace_id,project_id,site_id,domain,verify_token,status,ssl_status,last_check_at)
    VALUES (?,?,?,'live.example','private-value','verified','active',UTC_TIMESTAMP()),
      (?,?,?,'foreign.example','private-value','verified','active',UTC_TIMESTAMP())`,
  [...params,insertId,outside,scope.projectId,insertId]);
  await q(`INSERT INTO site_sites(workspace_id,project_id,name,slug,archived_at) VALUES
    (?,?,'private-value','health-draft',NULL),(?,?,'private-value','health-old',UTC_TIMESTAMP())`, [...params,...params]);
  const { sites } = await websiteHealth(scope);
  assert.equal(sites.length, 2);
  const live = checks(sites.find(s => s.host === 'live.example'));
  for (const key of ['https','title','description','contact','proof','indexability']) assert.equal(live[key].status, 'pass', key);
  assert.equal(live.uptime.status, 'unknown');
  assert.equal(checks(sites.find(s => s.host === null)).title.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(sites), /private-value|foreign|1800555/);
});

test('prefers measured mobile LCP on this homepage over the HTML download time', async () => {
  const scope = await project('speed.example');
  const url = 'https://speed.example/';
  const crawlId = await crawl(scope, url);
  await q(`INSERT INTO audit_psi_pages(crawl_id,url,strategy,result) VALUES
    (?,?,'mobile',?),(?,?,'mobile',?)`,
  [crawlId,url,JSON.stringify({lcp:{value:4200}}),crawlId,url+'blog',JSON.stringify({lcp:{value:800}})]);
  const speed = checks((await websiteHealth(scope)).sites[0]).speed;
  assert.equal(speed.status, 'review');
  assert.match(speed.source, /PageSpeed/);
  assert.match(speed.detail, /4200/);
});

test('keys stay stable within one business and differ across businesses sharing a hostname', async () => {
  const first = await project('shared.example');
  const second = await project('https://shared.example/?private-value');
  const read = async scope => (await websiteHealth(scope)).sites[0];
  const before = await read(first);
  await crawl(first, 'https://shared.example/');
  assert.equal((await read(first)).key, before.key);
  const sibling = await read(second);
  assert.notEqual(sibling.key, before.key);
  assert.equal(checks(sibling).uptime.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(sibling), /private-value/);
});

test('standalone stores and blogs are included and unverified domains cannot pass through published settings', async () => {
  const scope = await project('');
  const params = [workspaceId, scope.projectId];
  const { insertId } = await q(`INSERT INTO site_sites(workspace_id,project_id,kind,name,slug,status,published_at)
    VALUES (?,?,'store','Store','health-store','published',UTC_TIMESTAMP()),
           (?,?,'blog','Blog','health-blog','published',UTC_TIMESTAMP())`, [...params,...params]);
  await q(`INSERT INTO site_pages(workspace_id,project_id,site_id,slug,title,published_title,published_content)
    VALUES (?,?,?,'home','Shop','Shop',?)`, [...params,insertId,JSON.stringify({sections:[],seo:{description:'private-value'}})]);
  await q(`INSERT INTO site_domains(workspace_id,project_id,site_id,domain,verify_token,status,ssl_status,last_check_at)
    VALUES (?,?,?,'pending.example','private-value','pending','active',UTC_TIMESTAMP())`, [...params,insertId]);
  const {sites} = await websiteHealth(scope);
  assert.equal(sites.length, 2);
  const pending = checks(sites.find(s => s.host === 'pending.example'));
  assert.notEqual(pending.https.status, 'pass');
  assert.equal(pending.description.status, 'unknown');
});

test('flags insecure forms and distinguishes structured hints from visible customer trust evidence', async () => {
  const scope = await project('contact.example');
  const id = await crawl(scope, 'https://contact.example/');
  const extra = {schema:[{t:['RoofingContractor'], keys:['telephone','areaServed','review','private-value']}]};
  const read = async () => checks((await websiteHealth(scope)).sites[0]);
  await q('UPDATE crawl_pages SET extra=? WHERE crawl_id=?', [JSON.stringify(extra), id]);
  const hints = await read();
  for (const key of ['contact','proof','service-area']) {
    assert.equal(hints[key].status, 'review');
    assert.match(hints[key].source, /markup/i);
  }
  assert.doesNotMatch(JSON.stringify(hints), /private-value/);
  await q('UPDATE crawl_pages SET extra=? WHERE crawl_id=?', [JSON.stringify({...extra,insecureForms:1}), id]);
  assert.equal((await read()).contact.status, 'urgent');
});

test('a bounded 30-day record separates HTTP responses, redirects and failures without exposing raw URLs', async () => {
  const scope = await project('monitor.example');
  const url='https://monitor.example/';
  await crawl(scope,url,{age:32});
  await crawl(scope,url,{age:3,status:503});
  await crawl(scope,url,{age:2,final:'https://private-value.example/'});
  await crawl(scope,url,{age:1,delay:720});
  await crawl(scope,url,{state:'running'});
  const {sites}=await websiteHealth(scope);
  assert.deepEqual(sites[0].observations.map(x=>[x.outcome,x.http,x.loadMs]),[
    ['reached',200,720],['redirect',200,null],['failed',503,null],
  ]);
  assert.ok(sites[0].observations.every(x=>x.at.endsWith('Z')));
  assert.doesNotMatch(JSON.stringify(sites),/private-value/);
  for(let i=0;i<15;i++) await crawl(scope,url,{age:0});
  assert.equal((await websiteHealth(scope)).sites[0].observations.length,12);
});
