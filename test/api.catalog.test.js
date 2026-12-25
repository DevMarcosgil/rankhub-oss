// Report catalog (api-parity batch 1): Semrush-style discovery -> get_report_schema -> execute_report over
// every RankHub tool, with cost estimates, the zero-spend dry_run quote and max_cost_usd. No network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { allTools } = await import('../src/ia.js');
const { q, one } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { MCP_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');

let outbound = [];
const realFetch = globalThis.fetch;
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (url) => { outbound.push(String(url)); throw new Error(`outbound fetch in test: ${url}`); };
});
after(async () => { globalThis.fetch = realFetch; await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); outbound = []; });

const PROJECT_DOMAIN = 'acmeroofing.example';
async function account(email, scopes = ['read', 'run', 'write', 'publish']) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: PROJECT_DOMAIN, name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key minted');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  return { key, H: { authorization: `Bearer ${key}` }, user, browser };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: r.isError, body: JSON.parse(r.content[0].text) };
}
const get = (H, url) => app.inject({ method: 'GET', url, headers: H });
const post = (H, url, payload) => app.inject({ method: 'POST', url, headers: H, payload });

test('discovery lists every tool as a report with a cost; every schema resolves', async () => {
  const a = await account('cat1@example.com');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/catalog' })).statusCode, 401);
  const list = (await get(a.H, '/api/v1/catalog?catalog=rankhub')).json();
  const tools = allTools();
  assert.equal(list.count, tools.length);
  for (const t of tools) {
    const row = list.reports.find((r) => r.name === `${t.toolkit}/${t.slug}`);
    assert.ok(row, `catalog misses ${t.toolkit}/${t.slug}`);
    assert.ok(row.cost_class && typeof row.estimate_usd === 'number', `${row.name} carries a cost`);
    const s = await get(a.H, `/api/v1/catalog/${row.name}/schema`);
    assert.equal(s.statusCode, 200, row.name);
    const j = s.json();
    assert.equal(j.params.type, 'object');
    assert.ok(j.params.properties.dry_run && j.params.properties.run && j.cost.quote, `${row.name} schema gates`);
  }
  const seo = (await get(a.H, '/api/v1/catalog?toolkit=seo')).json();
  assert.ok(seo.reports.every((r) => r.toolkit === 'seo') && seo.count > 20);
  const dov = (await get(a.H, '/api/v1/catalog/seo/domain-overview/schema')).json();
  assert.equal(dov.cost.class, 'cached_first');
  assert.ok(dov.cost.estimate_usd > 0 && dov.cost.endpoints.some((e) => /domain_rank_overview/.test(e.endpoint)));
  assert.ok(dov.output.tables?.length, 'output tables come from the playbook');
  assert.equal((await get(a.H, '/api/v1/catalog/nope/schema')).statusCode, 404);
  assert.equal(outbound.length, 0);
});

test('execute: cached by default, dry_run quotes every refused paid call, nothing is bought', async () => {
  const a = await account('cat2@example.com');
  const r = await post(a.H, '/api/v1/catalog/seo/domain-overview/execute', { domain: 'example.com' });
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.equal(j.mode, 'cached');
  assert.equal(j.result.state, 'spend_gate');
  assert.ok(j.quote.paid_calls.length >= 1 && j.quote.estimate_usd > 0, 'quote lists the paid calls');
  assert.ok(j.quote.static_estimate_usd >= j.quote.estimate_usd);
  const d = (await post(a.H, '/api/v1/catalog/seo/domain-overview/execute', { domain: 'example.com', run: true, dry_run: true })).json();
  assert.equal(d.mode, 'dry_run');
  assert.equal(d.result.spend.run, false, 'dry_run never presses Run');
  assert.ok(d.quote.paid_calls.length >= 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cost_usd > 0')).n), 0);
  // A free tool runs with no quote entries.
  const free = (await post(a.H, '/api/v1/catalog/seo/serp-simulator/execute', { url: 'https://example.com/' })).json();
  assert.equal(free.cost.estimate_usd, 0);
  assert.equal(outbound.length, 0);
});

test('execute: max_cost_usd refuses, plan caps still apply, read-only keys cannot run but can quote', async () => {
  const a = await account('cat3@example.com');
  const url = '/api/v1/catalog/seo/domain-overview/execute';
  // The domain being researched does not select the project paying for a run.
  const missing = await post(a.H, url, { domain: 'example.com', run: true });
  assert.equal(missing.statusCode, 400);
  assert.equal(missing.json().error, 'project_required');
  const run = { project_domain: PROJECT_DOMAIN, domain: 'example.com', run: true };
  const over = await post(a.H, url, { ...run, max_cost_usd: 0.001 });
  assert.equal(over.statusCode, 409);
  assert.equal(over.json().error, 'over_budget');
  // Free workspace at its cap: the run reaches the client, which refuses with the page's cap message.
  await q('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, "x", 1.0, 0)', [a.user.workspace_id]);
  const response = await post(a.H, url, run);
  assert.equal(response.statusCode, 200);
  const capped = response.json();
  assert.equal(capped.mode, 'run');
  assert.equal(capped.result.project.domain, PROJECT_DOMAIN);
  assert.match(JSON.stringify(capped.result), /Monthly data cap reached/);

  const ro = await account('cat3ro@example.com', ['read']);
  const denied = await post(ro.H, url, run);
  assert.equal(denied.statusCode, 403);
  const quote = await post(ro.H, url, { ...run, dry_run: true });
  assert.equal(quote.statusCode, 200, 'a dry run is a read');
  assert.equal(quote.json().mode, 'dry_run');
  assert.equal(outbound.length, 0);
});

test('MCP: list_reports -> get_report_schema -> execute_report, existing tools unchanged', async () => {
  const a = await account('cat4@example.com');
  for (const n of ['list_reports', 'get_report_schema', 'execute_report', 'domain_overview', 'run_tool', 'list_tools']) assert.ok(MCP_TOOLS.some((t) => t.name === n), `MCP has ${n}`);
  // Only these seven SEO tools use the dedicated Fix Pack and Fix Plan routes.
  const seoRoutes = new Map([
    ['seo_run_fix_pack', 'POST /api/seo/fix-pack/run'],
    ['seo_get_deploy_manifest', 'GET /api/seo/fix-pack/latest?project=1'],
    ['seo_mark_action_deployed', 'POST /api/seo/fix-pack/mark-deployed'],
    ['seo_generate_fix_plan', 'POST /api/seo/fix-plans/generate'],
    ['seo_execute_fix_plan', 'POST /api/seo/fix-plans/2/execute'],
    ['seo_verify_fix_plan', 'POST /api/seo/fix-plans/2/verify'],
    ['seo_job_seo_bundle', 'POST /api/seo/fix-plans/job-bundle'],
  ]);
  for (const t of MCP_TOOLS) {
    const r = toRestCall(t.name, { report: 'seo/backlinks', tool: 'seo/backlinks', report_id: 1, job_id: 1, path: '/x/ai/run', type: 'site_audit', project: 1, project_id: 1, fix_plan_id: 2 });
    if (seoRoutes.has(t.name)) {
      assert.equal(`${r.method} ${r.path}`, seoRoutes.get(t.name), t.name);
      if (r.method === 'POST') assert.equal(r.body.project_id, 1, t.name);
      if (t.name === 'seo_execute_fix_plan') assert.equal(r.body.dry_run, true);
      if (t.name === 'seo_mark_action_deployed') assert.equal(r.body.ping_indexnow, false);
      seoRoutes.delete(t.name);
    } else if (!r.local) { // Some writes without confirm answer locally.
      assert.match(r.path, /^\/api\/v1\//, t.name);
    }
  }
  assert.deepEqual([...seoRoutes.keys()], [], 'all dedicated routes have a registered tool');
  const list = await mcp(a.H, 'list_reports', { toolkit: 'local' });
  assert.equal(list.isError, false);
  assert.ok(list.body.reports.some((r) => r.name === 'local/map-rank'));
  const schema = await mcp(a.H, 'get_report_schema', { report: 'local/map-rank' });
  assert.equal(schema.body.name, 'local/map-rank');
  const ex = await mcp(a.H, 'execute_report', { report: 'seo/backlinks', params: { domain: 'example.com' }, dry_run: true });
  assert.equal(ex.isError, false);
  assert.equal(ex.body.mode, 'dry_run');
  assert.ok(ex.body.quote.paid_calls.length >= 1);
  const bad = await mcp(a.H, 'get_report_schema', { report: '../../etc' });
  assert.equal(bad.isError, true);
  assert.equal(outbound.length, 0);
});

test('catalog status, coverage and usable alternatives agree across discovery, schema and MCP', async () => {
  const { H } = await account('cat-coverage@example.com', ['read']);
  const statuses = ['available', 'partial', 'not_available'];
  const spec = (await get(H, '/api/v1/openapi.json')).json().paths['/api/v1/catalog'].get;
  assert.deepEqual(spec.parameters.find(p => p.name === 'status').schema.enum, statuses);
  assert.ok(spec.responses['400']);
  assert.deepEqual(MCP_TOOLS.find(t => t.name === 'list_reports').inputSchema.properties.status.enum, statuses);
  const all = (await get(H, '/api/v1/catalog')).json();
  for (const status of statuses) {
    const rows = (await get(H, '/api/v1/catalog?status=' + status)).json();
    assert.ok(rows.count > 0);
    assert.equal(rows.count, rows.reports.length);
    assert.deepEqual(rows.reports, all.reports.filter(r => r.status === status));
    if (status !== 'available') assert.ok(rows.reports.every(r => r.reason), 'Explain each limitation');
  }
  for (const query of ['status=bogus', 'status=available&status=partial']) {
    assert.equal((await get(H, '/api/v1/catalog?' + query)).statusCode, 400);
  }
  const invalid = await mcp(H, 'list_reports', { status: 'bogus' });
  assert.ok(invalid.isError);
  const partial = await mcp(H, 'list_reports', { catalog: 'rankhub', status: 'partial' });
  assert.equal(partial.isError, false);
  const find = name => partial.body.reports.find(r => r.name === name);
  assert.match(find('social/tracker').reason, /YouTube.*Meta/i);
  assert.match(find('pr/contact-search').reason, /media lists.*project/i);
  const unavailable = await mcp(H, 'list_reports', { catalog: 'semrush', toolkit: 'audience_research', status: 'not_available' });
  assert.deepEqual(unavailable.body.reports, all.reports.filter(r =>
    r.catalog === 'semrush' && r.toolkit === 'audience_research' && r.status === 'not_available'));
  const overlap = unavailable.body.reports.find(r => r.name === 'audience_insights');
  assert.match(overlap.reason, /clickstream/i);
  assert.equal(overlap.closest, undefined, 'an unavailable native tool is not an alternative');
  const path = '/api/v1/catalog/audience_insights';
  assert.equal((await get(H, path + '/schema')).json().closest, undefined);
  const denied = await post(H, path + '/execute', {});
  assert.equal(denied.statusCode, 422);
  assert.equal(denied.json().closest, undefined);
  const ad = all.reports.find(r => r.name === 'phrase_adwords_historical');
  assert.equal(ad.status, 'partial');
  assert.equal(ad.tab, 'keyword-history');
  assert.equal(ad.estimate_usd, 0);
  const profile = all.reports.find(r => r.name === 'backlinks_categories_profile');
  assert.equal(profile.status, 'partial');
  assert.equal(profile.tab, 'repo-categories');
  assert.equal(profile.cost_class, 'free');
  assert.equal(profile.estimate_usd, 0);
  assert.match(profile.reason, /unclassified/i);
  assert.match(profile.reason, /source pages/i);
  assert.match(profile.reason, /before redirects/i);
  const docs = await get(H, '/api/v1/docs');
  assert.match(docs.body, /id="ae-method"/);
  assert.match(docs.body, /id="ae-report-status"/);
  assert.match(docs.body, /value="REPORT"/);
  assert.equal(outbound.length, 0);
});

test('Backlink categories count only verified links and cached categories in this workspace over REST and MCP', async () => {
  const { H, user } = await account('cat-links@example.com');
  const { saveCategories } = await import('../src/backlinks/categories.js');
  const wid = user.workspace_id;
  const report = 'backlinks_categories_profile';
  const path = '/api/v1/catalog/' + report;
  const schema = (await get(H, path + '/schema')).json();
  assert.deepEqual(schema.params.required, ['target']);
  assert.deepEqual(schema.params.properties.target_type.enum, ['root_domain', 'domain']);
  assert.equal(schema.params.additionalProperties, false);
  for (const key of ['action', 'tab', 'domain', 'params', 'project']) assert.equal(schema.params.properties[key], undefined);
  assert.deepEqual(schema.cost.endpoints, []);
  assert.deepEqual(schema.vendor_columns, ['category_path', 'domains_num', 'backlinks_num']);
  assert.deepEqual((await mcp(H, 'get_report_schema', { report })).body, schema);

  const link = (domain, url, status = 'live', workspace = wid) => q(
    `INSERT INTO backlinks (workspace_id,target,source_domain,source_url,url_hash,status,origin,last_checked)
      VALUES (?,?,?,?,SHA2(?,256),?,'test',NOW())`, [workspace, PROJECT_DOMAIN, domain, url, url, status]);
  await link('a.org', 'https://a.org/one');
  await link('a.org', 'https://a.org/two');
  await link('b.org', 'https://b.org/three');
  await link('missing.org', 'https://missing.org/');
  await link('lost.org', 'https://lost.org/', 'lost');
  await link('seed.org', 'domain:seed.org');
  await link('outside.org', 'https://outside.org/', 'live', wid + 5000);
  await saveCategories(wid, 'a.org', ['100', '250']);
  await saveCategories(wid, 'b.org', ['100', '250']);
  await saveCategories(wid, 'missing.org', null);
  await saveCategories(wid + 5000, 'missing.org', ['997']);
  const params = { target: 'WWW.acmeroofing.example.', target_type: 'root_domain' };
  const res = await post(H, path + '/execute', { ...params, run: true, max_cost_usd: 0 });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const body = res.json();
  assert.equal(body.mode, 'cached');
  assert.equal(body.status, 'partial');
  assert.equal(body.result.input.tab, 'repo-categories');
  assert.equal(body.result.input.domain, PROJECT_DOMAIN);
  assert.equal(body.result.source.cached, true);
  assert.equal(body.result.source.cost_usd, 0);
  assert.equal(body.result.spend.run, false);
  assert.deepEqual(body.quote.paid_calls, []);
  assert.deepEqual(body.result.kpis.map(k => [k.label, k.value]), [['Live referring domains', 3], ['Classified', 2], ['Unclassified', 1]]);
  assert.deepEqual(body.data.columns.map(c => c.code), schema.vendor_columns);
  assert.match(body.result.kpis[2].sub, /1 without a category/);
  assert.doesNotMatch(JSON.stringify(body), /filled on the next discovery/i);
  assert.deepEqual(body.data.rows, [{ category_path: '100 › 250', domains_num: 2, backlinks_num: 3 }]);
  const remote = await mcp(H, 'execute_report', { report, params: { target: PROJECT_DOMAIN }, run: true });
  assert.equal(remote.isError, false);
  assert.equal(remote.body.mode, 'cached');
  assert.deepEqual(remote.body.data, body.data);
  const empty = (await post(H, path + '/execute', { target: 'unknown.org', target_type: 'domain', run: true })).json();
  assert.equal(empty.result.state, 'empty');
  assert.deepEqual(empty.data.rows, []);
  assert.deepEqual(empty.quote.paid_calls, []);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cost_usd > 0')).n), 0);
  assert.equal(outbound.length, 0);
});

test('Backlink category reports reject malformed hosts and overrides before tool dispatch', async () => {
  const { H, user } = await account('cat-links-invalid@example.com');
  const {id: project} = await one('SELECT id FROM projects WHERE workspace_id=?',[user.workspace_id]);
  const report = 'backlinks_categories_profile';
  const target = PROJECT_DOMAIN;
  for (const invalid of [{}, { target: [target] }, { target: 'localhost' }, { target: '127.0.0.1' },
    { target: 'bad..com' }, { target: 'office.internal' }, { target: 'user@example.com' },
    { target: 'example.com/path' }, { target: 'a'.repeat(64) + '.com' }, { target, target_type: 'url' },
    { target, tab: 'overview' }, { target, action: 'run' }, { target, params: { action: 'run' } },
    { target, domain: 'override.org' }, { target, project }, { target, workspace_id: 5 }]) {
    const res = await post(H, '/api/v1/catalog/' + report + '/execute', { ...invalid, run: true });
    assert.equal(res.statusCode, 400, JSON.stringify(invalid));
    assert.equal(res.json().error, 'invalid_parameters');
  }
  const denied = await mcp(H, 'execute_report', { report, params: { target, tab: 'overview' }, run: true });
  assert.equal(denied.isError, true);
  assert.equal(outbound.length, 0);
});

test('Keyword ad history uses only scoped saved checks and distinguishes gaps, failures and zero ads', async () => {
  const { H, browser, user } = await account('keyword-timeline@example.com');
  const wid = user.workspace_id;
  const { id: project } = await one('SELECT id FROM projects WHERE workspace_id=?', [wid]);
  const sibling = (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Sibling','other.example')", [wid])).insertId;
  const keyword = 'roof repair';
  const ad = { keyword, rank: 2, domain:'rival.test', title:'Same-day quote', description:'Ask about repairs', url:'https://rival.test/quote' };
  const save = (stamp,meta,loc=2840,pid=project,workspace=wid,kind='search',cache=0) =>
    q('INSERT INTO ads_history (workspace_id,project_id,kind,domain,location_code,cached,meta,created_at) VALUES (?,?,?,?,?,?,?,?)',
      [workspace,pid,kind,PROJECT_DOMAIN,loc,cache,JSON.stringify(meta),stamp]);
  const hidden = { ads:[{...ad,title:'OTHER-CAPTURE'}], checked:[{keyword,ads:1}] };
  await save('2026-05-31 23:59:59',hidden);
  await save('2026-06-01 00:00:00',{ads:[ad,{...ad,keyword:'roof repair shop',title:'OTHER-CAPTURE'}],checked:[{keyword,ads:1}]});
  await save('2026-06-03 09:00:00',{ads:[],checked:[{keyword,ads:null,error:'provider-private-detail'}]});
  await save('2026-06-04 16:00:00',{ads:[],checked:[{keyword,ads:1}]});
  await save('2026-06-04 23:59:59',{ads:[],checked:[{keyword,ads:0,fetchedAt:'2026-06-03T11:00:00Z',cached:true}]},2840,project,wid,'copies',1);
  await save('2026-06-05 00:00:00',hidden);
  await save('2026-06-04 11:00:00',hidden,1017818);
  await save('2026-06-04 17:00:00',hidden,2840,sibling);
  await save('2026-06-04 17:00:00',hidden,2840,null);
  await save('2026-06-04 17:00:00',hidden,2840,project,wid+5000);
  const path = '/api/v1/catalog/phrase_adwords_historical';
  const schema = (await get(H,path+'/schema')).json();
  assert.deepEqual(schema.params.required,['project','phrase']);
  assert.equal(schema.cost.estimate_usd,0);
  assert.equal(schema.params.properties.action,undefined);
  const args = {project,phrase:'Roof repair',database:'us',from:'2026-06-01',to:'2026-06-04'};
  const r = await post(H,path+'/execute',{...args,run:true,max_cost_usd:0});
  assert.equal(r.statusCode,200,r.body.slice(0,200));
  assert.doesNotMatch(r.body,/OTHER-CAPTURE|provider-private-detail/);
  const body=r.json();
  assert.equal(body.status,'partial');
  assert.equal(body.result.source.cost_usd,0);
  assert.equal(body.data.rows.length,1);
  assert.deepEqual(body.data.rows[0],{Domain:'rival.test',Date:'2026-06-01',Position:2,Url:ad.url,Title:ad.title,Description:ad.description});
  assert.deepEqual(body.result.tables[1].rows.map(row=>row.status),['No ads seen','Copy unavailable','Check failed','Ads seen']);
  assert.equal(body.result.tables[1].rows[0].cached,'Yes');
  assert.equal(body.result.tables[1].rows[0].observedAt,'2026-06-03 11:00:00');
  assert.equal(body.result.tables[1].rows[3].observedAt,null);
  assert.equal(body.result.tables[1].rows[2].ads,null);
  const remote=await mcp(H,'execute_report',{report:'phrase_adwords_historical',params:args});
  assert.equal(remote.isError,false);
  assert.deepEqual(remote.body.data.rows,body.data.rows);
  const none=(await post(H,path+'/execute',{...args,phrase:'roof%'})).json();
  assert.equal(none.result.state,'empty');
  assert.match(none.result.message,/No saved checks/i);
  assert.deepEqual(none.data.rows,[]);
  for(const invalid of [{project:null},{phrase:''},{phrase:['one']},{database:'missing'},{tab:'positions',action:'run'},
    {params:{action:'money'}},{location:0},{from:'2026-02-29'},{to:'2026-05-04'},{before_id:'1abc'}]){
    assert.equal((await post(H,path+'/execute',{...args,...invalid,run:true})).statusCode,400,JSON.stringify(invalid));
  }
  const page='/ads/advertising-research?project='+project;
  const initial=await browser.get(page);
  assert.match(initial.body,/tab=keyword-history/);
  const filtered=await browser.get(page+'&tab=keyword-history&keyword=roof+repair&location=2840&from=2026-06-01&to=2026-06-04');
  assert.equal(filtered.statusCode,200);
  assert.match(filtered.body,/name="from"/);
  assert.match(filtered.body,/Same-day quote/);
  assert.match(filtered.body,/No ads seen/);
  assert.doesNotMatch(filtered.body,/OTHER-CAPTURE|provider-private-detail/);
  assert.equal((await browser.get(page+'&tab=keyword-history&from=2026-06-31')).statusCode,400);
  const misses=(await post(H,path+'/execute',{...args,to:'2026-06-04',from:'2026-06-03'})).json();
  assert.equal(misses.result.tables[1].rows.length,3);
  assert.deepEqual(misses.data.rows,[]);
  for (let i=0;i<31;i++) await save('2026-06-03 15:35:41',{checked:[{keyword:'literal!_%',ads:0}]});
  const more = {...args,phrase:'literal!_%'};
  const newest = (await post(H,path+'/execute',more)).json().result;
  assert.equal(newest.tables[1].rows.length,30);
  assert.equal(newest.extra.before_id,newest.tables[1].rows.at(-1).run);
  const oldest=(await post(H,path+'/execute',{...more,before_id:newest.extra.before_id})).json().result;
  assert.equal(oldest.tables[1].rows.length,1);
  assert.equal(oldest.extra.before_id,null);
  assert.equal(outbound.length,0);
});

test('Domain history and position changes cannot pick up the same domain from another project',async()=>{
  const {H,user}=await account('history-scope@example.com');
  const wid=user.workspace_id;
  const {id:project}=await one('SELECT id FROM projects WHERE workspace_id=?',[wid]);
  const sibling=(await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Second','second.example')",[wid])).insertId;
  for(const [pid,title] of [[project,'Included'],[sibling,'SiblingSecret']]){
    const data={ads:[{title,keyword:'roofing',domain:'rival.test'}],paidKw:[{keyword:title,position:1}]};
    await q('INSERT INTO ads_history (workspace_id,project_id,kind,domain,location_code,meta) VALUES (?,?,"search",?,2840,?)',[wid,pid,PROJECT_DOMAIN,JSON.stringify(data)]);
  }
  for(const tab of ['history','changes','ads-copies','positions']){
    const r=await post(H,'/api/v1/catalog/ads/advertising-research/execute',{project,tab,location:2840});
    assert.equal(r.statusCode,200);
    assert.doesNotMatch(r.body,/SiblingSecret/);
    if(tab!=='changes')assert.match(r.body,/Included/);
  }
  assert.equal(outbound.length,0);
});
