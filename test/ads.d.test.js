import { browserRequest } from './helpers.js';
// Phase D Ads toolkit: metered advertising research, PLA task queue, launch assistant and ads agent with injected Claude.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const ads = await import('../src/tools/ads.js');
const local = await import('../src/tools/local.js');
const { tick } = await import('../src/jobs.js');

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "CRR", "acmeroofing.example", 1017818, "Lexington KY")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}

function fakeDfs(responder) {
  const calls = [];
  return { calls, call: async (endpoint, task) => { calls.push({ endpoint, task }); const r = await responder(endpoint, task); if (r instanceof Error) throw r; return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: false, fetchedAt: new Date(), task, raw: r.raw ?? {}, noResults: !!r.noResults }; }, items: (res) => res?.result?.[0]?.items || [], isConfigured: () => true };
}

function ctx(s, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] }))) {
  return { req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: s.project.location_code, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

test('get-started explains scope with no fetched numbers', async () => {
  const vm = await getTool('ads/get-started').handler({});
  assert.equal(vm.state, 'ok');
  assert.equal(vm.source.cost, 0);
  assert.ok(vm.tables[1].rows.some((r) => /AdClarity/.test(r.item)));
  assert.equal(vm.kpis[2].value, 'out of scope');
});

test('advertising-research: prices first, then Labs paid keywords + up to 5 SERPs; paid items captured, target flagged', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => {
    if (endpoint === 'dataforseo_labs/google/ranked_keywords/live') {
      assert.deepEqual(task.item_types, ['paid']);
      assert.equal(task.target, 'acmeroofing.example');
      assert.equal(task.limit, 20);
      return { result: [{ items: Array.from({ length: 7 }, (_, i) => ({ keyword_data: { keyword: `kw ${i}`, keyword_info: { search_volume: 100 - i, cpc: 3 } }, ranked_serp_element: { serp_item: { rank_group: 1, title: 'Ad', url: 'https://acmeroofing.example' } } })) }], cost: 0.0101 };
    }
    assert.equal(endpoint, 'serp/google/organic/live/advanced');
    assert.equal(task.location_code, 1017818);
    return { result: [{ items: [
      { type: 'paid', rank_group: 1, domain: 'www.acmeroofing.example', title: 'Roof Repair - Same Week', description: 'Call now', url: 'https://www.acmeroofing.example/?gclid=x' },
      { type: 'paid', rank_group: 2, domain: 'rival.com', title: 'Rival Roofing', description: 'Free quotes', url: 'https://rival.com' },
      { type: 'organic', rank_group: 1, domain: 'a.com', title: 'a', url: 'https://a.com' },
    ] }], cost: 0.002 };
  });
  const priced = await getTool('ads/advertising-research').handler(ctx(s, { run: true }, {}, dfs));
  assert.equal(dfs.calls.length, 0);
  assert.match(priced.message, /estimated \$0\.035\b/);
  assert.match(priced.actions[0].href, /action=run/);

  const vm = await getTool('ads/advertising-research').handler(ctx(s, { run: true }, { action: 'run' }, dfs));
  assert.equal(dfs.calls.length, 6, '1 Labs + 5 SERPs');
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 7);
  assert.equal(vm.kpis[2].value, 10);
  assert.equal(vm.kpis[2].sub, '5 from acmeroofing.example');
  const copies = await getTool('ads/advertising-research').handler(ctx(s, { run: true, tab: 'ads-copies' }, {}, dfs));
  assert.equal(dfs.calls.length, 6, 'the stored run is read at $0');
  assert.equal(copies.tables[0].rows.filter((r) => r.ours === 'yes').length, 5);
  assert.ok(Math.abs(vm.source.cost - 0.0201) < 1e-9);
  const none = await getTool('ads/advertising-research').handler(ctx(s, { run: true, domain: 'quiet.com' }, { action: 'run' }, fakeDfs(() => ({ result: [], noResults: true }))));
  assert.equal(none.state, 'empty');
  assert.match(none.message, /no paid keywords/);
});

test('pla-research: fetch posts a merchant task, the job polls task_get/advanced and the page lists products', async () => {
  const s = await seed();
  const dfs = fakeDfs((endpoint, task) => { assert.equal(endpoint, 'merchant/google/products/task_post'); assert.equal(task.depth, 40); assert.equal(task.keyword, 'roof sealant'); return { result: [], cost: 0.0015, raw: { tasks: [{ id: 'm-1' }] } }; });
  const first = await getTool('ads/pla-research').handler(ctx(s, { run: true, keyword: 'roof sealant' }, { action: 'fetch' }, dfs));
  assert.equal(first.state, 'collecting');
  const job = await one('SELECT * FROM jobs WHERE type = "dfs_task"');
  const payload = pj(job.payload);
  assert.equal(payload.kind, 'merchant');
  assert.equal(payload.projectId, s.project.id);
  assert.equal(payload.location, 2840);
  assert.deepEqual(JSON.parse(payload.key),['merchant',s.project.id,'roof sealant',2840]);
  assert.equal(payload.base, 'merchant/google/products/task_get/advanced');
  const urls = [];
  local.deps.fetch = async (url) => { urls.push(url); return { json: async () => ({ tasks: [{ status_code: 20000, result: [{ items: [
    { type: 'google_shopping_serp', rank_absolute: 1, seller: 'Home Depot', title: 'Roof sealant 1 gal', price: 24.98, currency: 'USD', product_rating: { value: '4.5' }, reviews_count: 120, shopping_url: 'https://shopping.google.com/x' },
    { type: 'google_shopping_paid', rank_absolute: 2, domain: 'lowes.com', title: 'Sealant', price: 19.5, currency: 'USD' },
    { type: 'google_shopping_sponsored_carousel', items: [] },
  ] }] }] }) }; };
  await q('UPDATE jobs SET run_after = NOW() WHERE id = ?', [job.id]);
  const t = await tick({ budgetMs: 5000 });
  assert.equal(t.done, 1);
  assert.match(urls[0], /merchant\/google\/products\/task_get\/advanced\/m-1$/);
  const vm = await getTool('ads/pla-research').handler(ctx(s, { run: true, keyword: 'roof sealant' }, {}, dfs));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows.length, 2);
  assert.equal(vm.tables[0].rows[1].type, 'paid');
  assert.equal(vm.kpis[2].value, 'USD 19.50 – 24.98');
  assert.equal(dfs.calls.length, 1, 'no re-post without the action');
});

test('PLA country choices pass through to the Merchant request and saved poll job without cross-country deduplication', async () => {
  const s = await seed();
  const countries = [[2840, 'United States'], [2826, 'United Kingdom'], [2124, 'Canada'], [2036, 'Australia'],
    [2372, 'Ireland'], [2554, 'New Zealand'], [2484, 'Mexico'], [2724, 'Spain']];
  const tool = getTool('ads/pla-research');
  const dfs = fakeDfs((endpoint, task) => ({ raw: { tasks: [{ id: 'job-' + task.location_code }] } }));
  for (const [location, label] of countries) {
    const vm = await tool.handler(ctx(s, { run: true, keyword: 'roof kit', location }, { location: String(location), action: 'fetch' }, dfs));
    assert.equal(vm.state, 'collecting');
    const { task } = dfs.calls.at(-1);
    assert.equal(task.location_code, location, label);
    assert.equal(task.language_code, [2484, 2724].includes(location) ? 'es' : 'en');
    const select = vm.headFields.find(f => f.name === 'location');
    assert.equal(select.value, location);
    assert.equal(select.options.find(o => o.value === location).label, label);
  }
  const jobs = await q("SELECT payload FROM jobs WHERE type='dfs_task' ORDER BY id");
  assert.deepEqual(jobs.map(j => pj(j.payload).location), countries.map(([code]) => code));
  for (const location of ['99999999', 'unknown', 'bogus', '2124abc', ['2826', '2124']]) {
    await tool.handler(ctx(s, { run: true, keyword: 'blocked' }, { location, action: 'fetch' }, dfs));
  }
  assert.equal(dfs.calls.length, countries.length, 'an unknown or malformed choice cannot buy a US check');
  const saved = await tool.handler(ctx(s, { tab: 'observed-keywords' }, { location: '2124' }, dfs));
  const options = saved.headFields.find(f => f.name === 'location').options;
  for (const [code, name] of countries) assert.equal(options.find(o => o.value === code).label, name);
});

test('PLA latest result, history, copies and sellers stay within the selected country, including when other work is queued', async () => {
  const s = await seed();
  const keyword = 'roof kit';
  const insert = (location, title, currency, price, state = 'done', projectId = s.project.id) => q(
    "INSERT INTO jobs(workspace_id,type,state,payload,result) VALUES (?,'dfs_task',?,?,?)",
    [s.workspace.id, state, JSON.stringify({ kind: 'merchant', projectId, keyword, location }),
      JSON.stringify({ items: [{ type: 'google_shopping_paid', seller: 'Store', title, currency, price, rank_absolute: 2 }] })]);
  await insert(2124, 'Kit', 'CAD', 14.50);
  await insert(2124, 'Kit', 'CAD', 17);
  await insert(2124, 'Sibling', 'CAD', 44, 'done', s.project.id + 10);
  await insert(2840, 'US kit', 'USD', 10);
  await insert(undefined, 'Legacy kit', undefined, 99);
  await insert(2826, 'Other pending', 'GBP', 25, 'queued');
  const get = (tab, location = 2124) => getTool('ads/pla-research').handler(ctx(s,
    { keyword, tab, location }, { location: String(location) }));
  const latest = await get('positions');
  assert.equal(latest.state, 'ok');
  assert.deepEqual(latest.tables[0].rows.map(row => row.title), ['Kit']);
  assert.match(latest.kpis[2].value, /CAD 17/);
  assert.match(latest.actions[0].href, /location=2124/);
  assert.match(latest.tabs.find(t => t.key === 'observed-keywords').href, /location=2124/);
  const history = await get('history');
  assert.deepEqual(history.tables[0].rows.map(r => [r.low, r.currency]), [[17, 'CAD'], [14.5, 'CAD']]);
  const copies = await get('copies');
  assert.deepEqual(copies.tables[0].rows.map(r => [r.seen, r.priceRange]), [[2, 'CAD 14.50 – 17.00']]);
  const sellers = await get('competitors');
  assert.equal(sellers.tables[0].rows[0].currency, 'CAD');
  assert.notEqual(sellers.tables[0].columns.find(c => c.key === 'avgPrice').kind, 'usd');
  assert.equal((await get('positions', 2826)).state, 'collecting');
  assert.equal((await get('positions', 2724)).state, 'empty', 'an explicit country never falls back to an unscoped check');
  const legacy = await get('positions', 'unknown');
  assert.equal(legacy.tables[0].rows[0].title, 'Legacy kit');
  assert.match(legacy.computed, /unknown/i);
  assert.doesNotMatch(legacy.kpis[2].value, /[$]|USD/);
  assert.ok(!legacy.actions?.length);
});

test('PLA never combines different currencies into one range, average, history price or chart', async () => {
  const s = await seed();
  const keyword = 'roof panel';
  const items = ['CAD', 'USD', 'CAD'].map((currency, i) => ({
    type: 'google_shopping_paid', seller: 'Store', title: 'Kit', currency, price: 20 + i, rank_absolute: 1 + i,
  }));
  await q("INSERT INTO jobs(workspace_id,type,state,payload,result) VALUES (?,'dfs_task','done',?,?)",
    [s.workspace.id, JSON.stringify({ kind: 'merchant', projectId: s.project.id, keyword, location: 2124 }), JSON.stringify({ items })]);
  const view = tab => getTool('ads/pla-research').handler(ctx(s, { keyword, tab, location: 2124 }, { location: '2124' }));
  const latest = await view('positions');
  assert.match(latest.kpis[2].value, /multiple currencies/i);
  assert.ok(!latest.charts?.length);
  const history = (await view('history')).tables[0].rows[0];
  assert.equal(history.low, null);
  assert.equal(history.high, null);
  const copies = (await view('copies')).tables[0].rows;
  assert.deepEqual(copies.map(r => r.currency).sort(), ['CAD', 'USD']);
  assert.ok(copies.every(r => r.priceRange.startsWith(r.currency)));
  const sellers = (await view('competitors')).tables[0].rows;
  assert.deepEqual(sellers.map(r => [r.currency, r.products, r.avgPrice]), [['CAD', 2, 21], ['USD', 1, 21]]);
});

test('launch-assistant: groups without a key (needs note), drafted copy with an injected Claude checked for length', async () => {
  const s = await seed();
  const dfs = fakeDfs(() => ({ result: [{ items: [
    { keyword: 'roof repair cost', keyword_info: { search_volume: 500, cpc: 4 } }, { keyword: 'roof repair cost estimate', keyword_info: { search_volume: 100, cpc: 6 } }, { keyword: 'emergency roof repair', keyword_info: { search_volume: 300, cpc: 9 } },
  ] }], cost: 0.0101 }));
  const grouped = await getTool('ads/launch-assistant').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}, dfs));
  assert.equal(grouped.state, 'ok');
  assert.equal(grouped.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.equal(grouped.tables.length, 1);
  assert.equal(grouped.tables[0].rows[0].head, 'cost');
  assert.equal(grouped.tables[0].rows[0].medianCpc, 6);
  config.anthropicKey = 'k';
  ads.deps.claude = async () => ({ text: 'Here you go:\n```json\n[{"group":"cost","headlines":["Roof Repair Quotes","Lexington Roof Repair Pros","This headline is far too long for Google"],"descriptions":["Same-week roof repair estimates in Lexington. Licensed and insured.","Short one."]}]\n```', usage: { input: 1, output: 1 }, model: 'm' });
  const vm = await getTool('ads/launch-assistant').handler(ctx(s, { run: true, keyword: 'roof repair' }, {}, dfs));
  assert.equal(vm.state, 'ok');
  const copy = vm.tables[1].rows;
  assert.equal(copy.length, 5);
  assert.equal(copy.filter((r) => r.ok === 'over 30').length, 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_docs')).n), 1);
});

test('ads-agent: needs without a key; with a key it fetches the page and returns length-checked variants', async () => {
  const s = await seed();
  const none = await getTool('ads/ads-agent').handler(ctx(s, { run: true, url: 'https://acmeroofing.example' }));
  assert.equal(none.state, 'needs');
  config.anthropicKey = 'k';
  ads.deps.fetchPage = async () => ({ html: '<html><head><title>Acme Roofing</title></head><body><h1>Flat roof repair in Lexington</h1><p>Same-week service.</p></body></html>', finalUrl: 'https://acmeroofing.example', bytes: 100 });
  ads.deps.claude = async (a) => { assert.match(a.user, /Same-week service/); return { text: '{"headlines":["Flat Roof Repair Lexington"],"descriptions":["Same-week flat roof repair from a local crew."],"callouts":["Same-week service"]}', usage: { input: 1, output: 1 }, model: 'm' }; };
  const vm = await getTool('ads/ads-agent').handler(ctx(s, { run: true, url: 'https://acmeroofing.example' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows.length, 3);
  assert.equal(vm.tables[0].rows.every((r) => r.ok === 'ok'), true);
});

test('all Ads pages render 200 through the app with honest states', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'a@example.com', password: 'longenough123', name: 'A', workspace: 'A Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017818' } });
  for (const [slug, re] of [['get-started', /cannot see/], ['launch-assistant', /Enter the product or service keyword/], ['ads-agent', /ANTHROPIC_API_KEY/], ['advertising-research', /Confirm to spend/], ['pla-research', /Enter a product keyword/]]) {
    const r = await app.inject({ method: 'GET', url: `/ads/${slug}`, headers: { cookie } });
    assert.equal(r.statusCode, 200, `${slug} -> ${r.statusCode}`);
    assert.match(r.body, re, slug);
    assert.match(r.body, /Source:/);
  }
});
