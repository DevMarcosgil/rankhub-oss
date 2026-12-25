// test/field.geometry.test.js — no database. The roof math shared by the browser and the server (public/field-geometry.js,
// re-exported by src/field/geometry.js). Anchors: a 40 × 30 ft rectangle at 37.75,-84.29 (plan 1200 sq ft; 1341.64 at 6/12),
// 0.01° of longitude at 37.75° N = 2891.392 ft and 0.01° of latitude = 3641.454 ft (ellipsoidal; Vincenty gives 2891.397 / 3641.465).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../src/field/geometry.js';
import * as B from '../public/field-geometry.js';

const O = [-84.29, 37.75];
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
// Clockwise from the NW corner: north edge first (the long one), then east, south, west.
const rect = (w, h, origin = O) => [G.offsetLngLat(origin, 0, h), G.offsetLngLat(origin, w, h), G.offsetLngLat(origin, w, 0), origin];

test('src/field/geometry.js re-exports the public module (same functions)', () => {
  for (const k of ['planAreaSqft', 'trueArea', 'edgeLengthFt', 'totalsOf', 'snapVertex', 'deriveEdges', 'MEASURE_KEYS']) assert.equal(G[k], B[k], k);
  assert.deepEqual(G.MEASURE_KEYS, ['area_sqft', 'squares', 'eave_ft', 'rake_ft', 'ridge_ft', 'hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft', 'curb_ft', 'area_pitched_sqft', 'area_flat_sqft', 'squares_pitched', 'squares_flat']); // RF-01 (2026-10-30)
  assert.deepEqual(G.EDGE_TYPES, ['eave', 'rake', 'ridge', 'hip', 'valley', 'step', 'wall', 'transition', 'parapet', 'curb']);
  assert.deepEqual([G.PITCH_MIN, G.PITCH_MAX, G.SLOPED_EDGES], [0, 18, ['rake', 'hip', 'valley']]);
});

test('ensureUuid: a facet id the editor cannot open (not a UUID v4) becomes one; a UUID is kept', () => {
  // T1 side-by-side 2026-10-31: facets saved through the API with ids r1..r4 showed "could not be opened for editing:
  // Feature must match the id strategy (default is UUID4)" in the editor (Terra Draw only accepts UUID v4 feature ids).
  const keep = '3f2a9c1e-5b7d-4c8e-9a1b-2c3d4e5f6a7b';
  assert.equal(G.ensureUuid(keep), keep);
  assert.equal(G.ensureUuid(keep.toUpperCase()), keep.toUpperCase(), 'case is not a reason to rename');
  for (const bad of ['r1', '', null, undefined, 12, '3f2a9c1e-5b7d-1c8e-9a1b-2c3d4e5f6a7b']) {
    const v = G.ensureUuid(bad);
    assert.match(v, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, `${bad} -> ${v}`);
  }
  assert.notEqual(G.ensureUuid('r1'), G.ensureUuid('r1'), 'a fresh id each time');
});

test('planAreaSqft: a 40 × 30 ft rectangle is 1200 ± 0.1 sq ft, closed or open, either winding', () => {
  const r = rect(40, 30);
  near(G.planAreaSqft(r), 1200, 0.1, 'open ring');
  near(G.planAreaSqft([...r, r[0]]), 1200, 0.1, 'closed ring');
  near(G.planAreaSqft(r.slice().reverse()), 1200, 0.1, 'counter-clockwise');
  assert.equal(G.planAreaSqft([O, G.offsetLngLat(O, 10, 0)]), 0, 'two points have no area');
});

test('trueArea and edgeLengthFt apply the pitch factor exactly; geodesic anchors hold', () => {
  near(G.trueArea(1200, 6), 1341.64, 0.1);
  near(G.trueArea(1200, 0), 1200, 1e-9);
  near(G.slopeFactor(12), Math.SQRT2, 1e-12);
  near(G.edgeLengthFt([-84.29, 37.75], [-84.28, 37.75]), 2891.392, 0.05, '0.01° lon');
  near(G.edgeLengthFt([-84.29, 37.75], [-84.29, 37.76]), 3641.454, 0.05, '0.01° lat');
  near(G.edgeLengthFt(O, G.offsetLngLat(O, 40, 0)), 40, 0.01, '40 ft run');
  near(G.edgeLengthFt(O, G.offsetLngLat(O, 40, 0), 6), 44.72, 0.01, '40 ft run at 6/12');
  const back = G.enuFeet(O, G.offsetLngLat(O, 12.5, -7.25));
  near(back[0], 12.5, 1e-6); near(back[1], -7.25, 1e-6);
});

test('snapVertex returns the existing vertex within 0.5 ft and the point itself otherwise', () => {
  const r = rect(40, 30);
  const close = G.offsetLngLat(r[1], 0.3, 0.2);
  assert.deepEqual(G.snapVertex(close, r), r[1]);
  const far = G.offsetLngLat(r[1], 0.6, 0);
  assert.deepEqual(G.snapVertex(far, r), far);
});

test('isSimpleRing: a rectangle is simple, a bow-tie is not (fixture that must fail)', () => {
  assert.equal(G.isSimpleRing(rect(40, 30)), true);
  const o = O; const bow = [o, G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 40, 0), G.offsetLngLat(o, 0, 30)];
  assert.equal(G.isSimpleRing(bow), false);
  assert.equal(G.isSimpleRing([o, G.offsetLngLat(o, 1, 1)]), false, 'fewer than 3 corners');
});

test('azimuthDeg: downslope is the outward normal of the longest edge', () => {
  // South half of a 40 × 30 gable: long edges run E–W; the first long edge is the north one (clockwise from NW) → north = 0°.
  near(G.azimuthDeg(rect(40, 15)), 0, 0.5, 'long edge on the north side');
  // Same shape listed from the SE corner going clockwise: the first long edge is now the south one → 180°.
  const o = O; const south = [G.offsetLngLat(o, 40, 0), o, G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15)];
  near(G.azimuthDeg(south), 180, 0.5, 'long edge on the south side');
  // A tall rectangle: long edges run N–S; the first is the east one → 90°.
  const east = [G.offsetLngLat(o, 10, 40), G.offsetLngLat(o, 10, 0), o, G.offsetLngLat(o, 0, 40)];
  near(G.azimuthDeg(east), 90, 0.5, 'long edge on the east side');
});

test('deriveEdges merges shared segments, defaults ridge/eave, honours tagged types and the steepest pitch', () => {
  const o = O;
  const southFacet = { id: 'S', ring: [G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 40, 0), o], pitch: 6 };
  const northFacet = { id: 'N', ring: [G.offsetLngLat(o, 0, 30), G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 0, 15)], pitch: 8 };
  const edges = G.deriveEdges([southFacet, northFacet]);
  assert.equal(edges.length, 7, '4 + 4 segments with one shared → 7 edges');
  const ridge = edges.find(e => e.facet_ids.length === 2);
  assert.equal(ridge.type, 'ridge'); near(ridge.length_ft, 40, 0.02); assert.deepEqual(ridge.facet_ids.sort(), ['N', 'S']);
  assert.equal(edges.filter(e => e.type === 'eave').length, 6, 'outer edges default to eave until tagged');
  const sideS = edges.find(e => e.facet_ids.length === 1 && e.facet_ids[0] === 'S' && Math.abs(e.length_ft - 15) < 0.05);
  const tagged = G.deriveEdges([southFacet, northFacet], { [sideS.id]: 'rake' });
  const rake = tagged.find(e => e.id === sideS.id);
  assert.equal(rake.type, 'rake'); near(rake.length_ft, 16.77, 0.02, '15 ft rake at 6/12');
  // Tag the ridge as a valley: it runs along the eave (perpendicular to the fall), so cos phi = 0 and the length stays 40.
  const valley = G.deriveEdges([southFacet, northFacet], { [ridge.id]: 'valley' }).find(e => e.id === ridge.id);
  near(valley.length_ft, 40, 0.03, 'edge across the fall is not lengthened');
  assert.equal(G.edgeKey(o, G.offsetLngLat(o, 1, 1)), G.edgeKey(G.offsetLngLat(o, 1, 1), o), 'edge ids ignore direction');
});

test('deriveEdges slope-corrects only SLOPED_EDGES (rake, hip, valley); step/wall/transition/parapet are measured as drawn', () => {
  const o = O;
  const southFacet = { id: 'S', ring: [G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 40, 0), o], pitch: 6 };
  const northFacet = { id: 'N', ring: [G.offsetLngLat(o, 0, 30), G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 0, 15)], pitch: 8 };
  assert.deepEqual(B.SLOPED_EDGES, ['rake', 'hip', 'valley']);
  const side = G.deriveEdges([southFacet, northFacet]).find(e => e.facet_ids.length === 1 && e.facet_ids[0] === 'S' && Math.abs(e.length_ft - 15) < 0.05);
  for (const type of ['step', 'wall', 'transition', 'parapet', 'eave', 'ridge']) {
    const e = G.deriveEdges([southFacet, northFacet], { [side.id]: type }).find(x => x.id === side.id);
    assert.equal(e.type, type); near(e.length_ft, 15, 0.02, `${type} along the fall stays as drawn`);
  }
  for (const type of ['rake', 'hip', 'valley']) {
    const e = G.deriveEdges([southFacet, northFacet], { [side.id]: type }).find(x => x.id === side.id);
    near(e.length_ft, 16.77, 0.02, `${type} along the fall at 6/12 is slope-corrected`);
  }
});

test('wasteTable: documented heuristic, sorted and de-duplicated, recommended flagged, eave 0 → floor 8', () => {
  const hip = G.wasteTable({ area_sqft: 2000, eave_ft: 160, hip_ft: 100, valley_ft: 20 });
  assert.equal(hip.recommended, 9.5, '5 + 0.6 × (120/160) × 10');
  assert.deepEqual(hip.rows.map(r => r.pct), [0, 9.5, 10, 12, 15, 17, 20]);
  assert.deepEqual(hip.rows.find(r => r.recommended), { pct: 9.5, recommended: true, area_sqft: 2190, squares: 21.9 });
  const gable = G.wasteTable({ area_sqft: 1341.64, eave_ft: 80, hip_ft: 0, valley_ft: 0 });
  assert.equal(gable.recommended, 8);
  assert.deepEqual(gable.rows.map(r => r.pct), [0, 8, 10, 12, 15, 17, 20]);
  assert.equal(G.wasteTable({ area_sqft: 100, eave_ft: 0, hip_ft: 50, valley_ft: 50 }).recommended, 8, 'no eave → floor');
  assert.equal(G.wasteTable({ area_sqft: 100, eave_ft: 10, hip_ft: 500, valley_ft: 500 }).recommended, 22, 'ceiling');
  assert.deepEqual(G.wasteTable({ area_sqft: 1000, eave_ft: 100, hip_ft: 0, valley_ft: 0 }).rows.map(r => r.pct), [0, 8, 10, 12, 15, 17, 20], 'recommended 8 is not listed twice');
});

test('totalsOf: a 40 × 30 gable at 6/12 → 1341.64 sq ft, 13.42 squares, 80 eave, 40 ridge, 67.08 rake, one pitch bucket', () => {
  const o = O;
  const mk = (id, ring, pitch) => { const plan = G.planAreaSqft(ring); return { id, ring, pitch, pitch_source: 'drawn', area_plan_sqft: G.round2(plan), area_sqft: G.round2(G.trueArea(plan, pitch)) }; };
  const S = mk('S', [G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 40, 0), o], 6);
  const N = mk('N', [G.offsetLngLat(o, 0, 30), G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 0, 15)], 6);
  let edges = G.deriveEdges([S, N]);
  const types = Object.fromEntries(edges.filter(e => e.facet_ids.length === 1 && Math.abs(e.length_ft - 15) < 0.05).map(e => [e.id, 'rake']));
  edges = G.deriveEdges([S, N], types);
  const t = G.totalsOf([S, N], edges);
  near(t.area_sqft, 1341.64, 0.15); near(t.squares, 13.42, 0.01);
  near(t.eave_ft, 80, 0.05); near(t.ridge_ft, 40, 0.05); near(t.rake_ft, 67.08, 0.1);
  for (const k of ['hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft']) assert.equal(t[k], 0, k);
  assert.equal(t.facets, 2); assert.equal(t.predominant_pitch, '6/12');
  assert.equal(t.by_pitch.length, 1); assert.equal(t.by_pitch[0].pitch, 6); near(t.by_pitch[0].area_sqft, 1341.64, 0.15); near(t.by_pitch[0].squares, 13.42, 0.01);
  assert.deepEqual(t.waste.map(w => w.pct), [0, 8, 10, 12, 15, 17, 20]);
  near(t.waste.find(w => w.pct === 10).area_sqft, 1475.8, 0.2); near(t.waste.find(w => w.pct === 10).squares, 14.76, 0.01);
  assert.deepEqual(Object.keys(t).sort(), [...G.MEASURE_KEYS, 'facets', 'predominant_pitch', 'by_pitch', 'waste'].sort(), 'totals JSON has exactly the contract keys');
  // Predominant pitch is the pitch with the most true area.
  const steep = { ...mk('X', [G.offsetLngLat(o, 0, 30), G.offsetLngLat(o, 10, 30), G.offsetLngLat(o, 10, 0), o], 12) };
  assert.equal(G.totalsOf([S, steep], G.deriveEdges([S, steep])).predominant_pitch, '6/12');
  assert.equal(G.totalsOf([], []).predominant_pitch, null); assert.equal(G.totalsOf([], []).squares, 0);
});

test('manualTotals: squares and area derive from each other; one optional pitch bucket; waste table present', () => {
  const t = G.manualTotals({ area_sqft: '2500', eave_ft: '120', rake_ft: '60', ridge_ft: '40', pitch: '7' });
  assert.equal(t.area_sqft, 2500); assert.equal(t.squares, 25); assert.equal(t.eave_ft, 120); assert.equal(t.hip_ft, 0);
  assert.equal(t.facets, 0); assert.equal(t.predominant_pitch, '7/12'); assert.deepEqual(t.by_pitch, [{ pitch: 7, area_sqft: 2500, squares: 25 }]);
  assert.equal(t.waste.find(w => w.pct === 10).squares, 27.5);
  const s = G.manualTotals({ squares: '18.5' });
  assert.equal(s.area_sqft, 1850); assert.equal(s.squares, 18.5); assert.equal(s.predominant_pitch, null); assert.deepEqual(s.by_pitch, []);
  assert.throws(() => G.manualTotals({ area_sqft: '-5' }), /area_sqft/);
  assert.throws(() => G.manualTotals({ area_sqft: '100', pitch: '19' }), /pitch/i);
});

test('mirrorRing reflects across the longest edge (the other side of a gable) and keeps the area; offsetRing shifts', () => {
  const o = O; const south = [G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 40, 0), o];
  const north = G.mirrorRing(south);
  near(G.planAreaSqft(north), G.planAreaSqft(south), 0.05);
  const c = G.enuFeet(o, G.centroid(north)); near(c[0], 20, 0.02); near(c[1], 22.5, 0.02, 'mirrored across the north edge (y = 15)');
  const shifted = G.offsetRing(south, 50, 0); near(G.enuFeet(o, G.centroid(shifted))[0], 70, 0.02);
});

test('slope-aware edge lengths: rake along the fall, eave 1, 45 degree hip, the larger of two facets', () => {
  const o = O, p = G.offsetLngLat(o, 0, 10);
  near(G.edgeLengthFt(o, p, 6, 0) / 10, Math.sqrt(1.25), 0.0005, 'rake parallel to downslope');
  near(G.edgeLengthFt(o, p, 6, 180) / 10, Math.sqrt(1.25), 0.0005, 'direction of travel does not matter');
  near(G.edgeLengthFt(o, p, 6, 90) / 10, 1, 0.0005, 'edge across the fall');
  near(G.edgeLengthFt(o, p, 6) / 10, Math.sqrt(1.25), 0.0005, 'unknown azimuth: full factor');
  const hip = G.offsetLngLat(o, 10, 10);
  near(G.edgeLengthFt(o, hip, 6, 0) / Math.hypot(10, 10), Math.sqrt(1 + 0.25 / 2), 0.0005, 'equal-pitch hip at 45 degrees');
  // Shared north-south edge between a 6/12 and a 12/12 facet, both falling north (az 0), tagged valley.
  const lo = { id: 'L', ring: [o, G.offsetLngLat(o, 0, 30), G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 40, 0)], pitch: 6, azimuth_deg: 0 };
  const hi = { id: 'H', ring: [G.offsetLngLat(o, 40, 0), G.offsetLngLat(o, 40, 30), G.offsetLngLat(o, 80, 30), G.offsetLngLat(o, 80, 0)], pitch: 12, azimuth_deg: 0 };
  const m = G.deriveEdges([lo, hi], { [G.edgeKey(G.offsetLngLat(o, 40, 0), G.offsetLngLat(o, 40, 30))]: 'valley' }).find(x => x.facet_ids.length === 2);
  near(m.length_ft, 30 * Math.SQRT2, 0.03, 'the larger of the two factors (Roofr rule, T1 side-by-side 2026-10-31: both of its valley multipliers equal the steeper-projected facet, never the mean)');
});

test('deriveEdges: a drawn facet falls toward its tagged eave, not its longest edge (Roofr slopeDirection rule)', () => {
  // Ridge A-B is the longest side (40 ft, E-W); the tagged eave C-D is shorter and turned about 14° off the ridge, as on the
  // T1 roof where Roofr took the eave normal (az ~195) and RankHub the ridge normal (az 0 / 180).
  const o = O, P = (e, n) => G.offsetLngLat(o, e, n);
  const A = P(0, 15), B = P(40, 15), C = P(30, 0), D = P(10, 5);
  const f = { id: 'F', ring: [A, B, C, D], pitch: 6, pitch_source: 'drawn' };
  const eave = G.edgeKey(C, D), rake = G.edgeKey(B, C);
  const planBC = G.edgeLengthFt(B, C);
  const az = G.azimuthDeg(f.ring, [C, D]);
  near(az, 194, 1, 'azimuth from the tagged eave: its outward normal (toward the eave)');
  near(G.azimuthDeg(f.ring), 0, 0.5, 'without an eave the longest edge still decides');
  const withEave = G.deriveEdges([f], { [eave]: 'eave', [rake]: 'rake' }).find(e => e.id === rake);
  near(withEave.length_ft, G.edgeLengthFt(B, C, 6, az), 0.02, 'rake corrected against the eave normal');
  assert.ok(withEave.length_ft > planBC * 1.10, `rake ${withEave.length_ft} should be well above the ridge-normal value ${planBC * 1.083}`);
  const untagged = G.deriveEdges([f], { [rake]: 'rake' }).find(e => e.id === rake);
  near(untagged.length_ft, G.edgeLengthFt(B, C, 6, 0), 0.02, 'no eave tag: longest-edge rule as before');
  const lidar = { ...f, pitch_source: 'lidar', azimuth_deg: 90 };
  near(G.deriveEdges([lidar], { [eave]: 'eave', [rake]: 'rake' }).find(e => e.id === rake).length_ft, G.edgeLengthFt(B, C, 6, 90), 0.02, 'a LiDAR azimuth wins over the eave');
  near(G.facetAzimuthDeg(f, G.deriveEdges([f], { [eave]: 'eave' }), { [eave]: 'eave' }), az, 0.5, 'facetAzimuthDeg exposes the same choice for the stored facet row');
});

test('Duplicate and Mirror return at most 9 decimals (vendored Terra Draw rejects more); areas unchanged within 0.01 sq ft', () => {
  const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
  const ring = [off(0, 15), off(40, 15), off(40, 0), O];
  const decimals = v => (String(v).split('.')[1] || '').replace(/e.*$/, '').length;
  for (const r of [B.offsetRing(ring, 6, -6), B.mirrorRing(ring), G.offsetRing(ring, 6, -6), G.mirrorRing(ring)]) {
    for (const p of r) for (const v of p) assert.ok(decimals(v) <= 9, `${v} has ${decimals(v)} decimals`);
    assert.ok(Math.abs(G.planAreaSqft(r) - G.planAreaSqft(ring)) < 0.01);
  }
});

test('rotateRing turns one facet about its centroid: plan area kept to 0.01 sq ft, centroid kept, a quarter turn swaps the sides, 9 decimals at most', () => {
  const ring = rect(40, 30);
  const c0 = G.enuFeet(O, G.centroid(ring));
  for (const deg of [5, 15, 45, 90, -30, 180, 360]) {
    const r = G.rotateRing(ring, deg);
    assert.equal(r.length, 4, `${deg}: same corners`);
    near(G.planAreaSqft(r), G.planAreaSqft(ring), 0.01, `${deg} degrees area`);
    const c = G.enuFeet(O, G.centroid(r));
    near(c[0], c0[0], 0.02, `${deg} centroid east`); near(c[1], c0[1], 0.02, `${deg} centroid north`);
    for (const p of r) for (const v of p) assert.ok((String(v).split('.')[1] || '').replace(/e.*$/, '').length <= 9, `${v} has more than 9 decimals`);
  }
  // Clockwise quarter turn of a 40 east-west by 30 north-south rectangle: now 30 east-west by 40 north-south.
  const q = G.rotateRing(ring, 90).map(p => G.enuFeet(O, p));
  const xs = q.map(p => p[0]), ys = q.map(p => p[1]);
  near(Math.max(...xs) - Math.min(...xs), 30, 0.05, 'width after a quarter turn'); near(Math.max(...ys) - Math.min(...ys), 40, 0.05, 'height after a quarter turn');
  // Clockwise: the north-west corner of the rectangle moves to the north-east.
  const nw = G.enuFeet(O, G.rotateRing(ring, 90)[0]);
  assert.ok(nw[0] > c0[0] && nw[1] > c0[1], 'the NW corner went to the NE after a clockwise quarter turn');
  assert.deepEqual(G.rotateRing(ring, 0), G.openRing(ring), 'zero degrees leaves the ring as drawn');
  assert.deepEqual(G.rotateRing(ring, 'abc'), G.openRing(ring), 'a bad angle leaves the ring as drawn');
  assert.equal(B.rotateRing, G.rotateRing, 'the server module re-exports the browser one');
  // Turning right then left by the same angle comes back to the same corners within 0.05 ft.
  const back = G.rotateRing(G.rotateRing(ring, 20), -20);
  back.forEach((p, i) => { const a = G.enuFeet(O, p), b = G.enuFeet(O, ring[i]); near(a[0], b[0], 0.05, `corner ${i} east`); near(a[1], b[1], 0.05, `corner ${i} north`); });
});

// final1 CI (2026-10-31): field.measure.job "a re-run that comes back unverified restores the drawn pitch and azimuth" saw
// 180 after the restore but 0 at the first save. Save passed only the explicit tags to facetAzimuthDeg, the pitch job passed
// the stored (defaulted) edge types. The default types (outer side = eave, shared = ridge) are part of the rule: an untagged
// facet drains away from its longest outer side, never toward a shared ridge, and every path computes the same value.
test('facetAzimuthDeg: an untagged facet falls away from its longest outer (default eave) side, the same whether tags are passed or not', () => {
  const O = [-84.29, 37.75]; const off = (e, n) => G.offsetLngLat(O, e, n);
  const S = { id: 's', ring: [off(0, 15), off(40, 15), off(40, 0), O], pitch: 5, pitch_source: 'drawn' };
  const N = { id: 'n', ring: [off(0, 30), off(40, 30), off(40, 15), off(0, 15)], pitch: 5, pitch_source: 'drawn' };
  const edges = G.deriveEdges([S, N], {});
  const az = (f, t) => G.facetAzimuthDeg(f, edges, t);
  assert.ok(Math.abs(az(S, {}) - 180) < 0.5, `south facet drains south, got ${az(S, {})}`);
  assert.ok(Math.abs(az(N, {}) - 0) < 0.5 || Math.abs(az(N, {}) - 360) < 0.5, `north facet drains north, got ${az(N, {})}`);
  const stored = Object.fromEntries(edges.map(e => [e.id, e.type]));
  assert.equal(az(S, stored), az(S, {}), 'the stored (defaulted) types give the same azimuth as no types');
  assert.equal(az(N, stored), az(N, {}));
  // An explicit tag still wins: tag the east side of S as its eave and the facet drains east.
  const east = edges.find(e => e.facet_ids.length === 1 && e.facet_ids[0] === 's' && Math.abs(G.enuFeet(e.a, e.b)[0]) < 0.01);
  assert.ok(Math.abs(az(S, { [east.id]: 'eave' }) - 90) < 0.5, 'tagged eave wins');
});
