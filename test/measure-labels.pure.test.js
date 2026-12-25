// test/measure-labels.pure.test.js — no database, no browser. The on-map labels of the measure editor (public/field-labels.js):
// Roofr-style "25ft 6in" on every edge, turned along the line, and "3/12 / 308 sq ft" at every facet (T1 side-by-side 2026-10-31,
// Marcos: "make those changes and looks style and features on rankhub").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as G from '../public/field-geometry.js';
import { ftIn, edgeLabels, facetLabels, readableRotation } from '../public/field-labels.js';

const O = [-84.29, 37.75];
const P = (e, n) => G.offsetLngLat(O, e, n);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);

test('ftIn: feet and inches the way Roofr prints them; inches round and carry', () => {
  assert.equal(ftIn(25.49), '25ft 6in');
  assert.equal(ftIn(54.89), '54ft 11in');
  assert.equal(ftIn(118.82), '118ft 10in');
  assert.equal(ftIn(10), '10ft');
  assert.equal(ftIn(9.99), '10ft', '11.9 inches carries to the next foot');
  assert.equal(ftIn(0.3), '4in', 'under a foot: inches only');
  assert.equal(ftIn(0), '0ft');
  assert.equal(ftIn(null), '');
});

test('readableRotation: an edge label is never upside down (angle kept within (-90, 90])', () => {
  assert.equal(readableRotation(0), 0);
  assert.equal(readableRotation(90), 90);
  assert.equal(readableRotation(91), -89);
  assert.equal(readableRotation(180), 0);
  assert.equal(readableRotation(-90), 90);
  assert.equal(readableRotation(270), 90);
});

test('edgeLabels: midpoint, ft-in text and a rotation along the line (clockwise from the screen x axis, map-aligned)', () => {
  const east = { id: 'e', a: O, b: P(40, 0), type: 'eave', length_ft: 40 };
  const north = { id: 'n', a: O, b: P(0, 30), type: 'rake', length_ft: 33.54 };
  const diag = { id: 'd', a: O, b: P(10, 10), type: 'hip', length_ft: 14.14 };
  const [le, ln, ld] = edgeLabels([east, north, diag]);
  assert.equal(le.id, 'e'); assert.equal(le.text, '40ft'); assert.equal(le.type, 'eave');
  near(G.enuFeet(O, le.at)[0], 20, 0.01, 'midpoint east'); near(G.enuFeet(O, le.at)[1], 0, 0.01);
  near(le.rotation, 0, 0.5, 'an east-west edge reads horizontally');
  assert.equal(ln.text, '33ft 6in');
  near(Math.abs(ln.rotation), 90, 0.5, 'a north-south edge reads vertically');
  near(ld.rotation, -45, 0.5, 'north-east edge: text climbs to the right');
  assert.deepEqual(edgeLabels([{ id: 'z', a: O, b: O }]), [], 'a zero-length edge gets no label');
  const draft = edgeLabels([{ id: 'open', a: O, b: P(12, 0) }]);
  assert.equal(draft[0].text, '12ft', 'an open draft line (no length_ft) is measured as drawn');
});

test('facetLabels: pitch over the roof area at the centroid; flat says flat', () => {
  const ring = [P(0, 15), P(40, 15), P(40, 0), O];
  const [a] = facetLabels([{ id: 'A', ring, pitch: 3, area_sqft: 618.6 }]);
  assert.equal(a.id, 'A');
  assert.deepEqual(a.lines, ['3/12', '619 sq ft']);
  near(G.enuFeet(O, a.at)[0], 20, 0.01); near(G.enuFeet(O, a.at)[1], 7.5, 0.01);
  const [f] = facetLabels([{ id: 'F', ring, pitch: 0, area_sqft: 600 }]);
  assert.deepEqual(f.lines, ['flat', '600 sq ft']);
  const [u] = facetLabels([{ id: 'U', ring, pitch: 6 }]);
  assert.deepEqual(u.lines, ['6/12', `${Math.round(G.trueArea(G.planAreaSqft(ring), 6)).toLocaleString('en-US')} sq ft`], 'area computed when the facet has none yet');
});
