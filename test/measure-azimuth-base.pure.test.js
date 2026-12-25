// A facet with no eave: its eave line is step or wall flashing because a lower roof butts into that wall (T6 side-by-side
// 2026-10-31, the main roof's east face: RankHub took the longest side, a hip, as the base, pointed the downslope north-west
// and made that hip 1.4 ft longer than Roofr's). Those edges are measured as drawn, i.e. horizontal, so the longest of them is
// the base; a facet with a ridge and no base runs downhill away from the ridge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveEdges, facetAzimuthDeg, edgeKey } from '../public/field-geometry.js';

// Local feet to lng/lat around a point in Kentucky (synthetic roof, not a customer's).
const O = [-84.5, 38.0];
const FT_LAT = 1 / 364000, FT_LNG = FT_LAT / Math.cos(38 * Math.PI / 180);
const P = (east, north) => [O[0] + east * FT_LNG, O[1] + north * FT_LAT];

// The east face of a hip roof: ridge end at the centre, the eave line 12 ft east running north-south, split by a wall point.
const H = P(0, 0), TR = P(12, 17), WP = P(12, 3), BR = P(12, -17);
const face = (base) => {
  const f = { id: 'f', ring: [H, TR, WP, BR, H], pitch: 6, pitch_source: 'drawn' };
  const types = { [edgeKey(H, TR)]: 'hip', [edgeKey(BR, H)]: 'hip', [edgeKey(TR, WP)]: base, [edgeKey(WP, BR)]: base };
  const edges = deriveEdges([f], types);
  return { az: facetAzimuthDeg(f, edges, types), hip: edges.find((e) => e.id === edgeKey(H, TR)).length_ft };
};

test('a facet whose eave line is step flashing runs downhill across it, like the same facet with an eave', () => {
  const eave = face('eave'), step = face('step'), wall = face('wall');
  assert.ok(Math.abs(eave.az - 90) < 1, `eave base ${eave.az}`);
  assert.ok(Math.abs(step.az - 90) < 1, `step base ${step.az}`);
  assert.ok(Math.abs(wall.az - 90) < 1, `wall base ${wall.az}`);
  assert.equal(step.hip, eave.hip);
  assert.equal(wall.hip, eave.hip);
});

test('a facet with a ridge and no eave or base runs downhill away from the ridge', () => {
  // A rectangle: ridge along the north side, rakes down the two ends, the south side tagged as a transition (a lower roof plane).
  const A = P(0, 10), B = P(30, 10), C = P(30, 0), D = P(0, 0);
  const f = { id: 'g', ring: [A, B, C, D, A], pitch: 8, pitch_source: 'drawn' };
  const types = { [edgeKey(A, B)]: 'ridge', [edgeKey(B, C)]: 'rake', [edgeKey(D, A)]: 'rake', [edgeKey(C, D)]: 'transition' };
  const edges = deriveEdges([f], types);
  assert.ok(Math.abs(facetAzimuthDeg(f, edges, types) - 180) < 1, 'transition base: south');
  const ridgeOnly = { [edgeKey(A, B)]: 'ridge', [edgeKey(B, C)]: 'rake', [edgeKey(D, A)]: 'rake', [edgeKey(C, D)]: 'hip' };
  assert.ok(Math.abs(facetAzimuthDeg(f, deriveEdges([f], ridgeOnly), ridgeOnly) - 180) < 1, 'ridge only: away from the ridge, south');
});
