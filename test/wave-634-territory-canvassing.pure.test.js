import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertWave634Enabled,
  hasValidCoords,
  detectTerritoryOverlaps,
  createTerritory,
  logHouseKnock,
  linkHousePinToCustomerAndWork,
  buildOptimizedCanvassRoute,
  enrichTerritoryParcelsDarkSeam,
  buildTerritoryMapViewModel,
} from '../src/field/territory-canvassing-634.js';

const ENV_ON = { WAVE_634_ENABLED: '1' };

function makeFakeDb({ pinDisposition = 'unvisited', missingTables = [], existingTerritories = [] } = {}) {
  const calls = [];
  let seq = 200;
  return {
    calls,
    async execute(sql, params) {
      seq += 1;
      calls.push({ sql, params });
      if (/^SELECT\s+/i.test(sql)) {
        for (const tbl of missingTables) {
          if (sql.includes(`FROM ${tbl}`)) return [[]];
        }
        if (sql.includes('FROM field_territories')) {
          return [existingTerritories.map((t) => ({ id: t.id, name: t.name, boundary_geojson: typeof t.boundary_geojson === 'string' ? t.boundary_geojson : JSON.stringify(t.boundary_geojson) }))];
        }
        if (sql.includes('FROM field_canvass_pins')) {
          return [[{ id: params[0], disposition: pinDisposition }]];
        }
        return [[{ id: params[0] }]];
      }
      return { insertId: seq };
    },
  };
}

test('Wave 634 fails closed when WAVE_634_ENABLED is off', () => {
  assert.throws(() => assertWave634Enabled({}), /wave_634_disabled/);
});

test('Null-coordinate pins never route to (0,0) Gulf of Guinea and never GPS-verify', async () => {
  assert.equal(hasValidCoords(null, null), false);
  assert.equal(hasValidCoords('', ''), false);
  assert.equal(hasValidCoords(37.7479, -84.2947), true);

  const route = buildOptimizedCanvassRoute(
    [
      { id: 1, address_line: 'Ungeocoded House', lat: null, lng: null, disposition: 'unvisited' },
      { id: 2, address_line: '200 Main St', lat: 37.748, lng: -84.295, disposition: 'unvisited' },
    ],
    37.7479,
    -84.2947
  );
  assert.equal(route.stop_count, 1);
  assert.equal(route.excluded_missing_coords_count, 1);
  assert.ok(route.total_distance_miles < 1);

  const db = makeFakeDb();
  const knock = await logHouseKnock(
    db,
    { workspace_id: 1, project_id: 5, user_id: 12 },
    { id: 1, lat: null, lng: null },
    { disposition: 'not_home', gps_lat: 37.7479, gps_lng: -84.2947 },
    ENV_ON
  );
  assert.equal(knock.gps_verified, false);
});

test('75m GPS boundary verification threshold (74.9m verified, 75.1m unverified)', async () => {
  const db = makeFakeDb();
  const pinLat = 37.7479;
  const pinLng = -84.2947;
  const deltaLat74_9m = 74.9 / 111139;
  const deltaLat75_1m = 75.1 / 111139;
  const knockWithin = await logHouseKnock(
    db,
    { workspace_id: 1, project_id: 5, user_id: 12 },
    { id: 1, lat: pinLat, lng: pinLng },
    { disposition: 'interested', gps_lat: pinLat + deltaLat74_9m, gps_lng: pinLng },
    ENV_ON
  );
  assert.equal(knockWithin.gps_verified, true);
  const knockOutside = await logHouseKnock(
    db,
    { workspace_id: 1, project_id: 5, user_id: 12 },
    { id: 1, lat: pinLat, lng: pinLng },
    { disposition: 'not_home', gps_lat: pinLat + deltaLat75_1m, gps_lng: pinLng },
    ENV_ON
  );
  assert.equal(knockOutside.gps_verified, false);
});

test('logHouseKnock requires explicit ctx.user_id (no silent user 1 fallback)', async () => {
  const db = makeFakeDb();
  await assert.rejects(
    () =>
      logHouseKnock(
        db,
        { workspace_id: 1, project_id: 5 },
        { id: 1, lat: 37.7479, lng: -84.2947 },
        { disposition: 'not_home' },
        ENV_ON
      ),
    /user_id_required/
  );
});

test('linkHousePinToCustomerAndWork validates workspace IDs and never overwrites do_not_knock', async () => {
  const db = makeFakeDb({ pinDisposition: 'do_not_knock' });
  const linked = await linkHousePinToCustomerAndWork(
    db,
    { workspace_id: 1, project_id: 5 },
    44,
    { contact_id: 5350, job_id: 339, roof_measure_id: 91 },
    ENV_ON
  );
  assert.equal(linked.preserved_disposition, 'do_not_knock');
  const updateCall = db.calls.find((c) => c.sql.startsWith('UPDATE field_canvass_pins'));
  assert.doesNotMatch(updateCall.sql, /disposition\s*=/i);

  const missingJobDb = makeFakeDb({ missingTables: ['field_jobs'] });
  await assert.rejects(
    () => linkHousePinToCustomerAndWork(missingJobDb, { workspace_id: 1, project_id: 5 }, 44, { job_id: 999 }, ENV_ON),
    /job_not_found_in_workspace/
  );
});

test('detectTerritoryOverlaps catches overlapping GeoJSON polygons and blocks duplicate assignment unless allowed', async () => {
  const polyA = {
    type: 'Polygon',
    coordinates: [[[-84.30, 37.74], [-84.29, 37.74], [-84.29, 37.75], [-84.30, 37.75], [-84.30, 37.74]]],
  };
  const polyOverlap = {
    type: 'Polygon',
    coordinates: [[[-84.295, 37.745], [-84.285, 37.745], [-84.285, 37.755], [-84.295, 37.755], [-84.295, 37.745]]],
  };
  const overlap = detectTerritoryOverlaps(polyOverlap, [{ id: 1, name: 'Zone A', boundary_geojson: polyA }]);
  assert.equal(overlap.has_overlap, true);
  assert.equal(overlap.overlapping_territories[0].name, 'Zone A');

  const db = makeFakeDb({ existingTerritories: [{ id: 1, name: 'Zone A', boundary_geojson: polyA }] });
  await assert.rejects(
    () =>
      createTerritory(
        db,
        { workspace_id: 1, project_id: 5 },
        { name: 'Zone B', boundary_geojson: polyOverlap },
        ENV_ON
      ),
    /territory_overlap_detected/
  );
});

test('polygon containment triggers overlap rejection via DB query; adjacent shared-edge tiling is permitted', async () => {
  const outerPoly = {
    type: 'Polygon',
    coordinates: [[[-84.30, 37.70], [-84.20, 37.70], [-84.20, 37.80], [-84.30, 37.80], [-84.30, 37.70]]],
  };
  const innerPoly = {
    type: 'Polygon',
    coordinates: [[[-84.28, 37.72], [-84.22, 37.72], [-84.22, 37.78], [-84.28, 37.78], [-84.28, 37.72]]],
  };
  const overlapContained = detectTerritoryOverlaps(innerPoly, [{ id: 10, name: 'Outer Zone', boundary_geojson: outerPoly }]);
  assert.equal(overlapContained.has_overlap, true);
  const dbWithTerritories = makeFakeDb({
    existingTerritories: [{ id: 10, name: 'Outer Zone', boundary_geojson: outerPoly }],
  });
  await assert.rejects(
    () => createTerritory(dbWithTerritories, { workspace_id: 1, project_id: 5 }, { name: 'Inner Zone', boundary_geojson: innerPoly }, ENV_ON),
    /territory_overlap_detected/
  );
  const adjacentEastPoly = {
    type: 'Polygon',
    coordinates: [[[-84.20, 37.70], [-84.10, 37.70], [-84.10, 37.80], [-84.20, 37.80], [-84.20, 37.70]]],
  };
  const overlapAdjacent = detectTerritoryOverlaps(adjacentEastPoly, [{ id: 10, name: 'Outer Zone', boundary_geojson: outerPoly }]);
  assert.equal(overlapAdjacent.has_overlap, false);
  const created = await createTerritory(dbWithTerritories, { workspace_id: 1, project_id: 5 }, { name: 'Adjacent Zone', boundary_geojson: adjacentEastPoly }, ENV_ON);
  assert.ok(created.territory_id);
});

test('enrichTerritoryParcelsDarkSeam is honest dark/spec_only and view-model is null-honest', async () => {
  assert.equal((await enrichTerritoryParcelsDarkSeam(1, null, ENV_ON)).status, 'dark_disabled');
  assert.equal(
    (await enrichTerritoryParcelsDarkSeam(1, null, { ...ENV_ON, territory_property_enrich_enabled: '1' })).status,
    'spec_only_pending_provider_adapter'
  );

  const vm = buildTerritoryMapViewModel({
    territory: { name: 'Irvine Downtown' },
    pins: [{ id: 1, address_line: '201 Main St', disposition: 'unvisited', roof_age_years: 0 }],
    brandKey: 'crr',
  });
  assert.equal(vm.pins[0].roof_age_display, '0 yrs');
});
