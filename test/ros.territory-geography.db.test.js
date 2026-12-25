// Gap #9 — territory geography backfill. Areas whose centre was never set carry the 0,0
// sentinel in strategy_areas (lat/lon are NOT NULL, migration 754); the backfill fills them
// by preference — jobs centroid, grid centre, geocoded name — stamps provenance, never
// overwrites a set centre, and reports what it could not resolve. The geocoder is stubbed:
// no live external calls in tests.
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
process.env.TERRITORY_GEO_BACKFILL = '1';
delete process.env.GEOCODE_ENABLED;
delete process.env.GOOGLE_MAPS_API_KEY;
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { backfillTerritoryGeography } = await import('../src/ros/territory-geography.js');

let app, web, owner, outsider, project, sibling, foreign;
const scope = () => ({ workspaceId: owner.workspaceId, projectId: project, userId: owner.userId });
const areaRow = async (pid, name) => one('SELECT * FROM strategy_areas WHERE project_id=? AND name=?', [pid, name]);
// Stub geocoder: a coarse city-centre hit for anything except Nowhereville (no match).
const stubGeocoder = async (query) => /Nowhereville/i.test(query) ? null : { lat: 38.0, lng: -84.18, precision: 'approximate' };
const on = () => true;

before(async () => {
  await resetTables();
  const signup = async name => {
    const user = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    return user;
  };
  owner = await signup('geography');
  outsider = await signup('geography-other');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'GeoRoof');
  sibling = await add(owner, 'GeoShop');
  foreign = await add(outsider, 'GeoForeign');
  const area = (pid, name, lat = 0, lon = 0, archived = false) => q(
    `INSERT INTO strategy_areas (workspace_id,project_id,name,lat,lon,radius_km,created_by,archived_at)
     VALUES (?,?,?,?,?,6,?,${archived ? 'UTC_TIMESTAMP(3)' : 'NULL'})`,
    [pid === foreign ? outsider.workspaceId : owner.workspaceId, pid, name, lat, lon, owner.userId]);
  // (a) jobs-centroid target, (b) grid-centre target, (c) geocoded-name target,
  // (d) already located, (e) unresolvable, plus an archived area that stays out of scope.
  await area(project, 'Lexington');
  await area(project, 'Richmond');
  await area(project, 'Winchester');
  await area(project, 'Berea', 37.57, -84.29);
  await area(project, 'Nowhereville');
  await area(project, 'Oldtown', 0, 0, true);
  await area(sibling, 'Lexington');
  await area(foreign, 'Lexington');
  // Jobs for the centroid: two precise pins in Lexington for THIS project. A coarse
  // city-level pin and a sibling-project pin must not move the centroid.
  const job = (pid, code, lat, lng, address, precision = 'rooftop') => q(
    'INSERT INTO field_jobs (workspace_id,project_id,job_code,lat,lng,address,geocode_precision) VALUES (?,?,?,?,?,?,?)',
    [pid === foreign ? outsider.workspaceId : owner.workspaceId, pid, code, lat, lng, address, precision]);
  await job(project, 'lex-1', 38.04, -84.50, '100 Main St, Lexington, KY 40502');
  await job(project, 'lex-2', 38.06, -84.52, '200 Elm St, Lexington, KY 40511');
  await job(project, 'lex-coarse', 39.50, -85.50, '300 Oak St, Lexington, KY 40502', 'city');
  await job(sibling, 'lex-sibling', 40.00, -86.00, '400 Pine St, Lexington, KY 40502');
  // Grids: Richmond has one (source 2). Lexington also has one — the jobs centroid must win.
  const grid = (pid, label, city, lat, lon) => q(
    'INSERT INTO map_rank_grids (workspace_id,project_id,label,city,lat,lon,keyword) VALUES (?,?,?,?,?,?,?)',
    [owner.workspaceId, pid, label, city, lat, lon, 'roof repair']);
  await grid(project, 'Richmond grid', 'Richmond', 37.75, -84.29);
  await grid(project, 'Lexington grid', 'Lexington', 37.00, -83.00);
  await grid(project, 'Berea grid', 'Berea', 37.00, -84.00);
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
});
after(async () => { await app?.close(); await closePool(); });

test('(a-c) fills by preference jobs-centroid > grid-center > geocoded-name, each stamped coarse/inferred', async () => {
  const report = await backfillTerritoryGeography(scope(), { geocoder: stubGeocoder, geocodeEnabled: on });
  assert.equal(report.scanned, 5); // five active areas; archived Oldtown is out of scope
  assert.equal(report.skipped, 1); // Berea already located
  assert.equal(report.filled.total, 3);
  assert.deepEqual(report.filled.bySource, { 'jobs-centroid': 1, 'grid-center': 1, 'geocoded-name': 1 });
  const lex = await areaRow(project, 'Lexington');
  assert.equal(Number(lex.lat), 38.05); // mean of the two precise pins only
  assert.equal(Number(lex.lon), -84.51);
  assert.equal(lex.coord_source, 'jobs-centroid');
  assert.equal(lex.coord_quality, 'inferred');
  const rich = await areaRow(project, 'Richmond');
  assert.equal(Number(rich.lat), 37.75);
  assert.equal(Number(rich.lon), -84.29);
  assert.equal(rich.coord_source, 'grid-center');
  assert.equal(rich.coord_quality, 'inferred');
  const win = await areaRow(project, 'Winchester');
  assert.equal(Number(win.lat), 38.0);
  assert.equal(Number(win.lon), -84.18);
  assert.equal(win.coord_source, 'geocoded-name');
  assert.equal(win.coord_quality, 'coarse'); // a geocoded name is never labelled precise
});

test('(d,e) set centres are never overwritten; unresolvable areas stay unlocated and are named', async () => {
  const berea = await areaRow(project, 'Berea');
  assert.equal(Number(berea.lat), 37.57); // the Berea grid centre did not replace it
  assert.equal(Number(berea.lon), -84.29);
  const nowhere = await areaRow(project, 'Nowhereville');
  assert.equal(Number(nowhere.lat), 0);
  assert.equal(Number(nowhere.lon), 0);
  assert.equal(nowhere.coord_source, null);
});

test('(e) the report names each unresolved area with its reason', async () => {
  const report = await backfillTerritoryGeography(scope(), { geocoder: stubGeocoder, geocodeEnabled: on });
  assert.deepEqual(report.unresolved, [{ id: (await areaRow(project, 'Nowhereville')).id, name: 'Nowhereville', reason: 'geocode_no_match' }]);
});

test('(f) re-running is idempotent: nothing refills, nothing moves', async () => {
  const beforeRows = await q('SELECT id,lat,lon,coord_source,coord_quality FROM strategy_areas WHERE project_id=? ORDER BY id', [project]);
  const report = await backfillTerritoryGeography(scope(), { geocoder: stubGeocoder, geocodeEnabled: on });
  assert.equal(report.filled.total, 0);
  assert.equal(report.skipped, 4); // Berea + the three just filled
  const afterRows = await q('SELECT id,lat,lon,coord_source,coord_quality FROM strategy_areas WHERE project_id=? ORDER BY id', [project]);
  assert.deepEqual(afterRows.map(r => [r.id, Number(r.lat), Number(r.lon), r.coord_source, r.coord_quality]),
    beforeRows.map(r => [r.id, Number(r.lat), Number(r.lon), r.coord_source, r.coord_quality]));
});

test('(g) scoping: sibling and foreign areas are untouched; a foreign scope is refused', async () => {
  for (const pid of [sibling, foreign]) {
    const row = await areaRow(pid, 'Lexington');
    assert.equal(Number(row.lat), 0);
    assert.equal(row.coord_source, null);
  }
  const archived = await areaRow(project, 'Oldtown');
  assert.equal(Number(archived.lat), 0);
  await assert.rejects(
    backfillTerritoryGeography({ workspaceId: outsider.workspaceId, projectId: project, userId: outsider.userId }, { geocoder: stubGeocoder, geocodeEnabled: on }),
    e => e.statusCode === 404);
});

test('geocoder off degrades honestly: the area stays unlocated with reason geocoder_off', async () => {
  await q('INSERT INTO strategy_areas (workspace_id,project_id,name,lat,lon,radius_km,created_by) VALUES (?,?,?,0,0,6,?)',
    [owner.workspaceId, project, 'Georgetown', owner.userId]);
  const report = await backfillTerritoryGeography(scope(), { geocoder: stubGeocoder, geocodeEnabled: () => false });
  assert.deepEqual(report.unresolved.find(u => u.name === 'Georgetown'),
    { id: (await areaRow(project, 'Georgetown')).id, name: 'Georgetown', reason: 'geocoder_off' });
  assert.equal(Number((await areaRow(project, 'Georgetown')).lat), 0);
});

test('route: owner POST runs the backfill and the board read carries the provenance labels', async () => {
  const res = await web.post('/ros/grow/territories?project=' + project + '&format=json', { action: 'backfill-geography' });
  assert.equal(res.statusCode, 200, res.body.slice(0, 200));
  const report = res.json();
  assert.equal(report.filled.total, 0); // module runs above already filled what the live geocoder-off path can
  assert.ok(report.unresolved.some(u => u.name === 'Georgetown' && u.reason === 'geocoder_off'));
  const board = await web.get('/ros/grow/territories?project=' + project + '&format=json');
  assert.equal(board.statusCode, 200, board.body.slice(0, 200));
  const lex = board.json().areas.find(a => a.name === 'Lexington');
  assert.equal(lex.lat, 38.05);
  assert.equal(lex.lon, -84.51);
  assert.equal(lex.coordSource, 'jobs-centroid');
  assert.equal(lex.coordQuality, 'inferred');
});
