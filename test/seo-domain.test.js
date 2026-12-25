// Phase G lane A: seo-domain.js handlers against the real test DB, DataForSEO mocked
// through the adapter's `http` option. Fixtures follow the field names in the mirrored docs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const sd = await import('../src/tools/seo-domain.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const org = (n, over = {}) => ({ pos_1: 0, pos_2_3: 0, pos_4_10: 0, pos_11_20: 5, pos_21_30: 5, pos_31_40: 5, pos_41_50: 5, pos_51_60: 5, pos_61_70: 5, pos_71_80: 5, pos_81_90: 5, pos_91_100: 5, etv: n * 0.1, count: n, estimated_paid_traffic_cost: n, is_new: 3, is_up: 2, is_down: 1, is_lost: 4, ...over });
const paid = { pos_1: 0, pos_2_3: 0, pos_4_10: 0, pos_11_20: 0, pos_21_30: 0, pos_31_40: 0, pos_41_50: 0, pos_51_60: 0, pos_61_70: 0, pos_71_80: 0, pos_81_90: 0, pos_91_100: 0, etv: 0, count: 0, estimated_paid_traffic_cost: 0, is_new: 0, is_up: 0, is_down: 0, is_lost: 0 };
const kwData = (keyword, vol = 1000, intent = 'commercial') => ({ se_type: 'google', keyword, location_code: 2840, language_code: 'en', keyword_info: { search_volume: vol, cpc: 2, competition_level: 'LOW', last_updated_time: '2026-09-20 10:00:00 +00:00' }, keyword_properties: { keyword_difficulty: 30 }, serp_info: { serp_item_types: ['organic', 'people_also_ask'] }, search_intent_info: { main_intent: intent } });
const ranked = (keyword, rank, etv, url, rc) => ({ se_type: 'google', keyword_data: kwData(keyword, 1000), ranked_serp_element: { se_type: 'google', serp_item: { type: 'organic', rank_group: rank, rank_absolute: rank, url, etv, estimated_paid_traffic_cost: etv * 2, rank_changes: rc } } });

const FIX = {
  'dataforseo_labs/google/domain_rank_overview/live': (t) => [{ se_type: 'google', target: t.target, location_code: t.location_code, total_count: 1, items_count: 1, items: [{ se_type: 'google', location_code: t.location_code, metrics: { organic: org(t.location_code === 2840 ? 100 : 7), paid } }] }],
  'dataforseo_labs/google/historical_rank_overview/live': (t) => [{ se_type: 'google', target: t.target, total_count: 3, items_count: 3, items: [{ year: 2026, month: 6, metrics: { organic: org(60), paid } }, { year: 2026, month: 7, metrics: { organic: org(80), paid } }, { year: 2026, month: 8, metrics: { organic: org(90), paid } }] }],
  'dataforseo_labs/google/ranked_keywords/live': (t) => [{ se_type: 'google', target: t.target, total_count: 4, items_count: t.historical_serp_mode === 'lost' ? 1 : 4, metrics: { organic: org(4, { etv: 40 }), paid }, items: t.historical_serp_mode === 'lost'
    ? [ranked('old keyword', null, 0, 'https://example.com/old', null)]
    : [ranked('roof repair', 12, 20, 'https://example.com/a', { previous_rank_absolute: 15, is_new: false, is_up: true, is_down: false }), ranked('roof leak', 25, 10, 'https://example.com/a', { previous_rank_absolute: 20, is_new: false, is_up: false, is_down: true }), ranked('metal roof', 40, 6, 'https://example.com/b', { previous_rank_absolute: null, is_new: true, is_up: false, is_down: false }), ranked('gutter clean', 60, 4, 'https://example.com/b', { previous_rank_absolute: 60, is_new: false, is_up: false, is_down: false })] }],
  'dataforseo_labs/google/competitors_domain/live': (t) => [{ se_type: 'google', target: t.target, total_count: 2, items_count: 2, items: [{ domain: 'rival.com', avg_position: 12.5, intersections: 8, full_domain_metrics: { organic: org(400), paid: { ...paid, count: 3 } } }, { domain: 'giant.com', avg_position: 30, intersections: 50, full_domain_metrics: { organic: org(5_000_000), paid } }] }],
  'dataforseo_labs/google/relevant_pages/live': (t) => [{ se_type: 'google', target: t.target, total_count: 2, items_count: 2, items: t.historical_serp_mode === 'lost'
    ? [{ page_address: 'https://example.com/gone', metrics: { organic: org(3, { etv: 0 }) } }]
    : [{ page_address: 'https://example.com/a', metrics: { organic: org(20, { etv: 30, is_new: 0 }) } }, { page_address: 'https://example.com/b', metrics: { organic: org(5, { etv: 10, is_new: 5 }) } }] }],
  'dataforseo_labs/google/subdomains/live': (t) => [{ items_count: 1, items: [{ subdomain: 'blog.example.com', metrics: { organic: org(12), paid } }] }],
  'dataforseo_labs/google/categories_for_domain/live': () => [{ items_count: 1, items: [{ categories: [10001, 10002], metrics: { organic: org(9), paid } }] }],
  'backlinks/summary/live': (t) => [{ target: t.target, rank: 300, backlinks: 500, backlinks_spam_score: 10, referring_domains: 40, referring_main_domains: 35, info: { target_spam_score: 0 } }],
  'backlinks/bulk_referring_domains/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, referring_domains: 5 + i })) }],
  'backlinks/bulk_ranks/live': (t) => [{ items: t.targets.map((x, i) => ({ target: x, rank: 400 - i * 100 })) }],
  'dataforseo_labs/google/domain_intersection/live': (t) => [{ target1: t.target1, target2: t.target2, total_count: 2, items_count: 2, items: t.intersections
    ? [{ keyword_data: kwData('shared kw', 900), first_domain_serp_element: { rank_group: 9 }, second_domain_serp_element: { rank_group: 3 } }]
    : t.target1 === 'example.com' ? [{ keyword_data: kwData('only us', 500), first_domain_serp_element: { rank_group: 2, url: 'https://example.com/u' } }, { keyword_data: kwData('only us two', 300), first_domain_serp_element: { rank_group: 4 } }]
    : [{ keyword_data: kwData(`${t.target1} only`, 2000), first_domain_serp_element: { rank_group: 4, url: `https://${t.target1}/x` } }, { keyword_data: kwData('both rivals', 1500), first_domain_serp_element: { rank_group: 5 } }] }],
};
let httpCalls = [];
const http = async (endpoint, tasks) => {
  httpCalls.push(endpoint);
  const f = FIX[endpoint];
  if (!f) throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const ctx = (input, extra = {}) => ({ req: { auth: { user: { ui_mode: 'advanced' } }, query: {} }, workspace: { id: 1 }, project: null, projects: [], input: { domain: 'example.com', competitors: [], location: 2840, device: 'desktop', range: '6m', tab: '', include: '', exclude: '', match: 'all', run: false, ...input }, dfs, ...extra });
const run = (key, c) => getTool(key).handler(c);

test('verdict rules: hand-computed fixtures, and the good verdict must NOT fire on weak profiles', () => {
  assert.equal(sd.verdictFor({ keywords: 10, etv: 5, top10: 3, refDomains: 50, spamScore: 0 }).label, 'Lacks organic traffic');
  assert.equal(sd.verdictFor({ keywords: 166, etv: 46, top10: 0, refDomains: 50 }).label, 'No page-1 rankings');
  assert.equal(sd.verdictFor({ keywords: 0, etv: 0, top10: 0 }).label, 'Not ranking');
  assert.equal(sd.verdictFor({ keywords: 50, etv: 400, top10: 9, refDomains: 4 }).label, 'Thin link profile');
  assert.equal(sd.verdictFor({ keywords: 50, etv: 400, top10: 9, refDomains: 90, spamScore: 60 }).tone, 'bad');
  const good = sd.verdictFor({ keywords: 50, etv: 400, top10: 9, refDomains: 90, spamScore: 5 });
  assert.equal(good.tone, 'good');
  // must-fail guard: a domain with 5 visits must never be tone good
  assert.notEqual(sd.verdictFor({ keywords: 10, etv: 5, top10: 3, refDomains: 50 }).tone, 'good');
});

test('Com. Level = shared / (ours + theirs - shared): 8 / (100 + 400 - 8) = 1.6', () => {
  assert.equal(sd.comLevel(100, 400, 8), 1.6);
  assert.equal(sd.comLevel(100, 100, 100), 100);
  assert.equal(sd.comLevel(null, 400, 8), null);
  assert.notEqual(sd.comLevel(100, 400, 8), 2, 'the naive 8/400 = 2% is wrong');
});

// repair-07: Semrush's set definitions over three competitors (controlled example).
test('gapSets: missing = every competitor ranks; untapped = at least one; unique = intersection of us-not-them lists', () => {
  const row = (k, pos = 5) => ({ keyword: k, volume: 1, theirPos: pos, theirUrl: `https://x/${k}` });
  const s = sd.gapSets(['a.com', 'b.com', 'c.com'],
    [[row('all', 9), row('ab', 2), row('onlya')], [row('all', 3), row('ab', 7), row('onlyb')], [row('all', 6)]],
    [[row('u1'), row('u2')], [row('u2'), row('u3')], [row('u2')]]);
  assert.deepEqual(s.missing.map((r) => r.keyword), ['all'], 'only the keyword all three competitors rank for');
  assert.deepEqual(s.untapped.map((r) => r.keyword).sort(), ['ab', 'all', 'onlya', 'onlyb'], 'any competitor, not us; a superset of missing');
  assert.deepEqual(s.unique.map((r) => r.keyword), ['u2']);
  const all = s.missing[0];
  assert.equal(all.myPos, null, 'a missing row has no position of ours');
  assert.equal(all.theirPos, 3, 'best competitor position'); assert.equal(all.competitor, 'b.com'); assert.equal(all.theirUrl, 'https://x/all');
  assert.deepEqual(all.positions, { 'a.com': 9, 'b.com': 3, 'c.com': 6 });
  // one competitor: untapped == missing
  const one = sd.gapSets(['a.com'], [[row('k1'), row('k2')]], [null]);
  assert.deepEqual(one.missing.map((r) => r.keyword), ['k1', 'k2']); assert.deepEqual(one.untapped.map((r) => r.keyword), ['k1', 'k2']); assert.deepEqual(one.unique, []);
});

test('gapShared: shared = all rank; weak/strong against every competitor, not per pair', () => {
  const row = (k, myPos, theirPos) => ({ keyword: k, volume: 1, myPos, theirPos, myUrl: 'https://me/' + k });
  const shared = sd.gapShared(['a.com', 'b.com'], [
    [row('win', 1, 4), row('lose', 9, 2), row('mixed', 5, 2), row('tie', 3, 3), row('onlya', 2, 8)],
    [row('win', 1, 6), row('lose', 9, 7), row('mixed', 5, 8), row('tie', 3, 3)],
  ]);
  const by = Object.fromEntries(shared.map((r) => [r.keyword, r]));
  assert.deepEqual(Object.keys(by).sort(), ['lose', 'mixed', 'tie', 'win'], 'onlya is shared with one competitor only, so it is not Shared');
  assert.equal(by.win.status, 'strong'); assert.equal(by.win.bestTheirPos, 4);
  assert.equal(by.lose.status, 'weak'); assert.equal(by.lose.bestTheirPos, 2); assert.equal(by.lose.worstTheirPos, 7);
  assert.equal(by.mixed.status, 'mixed', 'above one competitor and below the other is neither weak nor strong');
  assert.equal(by.tie.status, 'tie');
  assert.equal(by.win.myUrl, 'https://me/win');
});

test('domain overview: primary call only on load, snapshot written, Run backfills history and fills growth', async () => {
  httpCalls = [];
  let vm = await run('seo/domain-overview', ctx({}));
  assert.deepEqual(httpCalls, ['dataforseo_labs/google/domain_rank_overview/live']);
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tabs.map((t) => t.key).join(), 'overview,growth,countries');
  assert.equal(vm.verdict.label, 'No page-1 rankings');
  assert.equal(vm.extra.ai.state, 'na');
  const snap = await q('SELECT * FROM domain_snapshots WHERE domain = ?', ['example.com']);
  assert.equal(snap.length, 1);
  assert.equal(snap[0].organic_keywords, 100);
  assert.equal(snap[0].pos_21_50, 15);
  assert.equal(snap[0].pos_51_100, 25);

  httpCalls = [];
  vm = await run('seo/domain-overview', ctx({ run: true }));
  assert.equal(httpCalls.length, 4, 'competitors, ranked, history, backlinks summary');
  const rows = await q('SELECT source FROM domain_snapshots WHERE domain = ? ORDER BY snapshot_date', ['example.com']);
  assert.ok(rows.length >= 4, 'three history months plus today');
  assert.ok(vm.charts.some((c) => c.id === 'do-traffic'), 'trend chart present');
  assert.equal(vm.verdict.label, 'No page-1 rankings');
  const comp = vm.tables.find((t) => t.title === 'Organic competitors');
  assert.equal(comp.rows[0].comLevel, sd.comLevel(100, 400, 8));
  assert.match(comp.rows[0].href, /^\/seo\/domain-overview\?domain=rival\.com$/);

  httpCalls = [];
  const growth = await run('seo/domain-overview', ctx({ tab: 'growth' }));
  assert.deepEqual(httpCalls, [], 'growth reads snapshots and cache only');
  assert.equal(growth.tables[0].rows[0].month, new Date().toISOString().slice(0, 7));
  const aug = growth.tables[0].rows.find((r) => r.month === '2026-08');
  assert.equal(aug.keywords, 90);
  assert.equal(aug.dKeywords, 10);
});

test('domain overview: competitor that is one of our projects links through ?d=', async () => {
  const vm = await run('seo/domain-overview', ctx({ run: true }, { projects: [{ id: 2, domain: 'rival.com' }] }));
  const comp = vm.tables.find((t) => t.title === 'Organic competitors');
  assert.equal(comp.rows[0].href, '/seo/domain-overview?d=rival.com');
});

test('domain overview: AI strip reads ai_runs, collecting when empty', async () => {
  const project = { id: 77, name: 'Example', domain: 'example.com' };
  let vm = await run('seo/domain-overview', ctx({}, { project }));
  assert.equal(vm.extra.ai.state, 'collecting');
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_domain, cited_domains) VALUES (?, ?, ?, ?, ?, ?)', [77, 'chatgpt', 'best roofer', 'Try https://example.com/a for repairs', 1, JSON.stringify(['example.com'])]);
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_domain, cited_domains) VALUES (?, ?, ?, ?, ?, ?)', [77, 'gemini', 'best roofer', 'No idea', 0, JSON.stringify([])]);
  vm = await run('seo/domain-overview', ctx({}, { project }));
  assert.equal(vm.extra.ai.state, 'ok');
  const chat = vm.extra.ai.engines.find((e) => e.engine === 'chatgpt');
  assert.equal(chat.mentions, 1);
  assert.equal(chat.cited, 1);
  assert.equal(vm.extra.ai.citedPages, 1);
});

test('domain overview: countries tab is priced first and fetches only on Run', async () => {
  httpCalls = [];
  let vm = await run('seo/domain-overview', ctx({ tab: 'countries' }));
  assert.deepEqual(httpCalls, ['dataforseo_labs/google/domain_rank_overview/live']);
  assert.match(vm.tables[0].note, /Press Run to fetch the 4 missing countries.*\$0\.08/);
  httpCalls = [];
  vm = await run('seo/domain-overview', ctx({ tab: 'countries', run: true }));
  assert.equal(httpCalls.length, 4);
  assert.equal(vm.tables[0].rows.find((r) => r.country.startsWith('UK')).keywords, 7);
});

test('organic rankings: positions (filters, delta, totals, selectable), changes, competitors, topics, subdomains', async () => {
  httpCalls = [];
  let vm = await run('seo/organic-rankings', ctx({}));
  assert.equal(vm.tabs.length, 6);
  const t = vm.tables[0];
  assert.equal(t.selectable, 'keyword');
  assert.equal(t.rows.length, 4);
  assert.equal(t.rows.find((r) => r.keyword === 'roof repair').delta, 3);
  assert.equal(t.rows.find((r) => r.keyword === 'roof leak').delta, -5);
  assert.equal(t.totals[2].value, 40, 'traffic total = 20+10+6+4');
  assert.equal(vm.extra.countries.find((c) => c.iso === 'US').count, 4);
  assert.equal(vm.extra.countries.find((c) => c.iso === 'UK').count, null);
  assert.deepEqual(httpCalls, ['dataforseo_labs/google/ranked_keywords/live']);
  vm = await run('seo/organic-rankings', ctx({ include: 'roof', exclude: 'leak' }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword).sort(), ['metal roof', 'roof repair']);
  vm = await run('seo/organic-rankings', ctx({}, { req: { auth: { user: { ui_mode: 'advanced' } }, query: { pos: '11-20' } } }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword), ['roof repair']);

  vm = await run('seo/organic-rankings', ctx({ tab: 'changes', run: true }));
  const kinds = Object.fromEntries(vm.tables[0].rows.map((r) => [r.keyword, r.change]));
  assert.deepEqual(kinds, { 'roof repair': 'improved', 'roof leak': 'declined', 'metal roof': 'new', 'old keyword': 'lost' });

  vm = await run('seo/organic-rankings', ctx({ tab: 'competitors', run: true }));
  assert.equal(vm.tables[0].rows.length, 1, 'giant with 5M keywords hidden');
  assert.equal(vm.tables[0].rows[0].paidKeywords, 3);
  assert.equal(vm.charts[0].type, 'bubble');
  vm = await run('seo/organic-rankings', ctx({ tab: 'competitors' }, { req: { auth: { user: { ui_mode: 'advanced' } }, query: { giants: '1' } } }));
  assert.equal(vm.tables[0].rows.length, 2);

  vm = await run('seo/organic-rankings', ctx({ tab: 'topics', run: true }));
  assert.ok(vm.tables[0].rows.some((r) => r.topic === 'roof' && r.keywords === 3));
  assert.match(vm.tables[0].rows.find((r) => r.topic === 'roof').href, /tab=positions&include=roof$/);
  vm = await run('seo/organic-rankings', ctx({ tab: 'subdomains', run: true }));
  assert.equal(vm.tables[0].rows[0].subdomain, 'blog.example.com');

  // Trend: reads domain_snapshots (written by the overview test above and by Run here); the history call is bought by Run only.
  httpCalls = [];
  vm = await run('seo/organic-rankings', ctx({ tab: 'trend', run: true }));
  assert.ok(httpCalls.includes('dataforseo_labs/google/historical_rank_overview/live'), 'Run backfills Labs history');
  assert.equal(vm.state, 'ok');
  assert.ok(vm.tables[0].rows.length >= 3, 'one row per snapshot (history months)');
  assert.equal(vm.tables[0].rows[0].date >= vm.tables[0].rows[1].date, true, 'newest first');
  assert.ok(vm.tables[0].rows.every((r) => r.top3 == null || Number.isInteger(r.top3)));
  assert.ok(vm.charts.some((c) => c.id === 'or-buckets'), 'stacked position buckets chart');
  httpCalls = [];
  vm = await run('seo/organic-rankings', ctx({ tab: 'trend' }));
  assert.ok(!httpCalls.includes('dataforseo_labs/google/historical_rank_overview/live'), 'a plain load never buys history');
});

test('top pages: tabs, Traffic delta from page_snapshots, ref domains + top keyword on Run, LLM prompts, row actions', async () => {
  // previous snapshot for /a: 10 visits yesterday
  await q("INSERT INTO page_snapshots (workspace_id, domain, location_code, snapshot_date, page, page_hash, organic_etv) VALUES (1, 'example.com', 2840, DATE_SUB(CURDATE(), INTERVAL 1 DAY), 'https://example.com/a', SHA1('example.com/a'), 10)");
  const project = { id: 5, name: 'Example', domain: 'example.com' };
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer) VALUES (5, ?, ?, ?)', ['chatgpt', 'p1', 'see https://example.com/a']);
  httpCalls = [];
  let vm = await run('seo/top-pages', ctx({}, { project }));
  assert.deepEqual(httpCalls, ['dataforseo_labs/google/relevant_pages/live']);
  let rows = vm.tables[0].rows;
  const a = rows.find((r) => r.url.endsWith('/a'));
  assert.equal(a.trafficDelta, 20, '30 now minus 10 in the snapshot');
  assert.equal(a.refDomains, null, 'not fetched without Run');
  assert.equal(a.llmPrompts, 1);
  assert.deepEqual(a.actions.map((x) => x.label), ['Generate brief', 'Open']);
  assert.match(a.actions[0].href, /^\/content\/brief-generator\?url=/);
  assert.match(vm.tables[0].note, /Press Run to add referring domains for the top 2 URLs/);

  vm = await run('seo/top-pages', ctx({ run: true }, { project }));
  const a2 = vm.tables[0].rows.find((r) => r.url.endsWith('/a'));
  assert.equal(a2.refDomains, 5);
  assert.equal(a2.topKeyword, 'roof repair');
  vm = await run('seo/top-pages', ctx({ tab: 'new' }, { project }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.url), ['https://example.com/b']);
  vm = await run('seo/top-pages', ctx({ tab: 'lost', run: true }, { project }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.url), ['https://example.com/gone']);
});

test('keyword gap: untapped + unique need Run and are priced first; totals and selectable set', async () => {
  httpCalls = [];
  let vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'] }));
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /6 Labs domain_intersection calls, about \$0\.12/);
  assert.deepEqual(httpCalls, []);
  vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'], run: true, tab: 'untapped' }));
  assert.equal(httpCalls.length, 6);
  assert.equal(vm.tables[0].selectable, 'keyword');
  // repair-07: untapped = at least one competitor ranks (Semrush); missing = every competitor ranks
  assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword).sort(), ['a.com only', 'b.com only', 'both rivals']);
  assert.equal(vm.tables[0].totals[0].value, 3);
  vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'], tab: 'missing' }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword), ['both rivals'], 'missing = both competitors rank, we do not');
  assert.equal(vm.tables[0].rows[0].myPos, null, 'no position of ours on a missing row');
  assert.equal(vm.kpis.find((k) => k.label === 'Missing').value, 1);
  vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'], tab: 'unique' }));
  assert.deepEqual(vm.tables[0].rows.map((r) => r.keyword).sort(), ['only us', 'only us two']);
});

test('keyword gap: weak and strong tabs re-cut the shared set (E10, $0 once fetched)', async () => {
  let vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'], run: true, tab: 'weak' }));
  assert.ok(vm.tabs.some((t) => t.key === 'weak') && vm.tabs.some((t) => t.key === 'strong'));
  // repair-07: one row per keyword against both competitors, not one per (keyword, competitor)
  assert.equal(vm.tabs.find((t) => t.key === 'weak').count, 1, 'shared kw: we are #9, each rival #3');
  assert.deepEqual(vm.tables[0].rows.map((r) => [r.keyword, r.myPos, r.theirPos, r.gap, r.competitors]), [['shared kw', 9, 3, 6, 'a.com #3, b.com #3']]);
  vm = await run('seo/keyword-gap', ctx({ competitors: ['a.com', 'b.com'], tab: 'strong' }));
  assert.equal(vm.tables[0].rows.length, 0);
  assert.match(vm.tables[0].title, /Strong keywords \(0\)/);
});

test('compare domains: trend collecting until a snapshot exists, then a line per domain', async () => {
  const vm = await run('seo/compare-domains', ctx({ competitors: ['rival.com'], run: true }));
  assert.equal(vm.state, 'ok');
  const tr = vm.charts.find((c) => c.id === 'cd-trend');
  assert.ok(tr, 'trend chart from the snapshots the fetch just wrote');
  assert.equal(vm.tables[0].rows[0].trend, '1 points');
  const pure = sd.compareTrend(['a.com', 'b.com'], { 'a.com': [{ date: '2026-09-01', organic_etv: 5 }], 'b.com': [] });
  assert.deepEqual(pure.collecting, ['b.com']);
  assert.equal(pure.chart.datasets.length, 1);
});

test('needs state when DataForSEO is unconfigured and nothing is cached', async () => {
  const bad = { call: async () => { const e = new Error('x'); e.code = 'needs_credentials'; throw e; } };
  const vm = await run('seo/domain-overview', ctx({}, { dfs: bad }));
  assert.equal(vm.state, 'needs');
});
