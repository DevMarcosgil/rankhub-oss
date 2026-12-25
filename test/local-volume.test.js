// City-level search volume: engine (cache key keyword + location + month, 30-day TTL, one paid task per 1,000
// keywords), project markets (verified codes only), the Volume switch on the keyword pages (page loads read the
// cache only; only the switch's Run spends, and it never buys the page's other blocks) and the seo/local-volume
// tool. DataForSEO is mocked through the adapter's http seam; no live call here.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, createBrowser } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const lv = await import('../src/engines/local-volume.js');
const { call, PRICE_ESTIMATE } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
const { findTool } = await import('../src/ia.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const RICH = 1017874;
const LEX = 1017818;
const months = (v) => Array.from({ length: 12 }, (_, i) => ({ year: 2025 + (i >= 3 ? 1 : 0), month: ((i + 9) % 12) + 1, search_volume: v }));
const VOL = { 'roof repair': { [RICH]: 90, [LEX]: 480 }, 'roof repair richmond ky': { [RICH]: 50, [LEX]: 10 }, 'metal roof': { [RICH]: 20, [LEX]: 140 } };
const svItem = (k, loc) => ({ keyword: k, spell: null, location_code: loc, language_code: 'en', search_partners: false, competition: 'HIGH', competition_index: 88, search_volume: VOL[k][loc], low_top_of_page_bid: 4.1, high_top_of_page_bid: 15.2, cpc: 9.37, monthly_searches: months(VOL[k][loc]) });
const LABS = (t) => [{ items_count: t.keywords.length, items: t.keywords.map((k) => ({ keyword: k, keyword_info: { search_volume: 1000, cpc: 5, competition: 0.5, competition_level: 'HIGH', monthly_searches: [] }, keyword_properties: { keyword_difficulty: 30 }, search_intent_info: { main_intent: 'commercial' } })) }];
const SUGG = (t) => [{ seed_keyword: t.keyword, seed_keyword_data: null, total_count: 2, items_count: 2, items: LABS({ keywords: ['roof repair richmond ky', 'metal roof'] })[0].items }];

let httpCalls = [];
const http = async (endpoint, tasks) => {
  httpCalls.push({ endpoint, task: tasks[0] });
  const t = tasks[0];
  let result;
  if (endpoint === lv.ADS_SV) result = t.keywords.filter((k) => VOL[k]).map((k) => svItem(k, t.location_code));
  else if (endpoint.includes('keyword_overview')) result = LABS(t);
  else if (endpoint.includes('keyword_suggestions') || endpoint.includes('keyword_ideas')) result = SUGG(t);
  else if (endpoint.includes('related_keywords')) result = [{ items: [] }];
  else if (endpoint.includes('serp/')) result = [{ items: [] }];
  else throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, cost: endpoint === lv.ADS_SV ? 0.09 : 0.02, tasks: [{ status_code: 20000, cost: endpoint === lv.ADS_SV ? 0.09 : 0.02, data: t, result }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const project = { id: 7, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: RICH, location_name: 'Richmond KY', settings: null };
const ctx = (input = {}, query = {}) => ({ req: { query, auth: { user: { ui_mode: 'advanced' } } }, user: { id: 1, role: 'owner' }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], dfs, log: console, input: { domain: '', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', match: 'all', include: '', exclude: '', run: false, ...input } });
const sv = () => httpCalls.filter((c) => c.endpoint === lv.ADS_SV);

// ---------- engine ----------
test('cleanKeywords: lowercases, dedupes, enforces Google Ads limits (80 chars, 10 words, no symbols)', () => {
  const r = lv.cleanKeywords(['Roof Repair', 'roof  repair', '', 'a b c d e f g h i j k', 'x'.repeat(81), 'roof <script>', 'metal roof']);
  assert.deepEqual(r.keywords, ['roof repair', 'metal roof']);
  assert.deepEqual(r.rejected.map((x) => x.reason), ['over 10 words', 'over 80 characters', 'symbols Google Ads refuses']);
  assert.equal(lv.cleanKeywords(Array.from({ length: 1005 }, (_, i) => `kw ${i}`)).dropped, 5);
});

test('price and estimate: one task per 1,000 keywords, measured live price 0.09', () => {
  assert.equal(PRICE_ESTIMATE[lv.ADS_SV], 0.09);
  assert.equal(lv.estimate(0), 0);
  assert.equal(lv.estimate(1), 0.09);
  assert.equal(lv.estimate(1000), 0.09);
  assert.equal(lv.estimate(1001), 0.18);
  assert.equal(lv.monthOf(new Date('2026-10-02T12:00:00Z')), '2026-10');
});

test('markets: verified codes only; default Richmond + Lexington when none saved', async () => {
  assert.deepEqual(lv.DEFAULT_MARKETS, [RICH, LEX]);
  const d = await lv.marketsFor(project);
  assert.deepEqual(d.map((m) => [m.code, m.label]), [[RICH, 'Richmond'], [LEX, 'Lexington']]);
  assert.equal(d[0].name, 'Richmond, Kentucky, United States');
  assert.ok(!lv.isMarketCode(1019628), 'Troy, Michigan is not in the verified list');
  assert.ok(!lv.isMarketCode(2840), 'a country is not a local market');
  let r = await lv.setMarkets(project.id, ['1019628']);
  assert.equal(r.ok, false);
  assert.match(r.error, /1019628/);
  r = await lv.setMarkets(project.id, [String(LEX), '1017825']);
  assert.equal(r.ok, true);
  assert.deepEqual((await lv.marketsFor(project)).map((m) => m.label), ['Lexington', 'Louisville']);
  assert.equal((await lv.setMarkets(project.id, [])).ok, false);
  assert.deepEqual((await lv.marketsFor(null)).map((m) => m.code), [RICH, LEX]);
});

test('localVolume: cache-only by default, one priced task on run, then $0 from the cache', async () => {
  httpCalls = [];
  let r = await lv.localVolume(['Roof Repair', 'metal roof'], RICH, { dfs });
  assert.equal(httpCalls.length, 0, 'no run = no call');
  assert.deepEqual(r.missing, ['roof repair', 'metal roof']);
  assert.equal(r.estimate, 0.09);
  assert.ok(r.rows.every((x) => x.status === 'not fetched' && x.volume === null));

  r = await lv.localVolume(['roof repair', 'metal roof', 'zz nothing here'], RICH, { dfs, run: true });
  assert.equal(sv().length, 1);
  assert.deepEqual(sv()[0].task, { keywords: ['roof repair', 'metal roof', 'zz nothing here'], location_code: RICH, language_code: 'en' });
  assert.equal(r.cost, 0.09);
  assert.equal(r.byKeyword.get('roof repair').volume, 90);
  assert.equal(r.byKeyword.get('roof repair').status, 'fetched');
  assert.equal(r.byKeyword.get('roof repair').cpc, 9.37);
  assert.equal(r.byKeyword.get('roof repair').competition, 'HIGH');
  assert.equal(r.byKeyword.get('roof repair').monthly_searches.length, 12);
  assert.equal(r.byKeyword.get('zz nothing here').status, 'no data', 'not returned = no data, stored');
  assert.equal(r.missing.length, 0);

  const rows = await q('SELECT keyword, location_code, month, search_volume, no_data FROM local_volume ORDER BY keyword');
  assert.equal(rows.length, 3);
  assert.ok(rows.every((x) => x.month === lv.monthOf() && Number(x.location_code) === RICH));

  httpCalls = [];
  r = await lv.localVolume(['roof repair', 'metal roof', 'zz nothing here'], RICH, { dfs, run: true });
  assert.equal(httpCalls.length, 0, 'everything cached: run spends nothing');
  assert.equal(r.byKeyword.get('metal roof').volume, 20);
  assert.equal(r.byKeyword.get('metal roof').status, 'cached');

  // Another city is its own cache key.
  r = await lv.localVolume(['roof repair'], LEX, { dfs });
  assert.deepEqual(r.missing, ['roof repair']);
});

test('localVolume: rows older than 30 days are stale; over 1,000 missing keywords = one task per 1,000', async () => {
  httpCalls = [];
  await lv.localVolume(['roof repair'], RICH, { dfs, run: true });
  await q('UPDATE local_volume SET fetched_at = DATE_SUB(fetched_at, INTERVAL 31 DAY)');
  let r = await lv.localVolume(['roof repair'], RICH, { dfs });
  assert.deepEqual(r.missing, ['roof repair'], '31-day-old row is not fresh');
  const many = Array.from({ length: 1000 }, (_, i) => `kw ${i}`).concat(['roof repair']);
  r = await lv.localVolume(many, RICH, { dfs });
  assert.equal(r.keywords.length, 1000, 'capped at one task per page');
  assert.equal(r.estimate, 0.09);
  await assert.rejects(() => lv.localVolume(['roof repair'], 1019628, { dfs }), /verified list/);
});

test('localVolume respects the D-402 cache-only client: a page load can never buy it', async () => {
  httpCalls = [];
  const pageDfs = { call: (e, t, o = {}) => call(e, t, { workspaceId: 1, plan: PLANS.internal, http, cacheOnly: true, ...o }) };
  await assert.rejects(() => lv.localVolume(['roof repair'], RICH, { dfs: pageDfs, run: true }), (e) => e.code === 'needs_run');
  assert.equal(httpCalls.length, 0);
});

// ---------- switch on the keyword pages ----------
test('registry: seo/local-volume is a tool in ia.js and the registry (REST /api/v1 + MCP read both)', () => {
  assert.ok(findTool('seo', 'local-volume'));
  assert.ok(getTool('seo/local-volume'));
  assert.deepEqual(findTool('seo', 'local-volume').tool.inputs, ['project', 'keyword', 'location']);
});

test('Keyword Explorer: National = page as before; a market adds a cached column at $0; the switch Run buys only local volume', async () => {
  httpCalls = [];
  // Seed the Labs blocks into the cache with the page's own Run.
  await getTool('seo/keyword-explorer').handler(ctx({ keyword: 'roof repair', run: true }, { f: '1' }));
  const labsCalls = httpCalls.length;
  assert.ok(labsCalls > 0);

  let vm = await getTool('seo/keyword-explorer').handler(ctx({ keyword: 'roof repair' }, { f: '1' }));
  assert.equal(httpCalls.length, labsCalls, 'plain load spends nothing');
  assert.deepEqual(vm.extra.localVolume.options.map((o) => o.label), ['National', 'Richmond', 'Lexington']);
  assert.ok(vm.extra.localVolume.options[0].active);
  assert.ok(!vm.tables[0].columns.some((c) => c.key === 'localVolume'), 'national: no local column');

  vm = await getTool('seo/keyword-explorer').handler(ctx({ keyword: 'roof repair' }, { f: '1', vol: String(LEX) }));
  assert.equal(httpCalls.length, labsCalls, 'picking a market spends nothing');
  const cols = vm.tables[0].columns.map((c) => c.key);
  assert.equal(cols[cols.indexOf('volume') + 1], 'localVolume');
  assert.equal(vm.tables[0].columns.find((c) => c.key === 'localVolume').label, 'Vol. Lexington');
  assert.ok(vm.tables[0].rows.every((r) => r.localVolume === null));
  assert.ok(vm.extra.localVolume.run, 'Run form offered');
  assert.deepEqual(vm.extra.localVolume.run.fields, { run: '1', action: 'local-volume', vol: String(LEX) });
  assert.match(vm.extra.localVolume.run.label, /about \$0.09/);
  assert.ok(!/run=1/.test(vm.extra.localVolume.options[1].href), 'switch links never carry run');

  vm = await getTool('seo/keyword-explorer').handler(ctx({ keyword: 'roof repair', run: true }, { f: '1', vol: String(LEX), run: '1', action: 'local-volume' }));
  const after = httpCalls.slice(labsCalls);
  assert.deepEqual(after.map((c) => c.endpoint), [lv.ADS_SV], 'exactly one Google Ads call, no Labs re-buy');
  assert.equal(after[0].task.location_code, LEX);
  const row = vm.tables[0].rows.find((r) => r.keyword === 'metal roof');
  assert.equal(row.localVolume, 140);
  assert.equal(vm.extra.localVolume.run, null, 'nothing left to buy');
  assert.match(vm.source.name, /google_ads\/search_volume/);
  assert.match(vm.computed, /Lexington/);
});

test('Keyword Overview: market KPI next to Volume; bulk tab gets the column', async () => {
  httpCalls = [];
  await lv.localVolume(['roof repair'], RICH, { dfs, run: true });
  await getTool('seo/keyword-overview').handler(ctx({ keyword: 'roof repair', run: true }, { f: '1' }));
  const n = httpCalls.length;
  const vm = await getTool('seo/keyword-overview').handler(ctx({ keyword: 'roof repair' }, { f: '1', vol: String(RICH) }));
  assert.equal(httpCalls.length, n);
  const i = vm.kpis.findIndex((k) => k.label === 'Volume');
  assert.equal(vm.kpis[i + 1].label, 'Volume (Richmond)');
  assert.equal(vm.kpis[i + 1].value, 90);
  assert.equal(vm.extra.localVolume.single.volume, 90);

  const bulk = await getTool('seo/keyword-overview').handler(ctx({ tab: 'bulk' }, { tab: 'bulk', bulk: 'roof repair\nmetal roof', vol: String(RICH) }));
  assert.equal(httpCalls.length, n, 'bulk tab without Run spends nothing');
  assert.equal(bulk.extra.localVolume.missing, 1, 'metal roof not fetched for Richmond yet');
});

test('Position Tracking: local column over tracked keywords; Run fetches them without queuing a rank check', async () => {
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", ?, "desktop"), (?, "metal roof", ?, "desktop")', [project.id, RICH, project.id, RICH]);
  httpCalls = [];
  let vm = await getTool('seo/position-tracking').handler(ctx({}, { vol: String(RICH) }));
  assert.equal(httpCalls.length, 0);
  assert.ok(vm.tables[0].columns.some((c) => c.key === 'localVolume'));
  assert.equal(vm.extra.localVolume.missing, 2);
  vm = await getTool('seo/position-tracking').handler(ctx({ run: true }, { vol: String(RICH), run: '1', action: 'local-volume' }));
  assert.deepEqual(httpCalls.map((c) => c.endpoint), [lv.ADS_SV]);
  const jobs = await q('SELECT id FROM jobs WHERE type = "rank_check"');
  assert.equal(jobs.length, 0, 'the local-volume Run is not a rank check');
  assert.deepEqual(vm.tables[0].rows.map((r) => [r.keyword, r.localVolume]).sort(), [['metal roof', 20], ['roof repair', 90]]);
});

// ---------- the Local Volume tool ----------
test('seo/local-volume: every market side by side from cache; Run buys only the chosen market; vol=all one task each', async () => {
  httpCalls = [];
  const h = getTool('seo/local-volume').handler;
  let vm = await h(ctx({}, { keywords: 'roof repair\nmetal roof', vol: String(RICH) }));
  assert.equal(vm.state, 'empty');
  assert.equal(httpCalls.length, 0);
  assert.match(vm.message, /never spends/);
  assert.equal(vm.extra.estimate, 0.09);

  vm = await h(ctx({ run: true }, { keywords: 'roof repair\nmetal roof', vol: String(RICH), run: '1', action: 'local-volume' }));
  assert.equal(sv().length, 1);
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.tables[0].columns.filter((c) => c.key.startsWith('v_')).map((c) => c.label), ['Vol. Richmond', 'Vol. Lexington']);
  const rr = vm.tables[0].rows.find((r) => r.keyword === 'roof repair');
  assert.equal(rr[`v_${RICH}`], 90);
  assert.equal(rr[`v_${LEX}`], null);
  assert.equal(rr[`m_${RICH}`].length, 12);
  assert.equal(vm.source.cost, 0.09);

  vm = await h(ctx({ run: true }, { keywords: 'roof repair\nmetal roof', vol: 'all', run: '1', action: 'local-volume' }));
  assert.equal(sv().length, 2, 'Richmond already cached: only Lexington bought');
  assert.equal(sv()[1].task.location_code, LEX);
  assert.equal(vm.tables[0].rows.find((r) => r.keyword === 'metal roof')[`v_${LEX}`], 140);
  assert.equal(vm.extra.missing, 0);
});

test('seo/local-volume: defaults to tracked keywords; Markets tab saves verified codes only with run', async () => {
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", ?, "desktop")', [project.id, RICH]);
  const h = getTool('seo/local-volume').handler;
  let vm = await h(ctx({}, {}));
  assert.equal(vm.extra.from, 'tracked');
  assert.equal(vm.kpis[0].value, 1);
  vm = await h(ctx({ tab: 'markets' }, { tab: 'markets', markets: ['1019628'], action: 'save-markets' }));
  assert.equal(vm.tables[0].rows.length, 2, 'no run = no write');
  vm = await h(ctx({ tab: 'markets', run: true }, { tab: 'markets', markets: ['1019628'], action: 'save-markets', run: '1' }));
  assert.equal(vm.state, 'error');
  vm = await h(ctx({ tab: 'markets', run: true }, { tab: 'markets', markets: [String(LEX)], action: 'save-markets', run: '1' }));
  assert.match(vm.flash, /Lexington/);
  assert.deepEqual(vm.tables[0].rows.map((r) => r.code), [LEX]);
});

test('pages render: switch on the three keyword pages, Local Volume page and Markets tab (HTML, no spend)', async () => {
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const browser = createBrowser(app); // CSRF handshake (SaaS)
    await browser.post('/signup', { email: 'lv@example.com', password: 'longenough123', name: 'T', workspace: 'W' });
    await q("UPDATE users SET ui_mode = 'advanced' WHERE email = 'lv@example.com'"); // prices are shown in Advanced mode
    await browser.post('/projects/new', { domain: 'example.com', location_code: String(RICH) });
    const cookie = browser.cookie();
    const before = (await q('SELECT COUNT(*) AS n FROM usage_ledger WHERE cached = 0'))[0].n;
    for (const url of [`/seo/keyword-overview?keyword=roof+repair&vol=${RICH}`, `/seo/keyword-overview?tab=bulk&bulk=roof+repair&vol=${LEX}`, `/seo/keyword-magic-tool?keyword=roof+repair&vol=${LEX}`, `/seo/position-tracking?vol=${RICH}`, '/seo/local-volume?keywords=roof+repair', '/seo/local-volume?tab=markets']) {
      const page = await app.inject({ method: 'GET', url, headers: { cookie } });
      assert.equal(page.statusCode, 200, url);
      if (!url.includes('local-volume')) assert.match(page.body, /Volume:<\/strong>/, url);
    }
    const ex = await app.inject({ method: 'GET', url: `/seo/keyword-overview?keyword=roof+repair&vol=${RICH}`, headers: { cookie } });
    assert.match(ex.body, /Run Richmond volume \(\d+ keywords?, about \$0.09/);
    const mk = await app.inject({ method: 'GET', url: '/seo/local-volume?tab=markets', headers: { cookie } });
    assert.match(mk.body, /Save markets/);
    assert.match(mk.body, /1017874/);
    const json = await app.inject({ method: 'GET', url: `/seo/local-volume?format=json&keywords=roof+repair&vol=${LEX}`, headers: { cookie } });
    assert.equal(json.json().extra.estimate, 0.09);
    const afterN = (await q('SELECT COUNT(*) AS n FROM usage_ledger WHERE cached = 0'))[0].n;
    assert.equal(afterN, before, 'no paid call from any page load');
    // Markets saved through the app (POST = the form's Save).
    const saved = await browser.post('/seo/local-volume?tab=markets', { run: '1', action: 'save-markets', markets: [String(LEX), String(RICH)] });
    assert.equal(saved.statusCode, 200);
    assert.match(saved.body, /Markets saved: Lexington, Richmond/);
  } finally {
    await app.close();
  }
});

test('live defect 2026-10-12: the market KPI counts keywords WITH volume; a "no data" row is named, not counted as measured', async () => {
  httpCalls = [];
  const h = getTool('seo/local-volume').handler;
  // 'zz nothing here' is not returned by Google Ads: stored as status 'no data', volume null
  const kw = 'roof repair\nmetal roof\nzz nothing here';
  await h(ctx({ run: true }, { keywords: kw, vol: String(RICH), run: '1', action: 'local-volume' }));
  const vm = await h(ctx({}, { keywords: kw, vol: String(RICH) }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].rows.find((r) => r.keyword === 'zz nothing here')[`v_${RICH}`], null);
  const k = vm.kpis.find((x) => x.label === 'Volume (Richmond)');
  assert.equal(k.value, 110);
  assert.match(k.sub, /^2 of 3 with volume · 1 no data/, k.sub);
  assert.equal(vm.tables[0].columns.find((c) => c.key === 'status').label, 'Status (Richmond)', 'the status column says which market it is for');
});
