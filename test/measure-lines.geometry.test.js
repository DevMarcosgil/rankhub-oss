// test/field.lines.test.js — the "Draw lines" mode math (public/field-lines.js): segments that are not joined, a closed loop that
// becomes a facet, open lines that never count toward area, exact-length edits, edge types and their colors, and the unchanged
// Draw facet data shape. Pure: no DB, no browser. Synthetic coordinates near Richmond KY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as L from '../public/field-lines.js';
import { offsetLngLat, planAreaSqft, trueArea, edgeLengthFt, deriveEdges, totalsOf, edgeKey, EDGE_TYPES, openRing } from '../public/field-geometry.js';
import { draftSettingsOf } from '../src/field/measure.js';

const O = [-84.2947, 37.7479];
const P = (e, n) => offsetLngLat(O, e, n);
const sq = [P(0, 0), P(40, 0), P(40, 30), P(0, 30)]; // 40 x 30 ft = 1,200 sq ft plan
const seg = (id, a, b, type) => ({ id, a, b, ...(type ? { type } : {}) });
const near = (a, b, ft = 0.02) => edgeLengthFt(a, b) < ft;

test('segments are not auto-joined: three lines make no facet and no loop', () => {
  let lines = [];
  lines = L.addLine(lines, 'a', sq[0], sq[1]);
  lines = L.addLine(lines, 'b', sq[1], sq[2]);
  lines = L.addLine(lines, 'c', sq[2], sq[3]);
  for (const l of lines) assert.equal(L.findLoopFor(lines, l.id), null);
  assert.equal(L.findAnyLoop(lines), null);
  assert.match(L.openHint(lines), /3 open lines are not a closed shape; no area counted/);
  assert.equal(L.openHint([]), '');
});

test('the fourth line closes the loop into a facet ring with the right area, and the lines leave the draft', () => {
  let lines = [seg('a', sq[0], sq[1]), seg('b', sq[1], sq[2]), seg('c', sq[2], sq[3])];
  lines = L.addLine(lines, 'd', sq[3], sq[0]);
  const loop = L.findLoopFor(lines, 'd');
  assert.ok(loop);
  assert.equal(loop.ring.length, 4);
  const r = L.applyClosure(lines, loop);
  assert.deepEqual(r.lines, []);
  assert.equal(r.ring.length, 4);
  assert.ok(Math.abs(planAreaSqft(r.ring) - 1200) < 1, String(planAreaSqft(r.ring)));
  // the same shape Draw facet makes: an open ring of [lng, lat] pairs, area through the shared pitch math
  assert.deepEqual(openRing(r.ring), r.ring);
  assert.ok(r.ring.every((p) => p.length === 2 && p.every(Number.isFinite)));
  assert.ok(Math.abs(trueArea(planAreaSqft(r.ring), 6) - 1200 * Math.sqrt(1.25)) < 1);
});

test('lines drawn in any order and direction still close; ends within the snap distance count as joined', () => {
  const lines = [seg('a', sq[1], sq[0]), seg('b', sq[1], sq[2]), seg('c', sq[3], sq[2]), seg('d', P(0.1, 30.1), P(0.2, 0.1))];
  const loop = L.findAnyLoop(lines);
  assert.ok(loop, 'a loop through ends 0.1-0.2 ft apart');
  assert.equal(loop.ring.length, 4);
  assert.ok(Math.abs(planAreaSqft(loop.ring) - 1200) < 5);
});

test('open lines never count toward area: only closed facets reach the totals', () => {
  const lines = [seg('a', sq[0], sq[1]), seg('b', sq[1], sq[2]), seg('x', P(100, 0), P(140, 0))];
  assert.equal(L.findAnyLoop(lines), null);
  const facets = [{ id: 'f', ring: sq, pitch: 0, pitch_source: 'drawn' }].map((f) => ({ ...f, area_plan_sqft: planAreaSqft(f.ring), area_sqft: trueArea(planAreaSqft(f.ring), 0) }));
  const t = totalsOf(facets, deriveEdges(facets));
  assert.ok(Math.abs(t.area_sqft - 1200) < 1, 'the stray lines add nothing: the totals are built from facets and their edges only');
  assert.equal(totalsOf([], deriveEdges([])).area_sqft, 0, 'lines alone leave the area at zero');
});

test('a crossing loop (bow tie) is refused, and two lines on top of each other are not a shape', () => {
  const bow = [seg('a', P(0, 0), P(40, 30)), seg('b', P(40, 30), P(40, 0)), seg('c', P(40, 0), P(0, 30)), seg('d', P(0, 30), P(0, 0))];
  assert.equal(L.findLoopFor(bow, 'd'), null);
  assert.equal(L.findLoopFor([seg('a', P(0, 0), P(10, 0)), seg('b', P(10, 0), P(0, 0))], 'a'), null);
});

test('Close shape: a chain of three lines gets the one joining line; a lone line, a branch and nothing do not', () => {
  const chain = [seg('a', sq[0], sq[1]), seg('b', sq[1], sq[2]), seg('c', sq[2], sq[3])];
  const j = L.closeChain(chain, 'b');
  assert.ok(j);
  assert.ok((near(j.a, sq[0]) && near(j.b, sq[3])) || (near(j.a, sq[3]) && near(j.b, sq[0])));
  assert.equal(L.closeChain(chain.slice(0, 1), 'a'), null, 'one line is not a shape');
  assert.equal(L.closeChain([...chain, seg('t', sq[1], P(80, 80))], 'a'), null);
  assert.equal(L.closeChain([], 'a'), null);
});

test('snapping to a line end only within the small screen radius (8 px), not a large default', () => {
  const project = (p) => ({ x: (p[0] - O[0]) * 1e6, y: (O[1] - p[1]) * 1e6 }); // 1 px = 1e-6 degree
  const end = [O[0], O[1]];
  const at = (px) => [O[0] + px * 1e-6, O[1]];
  assert.deepEqual(L.snapEnd(at(7), [end], project), end);
  assert.deepEqual(L.snapEnd(at(8), [end], project), end);
  assert.deepEqual(L.snapEnd(at(9), [end], project), at(9));
  assert.deepEqual(L.snapEnd(at(30), [end], project), at(30));
  assert.equal(L.SNAP_PX, 8);
});

test('typing a length moves the far end along the line by exactly that distance and keeps the direction', () => {
  const a = P(0, 0), b = P(30, 40); // 50 ft away
  const nb = L.endAtLength(a, b, 80);
  assert.ok(Math.abs(edgeLengthFt(a, nb) - 80) < 0.02, String(edgeLengthFt(a, nb)));
  const want = P(48, 64);
  assert.ok(Math.abs((nb[0] - a[0]) / (want[0] - a[0]) - 1) < 1e-4 && Math.abs((nb[1] - a[1]) / (want[1] - a[1]) - 1) < 1e-4, 'same bearing');
  assert.ok(Math.abs(edgeLengthFt(a, L.endAtLength(a, b, 12.5)) - 12.5) < 0.02, 'shorter works too');
  assert.throws(() => L.endAtLength(a, b, 0), /between/);
  assert.throws(() => L.endAtLength(a, b, 5000), /between/);
  assert.throws(() => L.endAtLength(a, a, 10), /no direction/);
});

test('resizing moves the facet corner and the lines on it; edge tags follow the moved corner; a crossing result is invalid', () => {
  const eTop = edgeKey(sq[2], sq[3]), eRight = edgeKey(sq[1], sq[2]);
  const state = { lines: [seg('x', sq[2], P(80, 30))], facets: [{ id: 'f', ring: sq, pitch: 6 }], edgeTypes: { [eRight]: 'rake', [eTop]: 'eave' } };
  const to = L.endAtLength(sq[1], sq[2], 50); // lengthen the right side from 30 ft to 50 ft
  const r = L.movePoints(state, sq[2], to);
  assert.ok(near(r.facets[0].ring[2], to));
  assert.ok(near(r.lines[0].a, to), 'the line that began on that corner follows');
  assert.ok(Math.abs(edgeLengthFt(r.facets[0].ring[1], r.facets[0].ring[2]) - 50) < 0.02);
  assert.equal(r.edgeTypes[edgeKey(sq[1], to)], 'rake');
  assert.equal(r.edgeTypes[edgeKey(to, sq[3])], 'eave');
  assert.equal(state.facets[0].ring[2], sq[2], 'inputs are not mutated');
  assert.equal(L.facetsValid(r.facets), true);
  const bow = L.movePoints(state, sq[2], P(-20, 10)); // drag a corner through the opposite side
  assert.equal(L.facetsValid(bow.facets), false);
});

test('edge type: a line takes any of the nine types, stores the tag, and its color changes with it; untagged stays the base blue', () => {
  const colors = Object.fromEntries(EDGE_TYPES.map((t, i) => [t, `#00${i}000`]));
  const base = '#1d4ed8';
  let lines = [seg('a', sq[0], sq[1])];
  assert.equal(L.lineColor(lines[0].type, colors, base), base);
  for (const t of EDGE_TYPES) {
    lines = L.setLineType(lines, 'a', t);
    assert.equal(lines[0].type, t);
    assert.equal(L.lineColor(lines[0].type, colors, base), colors[t]);
  }
  assert.equal(new Set(EDGE_TYPES.map((t) => colors[t])).size, EDGE_TYPES.length, 'one color per type');
  assert.throws(() => L.setLineType(lines, 'a', 'gutter'), /Edge type must be one of/);
  assert.equal(L.lineColor(L.setLineType(lines, 'a', '')[0].type, colors, base), base, 'clearing returns to untagged');
});

test('the page CSS gives every edge type its own color token', () => {
  const css = fs.readFileSync(new URL('../public/skin-field.css', import.meta.url), 'utf8');
  const root = css.split('\n').find((l) => l.startsWith(':root { --roofr-facet'));
  // Resolve each token to its hex: two different names that end in the same color (eave on the theme accent, which a skin set to red like ridge) must fail.
  const hues = Object.fromEntries([...css.matchAll(/--roofr-hue-([a-z]+): (#[0-9a-f]{6});/gi)].map((m) => [m[1], m[2].toLowerCase()]));
  const hex = (t) => { const v = new RegExp(`--roofr-${t}: ([^;]+);`).exec(root)?.[1]; const h = /^var\(--roofr-hue-([a-z]+)\)$/.exec(v || ''); return h ? hues[h[1]] : v; };
  const vals = [...EDGE_TYPES, 'untagged'].map(hex);
  assert.ok(vals.every((v) => /^#[0-9a-f]{6}$/.test(v || '')), `every edge color is a fixed hex, not a theme color: ${JSON.stringify(vals)}`);
  assert.equal(new Set(vals).size, EDGE_TYPES.length + 1, JSON.stringify(vals));
});

test('line types survive closing: they become edge tags on the facet edges, and the totals count them per type', () => {
  const lines = [seg('a', sq[0], sq[1], 'eave'), seg('b', sq[1], sq[2], 'rake'), seg('c', sq[2], sq[3], 'ridge'), seg('d', sq[3], sq[0])];
  const r = L.applyClosure(lines, L.findLoopFor(lines, 'd'));
  assert.equal(r.edgeTypes[edgeKey(sq[0], sq[1])], 'eave');
  assert.equal(r.edgeTypes[edgeKey(sq[1], sq[2])], 'rake');
  assert.equal(r.edgeTypes[edgeKey(sq[2], sq[3])], 'ridge');
  assert.equal(r.edgeTypes[edgeKey(sq[3], sq[0])], undefined, 'the untagged side keeps the default');
  const facets = [{ id: 'f', ring: r.ring, pitch: 0, pitch_source: 'drawn', azimuth_deg: 180 }];
  const byType = {};
  for (const e of deriveEdges(facets, r.edgeTypes)) byType[e.type] = (byType[e.type] || 0) + e.length_ft;
  assert.ok(Math.abs(byType.eave - 70) < 0.2 && Math.abs(byType.ridge - 40) < 0.1 && Math.abs(byType.rake - 30) < 0.1, JSON.stringify(byType));
});

test('addLine refuses a mis-tap, a runaway line and too many lines; the draft cleaner and the server keep only good lines', () => {
  assert.throws(() => L.addLine([], 'a', sq[0], P(0.1, 0)), /under/);
  assert.throws(() => L.addLine([], 'a', sq[0], P(3000, 0)), /over/);
  assert.throws(() => L.addLine(Array.from({ length: L.MAX_LINES }, (_, i) => seg(`l${i}`, sq[0], sq[1])), 'z', sq[0], sq[1]), /At most/);
  const clean = L.cleanLines([seg('a', sq[0], sq[1], 'hip'), { id: 7, a: [1, 2], b: [3, 4] }, { id: 'b', a: [1], b: [3, 4] }, seg('c', sq[0], sq[1], 'nope')]);
  assert.deepEqual(clean.map((l) => [l.id, l.type]), [['a', 'hip'], ['c', undefined]]);
  assert.deepEqual(draftSettingsOf({ grid: true, rotation: 15 }), { grid: true, grid_ft: 1, rotation: 15 }, 'no lines: the settings shape is unchanged');
  assert.equal(draftSettingsOf({ lines: [seg('a', sq[0], sq[1], 'hip')] }).lines.length, 1);
});

test('Draw facet is unchanged: Terra Draw polygon mode keeps its own snapping and validation; lines mode sits beside it', () => {
  const src = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  assert.ok(src.includes("new TerraDrawPolygonMode({ snapping: { toCoordinate: true }, validation: (feature) => validity(ValidateNotSelfIntersecting(feature)) })"));
  assert.ok(src.includes("DRAW_MODE = { polygon: 'polygon', select: 'select', edges: 'static', lines: 'static' }"));
  assert.match(src, /pitch_source: 'drawn'/);
  const ui = fs.readFileSync(new URL('../public/field-measure-lines.js', import.meta.url), 'utf8');
  assert.match(ui, /pitch_source: 'drawn'/);
  assert.match(ui, /SNAP_PX/);
  assert.doesNotMatch(ui, /https?:\/\//);
  assert.ok(src.split('\n').length <= 600);
});

// ================= shared segments, snapping, merging, crossings (field-topology.js) =================
import * as T from '../public/field-topology.js';
import { totalsOf as totalsOf2 } from '../public/field-geometry.js';

const tags = (edges, type, pick) => Object.fromEntries(edges.filter(pick).map((e) => [e.id, type]));

test('real case (job 287, measure 16): a 4-facet hip roof drawn with doubled sides a few pixels apart ends as 9 edges, 4 hips, 1 ridge, 4 eaves', () => {
  const R1 = P(15, 15), R2 = P(25, 15);
  const jit = (p, k) => offsetLngLat(p, [0.7, -0.6, 0.5, -0.7][k], [0.5, 0.6, -0.7, 0.4][k]); // each facet drew its own copy of a shared corner, about a foot off
  const mk = (id, pts, k) => ({ id, ring: pts.map((p) => jit(p, k)), pitch: 0, pitch_source: 'drawn' });
  const facets = [
    mk('S', [P(0, 0), P(40, 0), R2, R1], 0), mk('E', [P(40, 0), P(40, 30), R2], 1),
    mk('N', [P(40, 30), P(0, 30), R1, R2], 2), mk('W', [P(0, 30), P(0, 0), R1], 3),
  ];
  const before = deriveEdges(facets, {});
  assert.ok(before.length > 9, `the bug: ${before.length} edges because every copy is its own edge`);
  const hipKeyOf = (ring, a, b) => edgeKey(ring[a], ring[b]);
  // the roofer tagged one copy of each hip as a hip, before anything was joined
  const hipTags = { [hipKeyOf(facets[0].ring, 1, 2)]: 'hip', [hipKeyOf(facets[1].ring, 1, 2)]: 'hip', [hipKeyOf(facets[3].ring, 1, 2)]: 'hip', [hipKeyOf(facets[3].ring, 2, 0)]: 'hip' };
  const w = T.weldFacets(facets, hipTags);
  assert.equal(w.changed, true);
  const edges = deriveEdges(w.facets, w.edgeTypes);
  assert.equal(edges.length, 9, JSON.stringify(edges.map((e) => [e.type, e.length_ft, e.facet_ids.length])));
  const count = (t) => edges.filter((e) => e.type === t).length;
  assert.deepEqual([count('hip'), count('ridge'), count('eave')], [4, 1, 4]);
  assert.ok(edges.filter((e) => e.type === 'hip').every((e) => e.facet_ids.length === 2), 'each hip is one segment shared by two facets');
  const eave = edges.filter((e) => e.type === 'eave').reduce((s, e) => s + e.length_ft, 0);
  assert.ok(Math.abs(eave - 140) < 3, `eave total ${eave} ft is the outside walls only (140), not 246`);
  assert.equal(T.topologyOf(w.facets, [], w.edgeTypes).segments.length, 9);
});

test('two facets sharing a hip produce exactly 1 hip segment and its length is counted once', () => {
  const A = [P(0, 0), P(30, 0), P(0, 30)], B = [P(30, 0), P(30, 30), P(0, 30)]; // share the diagonal (30,0)-(0,30)
  const facets = [{ id: 'A', ring: A, pitch: 0 }, { id: 'B', ring: B, pitch: 0 }];
  const k = edgeKey(P(30, 0), P(0, 30));
  const topo = T.topologyOf(facets, [], { [k]: 'hip' });
  const hips = topo.segments.filter((s) => s.type === 'hip');
  assert.equal(hips.length, 1);
  assert.deepEqual(hips[0].facet_ids.sort(), ['A', 'B']);
  assert.equal(topo.facets[0].segments.includes(hips[0].id) && topo.facets[1].segments.includes(hips[0].id), true, 'both facets list the same segment id');
  assert.equal(topo.segments.length, 5);
  assert.equal(topo.vertices.length, 4);
  const withArea = facets.map((f) => ({ ...f, area_plan_sqft: planAreaSqft(f.ring), area_sqft: planAreaSqft(f.ring) }));
  const t = totalsOf2(withArea, deriveEdges(facets, { [k]: 'hip' }));
  assert.ok(Math.abs(t.hip_ft - Math.hypot(30, 30)) < 0.05, `hip_ft ${t.hip_ft}`);
});

test('snapping onto an existing corner reuses that corner: the second line shares the first line\'s vertex', () => {
  const project = (p) => ({ x: (p[0] - O[0]) * 1e6, y: (O[1] - p[1]) * 1e6 });
  const end = P(40, 0);
  const click = [end[0] + 5e-6, end[1]]; // 5 px away
  const snapped = L.snapEnd(click, [end], project);
  assert.deepEqual(snapped, end, 'the same coordinates, not a copy');
  const topo = T.topologyOf([], [seg('a', P(0, 0), end), seg('b', snapped, P(40, 30))]);
  assert.equal(topo.vertices.length, 3, 'three corners, not four');
  assert.equal(topo.segments[0].b, topo.segments[1].a, 'one vertex id');
});

test('a duplicate or overlapping segment is refused, never added twice', () => {
  const st = { lines: [seg('a', P(0, 0), P(40, 0))], facets: [], edgeTypes: {} };
  assert.throws(() => T.addSegment(st, 'b', P(0, 0), P(40, 0)), /already drawn/);
  assert.throws(() => T.addSegment(st, 'b', P(40, 0), P(0, 0)), /already drawn/);
  assert.throws(() => T.addSegment(st, 'b', P(10, 0.05), P(30, 0)), /along one already drawn/);
  assert.throws(() => T.addSegment(st, 'b', P(20, 0), P(60, 0.1)), /along one already drawn/);
  const facetState = { lines: [], facets: [{ id: 'f', ring: sq, pitch: 6 }], edgeTypes: {} };
  assert.throws(() => T.addSegment(facetState, 'b', sq[0], sq[1]), /already drawn/, 'a side of a closed facet counts too');
});

test('a crossing segment splits both at the crossing; a corner landing on a segment splits it; nothing is doubled', () => {
  const st = { lines: [seg('a', P(0, 0), P(40, 0))], facets: [], edgeTypes: {} };
  const r = T.addSegment(st, 'b', P(20, -10), P(20, 10));
  assert.equal(r.lines.length, 4, 'two pieces of each');
  assert.equal(r.ids.length, 2);
  const x = r.lines.filter((l) => near(l.a, P(20, 0)) || near(l.b, P(20, 0)));
  assert.equal(x.length, 4, 'all four pieces meet at the crossing');
  assert.ok(Math.abs(r.lines.reduce((s, l) => s + edgeLengthFt(l.a, l.b), 0) - 60) < 0.1, 'total length is unchanged: 40 + 20');
  // T junction on a closed facet: the ridge ends on a side; the side gains the corner and keeps its tag and area
  const k = edgeKey(sq[0], sq[1]);
  const f = { lines: [], facets: [{ id: 'f', ring: sq, pitch: 6 }], edgeTypes: { [k]: 'eave' } };
  const t = T.addSegment(f, 'r', P(20, 0), P(20, 15));
  assert.equal(t.facets[0].ring.length, 5);
  assert.ok(Math.abs(planAreaSqft(t.facets[0].ring) - 1200) < 0.5);
  assert.equal(t.edgeTypes[edgeKey(sq[0], P(20, 0))], 'eave');
  assert.equal(t.edgeTypes[edgeKey(P(20, 0), sq[1])], 'eave');
  assert.equal(t.lines.length, 1);
});

test('adjacent facets: the second facet reuses the first one\'s side; a diagonal across a facet is refused; fills never overlap', () => {
  const f1 = { id: 'f1', ring: sq, pitch: 6 };
  const lines = [seg('a', P(40, 0), P(80, 0)), seg('b', P(80, 0), P(80, 30)), seg('c', P(80, 30), P(40, 30))];
  assert.equal(L.findLoopFor(lines, 'c', [f1]) && L.findLoopFor(lines.slice(0, 2), 'b', [f1]), null, 'two lines cannot close');
  const loop = L.findLoopFor(lines, 'c', [f1]);
  assert.ok(loop);
  assert.equal(loop.ring.length, 4);
  assert.ok(loop.lineIds.some((id) => id.startsWith('f0:')), 'the shared middle side is f1\'s own side, not a copy');
  assert.ok(Math.abs(planAreaSqft(loop.ring) - 1200) < 1);
  assert.equal(L.overlapsFacets(loop.ring, [f1]), false);
  const r = L.applyClosure(lines, loop);
  assert.deepEqual(r.lines, []);
  const topo = T.topologyOf([f1, { id: 'f2', ring: r.ring }]);
  assert.equal(topo.segments.length, 7, '4 + 4 sides, the middle one once');
  assert.equal(topo.segments.filter((s) => s.facet_ids.length === 2).length, 1);
  assert.equal(L.findLoopFor([seg('d', sq[0], sq[2])], 'd', [f1]), null, 'a diagonal across a facet would make an overlapping facet');
  assert.equal(L.overlapsFacets([P(10, 10), P(30, 10), P(30, 20), P(10, 20)], [f1]), true);
  assert.equal(L.overlapsFacets([P(0, 0), P(80, 0), P(80, 30), P(0, 30)], [f1]), true, 'a loop around a facet');
});

test('dragging a shared vertex moves both facets together and updates both areas', () => {
  const A = { id: 'A', ring: [P(0, 0), P(30, 0), P(30, 30), P(0, 30)], pitch: 0 }, B = { id: 'B', ring: [P(30, 0), P(60, 0), P(60, 30), P(30, 30)], pitch: 0 };
  const areaOf = (f) => planAreaSqft(f.ring);
  const [a0, b0] = [areaOf(A), areaOf(B)];
  const r = L.movePoints({ lines: [], facets: [A, B], edgeTypes: {} }, P(30, 30), P(40, 30));
  assert.ok(near(r.facets[0].ring[2], P(40, 30)) && near(r.facets[1].ring[3], P(40, 30)), 'the one shared corner moved in both');
  assert.ok(areaOf(r.facets[0]) > a0 + 100 && areaOf(r.facets[1]) < b0 - 100, `${areaOf(r.facets[0])} / ${areaOf(r.facets[1])}`);
  assert.equal(deriveEdges(r.facets, {}).filter((e) => e.facet_ids.length === 2).length, 1, 'still one shared side');
});

test('line colors: tagging an edge changes the rendered color for that feature id; our layers must sit above Terra Draw\'s', () => {
  const colors = { eave: '#2563eb', rake: '#f97316', ridge: '#dc2626', hip: '#facc15', valley: '#16a34a', step: '#d946ef', wall: '#06b6d4', transition: '#94a3b8', parapet: '#7c3aed', curb: '#b45309' };
  const f = [{ id: 'f', ring: sq, pitch: 0 }];
  const id = deriveEdges(f, {})[0].id;
  const colorOf = (types) => L.edgeFeatures(deriveEdges(f, types), colors, 'gray', null, () => 3).find((x) => x.properties.id === id).properties.color;
  assert.equal(colorOf({}), colors.eave);
  for (const t of EDGE_TYPES) assert.equal(colorOf({ [id]: t }), colors[t], t);
  assert.equal(new Set(Object.values(colors)).size, EDGE_TYPES.length, 'one distinct hue per edge type (curb added by RF-01)');
  assert.deepEqual(T.raiseOrder(['bg', 'measure-edges', 'td-polygon', 'td-line'], ['measure-edges']), ['measure-edges'], 'Terra Draw layers above ours: move ours to the top');
  assert.deepEqual(T.raiseOrder(['bg', 'td-polygon', 'measure-facets', 'measure-edges'], ['measure-facets', 'measure-edges']), [], 'already on top: nothing to do');
  const ui = fs.readFileSync(new URL('../public/field-measure-lines.js', import.meta.url), 'utf8');
  assert.match(ui, /map\.moveLayer/); assert.match(ui, /map\.on\('idle', raise\)/);
  assert.match(ui, /'circle-radius': 24/); assert.match(ui, /'line-width': 44/);
  const main = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  assert.match(main, /tool: x\?\.start_tool === 'polygon' \? 'polygon' : 'lines'/, 'only the guided roof editor opts into drawing a face');
});

// 2026-10-31, Marcos: "we need the ability to delete a single line". Before this, Delete line only removed an open draft line; a
// side of a facet could only go with the whole facet. Now an outer side opens the facet back into lines (its other sides keep
// their tags, so one side can be redrawn and the shape closed again), and a side shared by two facets merges them into one.
test('deleteEdge: an outer side of a facet turns the facet into open lines, the other sides keep their tags', () => {
  const facets = [{ id: 'F', ring: [...sq, sq[0]], pitch: 6 }];
  const edgeTypes = { [edgeKey(sq[0], sq[1])]: 'eave', [edgeKey(sq[1], sq[2])]: 'rake', [edgeKey(sq[2], sq[3])]: 'ridge' };
  const r = L.deleteEdge({ lines: [], facets, edgeTypes }, edgeKey(sq[2], sq[3]));
  assert.equal(r.facets.length, 0, 'the facet is gone');
  assert.equal(r.lines.length, 3, 'its three other sides are open lines');
  assert.ok(r.lines.every((l) => !near(l.a, sq[2]) || !near(l.b, sq[3])), 'the deleted side is not among them');
  const eaves = r.lines.filter((l) => l.type === 'eave');
  assert.equal(eaves.length, 2, 'the tagged eave, and the untagged outer side which is an eave by default (tags come from the derived edges)');
  assert.ok(eaves.some((l) => near(l.a, sq[0]) && near(l.b, sq[1])), 'the eave kept its tag');
  const rake = r.lines.find((l) => l.type === 'rake');
  assert.ok(rake && near(rake.a, sq[1]) && near(rake.b, sq[2]), 'the rake kept its tag');
  assert.equal(r.edgeTypes[edgeKey(sq[2], sq[3])], undefined, 'the deleted side leaves the tag map');
  assert.equal(totalsOf(r.facets, deriveEdges(r.facets)).area_sqft, 0, 'open lines count no area');
  // closing the shape again (same corners) gives the same facet back with the tags that were kept
  let lines = L.addLine(r.lines, 'new', sq[2], sq[3]);
  const loop = L.findLoopFor(lines, 'new');
  assert.ok(loop, 'the redrawn side closes the loop');
  const c = L.applyClosure(lines, loop);
  near(c.ring[0], c.ring[0]); assert.equal(Math.round(planAreaSqft(c.ring)), 1200);
  assert.equal(c.edgeTypes[edgeKey(sq[0], sq[1])], 'eave'); assert.equal(c.edgeTypes[edgeKey(sq[1], sq[2])], 'rake');
});

test('deleteEdge: a side shared by two facets merges them into one facet (first facet keeps its pitch); a self-crossing result is refused', () => {
  const right = [P(40, 0), P(80, 0), P(80, 30), P(40, 30)]; // the square next door, sharing the side x = 40
  const facets = [{ id: 'A', ring: [...sq, sq[0]], pitch: 6, pitch_source: 'lidar' }, { id: 'B', ring: [...right, right[0]], pitch: 8 }];
  const shared = edgeKey(sq[1], sq[2]);
  const edgeTypes = { [shared]: 'hip', [edgeKey(sq[0], sq[1])]: 'eave' };
  const r = L.deleteEdge({ lines: [], facets, edgeTypes }, shared);
  assert.equal(r.facets.length, 1); assert.equal(r.facets[0].id, 'A'); assert.equal(r.facets[0].pitch, 6); assert.equal(r.facets[0].pitch_source, 'lidar');
  assert.equal(Math.round(planAreaSqft(r.facets[0].ring)), 2400, '40 x 30 plus 40 x 30');
  assert.equal(openRing(r.facets[0].ring).length, 6, 'the two corners of the shared side stay as corners on the long sides (nothing is simplified away)');
  assert.equal(r.edgeTypes[shared], undefined); assert.equal(r.edgeTypes[edgeKey(sq[0], sq[1])], 'eave', 'other tags stay');
  assert.equal(r.lines.length, 0, 'nothing became a line');
  // the same two facets but B drawn the other way round still merge
  const r2 = L.deleteEdge({ lines: [], facets: [facets[0], { ...facets[1], ring: [...right].reverse().concat([right[right.length - 1]]) }], edgeTypes }, shared);
  assert.equal(Math.round(planAreaSqft(r2.facets[0].ring)), 2400, 'orientation does not matter');
  // an open draft line is deleted by its id, as before
  const r3 = L.deleteEdge({ lines: [seg('x', sq[0], sq[2])], facets: [], edgeTypes: {} }, 'x');
  assert.equal(r3.lines.length, 0); assert.equal(r3.facets.length, 0);
  assert.throws(() => L.deleteEdge({ lines: [], facets: [], edgeTypes: {} }, 'nothing'), /No line with that id/);
});
