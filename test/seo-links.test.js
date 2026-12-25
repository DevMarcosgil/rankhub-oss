// Phase G lane C: link bridge + Backlink Analytics / Referring Domains / Backlink Audit.
// DataForSEO and every bridge provider are mocked; fixtures follow the doc-mirror field names.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
for (const k of ['OPENPAGERANK_API_KEY', 'MOZ_ACCESS_ID', 'MOZ_SECRET_KEY', 'BING_WEBMASTER_API_KEY', 'SEMRUSH_API_KEY']) delete process.env[k];

const ok = await dbAvailable();
const { call } = await import('../src/data/dataforseo.js');
const { PLANS } = await import('../src/plans.js');
const { q } = await import('../src/db.js');
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const bridge = await import('../src/data/bridge.js');
const links = await import('../src/tools/seo-links.js');
const { ENGINE_TABS } = await import('../src/tools/backlink-engine.js');
const opr = await import('../src/integrations/openpagerank.js');
const moz = await import('../src/integrations/moz.js');
const bing = await import('../src/integrations/bing.js');
const semrush = await import('../src/integrations/semrush.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

// ---------- must-fail fixtures: pure logic ----------
test('merge: www. and sub. of one root fold together and both sources are tagged', () => {
  const merged = bridge.mergeReferringDomains([
    { source: 'dataforseo', rows: [{ domain: 'www.example.org', authority: 40, backlinks: 3, firstSeen: '2025-03-01' }, { domain: 'solo.net', authority: 5 }] },
    { source: 'moz', rows: [{ domain: 'blog.example.org', authority: 55, backlinks: 2, firstSeen: '2024-01-01' }, { domain: 'shop.example.co.uk', authority: 20 }] },
  ]);
  const ex = merged.find((m) => m.domain === 'example.org');
  assert.ok(ex, 'example.org present');
  assert.deepEqual(ex.sources, ['dataforseo', 'moz']);
  assert.equal(ex.authority, 55); // max, not sum
  assert.equal(ex.backlinks, 3);
  assert.equal(ex.firstSeen, '2024-01-01');
  assert.equal(merged.filter((m) => m.domain.includes('example.org')).length, 1, 'no duplicate rows for the root');
  assert.ok(merged.find((m) => m.domain === 'example.co.uk'), '.co.uk keeps three labels');
  assert.ok(!merged.find((m) => m.domain === 'co.uk'));
  assert.equal(merged.length, 3);
});

test('rootDomain: public-suffix-lite', () => {
  assert.equal(bridge.rootDomain('https://a.b.example.com/x'), 'example.com');
  assert.equal(bridge.rootDomain('www.bbc.co.uk'), 'bbc.co.uk');
  assert.equal(bridge.rootDomain('shop.site.com.au'), 'site.com.au');
  assert.equal(bridge.rootDomain('example.com'), 'example.com');
});

test('verdict: Suspicious fires at 51% spam and not at 49% (or exactly 50%)', () => {
  const mk = (spam, total) => Array.from({ length: total }, (_, i) => (i < spam ? { spam: 70, anchor: 'x' } : { spam: 0, anchor: 'roof repair' }));
  assert.equal(links.networkVerdict(mk(51, 100)).label, 'Suspicious');
  assert.equal(links.networkVerdict(mk(49, 100)).label !== 'Suspicious', true);
  assert.equal(links.networkVerdict(mk(50, 100)).label !== 'Suspicious', true);
  assert.equal(links.networkVerdict(mk(51, 100)).tone, 'bad');
  // the SEO-service anchor alone is enough, with a clean spam score
  const anchorOnly = Array.from({ length: 10 }, (_, i) => ({ spam: 0, anchor: i < 6 ? 'premium white hat seo links for example.com' : 'Example Roofing' }));
  assert.equal(links.networkVerdict(anchorOnly).label, 'Suspicious');
  assert.equal(links.networkVerdict([{ spam: 90, anchor: null }]).label, 'Not enough links');
});

test('authority histogram buckets: 0-10 holds 0..10, 11-20 holds 11..20, 91-100 holds 100', () => {
  const b = links.bucketAuthority([0, 10, 11, 20, 21, 100, null]);
  assert.deepEqual(b, [2, 2, 1, 0, 0, 0, 0, 0, 0, 1]);
});

test('coverageLabel and authorityFor', () => {
  assert.equal(bridge.coverageLabel(1237, ['dataforseo', 'moz']), '≥ 1,237 (DataForSEO ∪ Moz)');
  assert.equal(bridge.coverageLabel(6, ['dataforseo']), '≥ 6 (DataForSEO)');
  assert.deepEqual(bridge.authorityFor('a.com', 371, null), { value: 37, source: 'dataforseo' });
  const map = new Map([['a.com', { authority: 62 }]]);
  assert.deepEqual(bridge.authorityFor('a.com', 371, map), { value: 62, source: 'openpagerank' });
  assert.deepEqual(bridge.authorityFor('b.com', null, map), { value: null, source: null });
});

test('dormant adapters report needs when their env var is absent, and refuse to call', async () => {
  for (const [mod, env] of [[opr, 'OPENPAGERANK_API_KEY'], [moz, 'MOZ_ACCESS_ID'], [bing, 'BING_WEBMASTER_API_KEY'], [semrush, 'SEMRUSH_API_KEY']]) {
    assert.equal(mod.isConfigured({}), false, `${mod.NAME} dormant`);
    const n = mod.needs();
    assert.ok(n.what && n.how, `${mod.NAME} needs what/how`);
    assert.ok(n.envVar.includes(env), `${mod.NAME} names ${env}`);
  }
  await assert.rejects(() => opr.getPageRank(['a.com'], { env: {}, http: async () => { throw new Error('must not be called'); } }), (e) => e.code === 'needs_credentials');
  await assert.rejects(() => moz.urlMetrics(['a.com'], { env: {}, http: async () => { throw new Error('must not be called'); } }), (e) => e.code === 'needs_credentials');
  const rungs = await bridge.linkSources({ workspace: { id: 1 }, projects: [], project: null }, 'example.com');
  assert.deepEqual(rungs.map((r) => r.key), ['gsc', 'dataforseo', 'moz', 'openpagerank', 'bing', 'semrush-export', 'semrush']);
  assert.equal(rungs.find((r) => r.key === 'moz').available, false);
  assert.match(rungs.find((r) => r.key === 'moz').needs.envVar, /MOZ_ACCESS_ID/);
  assert.equal(rungs.find((r) => r.key === 'dataforseo').available, true);
});

test('adapters build the documented requests (injected fetch)', async () => {
  const seen = [];
  const fakeJson = (body) => async (url, init) => { seen.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => body, text: async () => '' }; };
  const oprMap = await opr.getPageRank(['a.com', 'b.com', 'nope.com'], { env: { OPENPAGERANK_API_KEY: 'k' }, http: fakeJson({ results: [{ found: true, domain: 'a.com', open_page_rank: 4.5, rank: 10 }, { found: true, domain: 'b.com', open_page_rank: 0.2 }, { found: false, domain: 'nope.com', open_page_rank: null }] }) });
  assert.equal(seen[0].init.headers.Authorization, 'Bearer k');
  assert.match(seen[0].init.body, /"a\.com"/);
  assert.equal(oprMap.get('a.com').authority, 45);
  assert.equal(oprMap.has('nope.com'), false);

  seen.length = 0;
  const mrows = await moz.linkingRootDomains('example.com', { env: { MOZ_ACCESS_ID: 'id', MOZ_SECRET_KEY: 's' }, http: fakeJson({ results: [{ root_domain: 'x.org', domain_authority: 33.4, spam_score: 2, external_pages_to_root_domain: 7 }] }) });
  assert.equal(seen[0].url, 'https://lsapi.seomoz.com/v2/linking_root_domains');
  assert.equal(seen[0].init.headers.Authorization, 'Basic ' + Buffer.from('id:s').toString('base64'));
  assert.deepEqual(mrows[0], { domain: 'x.org', authority: 33, spam: 2, backlinks: 7, firstSeen: null, lastSeen: null, anchor: null, country: null, tld: 'org' });

  seen.length = 0;
  const b = await bing.getUrlLinks('https://example.com/', { env: { BING_WEBMASTER_API_KEY: 'bk' }, http: fakeJson({ d: { Details: [{ AnchorText: 'hi', Url: 'https://blog.other.com/p1' }, { AnchorText: 'yo', Url: 'https://blog.other.com/p2' }], TotalPages: 1 } }) });
  assert.match(seen[0].url, /^https:\/\/ssl\.bing\.com\/webmaster\/api\.svc\/json\/GetUrlLinks\?siteUrl=/);
  assert.match(seen[0].url, /apikey=bk/);
  assert.equal(b.rows[0].backlinks, 2);

  seen.length = 0;
  const csv = 'domain_ascore;domain;backlinks_num;ip_address;country;first_seen;last_seen\n21;a.com;4;1.2.3.4;us;1700000000;1710000000\n';
  const s = await semrush.refDomains('example.com', { env: { SEMRUSH_API_KEY: 'sk' }, http: async (url) => { seen.push(String(url)); return { ok: true, status: 200, text: async () => csv }; } });
  assert.match(seen[0], /type=backlinks_refdomains/);
  assert.match(seen[0], /target_type=root_domain/);
  assert.equal(s[0].authority, 21);
  assert.equal(s[0].firstSeen, '2023-11-14');
  assert.deepEqual(semrush.parseCsv('ERROR 50 :: NOTHING FOUND'), []);
});

test('gscLinks is honest: no links endpoint in the Search Console API', async () => {
  const g = await bridge.gscLinks({ workspace: { id: 1 } });
  assert.equal(g.available, false);
  assert.match(g.note, /consent #11/);
});

// ---------- handler tests ----------
const backlink = (i, over = {}) => ({ type: 'backlink', domain_from: `site${i}.com`, url_from: `https://site${i}.com/page`, url_to: 'http://example.com/', url_to_https: false, tld_from: 'com', is_new: false, is_lost: false, backlink_spam_score: 0, rank: 300, page_from_rank: 200, domain_from_rank: 400, domain_from_ip: `10.0.${i}.1`, page_from_external_links: 10, first_seen: '2025-01-01 00:00:00 +00:00', last_seen: '2026-09-01 00:00:00 +00:00', item_type: 'anchor', dofollow: true, anchor: 'Example Roofing', attributes: [], links_count: 1, ...over });
const rdItem = (domain, rank, spam, extra = {}) => ({ type: 'backlinks_referring_domain', domain, rank, backlinks: 5, first_seen: '2026-01-01 00:00:00 +00:00', lost_date: null, backlinks_spam_score: spam, referring_pages: 5, referring_pages_nofollow: 0, referring_links_tld: { [domain.split('.').pop()]: 5 }, referring_links_countries: { US: 5 }, ...extra });
const spamLinks = (spam, total) => Array.from({ length: total }, (_, i) => backlink(i + 1, i < spam ? { backlink_spam_score: 80, anchor: 'guest posting service' } : {}));

let calls = [];
let spamCount = 6;
const FIX = {
  'backlinks/summary/live': (t) => [{ target: t.target, rank: 371, backlinks: 4124, backlinks_spam_score: 8, crawled_pages: 215, info: { target_spam_score: 0 }, broken_backlinks: 20, referring_domains: 1237, referring_domains_nofollow: 100, referring_main_domains: 1143, referring_ips: 1040, referring_pages: 3878, referring_pages_nofollow: 300, referring_links_tld: { com: 2600, net: 108, org: 103 }, referring_links_types: { anchor: 3666, redirect: 190, image: 21 }, referring_links_attributes: { nofollow: 300, sponsored: 4, ugc: 2 }, referring_links_countries: { US: 386, FR: 3 } }],
  'backlinks/backlinks/live': (t) => [{ target: t.target, total_count: 4124, items_count: 10, items: [...spamLinks(spamCount, 10), backlink(99, { domain_from: 'spam2.xyz', tld_from: 'xyz', domain_from_rank: 5, anchor: 'casino bonus', backlink_spam_score: 85, page_from_external_links: 400 })] }],
  'backlinks/referring_domains/live': (t) => [{ target: t.target, total_count: 1237, items_count: 3, items: [rdItem('www.menaccessories.net', 302, 0), rdItem('junk.top', 12, 70, { referring_pages_nofollow: 5 }), rdItem('good.org', 900, 0)] }],
  'backlinks/anchors/live': (t) => [{ target: t.target, total_count: 2, items_count: 2, items: [{ anchor: 'example', backlinks: 400, referring_domains: 80, referring_domains_nofollow: 5 }, { anchor: 'roof repair', backlinks: 120, referring_domains: 30, referring_domains_nofollow: 2 }] }],
  'backlinks/timeseries_new_lost_summary/live': (t) => [{ target: t.target, items_count: 2, items: [{ date: '2026-07-31 00:00:00 +00:00', new_backlinks: 24, lost_backlinks: 17, new_referring_domains: 12, lost_referring_domains: 3 }, { date: '2026-08-31 00:00:00 +00:00', new_backlinks: 19, lost_backlinks: 48, new_referring_domains: 12, lost_referring_domains: 9 }] }],
  'backlinks/domain_pages/live': (t) => [{ target: t.target, total_count: 1, items_count: 1, items: [{ page: 'https://example.com/', meta: { title: 'Home' }, page_summary: { backlinks: 10, referring_domains: 4, rank: 300, backlinks_spam_score: 3 } }] }],
  'backlinks/bulk_ranks/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, rank: 500 - i * 100 })) }],
  'backlinks/bulk_backlinks/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, backlinks: 100 - i })) }],
  'backlinks/bulk_referring_domains/live': (t) => [{ items_count: t.targets.length, items: t.targets.map((x, i) => ({ target: x, referring_domains: 1000 - i * 100, referring_domains_nofollow: 50, referring_main_domains: 900 })) }],
  'dataforseo_labs/google/domain_rank_overview/live': (t) => [{ target: t.target, items: [{ metrics: { organic: { etv: 9999 } } }] }],
};
const http = async (endpoint, tasks) => {
  calls.push({ endpoint, task: tasks[0] });
  const f = FIX[endpoint];
  if (!f) throw new Error(`no fixture for ${endpoint}`);
  return { status_code: 20000, cost: 0.02, tasks: [{ status_code: 20000, cost: 0.02, data: tasks[0], result: f(tasks[0]) }] };
};
const dfs = { call: (endpoint, task, opts = {}) => call(endpoint, task, { workspaceId: 1, plan: PLANS.internal, http, ...opts }) };
const ctx = (input = {}, extra = {}) => {
  const { req, ...rest } = extra;
  return { req: { query: {}, ...(req || {}) }, user: { id: 1 }, workspace: { id: 1, plan: 'internal' }, plan: PLANS.internal, project: null, projects: [], dfs, log: console, input: { domain: 'example.com', keyword: '', url: '', competitors: [], location: 2840, device: 'desktop', date: '30d', range: '6m', tab: '', include: '', prompt: '', run: false, ...input }, ...rest };
};
const run = (key, input, extra) => getTool(key).handler(ctx(input, extra));
beforeEach(() => { calls = []; spamCount = 6; });

test('overview: KPIs, gauges, verdict chip, histogram, breakdowns and live strip from real field names', async () => {
  const vm = await run('seo/backlinks', { run: true });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.view, 'seo-backlinks');
  assert.equal(vm.tabs.length, 6 + ENGINE_TABS.length); // index tabs plus the scraper tabs (History and Categories were added for the link repository)
  assert.equal(vm.kpis[0].value, 37);
  assert.equal(vm.kpis.find((k) => k.label === 'Referring domains').value, '≥ 1,237 (DataForSEO)');
  assert.equal(vm.kpis.find((k) => k.label === 'Outbound domains').value, 'not in index');
  assert.equal(vm.kpis.find((k) => k.label === 'New / lost (last month)').value, '12 / 9');
  // 6 spam of 10 + 1 spam2.xyz = 7 of 11 => Suspicious
  assert.equal(vm.verdict.label, 'Suspicious');
  assert.equal(vm.extra.gauges[0].value, 80); // log10(10000)/5*100
  assert.equal(vm.extra.gauges[1].value, Math.round(100 - (7 / 11) * 100));
  assert.equal(vm.extra.gauges[2].value, 37);
  assert.equal(vm.extra.live.week, 43);
  const hist = vm.charts.find((c) => c.id === 'bl-hist');
  assert.deepEqual(hist.datasets[0].data, [1, 0, 1, 0, 0, 0, 0, 0, 1, 0]); // junk.top 1 -> 0-10, menaccessories 30 -> 21-30, good.org 90 -> 81-90
  assert.ok(vm.charts.find((c) => c.id === 'bl-types').labels.includes('text'));
  assert.deepEqual(vm.charts.find((c) => c.id === 'bl-attrs').labels, ['follow', 'nofollow', 'sponsored', 'ugc']);
  assert.ok(vm.tables.find((t) => t.title === 'Link sources').rows.some((r) => r.label === 'Moz' && r.status === 'not connected'));
  assert.ok(vm.source.cost > 0);
});

test('overview: no run means summary only, secondary blocks say Run, verdict is not invented', async () => {
  const vm = await run('seo/backlinks', {});
  assert.equal(vm.state, 'ok');
  assert.deepEqual(calls.map((c) => c.endpoint), ['backlinks/summary/live']);
  assert.match(vm.verdict.label, /run to fetch/i);
  assert.equal(vm.extra.gauges[0].value, null);
  assert.equal(vm.extra.gauges[1].value, null);
  assert.ok(vm.extra.live.none);
});

test('overview: a second provider merges into the count and names its source', async () => {
  const providers = [{ source: 'moz', fetch: async () => [{ domain: 'blog.good.org', authority: 61 }, { domain: 'moz-only.com', authority: 30 }] }];
  const vm = await run('seo/backlinks', { run: true }, { req: { providers } });
  assert.match(vm.kpis.find((k) => k.label === 'Referring domains').value, /DataForSEO ∪ Moz/);
  assert.match(vm.source.name, /Moz/);
});

test('compare bar needs Run and prices three bulk calls; Run returns one row per domain', async () => {
  let vm = await run('seo/backlinks', { competitors: ['rival.com', 'other.com'] });
  assert.ok(!calls.some((c) => c.endpoint.includes('bulk_')));
  assert.match(vm.tables.find((t) => /^Compare/.test(t.title)).note, /Run/);
  calls = [];
  vm = await run('seo/backlinks', { competitors: ['rival.com', 'other.com'], run: true });
  const t = vm.tables.find((x) => /^Compare/.test(x.title));
  assert.equal(t.rows.length, 3);
  assert.equal(t.rows[0].target, 'example.com');
  assert.equal(t.rows[0].refDomains, 1000);
});

test('tabs: outbound is honestly not in the index; backlinks tab filters reach the API; bulk is metered', async () => {
  let vm = await run('seo/backlinks', { tab: 'outbound' });
  assert.equal(vm.state, 'empty');
  assert.match(vm.message, /not in the DataForSEO Backlinks index/);
  assert.equal(calls.length, 0);

  vm = await run('seo/backlinks', { tab: 'backlinks', run: true }, { project: { id: 1, domain: 'example.com' }, req: { query: { qf: 'lost' } } });
  const c = calls.find((x) => x.endpoint === 'backlinks/backlinks/live');
  assert.equal(c.task.backlinks_status_type, 'lost');
  assert.deepEqual(c.task.filters, ['domain_from_rank', '>', 199]);
  assert.ok(vm.tables[0].rows.length > 0);
  assert.ok(vm.tables[0].rows.some((r) => r.flag === 'HTTP target'), 'http:// target with url_to_https false is flagged when a project is set');

  calls = [];
  vm = await run('seo/backlinks', { tab: 'backlinks', run: true }, { req: { query: { qf: 'best', attr: 'nofollow' } } });
  assert.deepEqual(calls.find((x) => x.endpoint === 'backlinks/backlinks/live').task.filters, [['dofollow', '=', true], 'and', ['dofollow', '=', false]]);

  calls = [];
  vm = await run('seo/backlinks', { tab: 'anchors' });
  assert.equal(calls.filter((c) => c.endpoint.includes('anchors')).length, 0); // the anchors call waits for Run
  assert.match(vm.tables[0].note, /Run/);
  vm = await run('seo/backlinks', { tab: 'pages', run: true });
  assert.equal(vm.tables[0].rows[0].page, 'https://example.com/');

  calls = [];
  vm = await run('seo/backlinks', { tab: 'bulk' }, { req: { query: { domains: 'a.com\nb.com, c.com' } } });
  assert.equal(calls.length, 0);
  assert.equal(vm.extra.bulk.count, 3);
  vm = await run('seo/backlinks', { tab: 'bulk', run: true }, { req: { query: { domains: 'a.com\nb.com, c.com' } } });
  assert.equal(calls.length, 3);
  assert.equal(vm.tables[0].rows.length, 3);
  assert.equal(vm.tables[0].rows[0].domain, 'a.com');
});

test('referring domains: status tabs and follow filter build the right task; only unfiltered Active runs free', async () => {
  let vm = await run('seo/referring-domains', {});
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tabs.length, 6 + ENGINE_TABS.length); // Active, All, New, Lost, Referring IPs, Subnets, plus the scraper tabs
  assert.equal(calls.length, 1);
  const rows = vm.tables[0].rows;
  assert.deepEqual(rows.map((r) => r.domain).sort(), ['good.org', 'junk.top', 'www.menaccessories.net']);
  assert.equal(rows.find((r) => r.domain === 'junk.top').level, 'toxic');
  assert.deepEqual(rows[0].sources, ['DataForSEO']);
  assert.match(vm.kpis[0].value, /^≥ 1,237/);

  calls = [];
  vm = await run('seo/referring-domains', { tab: 'lost' });
  assert.equal(vm.state, 'empty');
  assert.equal(calls.length, 0, 'lost view is paid, needs Run');

  vm = await run('seo/referring-domains', { tab: 'lost', run: true });
  assert.equal(calls.find((c) => c.endpoint === 'backlinks/referring_domains/live').task.backlinks_status_type, 'lost');

  calls = [];
  await run('seo/referring-domains', { tab: 'new', include: 'good', run: true }, { req: { query: { follow: 'nofollow' } } });
  const t = calls.find((c) => c.endpoint === 'backlinks/referring_domains/live').task;
  assert.equal(t.filters[0][0], 'first_seen');
  assert.deepEqual(t.filters[2], ['domain', 'like', '%good%']);
  assert.deepEqual(t.backlinks_filters, ['dofollow', '=', false]);

  calls = [];
  await run('seo/referring-domains', { tab: 'all', run: true });
  assert.equal(calls.find((c) => c.endpoint === 'backlinks/referring_domains/live').task.backlinks_status_type, 'all');
});

test('referring domains: a second index adds rows with both source chips', async () => {
  const providers = [{ source: 'moz', fetch: async () => [{ domain: 'blog.good.org', authority: 61 }, { domain: 'moz-only.com', authority: 30 }] }];
  const vm = await run('seo/referring-domains', { run: true }, { req: { providers } });
  const good = vm.tables[0].rows.find((r) => r.domain === 'good.org');
  assert.deepEqual(good.sources, ['DataForSEO', 'Moz']);
  assert.ok(vm.tables[0].rows.find((r) => r.domain === 'moz-only.com'));
  assert.match(vm.kpis[0].value, /DataForSEO ∪ Moz/);
});

test('backlink audit: whitelist removes a domain from flags and disavow.txt; disavow adds it; undo clears; monitor diffs runs', async () => {
  const project = { id: 7, domain: 'example.com', name: 'Example' };
  const auditCtx = (query, input = {}) => ctx(input, { project, projects: [project], req: { query } });
  let vm = await getTool('seo/backlink-audit').handler(auditCtx({}));
  assert.equal(vm.view, 'seo-backlink-audit');
  assert.ok(vm.tables[1].rows.some((r) => r.line === 'domain:spam2.xyz'));
  assert.equal(vm.kpis.find((k) => k.label === 'New toxic since last run').value, 'baseline set');
  assert.ok(vm.tables[0].rows[0].actions.length === 2);

  vm = await getTool('seo/backlink-audit').handler(auditCtx({ action: 'whitelist', host: 'spam2.xyz' }));
  assert.match(vm.flash, /whitelisted/);
  assert.ok(!vm.tables[1].rows.some((r) => r.line.includes('spam2.xyz')));
  assert.ok(!vm.tables[0].rows.some((r) => r.domain === 'spam2.xyz'));
  assert.deepEqual(vm.tables[3].rows.map((r) => r.domain), ['spam2.xyz']);

  vm = await getTool('seo/backlink-audit').handler(auditCtx({ action: 'disavow', host: 'site3.com' }));
  assert.match(vm.flash, /disavow list/);
  assert.ok(vm.tables[1].rows.some((r) => r.line === 'domain:site3.com'));
  assert.equal(vm.tables[2].rows.length, 1);
  assert.match(vm.extra.disavowText, /domain:site3\.com/);

  vm = await getTool('seo/backlink-audit').handler(auditCtx({ action: 'undo', host: 'site3.com' }));
  assert.ok(!vm.tables[1].rows.some((r) => r.line === 'domain:site3.com'));
  const left = await q('SELECT domain, mode FROM disavow_lists WHERE project_id = 7');
  assert.deepEqual(left.map((r) => `${r.mode}:${r.domain}`), ['whitelist:spam2.xyz']);

  // the monitor remembers the baseline; a later audit only reports domains not seen before
  const seen = await q('SELECT root_domain FROM link_rows WHERE source = "audit"');
  assert.ok(seen.length >= 1);
});

test('backlink audit: no project means lists are refused, not silently dropped', async () => {
  const vm = await getTool('seo/backlink-audit').handler(ctx({}, { req: { query: { action: 'disavow', host: 'x.com' } } }));
  assert.match(vm.flash, /project/i);
});

test('audit monitor reports a newly toxic domain on the second run', async () => {
  const project = { id: 8, domain: 'example.com', name: 'Example' };
  const c = () => ctx({}, { project, projects: [project] });
  await getTool('seo/backlink-audit').handler(c());
  // a new toxic domain shows up in the index; the api_cache would replay the old answer, so clear it
  await q('DELETE FROM api_cache');
  const before = FIX['backlinks/backlinks/live'];
  FIX['backlinks/backlinks/live'] = (t) => { const r = before(t); r[0].items.push(backlink(120, { domain_from: 'fresh-spam.top', tld_from: 'top', domain_from_rank: 3, anchor: 'casino night', backlink_spam_score: 90 })); return r; };
  try {
    const vm = await getTool('seo/backlink-audit').handler(c());
    const k = vm.kpis.find((x) => x.label === 'New toxic since last run');
    assert.equal(k.value, 1);
    assert.match(k.sub, /fresh-spam\.top/);
  } finally { FIX['backlinks/backlinks/live'] = before; }
});

test('backlink gap: domains open Domain Overview, columns unchanged', async () => {
  FIX['backlinks/domain_intersection/live'] = (t) => [{ targets: t.targets, total_count: 1, items_count: 1, items: [{ domain_intersection: { 1: { target: 'directory.com', rank: 600, backlinks: 12, first_seen: '2024-01-01 00:00:00 +00:00', backlinks_spam_score: 0 }, 2: { target: 'directory.com', rank: 590, backlinks: 3, backlinks_spam_score: 0 } }, summary: { intersections_count: 2 } }] }];
  const vm = await run('seo/backlink-gap', { competitors: ['rival.com', 'other.com'], run: true });
  assert.equal(vm.state, 'ok');
  assert.equal(vm.tables[0].columns.length, 7);
  assert.equal(vm.tables[0].columns[0].link, 'href');
  assert.match(vm.tables[0].rows[0].href, /^\/seo\/domain-overview\?domain=directory\.com/);
});
