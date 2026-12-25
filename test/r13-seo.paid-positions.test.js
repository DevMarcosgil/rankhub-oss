// r13-seo item 2 (API backlog #6): paid positions parsed from the rank-check SERP already bought. A recorded-shape
// Regular SERP with three ads: our ad is #2. The check makes exactly one call per keyword (no extra call for ads), the
// stored run carries paid_position, the page shows a Paid column and a Paid positions tab, and the Semrush alias
// tracking_position_adwords is served from it instead of 422.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch, json, SERP_WITH_ADS } = await import('./r13-seo.fixture.js');
const { parsePositions } = await import('../src/engines/ranktrack.js');
const { tick, enqueue } = await import('../src/jobs.js');
const { SEMRUSH_REPORTS } = await import('../src/api/semrush-reports.js');
const { createKey } = await import('../src/api/keys.js');

// Relative dates: the alert and paid-position reads use DATE_SUB(CURDATE(), INTERVAL n DAY) windows, so a fixed run date goes stale (it broke on 2026-11-05).
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('pure: paid items of the same SERP response give our ad rank and the advertisers', () => {
  const result = SERP_WITH_ADS.tasks[0].result[0];
  const p = parsePositions(result, 'acmeroofing.example');
  assert.equal(p.position, 3, 'organic position unchanged');
  assert.equal(p.paidPosition, 2, 'www and bare host both match our ad');
  assert.equal(p.paidUrl, 'https://www.acmeroofing.example/roof-repair-richmond-ky/');
  assert.deepEqual(p.paidTop.map((x) => x.domain), ['bluegrassroofing.example', 'acmeroofing.example', 'homeimprovementleads.example']);
  assert.equal(p.featureFlags.paid, true);
  const none = parsePositions({ ...result, items: result.items.filter((i) => i.type !== 'paid'), item_types: ['organic'] }, 'acmeroofing.example');
  assert.equal(none.paidPosition, null);
  assert.deepEqual(none.paidTop, []);
});

test('rank check stores paid_position with one call per keyword; page + Semrush alias serve it', async () => {
  const t = await tenant(app, 'paid@example.com');
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop"), (?, "roof leak repair", 1017874, "desktop")', [t.projectId, t.projectId]);
  const g = guardFetch((url) => (/dataforseo\.com/.test(url) ? json(SERP_WITH_ADS) : null));
  try {
    await enqueue('rank_check', { key: `rank:${t.projectId}:p`, projectId: t.projectId, runDate: daysAgo(1) }, { workspaceId: t.workspaceId });
    await tick();
  } finally { g.restore(); }
  assert.equal(g.calls.length, 2, 'exactly one SERP call per keyword: paid items cost nothing extra');
  assert.ok(g.calls.every((c) => /serp\/google\/organic\/live\/advanced/.test(c.url)), 'only the advanced SERP endpoint (lane S2 default; same price per page)');
  const runs = await q('SELECT keyword, position, paid_position, serp_features FROM rank_runs ORDER BY keyword');
  assert.deepEqual(runs.map((r) => r.paid_position), [2, 2]);
  const f = typeof runs[0].serp_features === 'string' ? JSON.parse(runs[0].serp_features) : runs[0].serp_features;
  assert.equal(f.paid_top.length, 3);

  // Page: no outside call on GET; Paid column on Rankings, Paid positions tab.
  const g2 = guardFetch();
  try {
    const vm = JSON.parse((await t.b.get(`/seo/position-tracking?project=${t.projectId}&format=json&run=1`)).body);
    const rank = vm.tables[0];
    assert.ok(rank.columns.some((c) => c.key === 'paid' && c.label === 'Paid'));
    assert.deepEqual(rank.rows.map((r) => r.paid), [2, 2]);
    const paid = JSON.parse((await t.b.get(`/seo/position-tracking?project=${t.projectId}&format=json&tab=paid`)).body);
    assert.match(paid.tables[0].title, /^Paid positions \(2\)/);
    assert.deepEqual(paid.tables[0].rows.map((r) => r.position), [2, 2]);
    assert.equal(paid.kpis.find((k) => k.label === 'Top advertiser').value, 'bluegrassroofing.example');
    assert.match(paid.kpis.find((k) => k.label === 'Top advertiser').sub, /^bluegrassroofing\.example · ads in 2 tracked SERPs/);
    const html = (await t.b.get(`/seo/position-tracking?project=${t.projectId}&tab=paid`)).body;
    assert.match(html, /Paid positions/);
    assert.deepEqual(g2.calls, [], 'reading paid positions never calls out');
  } finally { g2.restore(); }

  // Semrush alias: served (was not_available / 422).
  const def = SEMRUSH_REPORTS.find((r) => r.name === 'tracking_position_adwords');
  assert.equal(def.status, 'available');
  const key = await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] });
  const g3 = guardFetch();
  try {
    const res = await app.inject({ method: 'POST', url: '/api/v1/catalog/tracking_position_adwords/execute', headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ project: t.projectId }) });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body);
    const text = JSON.stringify(body);
    assert.match(text, /Paid positions/);
    assert.match(text, /roof repair richmond ky/);
    assert.deepEqual(g3.calls, []);
  } finally { g3.restore(); }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM rank_runs')).n), 2);
});
