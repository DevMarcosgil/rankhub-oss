import { browserRequest } from './helpers.js';
// Handler tests against the real test DB with DataForSEO's HTTP mocked through the
// adapter's `http` option. Fixtures follow the field names in the mirrored docs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool, registeredKeys } = await import('../src/tools/registry.js');
const { labsLocation, cleanDomain } = await import('../src/tools/seo.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

// ---- fixtures (shapes from reference/dataforseo/pages) ----
const metrics = (n = 100) => ({
  organic: { pos_1: 2, pos_2_3: 3, pos_4_10: 5, pos_11_20: 10, pos_21_30: 10, pos_31_40: 10, pos_41_50: 10, pos_51_60: 10, pos_61_70: 10, pos_71_80: 10, pos_81_90: 10, pos_91_100: 10, etv: n * 12.5, count: n, estimated_paid_traffic_cost: n * 40, is_new: 4, is_up: 6, is_down: 3, is_lost: 2 },
  paid: { pos_1: 1, pos_2_3: 0, pos_4_10: 0, pos_11_20: 0, pos_21_30: 0, pos_31_40: 0, pos_41_50: 0, pos_51_60: 0, pos_61_70: 0, pos_71_80: 0, pos_81_90: 0, pos_91_100: 0, etv: 3, count: 1, estimated_paid_traffic_cost: 50, is_new: 0, is_up: 0, is_down: 0, is_lost: 0 },
});
const kwData = (keyword, vol = 1000, extra = {}) => ({
  se_type: 'google', keyword, location_code: 2840, language_code: 'en',
  keyword_info: { search_volume: vol, cpc: 4.2, competition: 0.5, competition_level: 'MEDIUM', monthly_searches: Array.from({ length: 12 }, (_, i) => ({ year: 2026, month: i + 1, search_volume: vol })), search_volume_trend: { monthly: 0, quarterly: 5, yearly: 10 } },
  keyword_properties: { keyword_difficulty: 42, core_keyword: null },
  serp_info: { serp_item_types: ['organic', 'local_pack', 'people_also_ask'], se_results_count: 1234567 },
  avg_backlinks_info: { backlinks: 120, dofollow: 90, referring_pages: 100, referring_domains: 30, referring_main_domains: 28, rank: 250, main_domain_rank: 400 },
  search_intent_info: { main_intent: 'commercial', foreign_intent: ['informational'] },
  ...extra,
});
const rankedItem = (keyword, pos, vol) => ({ se_type: 'google', keyword_data: kwData(keyword, vol), ranked_serp_element: { se_type: 'google', serp_item: { type: 'organic', rank_group: pos, rank_absolute: pos + 1, domain: 'example.com', title: `${keyword} | Example`, url: `https://example.com/${keyword.replace(/\s+/g, '-')}`, is_featured_snippet: false, etv: vol * 0.1, estimated_paid_traffic_cost: vol * 0.4, rank_changes: { previous_rank_absolute: pos + 3, is_new: false, is_up: true, is_down: false } } } });
const backlink = (i, over = {}) => ({ type: 'backlink', domain_from: `site${i}.com`, url_from: `https://site${i}.com/page`, url_from_https: true, domain_to: 'example.com', url_to: 'https://example.com/', tld_from: 'com', is_new: false, is_lost: false, backlink_spam_score: 0, rank: 300, page_from_rank: 200, domain_from_rank: 400, domain_from_ip: `10.0.${i}.1`, page_from_external_links: 10, page_from_title: `Site ${i}`, first_seen: '2025-01-01 00:00:00 +00:00', last_seen: '2026-09-01 00:00:00 +00:00', item_type: 'anchor', dofollow: true, anchor: 'example', links_count: 1, ...over });

const FIX = {
  'dataforseo_labs/google/domain_rank_overview/live': (t) => [{ se_type: 'google', target: t.target, location_code: t.location_code, language_code: 'en', total_count: 1, items_count: 1, items: [{ se_type: 'google', location_code: t.location_code, language_code: 'en', metrics: metrics(t.target === 'example.com' ? 100 : 250) }] }],
  'dataforseo_labs/google/ranked_keywords/live': (t) => [{ se_type: 'google', target: t.target, location_code: 2840, language_code: 'en', total_count: 3, items_count: 3, metrics: metrics(3), items: [rankedItem('roof repair', 3, 5000), rankedItem('roof leak fix', 8, 900), rankedItem('metal roof cost', 15, 1200)] }],
  'dataforseo_labs/google/competitors_domain/live': (t) => [{ se_type: 'google', target: t.target, total_count: 2, items_count: 2, items: [{ se_type: 'google', domain: 'rival.com', avg_position: 12.5, sum_position: 100, intersections: 8, full_domain_metrics: metrics(400), metrics: metrics(8) }, { se_type: 'google', domain: 'other.com', avg_position: 20, sum_position: 100, intersections: 5, full_domain_metrics: metrics(90), metrics: metrics(5) }] }],
  'dataforseo_labs/google/relevant_pages/live': (t) => [{ se_type: 'google', target: t.target, total_count: 2, items_count: 2, items: [{ se_type: 'google', page_address: 'https://example.com/', metrics: metrics(60) }, { se_type: 'google', page_address: 'https://example.com/roof-repair', metrics: metrics(40) }] }],
  'dataforseo_labs/google/historical_rank_overview/live': (t) => [{ se_type: 'google', target: t.target, total_count: 2, items_count: 2, items: [{ se_type: 'google', year: 2026, month: 7, metrics: metrics(80) }, { se_type: 'google', year: 2026, month: 8, metrics: metrics(90) }] }],
  'dataforseo_labs/google/domain_intersection/live': (t) => [{ se_type: 'google', target1: t.target1, target2: t.target2, total_count: 2, items_count: 2, items: t.intersections
    ? [{ se_type: 'google', keyword_data: kwData('roof repair', 5000), first_domain_serp_element: { rank_group: 9, url: 'https://example.com/a' }, second_domain_serp_element: { rank_group: 2, url: 'https://rival.com/a' } }, { se_type: 'google', keyword_data: kwData('roof estimate', 400), first_domain_serp_element: { rank_group: 1, url: 'https://example.com/b' }, second_domain_serp_element: { rank_group: 7, url: 'https://rival.com/b' } }]
    : [{ se_type: 'google', keyword_data: kwData('commercial roofing', 2000), first_domain_serp_element: { rank_group: 4, url: 'https://rival.com/c' } }, { se_type: 'google', keyword_data: kwData('roof coating', 800), first_domain_serp_element: { rank_group: 6, url: 'https://rival.com/d' } }] }],
  'dataforseo_labs/google/keyword_overview/live': (t) => [{ se_type: 'google', location_code: 2840, language_code: 'en', items_count: 1, items: [kwData(t.keywords[0], 2400)] }],
  'dataforseo_labs/google/keyword_suggestions/live': (t) => [{ se_type: 'google', seed_keyword: t.keyword, seed_keyword_data: kwData(t.keyword, 2400), total_count: 3, items_count: 3, items: [kwData(`${t.keyword} cost`, 800), kwData(`${t.keyword} near me`, 600), kwData(`how much is ${t.keyword}`, 200, { avg_backlinks_info: null })] }],
  'dataforseo_labs/google/keyword_ideas/live': (t) => [{ se_type: 'google', seed_keywords: t.keywords, total_count: 2, items_count: 2, items: [kwData('roofing contractor', 3000), kwData('why does my roof leak', 500)] }],
  'dataforseo_labs/google/related_keywords/live': (t) => [{ se_type: 'google', seed_keyword: t.keyword, total_count: 1, items_count: 1, items: [{ se_type: 'google', keyword_data: kwData('roof patch', 300), depth: 1, related_keywords: ['roof patch kit'] }] }],
  'backlinks/summary/live': (t) => [{ target: t.target, first_seen: '2020-01-18 11:50:58 +00:00', lost_date: null, rank: 371, backlinks: 4124, backlinks_spam_score: 8, crawled_pages: 215, info: { ip_address: '172.67.129.80', country: 'US', target_spam_score: 0 }, internal_links_count: 2550, external_links_count: 1841, broken_backlinks: 20, broken_pages: 26, referring_domains: 1237, referring_domains_nofollow: 100, referring_main_domains: 1143, referring_main_domains_nofollow: 90, referring_ips: 1040, referring_subnets: 642, referring_pages: 3878, referring_pages_nofollow: 300, referring_links_tld: { com: 2600, net: 108, org: 103 }, referring_links_types: { anchor: 3666, redirect: 190, image: 21 }, referring_links_attributes: { noopener: 896, nofollow: 300 }, referring_links_platform_types: { cms: 1322 }, referring_links_countries: { US: 386 } }],
  'backlinks/backlinks/live': (t) => [{ target: t.target, mode: t.mode, total_count: 4124, items_count: 4, items: [backlink(1), backlink(2, { tld_from: 'xyz', domain_from: 'spam2.xyz', domain_from_rank: 5, anchor: 'casino bonus', backlink_spam_score: 85, page_from_external_links: 400 }), backlink(3, { domain_from_rank: 120 }), backlink(4)] }],
  'backlinks/referring_domains/live': (t) => [{ target: t.target, total_count: 1237, items_count: 2, items: [{ type: 'backlinks_referring_domain', domain: 'menaccessories.net', rank: 302, backlinks: 98, first_seen: '2021-10-16 16:46:16 +00:00', lost_date: null, backlinks_spam_score: 0, referring_pages: 98, referring_pages_nofollow: 0, referring_links_tld: { net: 98 }, referring_links_platform_types: { blogs: 98 }, referring_links_countries: { US: 98 } }, { type: 'backlinks_referring_domain', domain: 'junk.top', rank: 12, backlinks: 5000, first_seen: '2026-01-01 00:00:00 +00:00', lost_date: null, backlinks_spam_score: 70, referring_pages: 5000, referring_pages_nofollow: 5000, referring_links_tld: { top: 5000 }, referring_links_platform_types: { unknown: 5000 }, referring_links_countries: { '': 5000 } }] }],
  'backlinks/anchors/live': (t) => [{ target: t.target, total_count: 10, items_count: 2, items: [{ type: 'backlinks_anchor', anchor: 'example', backlinks: 400, referring_domains: 80, referring_domains_nofollow: 5 }, { type: 'backlinks_anchor', anchor: 'roof repair', backlinks: 120, referring_domains: 30, referring_domains_nofollow: 2 }] }],
  'backlinks/domain_intersection/live': (t) => [{ targets: t.targets, total_count: 2, items_count: 2, items: [{ domain_intersection: { 1: { type: 'backlinks_domain_intersection', target: 'directory.com', rank: 600, backlinks: 12, first_seen: '2024-01-01 00:00:00 +00:00', backlinks_spam_score: 0 }, 2: { type: 'backlinks_domain_intersection', target: 'directory.com', rank: 590, backlinks: 3, first_seen: '2024-02-01 00:00:00 +00:00', backlinks_spam_score: 0 } }, summary: { intersections_count: 2 } }, { domain_intersection: { 1: { type: 'backlinks_domain_intersection', target: 'localnews.com', rank: 450, backlinks: 1, first_seen: '2025-01-01 00:00:00 +00:00', backlinks_spam_score: 0 } }, summary: { intersections_count: 1 } }] }],
  'backlinks/bulk_ranks/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, rank: 500 - i * 100 })) }],
  'backlinks/bulk_referring_domains/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, referring_domains: 1000 - i * 100, referring_domains_nofollow: 50, referring_main_domains: 900, referring_main_domains_nofollow: 40 })) }],
  'backlinks/timeseries_new_lost_summary/live': (t) => [{ target: t.target, date_from: t.date_from, group_range: 'month', items_count: 2, items: [{ type: 'backlinks_timeseries_new_lost_summary', date: '2026-07-31 00:00:00 +00:00', new_backlinks: 24, lost_backlinks: 17, new_referring_domains: 12, lost_referring_domains: 3, new_referring_main_domains: 5, lost_referring_main_domains: 3 }, { type: 'backlinks_timeseries_new_lost_summary', date: '2026-08-31 00:00:00 +00:00', new_backlinks: 19, lost_backlinks: 48, new_referring_domains: 12, lost_referring_domains: 9, new_referring_main_domains: 5, lost_referring_main_domains: 9 }] }],
  'serp/google/organic/live/regular': (t) => [{ keyword: t.keyword, type: 'organic', se_domain: 'google.com', location_code: t.location_code, language_code: 'en', check_url: 'https://www.google.com/search?q=x', datetime: '2026-09-29 12:00:00 +00:00', item_types: ['organic', 'local_pack', 'people_also_ask'], se_results_count: 4560000, items_count: 12, items: [{ type: 'local_pack', rank_group: 1, rank_absolute: 1, title: 'Acme Roofing' }, ...Array.from({ length: 10 }, (_, i) => ({ type: 'organic', rank_group: i + 1, rank_absolute: i + 2, page: 1, domain: `site${i}.com`, title: `${i === 0 ? '7 Ways to Fix' : 'How to Fix'} a Leaking Roof: Roof Repair Cost Guide`, description: 'Roof repair cost depends on material, pitch and the leak. Average roof repair cost in Kentucky.', url: `https://site${i}.com/roof-repair` })), { type: 'people_also_ask', rank_group: 1, rank_absolute: 13 }] }],
  'serp/google/organic/live/advanced': (t) => [{ keyword: t.keyword, type: 'organic', se_domain: 'google.com', location_code: t.location_code, language_code: 'en', check_url: 'https://www.google.com/search?q=x', datetime: '2026-09-29 12:00:00 +00:00', item_types: ['organic', 'local_pack', 'people_also_ask'], se_results_count: 4560000, items_count: 12, items: [{ type: 'local_pack', rank_group: 1, rank_absolute: 1, title: 'Acme Roofing' }, ...Array.from({ length: 10 }, (_, i) => ({ type: 'organic', rank_group: i + 1, rank_absolute: i + 2, page: 1, domain: `site${i}.com`, title: `${i === 0 ? '7 Ways to Fix' : 'How to Fix'} a Leaking Roof: Roof Repair Cost Guide`, description: 'Roof repair cost depends on material, pitch and the leak. Average roof repair cost in Kentucky.', url: `https://site${i}.com/roof-repair` })), { type: 'people_also_ask', rank_group: 1, rank_absolute: 13, items: [{ type: 'people_also_ask_element', title: 'How long does a roof repair take?' }] }, { type: 'paid', rank_group: 1, rank_absolute: 1, domain: 'ads.example' }, { type: 'shopping', rank_group: 1, rank_absolute: 2 }] }],
};

const COST = 0.0123;
let httpCalls = [];
const http = async (endpoint, tasks) => {
  httpCalls.push(endpoint);
  const f = FIX[endpoint];
  if (!f) throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, status_message: 'Ok.', cost: COST, tasks: [{ status_code: 20000, status_message: 'Ok.', cost: COST, data: tasks[0], result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const ctx = (input = {}, extra = {}) => ({ req: { auth: { user: { ui_mode: 'advanced' } }, query: {} }, user: { id: 1 }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project: null, projects: [], dfs, log: console, input: { domain: '', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', run: false, ...input }, ...extra });
const run = (key, input, extra) => getTool(key).handler(ctx(input, extra));
const vmOk = (vm, label) => {
  assert.equal(vm.state, 'ok', `${label}: ${vm.state} ${vm.message || ''}`);
  assert.ok(vm.kpis?.length, `${label} kpis`);
  assert.ok(vm.tables?.length, `${label} tables`);
  assert.ok(vm.source?.name, `${label} source`);
  assert.ok(typeof vm.computed === 'string' && vm.computed.length > 40, `${label} computed`);
  for (const t of vm.tables) for (const c of t.columns) assert.ok(c.key && c.label, `${label} column`);
};

test('phase B registers its handlers and leaves phase C slugs alone', () => {
  const keys = registeredKeys();
  for (const s of ['dashboard', 'domain-overview', 'organic-rankings', 'top-pages', 'compare-domains', 'keyword-gap', 'backlink-gap', 'keyword-overview', 'keyword-magic-tool', 'keyword-strategy', 'writing-assistant', 'topic-research', 'backlinks', 'referring-domains', 'backlink-audit', 'traffic-insights']) assert.ok(keys.includes(`seo/${s}`), `seo/${s} registered`);
  assert.equal(labsLocation(1017818), 2840, 'Labs takes country codes only');
  assert.equal(labsLocation(2840), 2840);
  assert.equal(cleanDomain('https://www.Example.com/path?x=1'), 'example.com');
});

test('domain overview: primary call always, secondary only with run, then peeked from cache at $0', async () => {
  httpCalls = [];
  let vm = await run('seo/domain-overview', { domain: 'example.com', location: 1017818, run: false });
  vmOk(vm, 'overview');
  assert.deepEqual(httpCalls, ['dataforseo_labs/google/domain_rank_overview/live']);
  assert.equal(vm.kpis.find((k) => k.label === 'Organic keywords').value, 100);
  assert.equal(vm.kpis.find((k) => k.label === 'RankHub Authority').value, '—');
  assert.match(vm.tables[1].note, /Press Run/);
  assert.match(vm.computed, /Lexington KY maps to its country/);
  httpCalls = [];
  vm = await run('seo/domain-overview', { domain: 'example.com', location: 1017818, run: true });
  assert.equal(httpCalls.length, 4, 'four secondary calls on Run');
  assert.equal(vm.kpis.find((k) => k.label === 'RankHub Authority').value, 37);
  assert.equal(vm.tables[0].rows[0].keyword, 'roof repair');
  assert.equal(vm.tables[0].rows[0].position, 3);
  assert.equal(vm.charts.length, 3, 'distribution + snapshot trend (traffic, buckets) since phase G');
  assert.equal(vm.source.cached, false);
  assert.equal(vm.source.cost, Number((COST * 4).toFixed(2)), 'overview came from cache, 4 secondary calls paid');
  httpCalls = [];
  vm = await run('seo/domain-overview', { domain: 'example.com', location: 1017818, run: false });
  assert.deepEqual(httpCalls, [], 'everything served from cache/peek');
  assert.equal(vm.source.cached, true);
  assert.equal(vm.source.cost, 0);
  assert.equal(vm.tables[1].rows[0].domain, 'rival.com');
});

test('organic rankings, top pages, compare, keyword gap, backlink gap', async () => {
  let vm = await run('seo/organic-rankings', { domain: 'example.com', run: true });
  vmOk(vm, 'rankings');
  assert.equal(vm.tables[0].rows.length, 3);
  assert.equal(vm.tables[0].rows[0].delta, 2); // prev = pos+3, abs = pos+1 (phase G: delta is numeric, change is a label)
  assert.equal(vm.tables[0].rows[0].change, 'improved');
  vm = await run('seo/top-pages', { domain: 'example.com', run: true });
  vmOk(vm, 'top pages');
  assert.equal(vm.tables[0].rows[0].url, 'https://example.com/');
  httpCalls = [];
  vm = await run('seo/compare-domains', { domain: 'example.com', competitors: ['rival.com'], run: false });
  assert.equal(vm.state, 'empty');
  assert.deepEqual(httpCalls, [], 'compare makes no call without Run');
  vm = await run('seo/compare-domains', { domain: 'example.com', competitors: ['rival.com', 'example.com'], run: true });
  vmOk(vm, 'compare');
  assert.equal(vm.tables[0].rows.length, 2);
  assert.equal(vm.tables[0].rows[0].authority, 50);
  assert.equal(vm.tables[0].rows[1].refDomains, 900);
  assert.equal(vm.kpis.find((k) => k.label === 'Traffic leader').value, 'rival.com');
  vm = await run('seo/keyword-gap', { domain: 'example.com', competitors: ['rival.com'], run: true });
  vmOk(vm, 'gap');
  assert.equal(vm.tables[0].rows[0].keyword, 'commercial roofing');
  assert.equal(vm.tables[0].rows[0].competitors, 'rival.com #4', 'repair-07: each competitor with its position');
  vm = await run('seo/keyword-gap', { domain: 'example.com', competitors: ['rival.com'], run: true, tab: 'shared' }); // phase G: one tab per set
  const shared = vm.tables[0].rows;
  assert.equal(shared.find((r) => r.keyword === 'roof repair').status, 'weak');
  assert.equal(shared.find((r) => r.keyword === 'roof estimate').status, 'strong');
  vm = await run('seo/backlink-gap', { domain: 'example.com', competitors: ['rival.com', 'other.com'], run: true });
  vmOk(vm, 'backlink gap');
  assert.equal(vm.tables[0].rows[0].domain, 'directory.com');
  assert.equal(vm.tables[0].rows[0].linksTo, 2);
  assert.equal(vm.tables[0].rows[0].c1, 12);
  assert.equal(vm.tables[0].columns.length, 7);
});

test('rank change arithmetic: previous_rank_absolute - rank_absolute', async () => {
  const vm = await run('seo/organic-rankings', { domain: 'example.com', run: true });
  // fixture: rank_absolute = pos+1, previous = pos+3 -> +2 (moved up two)
  assert.equal(vm.tables[0].rows[0].delta, 2);
});

test('keyword overview / explorer / topic research: our KD with method, live SERP, clustering', async () => {
  const F = { req: { auth: { user: { ui_mode: 'advanced' } }, query: { f: '1' } } };
  const FO = { req: { auth: { user: { ui_mode: 'advanced' } }, query: { f: '1', ideas: '1' } } };
  httpCalls = [];
  let vm = await run('seo/keyword-overview', { keyword: 'Roof Repair', location: 1017874, device: 'mobile', run: false });
  assert.equal(vm.state, 'empty', 'nothing cached and no Run: priced plan, no spend');
  assert.deepEqual(httpCalls, []);
  assert.ok(vm.extra.plan.total > 0);
  vm = await run('seo/keyword-overview', { keyword: 'Roof Repair', location: 1017874, device: 'mobile', run: true }, { req: { auth: { user: { ui_mode: 'advanced' } }, query: {} } });
  assert.deepEqual(httpCalls, [], 'run=1 without the form marker never spends');
  vm = await run('seo/keyword-overview', { keyword: 'Roof Repair', location: 1017874, device: 'mobile', run: true }, FO);
  vmOk(vm, 'kw overview');
  assert.deepEqual(httpCalls.sort(), ['dataforseo_labs/google/keyword_overview/live', 'dataforseo_labs/google/keyword_suggestions/live', 'serp/google/organic/live/advanced']);
  const kd = vm.kpis.find((k) => k.label === 'RankHub KD');
  assert.ok(kd.value >= 0 && kd.value <= 100);
  assert.match(kd.sub, /our formula/);
  assert.match(vm.computed, /RankHub formula/);
  assert.equal(vm.tables[0].rows.length, 10, 'live top 10');
  assert.equal(vm.tables[0].rows[0].position, 1);
  assert.ok(vm.tables[1].rows.some((r) => r.feature === 'local_pack' && r.live === 'yes'));
  assert.equal(vm.charts[0].labels.length, 12);

  httpCalls = [];
  vm = await run('seo/keyword-explorer', { keyword: 'roof repair', run: false });
  assert.equal(vm.state, 'ok', 'phrase match was cached by the overview ideas preview');
  assert.deepEqual(httpCalls, [], 'no Run, no calls');
  vm = await run('seo/keyword-explorer', { keyword: 'roof repair', run: true }, F);
  vmOk(vm, 'explorer');
  assert.equal(vm.tables[0].rows.length, 6, 'seed + 3 phrase + 2 broad + 1 related, minus the off-topic "roofing contractor"');
  assert.equal(vm.extra.hiddenLow, 1);
  const noAvg = vm.tables[0].rows.find((r) => r.keyword === 'how much is roof repair');
  assert.equal(noAvg.kdMethod, 'dataforseo');
  assert.equal(noAvg.kd, 42);
  assert.match(vm.computed, /1 fall back to DataForSEO/);

  vm = await run('seo/topic-research', { keyword: 'roof repair', run: true });
  vmOk(vm, 'topic');
  assert.equal(vm.kpis.find((k) => k.label === 'Winning headline shape').value, 'how-to');
  assert.equal(vm.tables[2].rows[0].pattern, 'listicle');
  assert.equal(vm.tables[1].rows[0].keyword, 'why does my roof leak');
});

test('keyword strategy: preview, save (idempotent by name), open', async () => {
  await q('INSERT INTO projects (id, workspace_id, name, domain, location_code) VALUES (1, 1, "P", "example.com", 1017818)');
  const project = { id: 1, name: 'P', domain: 'example.com', location_code: 1017818 };
  let vm = await run('seo/keyword-strategy', {}, { project });
  assert.equal(vm.state, 'empty');
  assert.equal(vm.view, 'seo-keyword-strategy');
  vm = await run('seo/keyword-strategy', { keyword: 'roof repair', run: true }, { project });
  vmOk(vm, 'strategy preview');
  assert.match(vm.tables[0].title, /not saved/);
  assert.equal(await q('SELECT COUNT(*) AS n FROM keyword_lists').then((r) => Number(r[0].n)), 0);
  vm = await run('seo/keyword-strategy', { keyword: 'roof repair', run: true }, { project, req: { auth: { user: { ui_mode: 'advanced' } }, query: { save: '1', name: 'Roof list' } } });
  vmOk(vm, 'strategy save');
  assert.equal(vm.extra.saved.name, 'Roof list');
  vm = await run('seo/keyword-strategy', { keyword: 'roof repair', run: true }, { project, req: { auth: { user: { ui_mode: 'advanced' } }, query: { save: '1', name: 'Roof list' } } });
  const lists = await q('SELECT id, items_count, clusters_count FROM keyword_lists');
  assert.equal(lists.length, 1, 'same name replaces, never duplicates');
  const itemsN = await q('SELECT COUNT(*) AS n, SUM(role = "pillar") AS pillars FROM keyword_list_items');
  assert.equal(Number(itemsN[0].n), lists[0].items_count);
  assert.equal(Number(itemsN[0].pillars), lists[0].clusters_count);
  vm = await run('seo/keyword-strategy', {}, { project, req: { auth: { user: { ui_mode: 'advanced' } }, query: { list: String(lists[0].id) } } });
  vmOk(vm, 'strategy open');
  assert.equal(vm.extra.current.id, lists[0].id);
  assert.ok(vm.tables[0].rows.some((r) => r.role === 'pillar'));
  assert.equal(vm.actions.filter((a) => a.method !== 'post').length, 4, 'four preset links');
  const start = vm.actions.find((a) => a.label === 'Start this plan');
  assert.equal(start.method, 'post');
  assert.match(start.href, new RegExp(`/x/research/plan\\?list=${lists[0].id}&project=${project.id}`));
  assert.ok(vm.charts.some((c) => c.id === 'ks-intent'), 'intent mix chart');
  vm = await run('seo/keyword-strategy', {}, { project, req: { auth: { user: { ui_mode: 'advanced' } }, query: { list: String(lists[0].id), preset: 'traffic' } } });
  vmOk(vm, 'strategy preset');
  assert.match(vm.tables[0].title, /^Preset: More potential traffic/);
  const neg = await run('seo/keyword-strategy', { keyword: 'roof repair', run: true }, { project, req: { auth: { user: { ui_mode: 'advanced' } }, query: { exclude: 'roof' } } });
  assert.equal(neg.state, 'empty', 'every idea contains roof, so negative terms empty the plan');
});

test('writing assistant: readability, density, term coverage from the live SERP', async () => {
  const draft = 'Roof repair cost depends on the leak. Our roof repair crew in Lexington fixes it fast. Call today.';
  const vm = await run('seo/writing-assistant', { keyword: 'roof repair', run: true }, { req: { auth: { user: { ui_mode: 'advanced' } }, query: { draft } } });
  vmOk(vm, 'writing');
  assert.equal(vm.view, 'seo-writing-assistant');
  const dens = vm.kpis.find((k) => k.label === 'Keyword density');
  assert.match(dens.sub, /^2×/);
  assert.ok(Number(vm.kpis.find((k) => k.label === 'Readability').value) > 50, 'readable draft');
  const overall = vm.kpis.find((k) => k.label === 'Overall score');
  assert.ok(Number(overall.value) > 0 && Number(overall.value) <= 10, 'overall score out of 10');
  assert.ok(vm.kpis.find((k) => k.label === 'Tone of voice') && vm.kpis.find((k) => k.label === 'Filler words'));
  const cost = vm.tables[0].rows.find((r) => r.term === 'cost');
  assert.equal(cost.status, 'used');
  assert.equal(vm.tables[0].rows.find((r) => r.term === 'repair').df, 10);
  const empty = await run('seo/writing-assistant', {});
  assert.equal(empty.state, 'empty');
});

test('backlinks, referring domains, backlink audit: authority + toxicity from real field names', async () => {
  let vm = await run('seo/backlinks', { domain: 'example.com', run: true });
  vmOk(vm, 'backlinks');
  assert.equal(vm.kpis[0].value, 37);
  assert.equal(vm.kpis.find((k) => k.label === 'Dofollow domains').value, '91.9%');
  assert.equal(vm.kpis.find((k) => k.label === 'New / lost (last month)').value, '12 / 9');
  assert.equal(vm.tables[0].rows.length, 4);
  assert.equal(vm.tables[0].rows[1].authority, 1);
  assert.ok(vm.charts.length >= 2);

  vm = await run('seo/referring-domains', { domain: 'example.com' });
  vmOk(vm, 'ref domains');
  const junk = vm.tables[0].rows.find((r) => r.domain === 'junk.top');
  assert.equal(junk.level, 'toxic');
  assert.match(junk.reasons, /\.top TLD/);
  assert.match(junk.reasons, /spam score 70/);
  assert.equal(vm.tables[0].rows[0].level, 'clean');

  vm = await run('seo/backlink-audit', { domain: 'example.com' });
  vmOk(vm, 'audit');
  assert.equal(vm.kpis.find((k) => k.label === 'Toxic').value, 1);
  assert.equal(vm.kpis.find((k) => k.label === 'Clean').value, 3); // rank 120 = weak authority (15) stays under the suspect threshold
  assert.equal(vm.tables[0].rows[0].domain, 'spam2.xyz');
  assert.match(vm.tables[0].rows[0].reasons, /spam anchor/);
  assert.deepEqual(vm.tables[1].rows, [{ line: 'domain:spam2.xyz' }]);
});

test('honest states: no credentials -> needs; task 40102 -> empty; traffic insights needs Google', async () => {
  const noCreds = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http: async () => { throw new Error('should not be called'); }, ...opts }) };
  const saveL = process.env.DATAFORSEO_LOGIN; const saveP = process.env.DATAFORSEO_PASSWORD;
  const { config } = await import('../src/config.js');
  config.dataforseo.login = ''; config.dataforseo.password = '';
  try {
    const vm = await getTool('seo/domain-overview').handler(ctx({ domain: 'example.com', run: true }, { dfs: noCreds }));
    assert.equal(vm.state, 'needs');
    assert.equal(vm.needs.envVar, 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD');
    assert.equal(vm.kpis, undefined, 'no numbers without data');
    const dash = await getTool('seo/dashboard').handler(ctx({}, { dfs: noCreds, project: { id: 9, name: 'P', domain: 'example.com', location_code: 2840 } }));
    assert.equal(dash.state, 'ok');
    assert.equal(dash.kpis.find((k) => k.label === 'Organic keywords').value, null);
    assert.match(dash.computed, /not fetched yet/, 'home is cache-only now: no cache, no number, and it says so');
  } finally {
    config.dataforseo.login = saveL; config.dataforseo.password = saveP;
  }
  const none = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http: async () => ({ status_code: 20000, cost: 0.002, tasks: [{ status_code: 40102, status_message: 'No Search Results.', cost: 0.002, result: null }] }), ...opts }) };
  const e = await getTool('seo/organic-rankings').handler(ctx({ domain: 'nothing.example', run: true }, { dfs: none }));
  assert.equal(e.state, 'empty');
  assert.match(e.message, /No organic rankings/);
  const tiProject = { project: { id: 9, name: 'P', domain: 'example.com', location_code: 2840 } };
  assert.equal((await run('seo/traffic-insights', {})).state, 'empty', 'no project -> asks for one');
  const ti = await run('seo/traffic-insights', {}, tiProject);
  assert.equal(ti.state, 'needs');
  assert.match(ti.message, /Google connector/);
  await q('INSERT INTO connectors (workspace_id, kind, status) VALUES (1, "google", "connected")');
  const ti2 = await run('seo/traffic-insights', {}, tiProject);
  assert.equal(ti2.state, 'needs', 'no GSC site / GA4 property picked: still needs setup, never a number');
  assert.equal(ti2.kpis, undefined);
});

test('app: every phase-B page renders 200 through the real route (no creds -> needs, never a 500)', async () => {
  const { buildApp } = await import('../src/app.js');
  const { config } = await import('../src/config.js');
  const saveL = config.dataforseo.login; const saveP = config.dataforseo.password;
  config.dataforseo.login = ''; config.dataforseo.password = '';
  const app = await buildApp({ logger: false });
  try {
    const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'b@example.com', password: 'longenough123', name: 'T', workspace: 'W' } });
    const cookie = cookieFrom(res);
    await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'example.com', location_code: '1017818' } });
    for (const p of ['/seo/dashboard', '/seo/domain-overview?domain=example.com&run=1', '/seo/keyword-overview?keyword=roof+repair&run=1', '/seo/keyword-strategy', '/seo/keyword-strategy?keyword=roof&run=1', '/seo/writing-assistant', '/seo/writing-assistant?keyword=roof&draft=hello+world&run=1', '/seo/backlinks?domain=example.com', '/seo/backlink-audit?domain=example.com', '/seo/traffic-insights', '/seo/compare-domains?domain=a.com&competitors=b.com', '/seo/keyword-gap?domain=a.com&competitors=b.com&run=1']) {
      // SaaS: a Run is an explicit authorized POST; a GET with run=1 only reads the cache.
      const r = /[?&]run=1/.test(p) ? await browserRequest(app, { method: 'POST', url: p, headers: { cookie } }) : await app.inject({ method: 'GET', url: p, headers: { cookie } });
      assert.equal(r.statusCode, 200, `${p} -> ${r.statusCode}`);
      assert.match(r.body, /Source:/, `${p} footer`);
      assert.match(r.body, /How this is computed/, `${p} drawer`);
    }
    const needs = await browserRequest(app, { method: 'POST', url: '/seo/domain-overview?domain=example.com&run=1&format=json', headers: { cookie } });
    assert.equal(needs.json().state, 'needs');
  } finally {
    await app.close();
    config.dataforseo.login = saveL; config.dataforseo.password = saveP;
  }
});
