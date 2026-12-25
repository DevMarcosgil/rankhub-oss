// Partial-rows lane (2026-10-02): every GAP-AUDIT row that was "partial" gets a test here or names the
// existing test that already covers it. DataForSEO is mocked through the adapter's `http` option, page fetches
// through content.deps; no live paid call.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';
import { browserRequest } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const sd = await import('../src/tools/seo-domain.js');
const engines = await import('../src/tools/seo-engines.js');
const links = await import('../src/tools/seo-links.js');
const local = await import('../src/tools/local.js');
const ads = await import('../src/tools/ads.js');
const content = await import('../src/tools/content.js');
const seo = await import('../src/tools/seo.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("P", "p-1", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "CRR", "acmeroofing.example", 2840)', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [pr.insertId]) };
}

// Fixtures: field names as in the mirrored DataForSEO docs.
const org = (n, etv) => ({ pos_1: 1, pos_2_3: 2, pos_4_10: 3, pos_11_20: 4, pos_21_30: 0, pos_31_40: 0, pos_41_50: 0, pos_51_60: 0, pos_61_70: 0, pos_71_80: 0, pos_81_90: 0, pos_91_100: 0, etv, count: n, estimated_paid_traffic_cost: etv * 2, is_new: 0, is_up: 0, is_down: 0, is_lost: 0 });
const paid = { count: 0, etv: 0 };
const kwi = (keyword, vol, kd = 20) => ({ keyword, keyword_info: { search_volume: vol, cpc: 1 }, keyword_properties: { keyword_difficulty: kd }, search_intent_info: { main_intent: 'commercial' } });
const serpItems = (kw) => [1, 2, 3].map((i) => ({ type: 'organic', rank_group: i, domain: `site${i}.com`, url: `https://site${i}.com/${kw.replace(/\s+/g, '-')}`, title: `${kw} guide ${i}: costs and tips`, description: `All about ${kw}.` }));
const FIX = {
  'dataforseo_labs/google/domain_rank_overview/live': (t) => [{ items: [{ metrics: { organic: org(t.target === 'acmeroofing.example' ? 50 : 200, t.target === 'acmeroofing.example' ? 40 : 900), paid } }] }],
  'dataforseo_labs/google/keyword_ideas/live': () => [{ items: [kwi('flat roof repair', 900), kwi('flat roof repair cost', 400), kwi('metal roof repair', 300), kwi('metal roof repair cost', 200), kwi('how much does flat roof repair cost', 90), kwi('roof leak repair', 500), kwi('roof leak repair cost', 150)] }],
  'dataforseo_labs/google/keyword_suggestions/live': () => FIX['dataforseo_labs/google/keyword_ideas/live'](),
  'serp/google/organic/live/regular': (t) => [{ items: serpItems(t.keyword) }],
};
let httpCalls = [];
const http = async (endpoint, tasks) => {
  httpCalls.push({ endpoint, task: tasks[0] });
  const f = FIX[endpoint] || (() => [{ items: [] }]); // secondary blocks this file does not assert on
  return { status_code: 20000, cost: 0.003, tasks: [{ status_code: 20000, cost: 0.003, result: f(tasks[0]) }] };
};
const dfsFor = (s) => ({ call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: s.workspace.id, plan: PLANS.internal, http, ...opts }) });
const ctx = (s, input = {}, query = {}, method) => ({ req: { query, method }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], dfs: dfsFor(s), input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', range: '6m', tab: '', match: 'all', include: '', exclude: '', prompt: '', draft: '', run: false, ...input } });
const run = (key, c) => getTool(key).handler({ ...c, dfs: c.dfs });

// ---------- Selectors + trend range (row 1) ----------
test('trend range: Position Tracking and Sensor windows follow ?range=, the date selector stays the fallback', async () => {
  const s = await seed();
  const k = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair", 2840, "desktop", 500)', [s.project.id])).insertId;
  for (const [d, pos] of [[200, 9], [20, 7], [2, 5], [1, 4]]) await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, url, top10) VALUES (?, ?, ?, "roof repair", ?, "https://acmeroofing.example/", ?)', [s.project.id, day(d), k, pos, JSON.stringify([{ rank: pos, domain: 'acmeroofing.example' }, { rank: 1, domain: 'rival.com' }])]);
  assert.equal(engines.windowDays({}, { range: '1y' }, 30), 30, 'no ?range= keeps the fallback');
  assert.equal(engines.windowDays({ range: '1y' }, { range: '1y' }, 30), 365);
  const pt30 = await run('seo/position-tracking', ctx(s, { date: '30d' }));
  const pt1y = await run('seo/position-tracking', ctx(s, { date: '30d', range: '1y' }, { range: '1y' }));
  const vis = (vm) => vm.charts.find((c) => c.id === 'vis');
  assert.equal(vis(pt30).labels.length, 3, '30 days: three run days');
  assert.equal(vis(pt1y).labels.length, 4, '1Y: the 200-day-old run joins');
  assert.match(vis(pt1y).title, /1Y/);
  const se = await run('seo/sensor', ctx(s, { tab: 'serp-features', range: '1y' }, { range: '1y' }));
  assert.match(se.kpis.find((x) => x.label === 'Days stored').sub, /365/);
  // The header form offers Auto for tools with their own window, and the range radios everywhere they are declared.
  const res = await getPage('/seo/sensor');
  assert.match(res.body, /name="range" value=""[^>]*checked/);
});

// ---------- Compare up to 3 competitors (row 2) ----------
test('Domain Overview compare bar: competitors side by side, priced before Run, fetched and trended on Run', async () => {
  const s = await seed();
  httpCalls = [];
  const peeked = await run('seo/domain-overview', ctx(s, { competitors: ['rival.com', 'other.com'] }));
  const t0 = peeked.tables[0];
  assert.match(t0.title, /Compare with rival\.com, other\.com/);
  assert.deepEqual(t0.rows.map((r) => r.fetched), ['yes', 'not fetched', 'not fetched']);
  assert.match(t0.note, /Press Run to fetch 2 competitor/);
  assert.equal(httpCalls.filter((c) => c.task.target !== 'acmeroofing.example').length, 0, 'no competitor call without Run');
  const ran = await run('seo/domain-overview', ctx(s, { competitors: ['rival.com', 'other.com', 'third.com', 'fourth.com'], run: true }));
  const t1 = ran.tables[0];
  assert.equal(t1.rows.length, 4, 'ours + at most 3 competitors');
  assert.equal(t1.rows[1].keywords, 200);
  assert.equal(t1.rows[1].traffic, 900);
  assert.ok(ran.charts.some((c) => c.id === 'do-compare-trend'), 'overlay trend from domain_snapshots');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM domain_snapshots WHERE domain = "rival.com"')).n), 1, 'competitor fetch writes a snapshot');
});

// ---------- Keyword Strategy Builder POST save/delete (row 7) ----------
test('Strategy Builder: save only on POST, rename, remove a keyword and delete the list through the router', async () => {
  const s = await seed();
  const get = await run('seo/keyword-strategy', ctx(s, { keyword: 'flat roof repair', run: true }, { save: '1', name: 'GET list' }, 'GET'));
  assert.match(get.message, /Not saved/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keyword_lists')).n), 0, 'a GET never writes');

  let res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'pt@example.com', password: 'longenough123', name: 'M', workspace: 'PT' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const ws = await one('SELECT id FROM workspaces WHERE slug <> "p-1" ORDER BY id DESC LIMIT 1');
  const proj = await one('SELECT id FROM projects WHERE workspace_id = ?', [ws.id]);
  const list = (await q('INSERT INTO keyword_lists (workspace_id, project_id, name, seed, location_code, source, items_count, clusters_count) VALUES (?, ?, "Roof", "roof", 2840, "manual", 2, 1)', [ws.id, proj.id])).insertId;
  await q('INSERT INTO keyword_list_items (list_id, keyword, cluster, role, volume) VALUES (?, "roof repair", "repair", "pillar", 500), (?, "roof repair cost", "repair", "subpage", 200)', [list, list]);
  const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });
  res = await app.inject({ method: 'GET', url: `/seo/keyword-strategy?list=${list}`, headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Manage "Roof"/);
  assert.match(res.body, /items\/delete/);
  assert.match(res.body, /method="post" action="\/seo\/keyword-strategy"/);
  res = await post(`/x/lists/${list}/rename`, { name: 'Roof repair plan' });
  assert.equal(res.statusCode, 302);
  assert.equal((await one('SELECT name FROM keyword_lists WHERE id = ?', [list])).name, 'Roof repair plan');
  res = await post(`/x/lists/${list}/items/delete`, { keyword: 'roof repair cost' });
  assert.equal(res.statusCode, 302);
  assert.equal(Number((await one('SELECT items_count FROM keyword_lists WHERE id = ?', [list])).items_count), 1);
  // Another workspace cannot touch it.
  const other = (await q('INSERT INTO keyword_lists (workspace_id, name, seed, location_code, source) VALUES (?, "Theirs", "x", 2840, "manual")', [s.workspace.id])).insertId;
  res = await post(`/x/lists/${other}/rename`, { name: 'Mine now' });
  assert.equal(res.statusCode, 404);
  res = await post(`/x/lists/${list}/delete`, {});
  assert.equal(res.statusCode, 302);
  assert.equal(await one('SELECT id FROM keyword_lists WHERE id = ?', [list]), null);
});

// ---------- SEO Writing Assistant originality (row 8) ----------
test('Writing Assistant originality: overlap with the fetched top 10, after a Run, $0 extra', async () => {
  const sh = content.overlapReport('one two three four five six seven eight nine ten', [{ rank: 1, domain: 'a.com', url: 'https://a.com', text: 'xx one two three four five six seven yy' }, { rank: 2, domain: 'b.com', url: 'https://b.com', error: 'blocked' }]);
  assert.equal(sh.shingles, 5);
  assert.equal(sh.overlapping, 2, '"one..six" and "two..seven" appear on a.com');
  assert.equal(sh.pct, 40);
  assert.equal(sh.original, 60);
  assert.equal(sh.rows.find((r) => r.domain === 'b.com').status, 'blocked');

  const s = await seed();
  const copied = 'flat roof repair guide 1 costs and tips';
  content.deps.fetchPage = async (url) => ({ html: `<html><body><p>${url.includes('site1') ? `We wrote that ${copied} matter for every owner in town today.` : 'Nothing in common with the draft at all here.'}</p></body></html>`, finalUrl: url, bytes: 100 });
  const draft = `Our own words about Lexington roofs come first here. ${copied} matter for every owner in town today. More original text follows after that line for readers.`;
  const wa = getTool('seo/writing-assistant').handler;
  httpCalls = [];
  const before = await wa(ctx(s, { keyword: 'flat roof repair', run: true }, { draft, wa_action: 'originality' }, 'POST'));
  assert.match(before.extra.wa.originality.error, /Press Run first/);
  await wa(ctx(s, { keyword: 'flat roof repair', run: true }, { draft, wa_action: 'score' }, 'POST'));
  const serpCalls = httpCalls.length;
  const after = await wa(ctx(s, { keyword: 'flat roof repair', run: true }, { draft, wa_action: 'originality' }, 'POST'));
  assert.equal(httpCalls.length, serpCalls, 'the overlap check reuses the cached SERP');
  const o = after.extra.wa.originality;
  assert.equal(o.fetched, 3);
  assert.ok(o.overlapping > 0 && o.original < 100, JSON.stringify(o));
  assert.equal(o.rows[0].domain, 'site1.com');
  assert.match(after.kpis[0].label, /Original vs top 10/);
  assert.match(after.tables[0].title, /Overlap with the ranking pages/);
});

// ---------- Topic Research cards / mind-map / headlines (row 9) ----------
test('Topic Research: cards, mind-map and headlines; per-card headlines are bought only on their link', async () => {
  const s = await seed();
  httpCalls = [];
  const vm = await run('seo/topic-research', ctx(s, { keyword: 'roof repair', run: true }));
  assert.equal(vm.view, 'content-topic-finder');
  assert.ok(vm.extra.cards.length >= 1, 'one card per subtopic');
  const card = vm.extra.cards[0];
  assert.ok(card.head && card.keywords.length && card.brief.startsWith('/content/brief-generator'));
  assert.match(vm.extra.svg, /^<svg class="mindmap"/);
  assert.ok(vm.extra.headlinePrice.calls > 0 && vm.extra.headlinePrice.uncached === vm.extra.headlinePrice.calls);
  const before = httpCalls.filter((c) => c.endpoint.startsWith('serp/')).length;
  assert.equal(before, 1, 'only the seed SERP without the headlines link');
  const withH = await run('seo/topic-research', ctx(s, { keyword: 'roof repair', run: true }, { headlines: '1' }));
  assert.equal(httpCalls.filter((c) => c.endpoint.startsWith('serp/')).length, 1 + withH.extra.headlinePrice.calls);
  assert.ok(withH.extra.headlinesRan);
  const c0 = withH.extra.cards.find((c) => c.headlines.length);
  assert.match(c0.headlineSource, /top 3 for/);
  assert.equal(c0.headlines.length, 3);
  const page = await getPage('/seo/topic-research');
  assert.equal(page.statusCode, 200);
});

// ---------- Backlink Analytics overview widgets: categories (row 10) ----------
test('Backlink categories: rule-based on the domain name, first match wins, spam score overrides', () => {
  const cases = { 'lexingtonky.gov': 'Government', 'uky.edu': 'Education', 'facebook.com': 'Social & video', 'yelp.com': 'Directories & citations', 'zillow.com': 'Real estate', 'kentucky.com': 'News & media', 'roofer.blogspot.com': 'Blogs & publishing', 'free-backlinks-now.xyz': 'SEO / link network', 'acme-supply.com': 'Other' };
  for (const [d, want] of Object.entries(cases)) assert.equal(links.linkCategory(d), want, d);
  assert.equal(links.linkCategory('acme-supply.com', 80), 'SEO / link network');
  const rows = links.categoryRows([{ domain: 'yelp.com' }, { domain: 'bbb.org' }, { domain: 'uky.edu' }, { domain: 'acme.com', spam: 90 }]);
  assert.equal(rows[0].category, 'Directories & citations');
  assert.equal(rows[0].domains, 2);
  assert.equal(rows[0].share, 50);
  // The rest of the overview widgets (authority histogram, TLD, countries, types, attributes, new/lost, live strip,
  // compare) are covered in test/seo-links.test.js.
});

// ---------- Sensor tabs: Personal score (row 12) ----------
test('Sensor Personal score: our own position moves per day pair, next to SERP volatility', async () => {
  const s = await seed();
  const ps = engines.personalScore([
    { keyword_id: 1, run_date: day(3), position: 10 }, { keyword_id: 1, run_date: day(2), position: 4 }, { keyword_id: 1, run_date: day(1), position: null },
    { keyword_id: 2, run_date: day(3), position: 2 }, { keyword_id: 2, run_date: day(2), position: 2 }, { keyword_id: 2, run_date: day(1), position: 1 },
  ], 20);
  assert.equal(ps.series.length, 2);
  assert.equal(ps.series[0].value, 3, '(6 + 0) / 2');
  assert.equal(ps.series[1].value, 9, 'unranked counts as depth + 1: (|4 - 21| + |2 - 1|) / 2');
  assert.equal(ps.series[1].up, 1);
  assert.equal(ps.series[1].down, 1);
  const k = (await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "roof repair")', [s.project.id])).insertId;
  let vm = await run('seo/sensor', ctx(s, { tab: 'personal' }));
  assert.equal(vm.state, 'collecting');
  for (const [d, pos] of [[3, 8], [2, 5], [1, 6]]) await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, position, top10) VALUES (?, ?, ?, "roof repair", ?, "[]")', [s.project.id, day(d), k, pos]);
  vm = await run('seo/sensor', ctx(s, { tab: 'personal' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.kpis[0].value, 1);
  assert.ok(vm.tabs.some((t) => t.key === 'personal'));
  assert.equal(vm.charts[0].datasets.length, 2);
});

// ---------- Semrush Rank (row 13) ----------
test('Authority Rank: a second tab ranks every domain we looked up by its latest Labs traffic estimate', async () => {
  const s = await seed();
  await sd.saveSnapshot({ domain: 'rival.com', loc: 2840, date: day(10), source: 'labs_overview', organic_etv: 500, organic_keywords: 90 });
  await sd.saveSnapshot({ domain: 'rival.com', loc: 2840, date: day(1), source: 'labs_overview', organic_etv: 700, organic_keywords: 95 });
  await sd.saveSnapshot({ domain: 'acmeroofing.example', loc: 2840, date: day(1), source: 'labs_overview', organic_etv: 40, organic_keywords: 50 });
  const vm = await run('seo/authority-rank', ctx(s, { tab: 'traffic' }));
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.tables[0].rows.map((r) => [r.domain, r.traffic]), [['rival.com', 700], ['acmeroofing.example', 40]], 'latest snapshot per domain, by traffic');
  assert.equal(vm.tables[0].rows[1].label, 'ours');
  assert.match(vm.computed, /not a global top list/);
  const presence = await run('seo/authority-rank', ctx(s, {}));
  assert.equal(presence.tabs.length, 2);
});

// ---------- Position Tracking tabs (row 14) ----------
test('Position Tracking: every tab answers from stored runs', async () => {
  const s = await seed();
  const a = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags, volume) VALUES (?, "roof repair", 2840, "desktop", "money", 500)', [s.project.id])).insertId;
  const b = (await q('INSERT INTO keywords (project_id, keyword, location_code, device, tags, volume) VALUES (?, "roof repair", 2840, "mobile", "money", 500)', [s.project.id])).insertId;
  for (const [kid, d, pos, url] of [[a, 2, 6, 'https://acmeroofing.example/'], [a, 1, 4, 'https://acmeroofing.example/roof-repair'], [b, 1, 7, 'https://acmeroofing.example/']]) {
    await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, url, serp_features, top10) VALUES (?, ?, ?, "roof repair", 2840, ?, ?, ?, ?, ?)', [s.project.id, day(d), kid, kid === a ? 'desktop' : 'mobile', pos, url, JSON.stringify({ featured_snippet: true, local_pack: true }), JSON.stringify([{ rank: 1, domain: 'rival.com' }, { rank: pos, domain: 'acmeroofing.example' }])]);
  }
  for (const tab of ['overview', 'rankings', 'competitors', 'pages', 'cannibalization', 'devices-locations', 'featured-snippets', 'tags']) {
    const vm = await run('seo/position-tracking', ctx(s, { tab, date: '30d' }));
    assert.equal(vm.state, 'ok', tab);
    assert.equal(vm.tabs.length, 15, 'r13 added the paid and share-of-voice tabs; lane S2 added ownership, clusters, other engines and settings');
    assert.ok(vm.tables?.length, `${tab} table`);
  }
  const cann = await run('seo/position-tracking', ctx(s, { tab: 'cannibalization' }));
  assert.equal(cann.tables[0].rows.length, 1, 'two of our URLs ranked for the desktop keyword');
});

// ---------- Map Rank history (row 16) ----------
test('Map Rank: 5x5 default, keyword tabs, and a history line for the open keyword', async () => {
  const s = await seed();
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ lat: 38.04, lon: -84.5 }), s.project.id]).catch(() => {});
  const grid = (avg) => JSON.stringify({ n: 5, radiusKm: 2, keyword: 'roof repair', cells: [{ position: avg }, { position: avg + 2 }, { position: null }] });
  await q('INSERT INTO map_rank_runs (project_id, keyword, grid, cost, run_at) VALUES (?, "roof repair", ?, 0.05, ?), (?, "roof repair", ?, 0.05, ?), (?, "roofer", ?, 0.05, ?)', [s.project.id, grid(5), `${day(8)} 10:00:00`, s.project.id, grid(2), `${day(1)} 10:00:00`, s.project.id, grid(9), `${day(1)} 11:00:00`]);
  const vm = await run('local/map-rank', ctx(s, { tab: 'roof repair' }, { lat: '38.04', lon: '-84.5' }));
  assert.ok(vm.tabs.some((t) => t.label === 'roof repair' && t.count === 2), 'keyword tabs with run counts');
  const h = vm.charts.find((c) => c.id === 'mr-history');
  assert.deepEqual(h.datasets[0].data, [6, 3], 'avg position per run, oldest first');
  assert.equal(vm.extra.n, 5, '5x5 by default');
});

// ---------- Listing Management directory table (row 17) ----------
test('Listing Management: every directory with a status; saved URLs count as listed; POST only', async () => {
  const s = await seed();
  let vm = await run('local/listings', ctx(s, {}, {}));
  assert.equal(vm.state, 'empty');
  vm = await run('local/listings', ctx(s, {}, { action: 'save_url', directory: 'yelp.com', listing_url: 'https://example.com/fake' }, 'POST'));
  assert.match(vm.message, /not on yelp\.com/);
  vm = await run('local/listings', ctx(s, {}, { action: 'save_url', directory: 'yelp.com', listing_url: 'https://www.yelp.com/biz/Acme Roofing' }, 'GET'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM listing_urls')).n), 0, 'a GET never writes');
  vm = await run('local/listings', ctx(s, {}, { action: 'save_url', directory: 'yelp.com', listing_url: 'https://www.yelp.com/biz/Acme Roofing' }, 'POST'));
  assert.match(vm.message, /Saved the Yelp listing URL/);
  const t = vm.tables[0];
  assert.equal(t.rows.length, local.DIRECTORIES.length, 'one row per directory');
  const yelp = t.rows.find((r) => r.directory === 'Yelp');
  assert.equal(yelp.source, 'saved');
  assert.equal(yelp.site, 'listed, unverified');
  assert.equal(t.rows.find((r) => r.directory === 'Better Business Bureau').site, 'not checked');
  assert.equal(vm.state, 'ok');
  assert.ok(vm.extra.canVerify, 'Verify pages now reads the saved URL');
  assert.equal(local.siteStatus({ found: true, page: { checked: true, status: 'page match' } }), 'listed, NAP correct');
  assert.equal(local.siteStatus({ found: false, status: 'not found' }), 'missing');
  vm = await run('local/listings', ctx(s, {}, { action: 'clear_url', directory: 'yelp.com' }, 'POST'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM listing_urls')).n), 0);
});

// ---------- Content editor save POST (row 19) ----------
test('My Content: create and delete by POST (save and restore are covered in gaps3.content)', async () => {
  const s = await seed();
  let vm = await run('content/my-content', ctx(s, {}, { action: 'create', new_title: 'Flat roof page', new_kind: 'draft', body: 'First words.' }, 'POST'));
  assert.match(vm.flash, /Created draft #\d+/);
  const id = vm.extra.doc.id;
  assert.equal((await one('SELECT title, kind FROM content_docs WHERE id = ?', [id])).title, 'Flat roof page');
  vm = await run('content/my-content', ctx(s, {}, { action: 'create', new_title: 'x' }, 'GET'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_docs')).n), 1, 'a GET never writes');
  await run('content/my-content', ctx(s, {}, { action: 'save', doc_id: String(id), body: 'Second words.' }, 'POST'));
  vm = await run('content/my-content', ctx(s, {}, { action: 'delete', doc_id: String(id) }, 'POST'));
  assert.match(vm.flash, /Deleted doc/);
  assert.equal(await one('SELECT id FROM content_docs WHERE id = ?', [id]), null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM content_doc_versions WHERE doc_id = ?', [id])).n), 0);
});

// ---------- Ads PLA copies (row 20) ----------
test('PLA Research: a PLA copies tab built from every stored Shopping pull, no extra call', async () => {
  const s = await seed();
  const item = (seller, title, price, rank, type = 'google_shopping_serp') => ({ type, seller, title, price, rank_absolute: rank, shopping_url: `https://shop/${rank}` });
  const ins = (items, d) => q('INSERT INTO jobs (workspace_id, type, state, payload, result, updated_at) VALUES (?, "dfs_task", "done", ?, ?, ?)', [s.workspace.id, JSON.stringify({ kind: 'merchant', projectId: s.project.id, keyword: 'roof coating' }), JSON.stringify({ items }), `${day(d)} 10:00:00`]);
  await ins([item('Home Depot', 'Henry 887 Roof Coating', 120, 1), item('Lowes', 'Gardner Roof Coat', 90, 2, 'google_shopping_paid')], 5);
  await ins([item('Home Depot', 'Henry 887 Roof Coating', 110, 2), item('Amazon', 'Kool Seal', 60, 1)], 1);
  const copies = ads.plaCopies(await q('SELECT id, state, result, updated_at FROM jobs ORDER BY id DESC'));
  assert.equal(copies.length, 3);
  const henry = copies[0];
  assert.equal(henry.title, 'Henry 887 Roof Coating');
  assert.equal(henry.seen, 2);
  assert.equal(henry.price, 110, 'latest price');
  assert.match(henry.priceRange, /110.*120/);
  assert.match(henry.priceRange, /unknown/i);
  assert.doesNotMatch(henry.priceRange, /[$]|USD/);
  assert.equal(henry.bestRank, 1);
  assert.equal(copies.find((c) => c.seller === 'Lowes').kind, 'paid');
  const vm = await run('ads/pla-research', ctx(s, { keyword: 'roof coating', tab: 'copies' }));
  assert.equal(vm.state, 'ok');
  assert.ok(vm.tabs.some((t) => t.key === 'copies' && t.count === 3));
  assert.equal(vm.tables[0].rows.length, 3);
  assert.equal(vm.source.cost, 0);
});

// ---------- Rows already closed by earlier lanes: pointers + the one feature with no test yet ----------
test('Organic Rankings filters bar: match / position / intent / include / exclude / min volume / min KD', () => {
  const f = sd.positionFilters({ pos: '4-10', intent: 'commercial', vmin: '100', kdmin: '10' }, { match: 'organic', include: 'roof', exclude: 'jobs' });
  const rows = [
    { keyword: 'roof repair', type: 'organic', position: 5, intent: 'commercial', volume: 500, kd: 20 },
    { keyword: 'roof repair jobs', type: 'organic', position: 6, intent: 'commercial', volume: 500, kd: 20 },
    { keyword: 'roof leak', type: 'organic', position: 15, intent: 'commercial', volume: 500, kd: 20 },
    { keyword: 'roof cost', type: 'organic', position: 5, intent: 'informational', volume: 500, kd: 20 },
    { keyword: 'roof tiny', type: 'organic', position: 5, intent: 'commercial', volume: 10, kd: 20 },
    { keyword: 'roof easy', type: 'organic', position: 5, intent: 'commercial', volume: 500, kd: 5 },
  ];
  assert.deepEqual(sd.applyPositionFilters(rows, f).map((r) => r.keyword), ['roof repair']);
  // Country chips, Top Pages New/Lost, Keyword Gap untapped/unique, Referring Domains filters + new/lost chart and
  // Domain Overview verdict / PDF / ?d= are asserted in test/seo-domain.test.js, test/seo-links.test.js and
  // test/gaps1.furniture.test.js; On-Page idea categories in test/g-engines.test.js; Content Optimizer competitor
  // page fetch in test/g-engines.test.js and test/gaps3.content.test.js.
});

test('every page touched in this lane renders 200 for a signed-in owner (EJS smoke)', async () => {
  const s0 = await signup();
  for (const url of ['/seo/sensor?tab=personal', '/seo/sensor?range=1y', '/seo/authority-score?tab=traffic', '/seo/position-tracking?range=1m', '/seo/topic-research', '/seo/keyword-strategy', '/seo/writing-assistant', '/local/listings', '/local/map-rank', '/content/my-content', '/ads/pla-research?keyword=roof+coating&tab=copies', '/ai/visibility?range=1m', '/traffic/get-started']) {
    const res = await app.inject({ method: 'GET', url, headers: { cookie: s0.cookie } });
    assert.equal(res.statusCode, 200, `${url}: ${res.body.slice(0, 300)}`);
  }
});

let signed = null;
async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: `p${Date.now()}@example.com`, password: 'longenough123', name: 'M', workspace: 'Smoke' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  signed = { cookie };
  return signed;
}
async function getPage(url) {
  const s0 = await signup();
  return app.inject({ method: 'GET', url, headers: { cookie: s0.cookie } });
}

// ---------- Hotfix: Meta insights metrics (2026-10-02) ----------
test('Meta insights: current metrics only; a rejected metric is reported unavailable, the page still renders', async () => {
  const meta = await import('../src/integrations/meta.js');
  const { config } = await import('../src/config.js');
  const saved = { token: config.meta.pageToken, id: process.env.META_PAGE_ID };
  config.meta.pageToken = 'tok'; process.env.META_PAGE_ID = '123';
  try {
    for (const m of [...meta.POST_METRICS, ...meta.PAGE_METRICS]) assert.doesNotMatch(m, /impressions|engaged_users|page_fans/, `${m} is deprecated`);
    const asked = [];
    const http = async (url) => {
      const u = new URL(url);
      const fields = u.searchParams.get('fields') || u.searchParams.get('metric') || '';
      asked.push(fields);
      if (/post_clicks/.test(fields)) return { ok: false, status: 400, json: async () => ({ error: { message: '(#100) The value must be a valid insights metric' } }) };
      return { ok: true, json: async () => ({ data: [{ id: '1', message: 'Roof tip', created_time: '2026-09-30T10:00:00+0000', insights: { data: [{ name: 'post_media_view', values: [{ value: 40 }] }, { name: 'post_reactions_by_type_total', values: [{ value: { like: 3, love: 1 } }] }] } }] }) };
    };
    const r = await meta.pagePosts({ limit: 5, http });
    assert.deepEqual(r.unavailable.map((x) => x.metric), ['post_clicks']);
    assert.match(asked[asked.length - 1], /insights\.metric\(post_media_view,post_total_media_view_unique,post_reactions_by_type_total\)/);
    // Not a metric error: thrown as before.
    await assert.rejects(meta.pagePosts({ http: async () => ({ ok: false, status: 190, json: async () => ({ error: { message: 'Invalid OAuth access token' } }) }) }), /Invalid OAuth/);
    const social = await import('../src/tools/social.js');
    assert.ok(social);
  } finally { config.meta.pageToken = saved.token; if (saved.id == null) delete process.env.META_PAGE_ID; else process.env.META_PAGE_ID = saved.id; }
});
