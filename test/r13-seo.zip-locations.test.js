// r13-seo item 1 (Semrush #4 P2): Position Tracking locations at ZIP / service-area city level. A keyword can be
// tracked from a ZIP or city in settings.service_areas (or a typed ZIP); adding is free (POST only), the check sends
// the DataForSEO location_name instead of the code, and each stored check records the location it was asked from.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, guardFetch, json, SERP_WITH_ADS } = await import('./r13-seo.fixture.js');
const rt = await import('../src/engines/ranktrack.js');
const { serpTask } = await import('../src/jobs/rank_check.js');
const { tick, enqueue } = await import('../src/jobs.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('pure: ZIP and city location names, labels and service-area options', () => {
  assert.equal(rt.zipLocationName('40475', 'Kentucky'), '40475,Kentucky,United States');
  assert.equal(rt.zipLocationName('4047', 'Kentucky'), null, 'a ZIP is five digits');
  assert.equal(rt.zipLocationName('40475', 'Narnia'), null, 'an unknown state never builds a name');
  assert.equal(rt.cityLocationName('Berea KY', 'Ohio'), 'Berea,Kentucky,United States', 'the city\'s own state wins');
  assert.equal(rt.cityLocationName('Berea', 'Kentucky'), 'Berea,Kentucky,United States');
  assert.equal(rt.stateOfLocationName('Richmond, Kentucky, United States'), 'Kentucky');
  assert.equal(rt.stateOfLocationName('United States'), null);
  assert.equal(rt.locLabel('40475,Kentucky,United States'), 'ZIP 40475');
  assert.equal(rt.locLabel('Berea,Kentucky,United States'), 'Berea KY');
  const opts = rt.serviceAreaLocations({ cities: ['Berea KY', 'Berea KY'], zips: ['40475', 'bad'] }, 'Kentucky');
  assert.deepEqual(opts.map((o) => o.value), ['Berea,Kentucky,United States', '40475,Kentucky,United States']);
  // The SERP task carries the location_name instead of the code; a plain keyword keeps its code.
  assert.deepEqual(Object.keys(serpTask({ keyword: 'roof repair', location_code: 1017874, loc_name: '40475,Kentucky,United States' })).filter((k) => k.startsWith('location')), ['location_name']);
  assert.equal(serpTask({ keyword: 'roof repair', location_code: 1017874, loc_name: '' }).location_code, 1017874);
});

test('add by service-area city and typed ZIP (POST only), check sends location_name and records the location used', async () => {
  const t = await tenant(app, 'zip@example.com', { settings: { service_areas: { cities: ['Paint Lick KY'], zips: ['40475', '40461'] } } });
  // A GET carrying the form fields adds nothing (actions are stripped from GETs).
  await t.b.get(`/seo/position-tracking?project=${t.projectId}&action=add-locations&keywords=roof%20repair&zips=40475`);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords')).n), 0, 'GET never adds');
  const page = await t.b.get(`/seo/position-tracking?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Track by ZIP or service-area city/);
  assert.match(page.body, /value="40475,Kentucky,United States"/, 'service-area ZIPs are offered');
  assert.match(page.body, /value="Paint Lick,Kentucky,United States"/, 'service-area cities from the project settings are offered');
  assert.doesNotMatch(page.body, /value="Berea,Kentucky,United States"/, 'settings.service_areas replaces the built-in market list');
  const res = await t.b.post(`/seo/position-tracking?project=${t.projectId}&format=json`, { action: 'add-locations', keywords: 'roof repair\nmetal roofing', loc: ['Paint Lick,Kentucky,United States', 'Berea,Kentucky,United States', 'Hacked,Nowhere,X'], zips: '40403, 123', device: 'desktop' });
  assert.equal(res.statusCode, 200, res.body);
  const vm = JSON.parse(res.body);
  assert.match(vm.message, /Added 4 keyword x location pairs/);
  assert.match(vm.message, /about \$/, 'the owner sees the price of the new pairs');
  assert.match(vm.message, /not a 5-digit ZIP\): 123/);
  const rows = await q('SELECT keyword, location_code, loc_name FROM keywords ORDER BY keyword, loc_name');
  assert.deepEqual(rows.map((r) => `${r.keyword}|${r.loc_name}`), ['metal roofing|40403,Kentucky,United States', 'metal roofing|Paint Lick,Kentucky,United States', 'roof repair|40403,Kentucky,United States', 'roof repair|Paint Lick,Kentucky,United States']);
  assert.ok(rows.every((r) => Number(r.location_code) === 1017874), 'the parent market code is kept');
  assert.equal(rows.some((r) => /Hacked|Berea/.test(r.loc_name)), false, 'only offered locations are accepted');
  // Same keyword in a second ZIP of the same market is its own row; a repeat is a duplicate.
  const again = JSON.parse((await t.b.post(`/seo/position-tracking?project=${t.projectId}&format=json`, { action: 'add-locations', keywords: 'roof repair', zips: '40403 40475' })).body);
  assert.match(again.message, /Added 1 keyword x location pair, 1 already tracked/);

  // The check: one SERP call per keyword x location, with location_name; the stored run records where it was asked.
  const sent = [];
  const g = guardFetch((url, opts) => { if (/dataforseo\.com/.test(url)) { sent.push(JSON.parse(opts.body)[0]); return json(SERP_WITH_ADS); } return null; });
  try {
    await q('DELETE FROM keywords WHERE keyword = "metal roofing"');
    await enqueue('rank_check', { key: `rank:${t.projectId}:x`, projectId: t.projectId, runDate: '2026-10-06' }, { workspaceId: t.workspaceId });
    await tick();
  } finally { g.restore(); }
  assert.equal(sent.length, 3, 'one call per tracked keyword x location');
  assert.ok(sent.every((s) => s.location_name && s.location_code === undefined), 'ZIP/city keywords send location_name only');
  assert.deepEqual(sent.map((s) => s.location_name).sort(), ['40403,Kentucky,United States', '40475,Kentucky,United States', 'Paint Lick,Kentucky,United States']);
  const runs = await q('SELECT keyword, loc_name, position FROM rank_runs ORDER BY loc_name');
  assert.deepEqual(runs.map((r) => r.loc_name), ['40403,Kentucky,United States', '40475,Kentucky,United States', 'Paint Lick,Kentucky,United States']);
  // The page labels each row by its location; the check button prices every not-yet-checked pair before a press.
  const pt = JSON.parse((await t.b.get(`/seo/position-tracking?project=${t.projectId}&format=json`)).body);
  const locs = pt.tables[0].rows.map((r) => r.location).sort();
  assert.deepEqual(locs, ['Paint Lick KY', 'ZIP 40403', 'ZIP 40475']);
});

test('a project placed at country level cannot take a ZIP', async () => {
  const t = await tenant(app, 'zip-us@example.com', { location_code: 2840, location_name: 'United States' });
  const vm = JSON.parse((await t.b.post(`/seo/position-tracking?project=${t.projectId}&format=json`, { action: 'add-locations', keywords: 'roof repair', zips: '40475' })).body);
  assert.match(vm.message, /no city or state location/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords')).n), 0);
});
