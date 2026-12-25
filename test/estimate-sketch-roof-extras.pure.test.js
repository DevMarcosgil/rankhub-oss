// Roof plan extras (S10). Numbers are the sketch's own: slope factor sqrt(1+(pitch/12)^2), a hole's plan area
// comes off its face, a gable's ridge sits at the typed runs, soffit and fascia are roofQuantities. No new factor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { editRoofDocument, roofTotals, slopeFactor, polygonArea } from '../src/field/sketch-math.js';
import { roofPlanQuantities, roofQuantities } from '../src/field/estimating-math.js';
import { offsetLngLat } from '../public/field-geometry.js';

const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const face = (id, pts, tags, attrs = {}) => ({
  id, type: 'area', vertices_pt: pts,
  appearance: { closed: true, seg_tags: tags, attrs: { kind: 'roof_face', name: 'Main', pitch: 6, ...attrs } },
});
const sheet = (markups, props) => ({ markups, units: 'ftin', grid_ft: 0.5, ...(props ? { props } : {}) });
let n = 0;
const ids = () => `id${++n}`;
const rect = () => face('f1', [[0, 0], [40, 0], [40, 30], [0, 30]], ['eave', 'rake', 'eave', 'rake']);

test('a corner on an edge splits that edge and keeps a hand tag on both halves', () => {
  const doc = sheet([rect()]);
  doc.markups[0].appearance.attrs.tag_locked = [0, 2];
  const out = editRoofDocument(doc, { op: 'corner', face_id: 'f1', seg: 0, at: 'middle' }, ids);
  assert.equal(out.ok, true);
  const f = out.data.markups[0];
  assert.equal(f.vertices_pt.length, 5);
  assert.deepEqual(f.vertices_pt[1], [20, 0]);
  assert.deepEqual(f.appearance.seg_tags.slice(0, 2), ['eave', 'eave']);
  assert.deepEqual(f.appearance.attrs.tag_locked, [0, 1, 3]);
  assert.equal(roofTotals(out.data.markups).totals.area_sqft, roofTotals(doc.markups).totals.area_sqft);
});

test('skylight and opening are rectangles; a triangle opening is half the base times the depth; each comes off the face', () => {
  const host = polygonArea(rect().vertices_pt); // 1200
  const f = slopeFactor(6);
  for (const [kind, area] of [['skylight', 8], ['opening', 8], ['triangle', 12]]) {
    const out = editRoofDocument(sheet([rect()]), { op: 'hole', hole_kind: kind, face_id: 'f1', x: 20, y: 15, width_ft: kind === 'triangle' ? 4 : 4, depth_ft: kind === 'triangle' ? 6 : 2 }, ids);
    assert.equal(out.ok, true, out.error);
    const hole = out.data.markups[1];
    assert.equal(hole.appearance.attrs.hole_kind, kind);
    assert.equal(hole.appearance.attrs.parent, 'f1');
    assert.equal(r2(polygonArea(hole.vertices_pt)), area);
    const totals = roofTotals(out.data.markups).totals;
    assert.equal(totals.area_sqft, r2((host - area) * f));
  }
  const miss = editRoofDocument(sheet([rect()]), { op: 'hole', hole_kind: 'skylight', face_id: 'f1', x: 1, y: 1, width_ft: 10, depth_ft: 10 }, ids);
  assert.equal(miss.ok, false);
  assert.match(miss.error, /does not fit/);
});

test('a gable dormer cuts a rectangular hole and adds a gable of that footprint', () => {
  // Host 40 x 30 at 6/12. Dormer width 8 (across the ridge), depth 6 (along the ridge), pitch 8, centred.
  // Hole plan = 6 x 8 = 48. Host left = 1152. f6 = sqrt(1.25). f8 = sqrt(1 + (8/12)^2) = sqrt(13)/3.
  const f6 = slopeFactor(6); const f8 = slopeFactor(8);
  const out = editRoofDocument(sheet([rect()]), { op: 'dormer', face_id: 'f1', x: 20, y: 15, width_ft: 8, depth_ft: 6, pitch: 8 }, ids);
  assert.equal(out.ok, true, out.error);
  const hole = out.data.markups.find((s) => s.appearance.attrs.kind === 'hole');
  const dormers = out.data.markups.filter((s) => s.appearance.attrs.dormer_of === 'f1' && s.appearance.attrs.kind === 'roof_face');
  assert.equal(r2(polygonArea(hole.vertices_pt)), 48);
  assert.equal(dormers.length, 2);
  assert.equal(r2(dormers.reduce((t, s) => t + polygonArea(s.vertices_pt), 0)), 48);
  assert.equal(dormers[0].appearance.attrs.pitch, 8);
  const per = roofTotals(out.data.markups).perFace;
  const host = [...per.values()].find((t) => t.area_sqft === r2(1152 * f6));
  assert.ok(host, 'the host loses the hole at its own pitch');
  const added = [...per.values()].filter((t) => t.area_sqft === r2(24 * f8));
  assert.equal(added.length, 2);
  assert.ok(Math.abs(f8 - Math.sqrt(13) / 3) < 1e-12);
});

test('unequal rafters put the ridge at the two typed runs, not at half the span', () => {
  // Length 40, run A 10, run B 20, pitch 6. Plan 1,200. f = sqrt(1.25).
  // Face A plan 400, face B plan 800. Rakes: 2 x 10 x f and 2 x 20 x f. Eaves 40 + 40. Ridge 40, owned once.
  const f = slopeFactor(6);
  const out = editRoofDocument(sheet([]), { op: 'unequal', length_ft: 40, run_a_ft: 10, run_b_ft: 20, pitch: 6, x: 0, y: 0 }, ids);
  assert.equal(out.ok, true, out.error);
  const [a, b] = out.data.markups;
  assert.equal(r2(polygonArea(a.vertices_pt)), 400);
  assert.equal(r2(polygonArea(b.vertices_pt)), 800);
  assert.equal(a.vertices_pt[2][1], 10, 'the ridge is 10 ft from eave A, not at 15');
  const t = roofTotals(out.data.markups).totals;
  assert.equal(t.area_sqft, r2(1200 * f));
  assert.equal(t.squares, r2(r2(1200 * f) / 100));
  assert.equal(t.eave_ft, 80);
  assert.equal(t.ridge_ft, 40);
  assert.equal(t.rake_ft, r2(60 * f));
  const q = roofPlanQuantities(out.data.markups, { soffit_width_ft: 2, fascia_height_ft: 1 });
  assert.equal(q.Soffits, r2((t.eave_ft + t.rake_ft) * 2));
  assert.equal(q.Fascia, r2(t.eave_ft + t.rake_ft));
  assert.deepEqual(q, roofQuantities(t, { soffit_width_ft: 2, fascia_height_ft: 1 }));
  const noFascia = roofPlanQuantities(out.data.markups, { soffit_width_ft: 2, fascia_height_ft: 0 });
  assert.equal(noFascia.Fascia, 0);
});

test('mirror, flip and rotate move a face and the hole cut from it, and keep the sloped area', () => {
  const cut = editRoofDocument(sheet([rect()]), { op: 'hole', hole_kind: 'skylight', face_id: 'f1', x: 10, y: 8, width_ft: 4, depth_ft: 2 }, ids);
  const before = roofTotals(cut.data.markups).totals.area_sqft;
  const hole0 = cut.data.markups[1].vertices_pt.map((p) => p[0]);
  const mirrored = editRoofDocument(cut.data, { op: 'transform', how: 'mirror', face_id: 'f1' }, ids);
  assert.equal(mirrored.ok, true, mirrored.error);
  assert.equal(roofTotals(mirrored.data.markups).totals.area_sqft, before);
  const hole1 = mirrored.data.markups[1].vertices_pt.map((p) => p[0]);
  assert.ok(hole1.some((x, i) => x !== hole0[i]), 'the skylight moved with the face');
  assert.ok(mirrored.data.markups.flatMap((s) => s.vertices_pt).every((p) => p[0] >= 0 && p[1] >= 0));
  const flipped = editRoofDocument(cut.data, { op: 'transform', how: 'flip', face_id: 'f1' }, ids);
  assert.equal(flipped.ok, true, flipped.error);
  assert.equal(roofTotals(flipped.data.markups).totals.area_sqft, before);
  const turned = editRoofDocument(cut.data, { op: 'transform', how: 'rotate', face_id: 'f1', degrees: 90 }, ids);
  assert.equal(turned.ok, true, turned.error);
  assert.equal(roofTotals(turned.data.markups).totals.area_sqft, before);
});

test('a measure facet ring becomes a roof face in the same local feet, and a second pass asks before it replaces', () => {
  const origin = [-84.5, 37.8];
  const ring = [[0, 0], [10, 0], [10, 10], [0, 10]].map(([e, n]) => offsetLngLat(origin, e, n));
  const south = [ring[0], ring[1]];
  const out = editRoofDocument(sheet([]), {
    op: 'from-measure',
    facets: [{ id: 'facet-a', ring, pitch: 6, azimuth_deg: 180 }],
    edges: [{ a: south[0], b: south[1], type: 'eave' }, { a: ring[1], b: ring[2], type: 'rake' }, { a: ring[2], b: ring[3], type: 'ridge' }, { a: ring[3], b: ring[0], type: 'rake' }],
  }, ids);
  assert.equal(out.ok, true, out.error);
  const pts = out.data.markups[0].vertices_pt;
  assert.equal(pts.length, 4);
  const boxW = Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
  const boxH = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
  assert.ok(Math.abs(boxW - 10) < 0.05, boxW);
  assert.ok(Math.abs(boxH - 10) < 0.05, boxH);
  assert.ok(pts.every((p) => p[0] >= 0 && p[1] >= 0));
  assert.ok(out.data.markups[0].appearance.seg_tags.includes('eave'));
  assert.equal(out.data.markups[0].appearance.attrs.pitch, 6);
  const again = editRoofDocument(out.data, { op: 'from-measure', facets: [{ id: 'facet-a', ring, pitch: 6 }] }, ids);
  assert.equal(again.ok, false);
  assert.equal(again.status, 409);
  const replaced = editRoofDocument(out.data, { op: 'from-measure', replace: true, facets: [{ id: 'facet-b', ring, pitch: 4 }] }, ids);
  assert.equal(replaced.ok, true, replaced.error);
  assert.equal(replaced.data.markups.length, 1);
  assert.equal(replaced.data.markups[0].appearance.attrs.pitch, 4);
  const empty = editRoofDocument(sheet([]), { op: 'from-measure', facets: [] }, ids);
  assert.equal(empty.ok, false);
  assert.match(empty.error, /no facets/);
});

test('roof properties store a typed soffit width and fascia height and do not invent one', () => {
  const out = editRoofDocument(sheet([rect()]), { op: 'properties', name: 'Main roof', pitch: 8, soffit_width_ft: 1.5, fascia_height_ft: 0.5 }, ids);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(out.data.props, { name: 'Main roof', pitch: 8, soffit_width_ft: 1.5, fascia_height_ft: 0.5 });
  assert.equal(out.data.markups.length, 1, 'properties do not add a shape');
  const bad = editRoofDocument(sheet([rect()]), { op: 'properties', soffit_width_ft: -1 }, ids);
  assert.equal(bad.ok, false);
  const cleared = editRoofDocument(out.data, { op: 'properties', fascia_height_ft: '' }, ids);
  assert.equal(cleared.ok, true);
  assert.equal(cleared.data.props.fascia_height_ft, undefined);
  assert.equal(cleared.data.props.soffit_width_ft, 1.5);
});

// Review fixes: a blank is never a 0, and a huge drawing is refused before any shape is copied.
test('a blank pitch or a blank point is refused, not read as 0', () => {
  const doc = sheet([rect()]);
  for (const blank of ['', '  ', null, undefined]) {
    assert.equal(editRoofDocument(doc, { op: 'dormer', face_id: 'f1', x: 20, y: 15, width_ft: 6, depth_ft: 4, pitch: blank }, ids).ok, false, `dormer pitch ${JSON.stringify(blank)}`);
    assert.equal(editRoofDocument(doc, { op: 'unequal', length_ft: 20, run_a_ft: 5, run_b_ft: 8, pitch: blank }, ids).ok, false, `unequal pitch ${JSON.stringify(blank)}`);
    assert.equal(editRoofDocument(doc, { op: 'hole', face_id: 'f1', hole_kind: 'skylight', x: blank, y: 15, width_ft: 4, depth_ft: 2 }, ids).ok, false, `hole x ${JSON.stringify(blank)}`);
    assert.equal(editRoofDocument(doc, { op: 'corner', face_id: 'f1', seg: 0, x: 5, y: blank }, ids).ok, false, `corner y ${JSON.stringify(blank)}`);
  }
  assert.equal(editRoofDocument(doc, { op: 'dormer', face_id: 'f1', x: 20, y: 15, width_ft: 6, depth_ft: 4, pitch: 0 }, ids).ok, true, 'a typed 0 is a flat dormer');
});

test('a drawing over 200 shapes or a shape over 200 corners is refused before it is copied', () => {
  const many = Array.from({ length: 201 }, (_, i) => face(`m${i}`, [[0, 0], [1, 0], [1, 1]], [null, null, null]));
  const out = editRoofDocument(sheet(many), { op: 'properties', name: 'x' }, ids);
  assert.equal(out.ok, false);
  assert.match(out.error, /200 shapes/);
  const ring = Array.from({ length: 201 }, (_, i) => [i, i % 7]);
  const wide = editRoofDocument(sheet([face('w', ring, ring.map(() => null))]), { op: 'properties', name: 'x' }, ids);
  assert.equal(wide.ok, false);
  assert.match(wide.error, /200 corners/);
});

test('a hole keeps inside its own face: a corner outside, or an unknown face, is refused', () => {
  const doc = sheet([rect()]);
  assert.equal(editRoofDocument(doc, { op: 'hole', face_id: 'f1', hole_kind: 'skylight', x: 39.5, y: 15, width_ft: 4, depth_ft: 2 }, ids).ok, false);
  assert.equal(editRoofDocument(doc, { op: 'hole', face_id: 'nope', hole_kind: 'skylight', x: 20, y: 15, width_ft: 4, depth_ft: 2 }, ids).ok, false);
  assert.equal(editRoofDocument(doc, { op: 'hole', face_id: 'f1', hole_kind: 'skylight', x: 20, y: 15, width_ft: 4, depth_ft: 500 }, ids).ok, false, 'over the 200 ft cap');
});
