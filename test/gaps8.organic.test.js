// Lane 8, gap 3: Organic Rankings ?tab=competitors still works and the striking-distance filter
// (?filter=pos4-20: positions 4-20, volume >= 50, grouped by URL, linked to the On-Page Checker). Fake DataForSEO.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');
const sd = await import('../src/tools/seo-domain.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const kw = (keyword, vol) => ({ keyword, keyword_info: { search_volume: vol, cpc: 1 }, keyword_properties: { keyword_difficulty: 20 }, search_intent_info: { main_intent: 'commercial' } });
const item = (keyword, vol, pos, url) => ({ keyword_data: kw(keyword, vol), ranked_serp_element: { serp_item: { type: 'organic', rank_group: pos, rank_absolute: pos, url, etv: 1 } } });
const RANKED = [
  item('land for sale beattyville ky', 320, 6, 'https://acmeproperty.example/beattyville/'),
  item('beattyville homes for sale', 140, 12, 'https://acmeproperty.example/beattyville/'),
  item('lee county land', 40, 8, 'https://acmeproperty.example/beattyville/'), // under 50 volume
  item('campton ky real estate', 210, 9, 'https://acmeproperty.example/campton/'),
  item('realtor richmond ky', 900, 2, 'https://acmeproperty.example/'), // top 3
  item('richmond ky homes', 500, 24, 'https://acmeproperty.example/richmond/'), // past 20
];
const calls = [];
const dfs = {
  isConfigured: () => true,
  call: async (endpoint, task) => {
    calls.push(endpoint);
    if (endpoint.endsWith('ranked_keywords/live')) return { result: [{ total_count: RANKED.length, metrics: { organic: { count: 6, etv: 6 } }, items: RANKED }], cost: 0.02, cached: false, fetchedAt: new Date() };
    if (endpoint.endsWith('competitors_domain/live')) return { result: [{ items: [{ domain: 'kyland.com', avg_position: 9, intersections: 3, full_domain_metrics: { organic: { count: 50, etv: 20 } } }] }], cost: 0.02, cached: false, fetchedAt: new Date() };
    return { result: [{ items: [] }], cost: 0, cached: true, fetchedAt: new Date() };
  },
};
const ctx = (query = {}, input = {}) => ({ req: { query }, workspace: { id: 1 }, project: null, projects: [], input: { domain: 'acmeproperty.example', competitors: [], location: 2840, device: 'desktop', range: '6m', tab: query.tab || '', include: '', exclude: '', match: 'all', run: false, ...input }, dfs });
const run = (c) => getTool('seo/organic-rankings').handler(c);

test('strikingDistance groups positions 4-20 with volume >= 50 by URL', () => {
  const rows = RANKED.map((it) => sd.rankedRow(it, 6));
  const r = sd.strikingDistance(rows, { location: 2840 });
  assert.deepEqual(r.keywords.map((k) => k.keyword), ['land for sale beattyville ky', 'campton ky real estate', 'beattyville homes for sale']);
  assert.equal(r.groups.length, 2);
  const g = r.groups[0];
  assert.equal(g.url, 'https://acmeproperty.example/beattyville/');
  assert.equal(g.count, 2);
  assert.equal(g.volume, 460);
  assert.equal(g.best, 'land for sale beattyville ky');
  assert.equal(g.bestPos, 6);
  assert.match(g.checkHref, /^\/seo\/on-page-checker\?url=https%3A%2F%2Fmarcosgilrealty\.com%2Fbeattyville%2F&keyword=land%20for%20sale%20beattyville%20ky/);
  assert.match(g.others, /beattyville homes for sale \(#12\)/);
});

test('organic rankings ?filter=pos4-20 renders the URL table; ?tab=competitors still works', async () => {
  let vm = await run(ctx({ tab: 'positions', filter: 'pos4-20' }, { tab: 'positions' }));
  assert.equal(vm.state, 'ok');
  assert.equal(vm.view, 'seo-organic-rankings');
  assert.match(vm.tables[0].title, /Striking distance by URL \(2 URLs, 3 keywords/);
  assert.equal(vm.tables[0].rows[0].best, 'land for sale beattyville ky');
  assert.equal(vm.tables[1].rows.length, 3);
  assert.match(vm.computed, /position 4-20/);
  // the plain positions tab is unchanged
  vm = await run(ctx({}, {}));
  assert.equal(vm.tables[0].rows.length, 6);
  // competitors tab: priced, then fetched on Run
  vm = await run(ctx({ tab: 'competitors' }, { tab: 'competitors', run: true }));
  assert.equal(vm.tables[0].rows[0].domain, 'kyland.com');
  assert.ok(calls.some((c) => c.endsWith('competitors_domain/live')));
});
