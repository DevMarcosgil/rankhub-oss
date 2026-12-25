// Semrush report aliases (api-parity batch 2): names, param translation, column mapping, honest gaps. No network.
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
const { SEMRUSH_REPORTS, mapSemrushParams } = await import('../src/api/semrush-reports.js');
const { vendorRows } = await import('../src/api/reports.js');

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

async function account(email, scopes = ['read', 'run', 'write', 'publish']) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes, expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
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

test('semrush catalog: the core Semrush names resolve onto real RankHub tools with a cost', async () => {
  const a = await account('sem1@example.com');
  const list = (await get(a.H, '/api/v1/catalog?catalog=semrush')).json();
  assert.equal(list.count, SEMRUSH_REPORTS.length);
  const keys = new Set(allTools().map((t) => `${t.toolkit}/${t.slug}`));
  for (const r of SEMRUSH_REPORTS) if (r.tool) assert.ok(keys.has(r.tool), `${r.name} -> unknown tool ${r.tool}`);
  for (const n of ['domain_ranks', 'domain_organic', 'domain_organic_unique', 'domain_rank_history', 'phrase_this', 'phrase_related', 'phrase_questions', 'phrase_organic', 'backlinks_overview', 'backlinks', 'backlinks_refdomains', 'backlinks_anchors', 'domain_domains', 'tracking_position_organic']) {
    const row = list.reports.find((r) => r.name === n);
    assert.ok(row, `semrush catalog misses ${n}`);
    assert.equal(row.status, 'available', n);
    assert.ok(row.rankhub_tool && typeof row.estimate_usd === 'number', n);
    const s = (await get(a.H, `/api/v1/catalog/${n}/schema`)).json();
    assert.ok(s.vendor_columns?.length, `${n} maps Semrush columns`);
  }
  const org = (await get(a.H, '/api/v1/catalog?catalog=semrush&toolkit=organic_research')).json();
  assert.ok(org.reports.length >= 5 && org.reports.every((r) => r.toolkit === 'organic_research'));
  assert.ok(list.catalogs.find((c) => c.key === 'semrush').toolkits.includes('backlinks_research'));
});

test('semrush execute: params are translated, nothing spends, honest gaps return no data', async () => {
  const a = await account('sem2@example.com');
  const r = (await post(a.H, '/api/v1/catalog/domain_organic/execute', { domain: 'example.com', database: 'uk' })).json();
  assert.equal(r.report, 'domain_organic');
  assert.equal(r.rankhub_tool, 'seo/organic-rankings');
  assert.equal(r.result.input.location, 2826, 'database uk -> location 2826');
  assert.equal(r.result.input.domain, 'example.com');
  assert.equal(r.mode, 'cached');
  assert.ok(r.quote.paid_calls.length >= 1);
  assert.ok(r.data && Array.isArray(r.data.rows), 'vendor-shaped data block');
  const kw = (await post(a.H, '/api/v1/catalog/phrase_this/execute', { phrase: 'roof repair', database: 'us' })).json();
  assert.equal(kw.result.input.keyword, 'roof repair');
  const bl = (await post(a.H, '/api/v1/catalog/backlinks_refdomains/execute', { target: 'example.com', target_type: 'root_domain' })).json();
  assert.equal(bl.result.input.domain, 'example.com');
  for (const n of SEMRUSH_REPORTS.filter((x) => x.status === 'not_available').map((x) => x.name)) {
    const na = await post(a.H, `/api/v1/catalog/${n}/execute`, { domain: 'example.com', run: true });
    assert.equal(na.statusCode, 422, n);
    const j = na.json();
    assert.equal(j.error, 'not_available');
    assert.ok(!('result' in j) && !('data' in j), `${n} returns no data`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger WHERE cost_usd > 0')).n), 0);
  assert.equal(outbound.length, 0);
});

test('semrush column mapping and param translation (unit)', () => {
  const report = SEMRUSH_REPORTS.find((r) => r.name === 'domain_organic');
  const body = { tables: [{ title: 'Positions', columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position' }, { key: 'volume', label: 'Volume' }, { key: 'url', label: 'URL' }, { key: 'cpc', label: 'CPC' }], rows: [{ keyword: 'roof repair', position: 3, volume: 880, url: 'https://x.com/', cpc: { text: '$12' } }] }] };
  const d = vendorRows(report, body);
  assert.deepEqual(d.rows[0], { Keyword: 'roof repair', Position: 3, 'Search Volume': 880, CPC: '$12', Url: 'https://x.com/' });
  assert.ok(d.columns_not_available.some((c) => c.startsWith('Kd')), 'missing columns are listed, never invented');
  const kp = vendorRows(SEMRUSH_REPORTS.find((r) => r.name === 'phrase_this'), { kpis: [{ label: 'Volume', value: 880 }, { label: 'RankHub KD', value: 41 }, { label: 'CPC', value: '—' }] });
  assert.deepEqual(kp.rows[0], { 'Search Volume': 880, 'Keyword Difficulty Index': 41 });
  assert.ok(kp.columns_not_available.some((c) => c.startsWith('Cp')), 'an empty KPI is reported missing');
  const bulk = SEMRUSH_REPORTS.find((r) => r.name === 'phrase_these');
  assert.equal(mapSemrushParams(bulk, { phrase: 'a;b ; c', database: 'ca' }).params.bulk, 'a\nb\nc');
  assert.equal(mapSemrushParams(bulk, { database: 'ca' }).location, 2124);
  assert.equal(mapSemrushParams(SEMRUSH_REPORTS.find((r) => r.name === 'url_organic'), { url: 'https://www.x.com/a' }).domain, 'x.com');
});

test('MCP: Semrush discovery tool names list their toolkit; existing names keep their meaning', async () => {
  const a = await account('sem3@example.com');
  const org = await mcp(a.H, 'organic_research');
  assert.equal(org.isError, false);
  assert.ok(org.body.reports.some((r) => r.name === 'domain_organic'));
  const shop = await mcp(a.H, 'shopping_research');
  assert.equal(shop.body.reports.length,3);
  assert.ok(shop.body.reports.every(r=>r.status==='partial'&&r.estimate_usd===0));
  const ex = await mcp(a.H, 'execute_report', { report: 'backlinks_overview', params: { target: 'example.com' }, dry_run: true });
  assert.equal(ex.body.mode, 'dry_run');
  const dov = await mcp(a.H, 'domain_overview', { domain: 'example.com' });
  assert.equal(dov.body.tool, 'seo/domain-overview', 'domain_overview is still the RankHub tool');
  assert.equal(outbound.length, 0);
});

test('saved Shopping reports isolate paid observations by project and country without a live pull', async()=>{
  const {H,user,browser}=await account('pla-research@example.com',['read']);
  const wid=user.workspace_id;
  const {id:project}=await one('SELECT id FROM projects WHERE workspace_id=?',[wid]);
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Another store','other.org')",[wid])).insertId;
  const ad={type:'google_shopping_paid',domain:'store.com',seller:'Merchant',rank_absolute:3,
    title:'Sealant',price:20,currency:'USD',source_url:'https://store.com/tube?secret=TRACKING'};
  const peer={...ad,domain:'rival.com',seller:'Rival',source_url:'https://rival.com/'};
  const other={...ad,title:'OTHER-STORE'};
  const job=async(keyword,items,meta={},workspace=wid)=>q(
    "INSERT INTO jobs (workspace_id,type,state,payload,result) VALUES (?,'dfs_task','done',?,?)",
    [workspace,JSON.stringify({kind:'merchant',projectId:project,location:2840,keyword,...meta}),JSON.stringify({items})]);
  for(const term of ['metal roof','roof sealant'])await job(term,[ad,peer]);
  await job('house paint',[{...ad,type:'google_shopping_serp'},peer]);
  await job('roof sealant',[other],{location:2124});
  await job('roof sealant',[other],{projectId:sibling});
  await job('roof sealant',[other],{projectId:null});
  await job('roof sealant',[other],{},wid+5000);
  const filters={project,domain:'store.com',database:'us'};
  const endpoint=name=>'/api/v1/catalog/'+name+'/execute';
  for(const [report,n] of [['domain_shopping',2],['domain_shopping_unique',1],['domain_shopping_shopping',1]]){
    const schema=(await get(H,'/api/v1/catalog/'+report+'/schema')).json();
    assert.deepEqual(schema.params.required,['project','domain']);
    assert.equal((await post(H,endpoint(report),{...filters,run:true})).statusCode,403);
    const r=await post(H,endpoint(report),filters);
    assert.equal(r.statusCode,200,r.body.slice(0,180));
    const result=r.json();
    assert.equal(result.status,'partial');
    assert.equal(result.mode,'cached');
    assert.equal(result.cost.estimate_usd,0);
    assert.equal(result.data.rows.length,n,report);
    assert.doesNotMatch(r.body,/OTHER-STORE|TRACKING/);
    if(report==='domain_shopping')assert.equal(result.data.rows[0].Position,3);
    if(report==='domain_shopping_unique')assert.equal(result.data.rows[0]['Number of Keywords'],2);
    if(report==='domain_shopping_shopping'){
      assert.equal(result.data.rows[0].Domain,'rival.com');
      assert.equal(result.data.rows[0]['Common Keywords'],2);
      assert.equal(result.data.rows[0]['PLA Keywords'],3);
    }
    const m=await mcp(H,'execute_report',{report,params:filters});
    assert.ok(!m.isError);
    assert.deepEqual(m.body.data,result.data);
    for(const bad of [{domain:'https://store.com/'},{location:2840},{database:'zz'},{before_id:0},{tab:'positions'},{action:'fetch'},{keyword:'roof'}]){
      const fail=await post(H,endpoint(report),{...filters,...bad});
      assert.equal(fail.statusCode,400,JSON.stringify(bad));
    }
  }
  const page=await browser.get('/ads/pla-research?project='+project+'&tab=observed-listings&domain=store.com&location=2840');
  assert.equal(page.statusCode,200);
  assert.match(page.body,/Observed Shopping listings/);
  assert.match(page.body,/name="domain"/);
  assert.match(page.body,/Sealant/);
  assert.doesNotMatch(page.body,/OTHER-STORE|TRACKING/);
  for(const [location,country,show,hide] of [[2124,'Canada','OTHER-STORE','Sealant'],[2840,'United States','Sealant','OTHER-STORE']]){
    const countryPage=await browser.get('/ads/pla-research?project='+project+'&keyword=roof+sealant&location='+location);
    assert.equal(countryPage.statusCode,200);
    const form=countryPage.body.match(/<form class="inputs controls[^>]*>[\s\S]*?<\/form>/)?.[0]||'';
    assert.equal((form.match(/<select name="location"/g)||[]).length,1,'one country control');
    assert.match(form,new RegExp('<option value="'+location+'" selected[^>]*>'+country+'</option>'));
    assert.ok(countryPage.body.includes(show));
    assert.ok(!countryPage.body.includes(hide));
    const saved=await browser.get('/ads/pla-research?project='+project+'&tab=observed-listings&domain=store.com&location='+location);
    assert.equal(saved.statusCode,200);
    assert.ok(saved.body.includes(show));
    assert.ok(!saved.body.includes(hide));
  }
  await job('location unknown',[other],{location:undefined});
  const older=await post(H,endpoint('domain_shopping'),filters);
  assert.doesNotMatch(older.body,/OTHER-STORE|location unknown/);
  const list=await post(H,endpoint('domain_shopping'),{project,domain:'store.com'});
  assert.equal(list.json().result.extra.unknownLocations,1);
  assert.equal(list.json().data.rows.find(x=>x.Keyword==='location unknown').Location,null);
  for(let i=0;i<9;i++)await job('page '+i,[ad]);
  const windows=await post(H,endpoint('domain_shopping'),filters);
  const cursor=windows.json().result.extra.before_id;
  assert.ok(cursor>0);
  assert.equal(windows.json().data.rows.length,8);
  const more=(await post(H,endpoint('domain_shopping'),{...filters,before_id:cursor})).json();
  assert.deepEqual(more.data.rows.map(x=>x.Keyword),['page 0','roof sealant','metal roof']);
  const empty=await post(H,endpoint('domain_shopping'),{...filters,domain:'empty.org'});
  assert.deepEqual(empty.json().data.rows,[]);
  assert.equal(empty.json().result.tables[1].rows.length,8);
  assert.equal(outbound.length,0);
});

test('search results and history exclude legacy unscoped jobs and other projects, even with identical keywords',async()=>{
  const {user,browser}=await account('pla-filter@example.com');
  const wid=user.workspace_id;
  const {id:project}=await one('SELECT id FROM projects WHERE workspace_id=?',[wid]);
  const sibling=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other shop','other.org')",[wid])).insertId;
  for(const pid of [project,sibling,null,project+'other'])await q(
    "INSERT INTO jobs(workspace_id,type,state,payload,result) VALUES (?,'dfs_task','done',?,?)",
    [wid,JSON.stringify({kind:'merchant',projectId:pid,keyword:'roofing'}),JSON.stringify({items:[
      {type:'google_shopping_paid',domain:'store.com',title:pid===project?'Selected product':'Other store product',rank_absolute:3},
    ]})]);
  for(const tab of ['positions','copies']){
    const page=await browser.get('/ads/pla-research?keyword=roofing&project='+project+'&tab='+tab);
    assert.equal(page.statusCode,200);
    assert.match(page.body,/Selected product/);
    assert.doesNotMatch(page.body,/Other store product/);
  }
  assert.equal(outbound.length,0);
});
