import { browserRequest } from './helpers.js';
// Lane A: Keyword Overview and Keyword Explorer. Engine unit tests, then handlers against the real test DB with
// DataForSEO mocked through the adapter's http seam. The rule under test: nothing paid runs without the form's Run,
// every block is priced first, cached blocks cost $0, and every row says where it came from.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const kw = await import('../src/engines/keywords.js');
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const { kwDeps, suggestionsTask } = await import('../src/tools/seo-keywords.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

// ---------- engine ----------
test('prescription: referring-domain line from the top-10 average, rounded up', () => {
  assert.equal(kw.prescription(8.2).n, 9);
  assert.match(kw.prescription(17).line, /about 17 referring domains/);
  assert.match(kw.prescription(1).line, /about 1 referring domain pointing/);
  assert.match(kw.prescription(0).line, /almost no referring domains/);
  assert.match(kw.prescription(null).line, /No top-10 backlink averages/);
  assert.match(kw.prescription(40, 80).line, /hard keyword/);
  assert.equal(kw.densityLabel(0.2), 'low'); assert.equal(kw.densityLabel(0.5), 'medium'); assert.equal(kw.densityLabel(0.9), 'high'); assert.equal(kw.densityLabel(null), '—');
});

test('relevance: share of seed content words present; stopwords and plurals ignored', () => {
  assert.equal(kw.relevance('roof repair', 'roof repair near me'), 1);
  assert.equal(kw.relevance('roof repair', 'roofs repairs cost'), 1, 'plural-insensitive');
  assert.equal(kw.relevance('roof repair', 'tin roof'), 0.5);
  assert.equal(kw.relevance('roof repair', 'concrete sealer'), 0);
  assert.equal(kw.relevance('roof repair', 'how to repair a roof'), 1, 'word order and stopwords do not matter');
  assert.equal(kw.relevance('the best', 'anything'), 1, 'a seed of only stopwords cannot judge relevance');
});

test('matchType nests: exact within phrase within broad', () => {
  assert.equal(kw.matchType('roof repair', 'roof repairs'), 'exact');
  assert.equal(kw.matchType('roof repair', 'repair roof'), 'exact', 'same words, any order');
  assert.equal(kw.matchType('roof repair', 'roof repair cost'), 'phrase');
  assert.equal(kw.matchType('roof repair', 'best roof repair near me'), 'phrase');
  assert.equal(kw.matchType('roof repair', 'repair a leaking roof'), 'broad');
  assert.equal(kw.matchType('roof repair', 'roof coating'), 'none');
});

const R = (keyword, o = {}) => ({ keyword, volume: 100, kd: 30, intent: 'commercial', question: kw.questionWordOf(keyword) ? 'yes' : '', source: 'phrase', ...o });

test('ngramGroups clusters by shared modifier, bigrams first, leftovers in other', () => {
  const rows = ['roof repair cost', 'roof repair cost estimate', 'how much is roof repair cost', 'roof repair near me', 'emergency roof repair near me', 'roof repair richmond ky', 'roof repair lexington ky', 'flat roof repair', 'roof repair'].map((k, i) => R(k, { volume: 1000 - i * 10 }));
  const g = kw.ngramGroups(rows, 'roof repair');
  const names = g.map((x) => x.name);
  assert.ok(names.includes('cost'), names.join(','));
  assert.ok(names.includes('near me') || names.includes('near'), 'stopword-only grams are skipped, so the group is not "near"');
  const cost = g.find((x) => x.name === 'cost');
  assert.equal(cost.size, 3);
  assert.equal(cost.top, 'roof repair cost');
  assert.equal(g.reduce((n, x) => n + x.size, 0), rows.length, 'every row lands in exactly one group');
  assert.equal(g.at(-1).name, 'other');
  assert.deepEqual(cost.intentMix, [{ intent: 'commercial', pct: 100 }]);
});

test('applyFilters: relevance floor and toggle, include any/all, exclude, match tabs, group, question word', () => {
  const rows = [
    R('roof repair', { relevance: 1, match: 'exact', source: 'seed' }),
    R('roof repair cost', { relevance: 1, match: 'phrase' }),
    R('repair a leaking roof', { relevance: 1, match: 'broad', source: 'broad' }),
    R('tin roof', { relevance: 0.5, match: 'none', source: 'broad' }),
    R('concrete sealer', { relevance: 0, match: 'none', source: 'broad' }),
    R('roof patch', { relevance: 0.5, match: 'none', source: 'related' }),
    R('how much does roof repair cost', { relevance: 1, match: 'phrase' }),
  ];
  const d = kw.applyFilters(rows, {});
  assert.equal(d.rows.length, 6);
  assert.equal(d.hiddenLow, 1, 'concrete sealer is off-topic');
  assert.equal(kw.applyFilters(rows, { showLow: true }).rows.length, 7);
  assert.deepEqual(kw.applyFilters(rows, { match: 'exact' }).rows.map((r) => r.keyword), ['roof repair']);
  assert.equal(kw.applyFilters(rows, { match: 'phrase' }).rows.length, 3, 'phrase includes exact');
  assert.equal(kw.applyFilters(rows, { match: 'broad' }).rows.length, 4, 'broad includes phrase and exact');
  assert.deepEqual(kw.applyFilters(rows, { match: 'related' }).rows.map((r) => r.keyword), ['roof patch']);
  assert.equal(kw.applyFilters(rows, { include: 'cost, leaking' }).rows.length, 3);
  assert.equal(kw.applyFilters(rows, { include: 'roof, cost', imode: 'all' }).rows.length, 2);
  assert.equal(kw.applyFilters(rows, { exclude: 'tin, patch' }).rows.length, 4);
  const groups = [{ name: 'cost', keywords: ['roof repair cost', 'how much does roof repair cost'] }];
  assert.equal(kw.applyFilters(rows, { group: 'cost' }, groups).rows.length, 2);
  assert.deepEqual(kw.applyFilters(rows, { qword: 'how' }).rows.map((r) => r.keyword), ['how much does roof repair cost']);
  const t = kw.totals(d.rows);
  assert.deepEqual(t, { count: 6, volume: 600, avgKd: 30 });
  assert.equal(kw.totals([]).avgKd, null);
});

test('localize: built-in Central Kentucky lists, project override, seed city skipped, capped', () => {
  const rich = kw.localModifiers({ location_code: 1017874, name: 'Acme Roofing' });
  assert.ok(rich.cities.includes('Berea KY') && rich.zips.includes('40475'));
  assert.equal(rich.custom, false);
  const custom = kw.localModifiers({ location_code: 1017874, settings: JSON.stringify({ service_areas: { cities: ['Frankfort KY'], zips: ['40601'] } }) });
  assert.deepEqual(custom.cities, ['Frankfort KY']); assert.equal(custom.custom, true);
  const ex = kw.expandSeed('roof repair richmond ky', rich);
  assert.ok(!ex.includes('roof repair richmond ky richmond ky'), 'Richmond is already in the seed');
  assert.ok(ex.includes('roof repair richmond ky berea ky'));
  assert.ok(kw.expandSeed('roof repair', { cities: Array.from({ length: 60 }, (_, i) => `C${i}`), zips: [] }).length === 40);
});

test('bulk parsing: 100 cap, dedupe, mixed separators', () => {
  const p = kw.parseBulk('Roof Repair\nroof repair, metal roof;  shingle   cost\n\n');
  assert.deepEqual(p.keywords, ['roof repair', 'metal roof', 'shingle cost']);
  assert.equal(p.duplicates, 1);
  const big = kw.parseBulk(Array.from({ length: 130 }, (_, i) => `kw ${i}`).join('\n'));
  assert.equal(big.keywords.length, 100); assert.equal(big.dropped, 30);
});

test('autocomplete + PAA parsers and the question filter shape', () => {
  assert.deepEqual(kw.parseAutocomplete(['roof', ['Roof Repair Cost', 'roof repair near me']]), ['roof repair cost', 'roof repair near me']);
  assert.deepEqual(kw.parseAutocomplete({ nope: 1 }), []);
  assert.equal(kw.autocompleteQueries('roof repair').length, 9);
  const paa = kw.parsePaa([{ type: 'organic' }, { type: 'people_also_ask', items: [{ title: 'How long does a roof last ?' }, { title: 'Is roof repair covered?' }] }, { type: 'related_searches', items: ['roof patch kit'] }]);
  assert.deepEqual(paa.map((x) => x.from), ['People Also Ask', 'People Also Ask', 'Related searches']);
  const f = kw.suggestionsQuestionFilter();
  assert.equal(f.filter((x) => Array.isArray(x)).length, 8, 'eight conditions');
  assert.equal(f.filter((x) => x === 'or').length, 7);
  assert.deepEqual(f[0], ['keyword', 'like', 'how%']);
});

// ---------- handlers ----------
const kd = (keyword, vol = 1000, extra = {}) => ({
  se_type: 'google', keyword, location_code: 2840, language_code: 'en',
  keyword_info: { search_volume: vol, cpc: 4.2, competition: 0.61, competition_level: 'MEDIUM', monthly_searches: Array.from({ length: 12 }, (_, i) => ({ year: 2026, month: i + 1, search_volume: vol })), search_volume_trend: { monthly: 0, quarterly: 5, yearly: 10 } },
  keyword_properties: { keyword_difficulty: 42 },
  serp_info: { serp_item_types: ['organic', 'local_pack'], se_results_count: 1234567 },
  avg_backlinks_info: { backlinks: 120, dofollow: 90, referring_pages: 100, referring_domains: 30, referring_main_domains: 17, rank: 250, main_domain_rank: 400 },
  search_intent_info: { main_intent: 'commercial', foreign_intent: ['informational'] },
  ...extra,
});
const serpItems = () => [{ type: 'paid', rank_group: 1 }, { type: 'paid', rank_group: 2 }, { type: 'shopping', rank_group: 1 }, { type: 'people_also_ask', items: [{ type: 'people_also_ask_element', title: 'How long does a roof repair take?' }] }, ...Array.from({ length: 10 }, (_, i) => ({ type: 'organic', rank_group: i + 1, domain: `s${i}.com`, title: `Roof repair ${i}`, url: `https://s${i}.com/` }))];
const FIX = {
  'dataforseo_labs/google/keyword_overview/live': (t) => [{ items_count: t.keywords.length, items: t.keywords.filter((_, i) => i !== 3 || t.keywords.length < 4).map((k) => kd(k, t.location_code === 2840 ? 480 : 20)) }],
  'dataforseo_labs/google/keyword_suggestions/live': (t) => {
    const all = [kd('roof repair cost', 800), kd('roof repair near me', 600), kd('how much is roof repair', 200), kd('roof repair richmond ky', 90), kd('emergency roof repair', 70), kd('roof repair cost estimate', 60), kd('average roof repair cost', 50)];
    const isQ = !!t.filters;
    return [{ seed_keyword: t.keyword, seed_keyword_data: kd(t.keyword, 2400), total_count: isQ ? 2 : 232, items_count: 7, items: isQ ? [kd('how much is roof repair', 200), kd('what is roof repair', 50)] : all }];
  },
  'dataforseo_labs/google/keyword_ideas/live': (t) => [{ total_count: 2, items: [kd('roofing contractor', 3000), kd('concrete sealer', 500)] }],
  'dataforseo_labs/google/related_keywords/live': (t) => [{ total_count: 1, items: [{ keyword_data: kd('roof patch', 300), depth: 1 }] }],
  'serp/google/organic/live/advanced': (t) => [{ keyword: t.keyword, datetime: '2026-09-29 12:00:00 +00:00', se_results_count: 4560000, items: serpItems() }],
};
let httpCalls = [];
const http = async (endpoint, tasks) => {
  httpCalls.push({ endpoint, task: tasks[0] });
  const f = FIX[endpoint];
  if (!f) throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, data: tasks[0], result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const project = { id: 1, name: 'Acme Roofing', domain: 'acmeroofing.example', location_code: 1017874, location_name: 'Richmond KY', settings: null };
const ctx = (input = {}, query = {}) => ({ req: { auth: { user: { ui_mode: 'advanced' } }, query }, user: { id: 1, role: 'owner' }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], dfs, log: console, input: { domain: '', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', prompt: '', tab: '', match: 'all', include: '', exclude: '', run: false, ...input } });
const run = (key, input, query) => getTool(key).handler(ctx(input, query));
const spend = () => httpCalls.length;

test('overview: no call without the form Run; the plan is priced; a bare run=1 link still does not spend', async () => {
  httpCalls = [];
  let vm = await run('seo/keyword-overview', { keyword: 'Roof Repair' });
  assert.equal(vm.state, 'empty');
  assert.equal(spend(), 0);
  assert.equal(vm.extra.plan.total, 0.043, 'metrics 0.02 + live SERP 0.003 + ideas 0.02');
  assert.deepEqual(vm.extra.plan.blocks.map((b) => b.key), ['overview', 'serp', 'ideas']);
  vm = await run('seo/keyword-overview', { keyword: 'roof repair', run: true }, {});
  assert.equal(spend(), 0, 'run=1 from an old link has no f marker');
  assert.match(vm.message, /Press Run/);
  vm = await run('seo/keyword-overview', { keyword: 'roof repair', run: true }, { f: '1', ideas: '1', global: '1' });
  assert.equal(vm.extra.plan.blocks.length, 8);
  assert.equal(httpCalls.filter((c) => c.endpoint.includes('keyword_overview')).length, 6, 'main + five other countries');
  assert.equal(httpCalls.filter((c) => c.endpoint.includes('keyword_suggestions')).length, 1);
});

test('API/MCP caller: "run": true spends without the form marker; without run it still only reads the cache', async () => {
  const runApi = (key, input, query = {}) => { const c = ctx(input, query); c.req.api = true; return getTool(key).handler(c); };
  httpCalls = [];
  let vm = await runApi('seo/keyword-overview', { keyword: 'roof leak repair' });
  assert.equal(spend(), 0, 'no run, no spend');
  vm = await runApi('seo/keyword-overview', { keyword: 'roof leak repair', run: true });
  assert.equal(vm.state, 'ok');
  assert.equal(httpCalls.filter((c) => c.endpoint.includes('keyword_overview')).length, 1);
  httpCalls = [];
  vm = await runApi('seo/keyword-explorer', { keyword: 'roof leak repair', run: true });
  assert.ok(spend() > 0, 'explorer fetches its blocks for an API run');
  httpCalls = [];
  vm = await runApi('seo/keyword-overview', { tab: 'bulk', run: true }, { bulk: 'roof leak repair\ngutter cleaning' });
  assert.equal(spend(), 1, 'bulk is one call for the list');
});

test('overview: prescription, competitive density, ads/PLA counts, global split, ideas preview, then $0 on re-read', async () => {
  httpCalls = [];
  const vm = await run('seo/keyword-overview', { keyword: 'roof repair', run: true }, { f: '1', ideas: '1', global: '1' });
  assert.equal(vm.state, 'ok');
  assert.match(vm.extra.prescription.line, /about 17 referring domains/);
  assert.equal(vm.extra.prescription.n, 17);
  const by = Object.fromEntries(vm.kpis.map((k) => [k.label, k]));
  assert.equal(by['Competitive density'].value, 0.61);
  assert.match(by['Competitive density'].sub, /medium/);
  assert.equal(by['Ads in the results'].value, 2);
  assert.match(by['Ads in the results'].sub, /shopping units 1/);
  assert.equal(vm.extra.globalSplit.find((c) => c.short === 'US').volume, 480);
  assert.equal(vm.extra.globalSplit.find((c) => c.short === 'CA').volume, 20);
  assert.equal(vm.extra.globalTotal, 480 + 5 * 20);
  const ideas = vm.extra.ideas;
  assert.equal(ideas.variations.count, 232);
  assert.equal(ideas.variations.top.length, 5);
  assert.equal(ideas.questions.top[0].keyword, 'how much is roof repair');
  assert.ok(ideas.groups.length >= 1);
  assert.match(vm.extra.explorerHref, /keyword-magic-tool\?keyword=roof%20repair/);
  assert.doesNotMatch(vm.extra.explorerHref, /run=1/, 'View all never triggers a paid run');
  assert.ok(vm.source.cost > 0 && vm.source.cost <= 0.02 * 8 + 0.003);
  assert.match(vm.computed, /Global volume sums the six countries/);

  const n = spend();
  const again = await run('seo/keyword-overview', { keyword: 'roof repair' }, { f: '1', ideas: '1', global: '1' });
  assert.equal(again.state, 'ok');
  assert.equal(spend(), n, 'everything is cached: no new calls');
  assert.equal(again.source.cost, 0);
  assert.equal(again.source.cached, true);
  assert.equal(again.extra.plan.total, 0);
  assert.equal(again.extra.globalTotal, 580);
});

test('overview without global: the split says it is not measured and nothing extra is bought', async () => {
  httpCalls = [];
  const vm = await run('seo/keyword-overview', { keyword: 'roof repair', run: true }, { f: '1' });
  assert.equal(httpCalls.length, 2, 'metrics + live SERP only');
  assert.equal(vm.extra.globalTotal, null);
  assert.equal(vm.extra.ideas, null);
  assert.equal(vm.extra.globalSplit.find((c) => c.short === 'CA').volume, undefined);
});

test('bulk analysis: priced first, one call for the list, capped at 100, re-read free', async () => {
  httpCalls = [];
  // SaaS spend reservations read the workspace's plan: the harness's workspace 1 must exist as internal, or the
  // 100-keyword reservation (estimate = per-call price x keywords) is checked against the free plan's cap.
  await q('INSERT IGNORE INTO workspaces (id, name, slug, plan) VALUES (1, "Internal", "internal-1", "internal")');
  let vm = await run('seo/keyword-overview', { tab: 'bulk' }, { bulk: 'roof repair\nmetal roof cost\nshingle roof\nroof leak' });
  assert.equal(vm.state, 'empty');
  assert.equal(spend(), 0);
  assert.match(vm.message, /Press Run to fetch them in one call \(about \$0\.02\)/);
  vm = await run('seo/keyword-overview', { tab: 'bulk', run: true }, { f: '1', bulk: 'roof repair\nmetal roof cost\nshingle roof\nroof leak' });
  assert.equal(spend(), 1);
  assert.deepEqual(httpCalls[0].task.keywords, ['roof repair', 'metal roof cost', 'shingle roof', 'roof leak']);
  assert.equal(vm.tables[0].rows.length, 4);
  assert.equal(vm.tables[0].rows[3].note, 'no data', 'a keyword Labs did not return is shown, not dropped');
  assert.equal(vm.tables[0].selectable, 'keyword');
  assert.equal(vm.kpis[0].value, 4);
  const big = Array.from({ length: 130 }, (_, i) => `kw ${i}`).join('\n');
  vm = await run('seo/keyword-overview', { tab: 'bulk', run: true }, { f: '1', bulk: big });
  assert.equal(httpCalls.at(-1).task.keywords.length, 100);
  assert.match(vm.tables[0].note, /30 keyword\(s\) over the 100 limit/);
  const n = spend();
  await run('seo/keyword-overview', { tab: 'bulk' }, { f: '1', bulk: big });
  assert.equal(spend(), n);
});

test('explorer: nothing cached -> priced plan; Run -> rows with relevance, match, source; totals bar; hidden count', async () => {
  httpCalls = [];
  let vm = await run('seo/keyword-explorer', { keyword: 'roof repair' });
  assert.equal(vm.state, 'empty');
  assert.equal(spend(), 0);
  assert.equal(vm.extra.plan.total, 0.06);
  vm = await run('seo/keyword-explorer', { keyword: 'roof repair', run: true }, { f: '1' });
  assert.equal(spend(), 3, 'phrase + broad + related');
  const t = vm.tables[0];
  const keys = t.rows.map((r) => r.keyword);
  assert.ok(keys.includes('roof repair cost') && keys.includes('roof patch'));
  assert.ok(!keys.includes('concrete sealer'), 'relevance 0 is hidden by default');
  assert.equal(vm.extra.hiddenLow, 2, 'concrete sealer and roofing contractor');
  const row = t.rows.find((r) => r.keyword === 'roof repair cost');
  assert.equal(row.relevance, 1); assert.equal(row.matchLabel, 'phrase'); assert.equal(row.sourceLabel, 'Labs phrase match');
  assert.equal(t.rows.find((r) => r.keyword === 'roof patch').matchLabel, 'related');
  assert.equal(t.totals[0].value, t.rows.length);
  assert.equal(t.totals[1].value, t.rows.reduce((n, r) => n + (r.volume || 0), 0));
  assert.equal(vm.kpis[3].label, 'Hidden as off-topic');
  assert.ok(vm.extra.rail.length >= 1, 'topics rail');
  assert.deepEqual(vm.extra.matchTabs.map((m) => m.key), ['all', 'broad', 'phrase', 'exact', 'related']);
  assert.equal(vm.extra.matchTabs.find((m) => m.key === 'related').n, 1);
  assert.equal(vm.extra.matchTabs.find((m) => m.key === 'exact').n, 1, 'the seed itself');

  const n = spend();
  const low = await run('seo/keyword-explorer', { keyword: 'roof repair' }, { f: '1', showlow: '1' });
  assert.equal(spend(), n, 'toggling the relevance filter costs nothing');
  assert.ok(low.tables[0].rows.some((r) => r.keyword === 'concrete sealer'));
  const phrase = await run('seo/keyword-explorer', { keyword: 'roof repair', match: 'phrase' }, { f: '1' });
  assert.ok(phrase.tables[0].rows.every((r) => r.matchLabel === 'phrase' || r.matchLabel === 'exact'));
  const inc = await run('seo/keyword-explorer', { keyword: 'roof repair', include: 'cost, near', exclude: 'richmond' }, { f: '1' });
  assert.deepEqual(inc.tables[0].rows.map((r) => r.keyword).sort(), ['average roof repair cost', 'roof repair cost', 'roof repair cost estimate', 'roof repair near me']);
  const grp = inc.extra.rail[0];
  const g2 = await run('seo/keyword-explorer', { keyword: 'roof repair' }, { f: '1', group: grp.name });
  assert.ok(g2.tables[0].rows.length <= grp.size + 1);
  assert.equal(spend(), n, 'filters, match tabs and groups are display-only');
});

test('explorer Localize: cities and ZIPs are priced first, expand the seed, and come back labelled', async () => {
  httpCalls = [];
  const noLocal = await run('seo/keyword-explorer', { keyword: 'roof repair', run: true }, { f: '1' });
  assert.ok(!noLocal.extra.plan.blocks.some((b) => b.key === 'local'));
  const cold = await run('seo/keyword-explorer', { keyword: 'roof repair' }, { f: '1', localize: '1' });
  const localBlock = cold.extra.plan.blocks.find((b) => b.key === 'local');
  assert.equal(localBlock.status, 'will cost about $0.02', 'priced before Run');
  assert.equal(httpCalls.filter((c) => c.endpoint.includes('keyword_overview')).length, 0);
  const before = spend();
  const vm = await run('seo/keyword-explorer', { keyword: 'roof repair', run: true }, { f: '1', localize: '1' });
  assert.equal(spend(), before + 1);
  const call1 = httpCalls.at(-1);
  assert.equal(call1.endpoint, 'dataforseo_labs/google/keyword_overview/live');
  assert.ok(call1.task.keywords.includes('roof repair berea ky') && call1.task.keywords.includes('roof repair 40475'));
  assert.ok(call1.task.keywords.length <= 40);
  const local = vm.tables[0].rows.filter((r) => r.sourceLabel === 'Localized (cities and ZIPs)');
  assert.ok(local.length >= 5);
  assert.ok(local.every((r) => r.relevance >= 1), 'local variants are never hidden as off-topic');
  assert.equal(vm.extra.local.zips.includes('40475'), true);
});

test('explorer Questions tab: a separate filtered call, People Also Ask and Autocomplete labelled, question-word filter', async () => {
  httpCalls = [];
  const seen = [];
  kwDeps.fetchImpl = async (url) => { seen.push(url); const qy = decodeURIComponent(new URL(url).searchParams.get('q')); return { json: async () => [qy, [`${qy} cost`, `${qy} near me`]] }; };
  try {
    let vm = await run('seo/keyword-explorer', { keyword: 'roof repair', tab: 'questions' });
    assert.equal(vm.state, 'empty');
    assert.equal(spend(), 0);
    assert.equal(seen.length, 0, 'Autocomplete is also Run-only');
    vm = await run('seo/keyword-explorer', { keyword: 'roof repair', tab: 'questions', run: true }, { f: '1', paa: '1', auto: '1' });
    const qCall = httpCalls.find((c) => c.task.filters);
    assert.ok(qCall && qCall.endpoint.endsWith('keyword_suggestions/live'), 'separate suggestions call with the question filter');
    assert.equal(qCall.task.filters.filter((x) => Array.isArray(x)).length, 8);
    assert.ok(httpCalls.some((c) => c.endpoint === 'serp/google/organic/live/advanced'));
    assert.equal(seen.length, 9, 'seed + eight question openers');
    const rows = vm.tables[0].rows;
    assert.ok(rows.every((r) => r.question === 'yes'), 'only questions on this tab');
    const bySource = Object.fromEntries(rows.map((r) => [r.sourceLabel, true]));
    assert.ok(bySource['Labs questions call'] && bySource['People Also Ask'] && bySource['Google Autocomplete'], Object.keys(bySource).join('|'));
    const paa = rows.find((r) => r.sourceLabel === 'People Also Ask');
    assert.equal(paa.volume, null, 'PAA rows are not measured, and say so through a blank volume');
    assert.ok(vm.extra.qWords.length >= 2);
    const how = await run('seo/keyword-explorer', { keyword: 'roof repair', tab: 'questions' }, { f: '1', paa: '1', auto: '1', qw: 'how' });
    assert.ok(how.tables[0].rows.length >= 1 && how.tables[0].rows.every((r) => /^how\b/.test(r.keyword)));
  } finally { kwDeps.fetchImpl = undefined; }
});

test('pages render through the real app: cached data, forms with prices, rail, tabs; a cold visit is a 200 with the plan', async () => {
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  try {
    const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'kw@example.com', password: 'longenough123', name: 'T', workspace: 'W' } });
    const cookie = cookieFrom(res);
    await q("UPDATE users SET ui_mode = 'advanced' WHERE email = 'kw@example.com'"); // prices are shown in Advanced mode
    await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'example.com', location_code: '1017874' } });
    httpCalls = [];
    const cold = await app.inject({ method: 'GET', url: '/seo/keyword-magic-tool?keyword=roof+repair&run=1', headers: { cookie } });
    assert.equal(cold.statusCode, 200);
    assert.match(cold.body, /What Run fetches and what it costs/);
    assert.match(cold.body, /Run \(about \$/);
    // Warm the cache through the handler, then render pages from it.
    await run('seo/keyword-explorer', { keyword: 'roof repair', run: true }, { f: '1' });
    await run('seo/keyword-overview', { keyword: 'roof repair', run: true }, { f: '1', ideas: '1' });
    const n = spend();
    const ex = await app.inject({ method: 'GET', url: '/seo/keyword-magic-tool?keyword=roof+repair&f=1', headers: { cookie } });
    assert.equal(ex.statusCode, 200);
    assert.match(ex.body, /Show off-topic rows/);
    assert.match(ex.body, /Topics/);
    assert.match(ex.body, /aria-label="Match type"/);
    assert.match(ex.body, /Localize with \d+ cities and \d+ ZIPs/);
    assert.match(ex.body, /Source: <strong>DataForSEO Labs/);
    assert.match(ex.body, /Labs phrase match/);
    const ov = await app.inject({ method: 'GET', url: '/seo/keyword-overview?keyword=roof+repair&f=1&ideas=1', headers: { cookie } });
    assert.equal(ov.statusCode, 200);
    assert.match(ov.body, /To compete, plan for about 17 referring domains/);
    assert.match(ov.body, /View all in Keyword Magic Tool/);
    assert.match(ov.body, /Bulk analysis/);
    const bulkPage = await app.inject({ method: 'GET', url: '/seo/keyword-overview?tab=bulk&f=1&bulk=roof+repair', headers: { cookie } });
    assert.equal(bulkPage.statusCode, 200);
    assert.match(bulkPage.body, /Run \(about \$0\.02\) for the whole list/);
    const qt = await app.inject({ method: 'GET', url: '/seo/keyword-magic-tool?keyword=roof+repair&tab=questions&f=1', headers: { cookie } });
    assert.equal(qt.statusCode, 200);
    assert.equal(spend(), n, 'rendering pages spends nothing');
    const csv = await app.inject({ method: 'GET', url: '/seo/keyword-magic-tool?keyword=roof+repair&f=1&format=csv&table=0', headers: { cookie } });
    assert.equal(csv.statusCode, 200);
    assert.match(csv.body, /roof repair cost/);
  } finally { await app.close(); }
});
