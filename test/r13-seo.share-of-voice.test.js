// r13-seo item 3 (Semrush #4): market share of voice per location across every tracked competitor, computed from the
// stored checks ($0). Each location's shares add up to 100%; the project and every watched competitor are always rows.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch } = await import('./r13-seo.fixture.js');
const { marketShareByLocation } = await import('../src/engines/pt-summary.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const top = (...doms) => JSON.stringify(doms.map((d, i) => ({ rank: i + 1, domain: d, url: `https://${d}/` })));

test('pure: shares per location add up to 100, watched competitors and the project always listed', () => {
  const runs = [
    { keyword_id: 1, location_code: 1017874, loc_name: '40475,Kentucky,United States', top10: top('rival.com', 'acmeroofing.example') },
    { keyword_id: 2, location_code: 1017874, loc_name: '40475,Kentucky,United States', top10: top('acmeroofing.example', 'yelp.com') },
    { keyword_id: 3, location_code: 1017874, loc_name: '', top10: top('yelp.com', 'rival.com') },
  ];
  const vol = new Map([[1, 100], [2, 50], [3, 10]]);
  const g = marketShareByLocation(runs, vol, { projectDomain: 'acmeroofing.example', watched: ['rival.com', 'absent-rival.com'] });
  assert.equal(g.length, 2, 'one group per location');
  const zip = g.find((x) => x.locName.startsWith('40475'));
  const sum = zip.rows.filter((r) => r.clicks > 0).reduce((n, r) => n + r.sov, 0);
  assert.ok(Math.abs(sum - 100) < 0.5, `shares add to 100 (${sum})`);
  // ZIP: rival 100*.28=28, crr 100*.15 + 50*.28 = 29, yelp 50*.15 = 7.5 -> crr leads.
  assert.equal(zip.rows[0].domain, 'acmeroofing.example');
  assert.equal(zip.rows[0].ours, true);
  const absent = zip.rows.find((r) => r.domain === 'absent-rival.com');
  assert.ok(absent && absent.sov === 0 && absent.watched, 'a watched competitor that never ranked shows 0');
  const city = g.find((x) => !x.locName);
  assert.equal(city.rows.find((r) => r.ours).sov, 0, 'the project with no presence in a location shows 0 there');
});

test('Market share tab reads stored checks only (no call, no writes)', async () => {
  const t = await tenant(app, 'sov@example.com');
  const k1 = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume, loc_name) VALUES (?, "roof repair", 1017874, "desktop", 100, "40475,Kentucky,United States")', [t.projectId]);
  const k2 = await q('INSERT INTO keywords (project_id, keyword, location_code, device, volume) VALUES (?, "roof repair", 1017874, "desktop", 80)', [t.projectId]);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, "rival.com"), (?, "absent-rival.com")', [t.projectId, t.projectId]);
  const today = new Date().toISOString().slice(0, 10);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10, loc_name) VALUES (?, ?, ?, "roof repair", 1017874, "desktop", 2, ?, "40475,Kentucky,United States")', [t.projectId, today, k1.insertId, top('rival.com', 'acmeroofing.example', 'yelp.com')]);
  await q('INSERT INTO rank_runs (project_id, run_date, keyword_id, keyword, location_code, device, position, top10) VALUES (?, ?, ?, "roof repair", 1017874, "desktop", 1, ?)', [t.projectId, today, k2.insertId, top('acmeroofing.example', 'rival.com')]);
  const before = Number((await one('SELECT COUNT(*) AS n FROM api_cache')).n) + Number((await one('SELECT COUNT(*) AS n FROM jobs')).n);
  const g = guardFetch();
  let vm;
  try {
    vm = JSON.parse((await t.b.get(`/seo/position-tracking?project=${t.projectId}&format=json&tab=share-of-voice&run=1`)).body);
    const html = await t.b.get(`/seo/position-tracking?project=${t.projectId}&tab=share-of-voice`);
    assert.equal(html.statusCode, 200);
    assert.match(html.body, /Market share of voice by location/);
  } finally { g.restore(); }
  assert.deepEqual(g.calls, []);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM api_cache')).n) + Number((await one('SELECT COUNT(*) AS n FROM jobs')).n), before);
  const table = vm.tables[0];
  assert.match(table.title, /Market share of voice by location \(2\)/);
  const zipRows = table.rows.filter((r) => r.location === 'ZIP 40475');
  const richRows = table.rows.filter((r) => r.location === 'Richmond KY');
  assert.ok(zipRows.length && richRows.length);
  assert.equal(richRows.find((r) => r.who === 'this project').sov, Math.round((80 * 0.28) / (80 * 0.28 + 80 * 0.15) * 1000) / 10);
  assert.ok(zipRows.some((r) => r.domain === 'absent-rival.com' && r.sov === 0 && r.who === 'watched competitor'));
  assert.equal(vm.kpis.find((k) => k.label === 'Watched competitors').value, 2);
});
