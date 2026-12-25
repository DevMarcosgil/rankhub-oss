// r13 track 2, item 2: TLD + country tables from the cached backlinks/summary ($0, never bought on these tabs), the
// referring IPs/networks tab stays a priced Run (GET reads the cache only), and the Semrush catalog rows
// backlinks_tld / backlinks_geo / backlinks_refips now point at those tables.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { cacheKey } = await import('../src/data/dataforseo.js');
const { SEMRUSH_REPORTS } = await import('../src/api/semrush-reports.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { outside.length = 0; await resetTables(); });

async function tenant() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'tld@example.com', password: 'longenough123', name: 'T', workspace: 'TLD Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  return { b: createBrowser(app, { cookie }), p: await one('SELECT id, workspace_id FROM projects LIMIT 1') };
}
const BL = (target) => ({ target, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live' });
async function cache(endpoint, task, result) {
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(endpoint, task), endpoint, JSON.stringify(task), JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, result: [result] }] })]);
}
const SUMMARY = { backlinks: 120, referring_domains: 40, rank: 180, referring_links_tld: { com: 70, org: 30, us: 15, xyz: 5 }, referring_links_countries: { US: 90, DE: 20, '': 10 } };

test('TLD and country tabs read the cached summary at $0 and add imported domains per TLD', async () => {
  const { b, p } = await tenant();
  await cache('backlinks/summary/live', { ...BL('acmeroofing.example'), include_indirect_links: false, internal_list_limit: 10 }, SUMMARY);
  await cache('backlinks/referring_domains/live', { ...BL('acmeroofing.example'), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3 }, { total_count: 3, items: [{ domain: 'a.com', rank: 100 }, { domain: 'b.com', rank: 90 }, { domain: 'c.org', rank: 50 }] });
  await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_text: 'Linking page\nhttps://only-gsc.edu/x\nhttps://second.com/y\n' });
  const ledger0 = Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n);
  const tld = (await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=tld&format=json`)).json();
  assert.equal(tld.state, 'ok', JSON.stringify(tld).slice(0, 300));
  const rows = tld.tables[0].rows;
  assert.deepEqual(rows.map((r) => r.tld).slice(0, 4), ['.com', '.org', '.us', '.xyz']);
  assert.equal(rows[0].links, 70);
  assert.equal(rows[0].share, 58.3);
  assert.equal(rows[0].domains, 2, 'two .com domains in the cached referring-domain list');
  assert.equal(rows[0].imported, 1);
  assert.equal(rows.find((r) => r.tld === '.edu').imported, 1, 'a TLD only the import knows still shows');
  assert.equal(tld.source.cost, 0);
  const geo = (await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=geo&format=json`)).json();
  assert.deepEqual(geo.tables[0].rows.map((r) => [r.country, r.links]), [['US', 90], ['DE', 20]]);
  assert.match(geo.tables[0].title, /by country/);
  // CSV of the TLD table goes through the export path
  const csv = await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=tld&format=csv&table=0`);
  assert.match(csv.body, /^TLD,Links \(index\)/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), ledger0, 'nothing bought');
  assert.deepEqual(outside, []);
});

test('TLD tab without a cached summary says so and fetches nothing; any cached summary task for the target is used', async () => {
  const { b, p } = await tenant();
  const empty = (await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=geo&format=json`)).json();
  assert.equal(empty.state, 'empty');
  assert.match(empty.message, /No cached backlink summary/);
  await cache('backlinks/summary/live', { ...BL('acmeroofing.example'), internal_list_limit: 3, include_indirect_links: true }, SUMMARY);
  const geo = (await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=geo&format=json`)).json();
  assert.equal(geo.state, 'ok');
  assert.equal(geo.tables[0].rows[0].country, 'US');
  assert.deepEqual(outside, []);
});

test('Referring IPs: GET reads the cache only (priced Run otherwise); a cached referring_networks list renders at $0', async () => {
  const { b, p } = await tenant();
  const miss = (await b.get(`/seo/referring-domains?project=${p.id}&domain=acmeroofing.example&tab=ips&run=1&format=json`)).json();
  assert.equal(miss.state, 'empty');
  assert.match(miss.message, /Press Run to fetch the referring IPs/);
  assert.match(miss.message, /\$0\.02/, 'the price is shown before any spend');
  await cache('backlinks/referring_networks/live', { target: 'acmeroofing.example', network_address_type: 'ip', backlinks_status_type: 'live', limit: 100, order_by: ['referring_domains,desc'] }, { total_count: 2, items: [{ network_address: '192.0.2.10', referring_domains: 4, backlinks: 9, first_seen: '2025-01-02 00:00:00 +00:00' }, { network_address: '198.51.100.7', referring_domains: 1, backlinks: 1 }] });
  const hit = (await b.get(`/seo/referring-domains?project=${p.id}&domain=acmeroofing.example&tab=ips&format=json`)).json();
  assert.equal(hit.state, 'ok');
  assert.equal(hit.tables[0].rows[0].network, '192.0.2.10');
  assert.equal(hit.tables[0].rows[0].flag, 'many domains on one network');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), 0);
  assert.deepEqual(outside, []);
});

test('Semrush catalog: backlinks_tld, backlinks_geo and backlinks_refips are available and point at the new tables', () => {
  const by = Object.fromEntries(SEMRUSH_REPORTS.map((r) => [r.name, r]));
  assert.equal(by.backlinks_tld.status, 'available');
  assert.equal(by.backlinks_tld.tab, 'tld');
  assert.ok(by.backlinks_tld.table.test('Referring links by TLD (4)'));
  assert.ok(by.backlinks_tld.columns.zone.match.test('tld'));
  assert.equal(by.backlinks_geo.tab, 'geo');
  assert.ok(by.backlinks_geo.columns.backlinks_num.match.test('links'));
  assert.equal(by.backlinks_refips.status, 'available');
  assert.equal(by.backlinks_refips.tool, 'seo/referring-domains');
  assert.equal(by.backlinks_refips.tab, 'ips');
  assert.ok(by.backlinks_refips.columns.ip.match.test('network'));
});
