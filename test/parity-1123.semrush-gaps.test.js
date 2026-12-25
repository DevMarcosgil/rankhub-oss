// API parity refresh, 2026-11-23: four Semrush/Ahrefs rows that were missing on main, all served at $0 from data
// RankHub already stores or already fetches:
//   tracking_competitors_adwords / tracking_landing_pages_adwords: two tables on the Position Tracking Paid tab,
//     read from the rank-check SERPs already bought.
//   backlinks_ascore_profile: the "Referring domains by authority" histogram as a table on the Backlinks overview.
//   GET /api/v1/locations: Semrush /info/locations and Ahrefs /management/locations.
// Every request below runs behind a fetch guard: any outside call fails the test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch, json, SERP_WITH_ADS } = await import('./r13-seo.fixture.js');
const { tick, enqueue } = await import('../src/jobs.js');
const { SEMRUSH_REPORTS } = await import('../src/api/semrush-reports.js');
const { createKey } = await import('../src/api/keys.js');
const { cacheKey } = await import('../src/data/dataforseo.js');

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function execute(t, name, payload) {
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] });
  const res = await app.inject({ method: 'POST', url: `/api/v1/catalog/${name}/execute`, headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('Paid tab lists the advertisers and our ad landing pages; both Semrush aliases are served at $0', async () => {
  const t = await tenant(app, 'paid1123@example.com');
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop"), (?, "roof leak repair", 1017874, "desktop")', [t.projectId, t.projectId]);
  const g = guardFetch((url) => (/dataforseo\.com/.test(url) ? json(SERP_WITH_ADS) : null));
  try {
    await enqueue('rank_check', { key: `rank:${t.projectId}:p`, projectId: t.projectId, runDate: daysAgo(1) }, { workspaceId: t.workspaceId });
    await tick();
  } finally { g.restore(); }
  assert.equal(g.calls.length, 2, 'one SERP call per keyword, bought by the rank check, not by the tab');

  const g2 = guardFetch();
  try {
    const paid = JSON.parse((await t.b.get(`/seo/position-tracking?project=${t.projectId}&format=json&tab=paid`)).body);
    assert.match(paid.tables[0].title, /^Paid positions \(2\)/, 'the existing first table is unchanged');
    const adv = paid.tables.find((x) => /^Advertisers on tracked keywords/.test(x.title));
    assert.ok(adv, 'advertisers table');
    assert.deepEqual(adv.rows.map((r) => [r.domain, r.serps, r.share]), [
      ['bluegrassroofing.example', 2, 100], ['acmeroofing.example', 2, 100], ['homeimprovementleads.example', 2, 100],
    ]);
    assert.equal(adv.rows.find((r) => r.domain === 'acmeroofing.example').who, 'this project');
    const land = paid.tables.find((x) => /^Our ad landing pages/.test(x.title));
    assert.deepEqual(land.rows.map((r) => [r.url, r.keywords, r.best]), [['https://www.acmeroofing.example/roof-repair-richmond-ky/', 2, 2]]);
    assert.match(land.rows[0].sample, /roof leak repair/);
    const vis = paid.tables.find((x) => /^Paid visibility by check date/.test(x.title));
    assert.deepEqual(vis.rows.map((r) => [r.checks, r.withAds, r.ours, r.visibility]), [[2, 2, 2, 100]]);
    assert.deepEqual(g2.calls, [], 'reading the tab never calls out');

    const by = Object.fromEntries(SEMRUSH_REPORTS.map((r) => [r.name, r]));
    assert.equal(by.tracking_competitors_adwords.status, 'available');
    assert.equal(by.tracking_landing_pages_adwords.status, 'available');
    const a = await execute(t, 'tracking_competitors_adwords', { project: t.projectId });
    assert.equal(a.status, 200, JSON.stringify(a.body).slice(0, 300));
    assert.match(JSON.stringify(a.body), /bluegrassroofing\.example/);
    assert.match(JSON.stringify(a.body), /Advertisers on tracked keywords/);
    const l = await execute(t, 'tracking_landing_pages_adwords', { project: t.projectId });
    assert.equal(l.status, 200, JSON.stringify(l.body).slice(0, 300));
    assert.match(JSON.stringify(l.body), /roof-repair-richmond-ky/);
    const v = await execute(t, 'tracking_visibility_adwords', { project: t.projectId });
    assert.equal(v.status, 200, JSON.stringify(v.body).slice(0, 300));
    assert.match(JSON.stringify(v.body), /Paid visibility by check date/);
    assert.deepEqual(g2.calls, []);
  } finally { g2.restore(); }
});

const BL = (target) => ({ target, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live' });
async function cache(endpoint, task, result) {
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(endpoint, task), endpoint, JSON.stringify(task), JSON.stringify({ status_code: 20000, tasks: [{ status_code: 20000, result: [result] }] })]);
}

test('Backlinks overview has the authority profile as a table; backlinks_ascore_profile reads it from the cache', async () => {
  const t = await tenant(app, 'ascore1123@example.com');
  await cache('backlinks/summary/live', { ...BL('acmeroofing.example'), include_indirect_links: false, internal_list_limit: 10 }, { backlinks: 120, referring_domains: 4, rank: 180 });
  // DataForSEO rank 0-1000; RankHub Authority = rank / 10: 95 -> 10, 120 -> 12, 450 -> 45, 455 -> 46 (bands 0-10, 11-20, 41-50, 41-50).
  await cache('backlinks/referring_domains/live', { ...BL('acmeroofing.example'), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3 }, { total_count: 4, items: [{ domain: 'a.com', rank: 455 }, { domain: 'b.com', rank: 450 }, { domain: 'c.org', rank: 120 }, { domain: 'd.net', rank: 95 }] });
  const g = guardFetch();
  try {
    const vm = JSON.parse((await t.b.get(`/seo/backlinks?project=${t.projectId}&domain=acmeroofing.example&format=json`)).body);
    const prof = vm.tables.find((x) => x.title === 'Referring domains by authority');
    assert.ok(prof, `tables: ${vm.tables.map((x) => x.title).join(' | ')}`);
    const nonZero = prof.rows.filter((r) => r.domains).map((r) => [r.band, r.domains, r.share]);
    assert.deepEqual(nonZero, [['0-10', 1, 25], ['11-20', 1, 25], ['41-50', 2, 50]]);
    assert.equal(prof.rows.reduce((n, r) => n + r.domains, 0), 4);
    const def = SEMRUSH_REPORTS.find((r) => r.name === 'backlinks_ascore_profile');
    assert.equal(def.status, 'partial', 'bands of ten over the fetched domains, not the whole index');
    const r = await execute(t, 'backlinks_ascore_profile', { target: 'acmeroofing.example', project: t.projectId });
    assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
    const text = JSON.stringify(r.body);
    assert.match(text, /Referring domains by authority/);
    assert.match(text, /41-50/);
    assert.deepEqual(g.calls, [], 'no outside call: the profile comes from the cached list');
  } finally { g.restore(); }
  const spent = await one('SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd, COALESCE(MIN(cached), 1) AS allCached FROM usage_ledger');
  assert.equal(Number(spent.usd), 0, 'nothing bought: cache reads only');
  assert.equal(Number(spent.allCached), 1);
});

test('GET /api/v1/locations: built-in verified list, search, and the OpenAPI entry', async () => {
  const t = await tenant(app, 'loc1123@example.com');
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] });
  const h = { authorization: `Bearer ${key.raw}` };
  const g = guardFetch();
  try {
    const all = (await app.inject({ method: 'GET', url: '/api/v1/locations', headers: h })).json();
    assert.equal(all.source, 'built-in');
    assert.ok(all.locations.some((l) => l.code === 1017874 && /Richmond, Kentucky/.test(l.name)));
    assert.equal(all.count, all.locations.length);
    const s = (await app.inject({ method: 'GET', url: '/api/v1/locations?q=lexington', headers: h })).json();
    assert.ok(s.locations.some((l) => l.code === 1017818), JSON.stringify(s).slice(0, 300));
    const none = await app.inject({ method: 'GET', url: '/api/v1/locations' });
    assert.equal(none.statusCode, 401, 'needs a key');
    const spec = (await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json();
    assert.ok(spec.paths['/api/v1/locations']?.get);
    assert.deepEqual(g.calls, []);
  } finally { g.restore(); }
});

test('rank-alert rule over the API: PUT sets thresholds, DELETE turns alerts off, members are refused', async () => {
  const t = await tenant(app, 'alerts1123@example.com');
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'write'] });
  const h = { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' };
  const put = await app.inject({ method: 'PUT', url: `/api/v1/projects/${t.projectId}/rank-alerts`, headers: h, payload: JSON.stringify({ drop_threshold: 5, gain_threshold: 99 }) });
  assert.equal(put.statusCode, 200, put.body);
  assert.deepEqual([put.json().rule.enabled, put.json().rule.drop_threshold, put.json().rule.gain_threshold, put.json().rule.saved], [1, 5, 50, true], '99 is capped at 50');
  const bad = await app.inject({ method: 'PUT', url: `/api/v1/projects/${t.projectId}/rank-alerts`, headers: h, payload: '{}' });
  assert.equal(bad.statusCode, 400);
  const del = await app.inject({ method: 'DELETE', url: `/api/v1/projects/${t.projectId}/rank-alerts`, headers: { authorization: h.authorization } });
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual([del.json().rule.enabled, del.json().rule.drop_threshold], [0, 5], 'off, thresholds kept');
  const on = await app.inject({ method: 'PUT', url: `/api/v1/projects/${t.projectId}/rank-alerts`, headers: h, payload: JSON.stringify({ enabled: true }) });
  assert.equal(on.json().rule.enabled, 1);
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] });
  const refused = await app.inject({ method: 'PUT', url: `/api/v1/projects/${t.projectId}/rank-alerts`, headers: { ...h, authorization: `Bearer ${ro.raw}` }, payload: JSON.stringify({ enabled: false }) });
  assert.equal(refused.statusCode, 403, 'a read-only key cannot change the rule');
  const other = await tenant(app, 'other1123@example.com');
  const cross = await app.inject({ method: 'PUT', url: `/api/v1/projects/${other.projectId}/rank-alerts`, headers: h, payload: JSON.stringify({ enabled: false }) });
  assert.equal(cross.statusCode, 404, 'another workspace\'s project is a 404');
});
