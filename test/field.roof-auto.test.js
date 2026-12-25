// test/field.roof-auto.test.js — the automatic roof measure (plan docs/superpowers/plans/2026-10-30-measure-auto.md): pure
// functions over a synthetic point cloud in a planar ft frame, no DB, no network. Roofs are generated from plane equations at a
// realistic ~2 pts/m² spacing with jitter, over flat ground (class 2) with a tree blob (class 1) beside the house.
// Fixtures that MUST fail: random points → no facets; a pin on open ground → reason no_building.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as RA from '../src/field/roof-auto.js';
import { toKySingleZoneFt, fromKySingleZoneFt } from '../src/field/proj.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
// Deterministic PRNG (mulberry32) so the fixtures are reproducible.
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// Realistic EPSG:3089 magnitudes so the numerics are exercised as in production.
const X0 = 5340000, Y0 = 3795000, GROUND_Z = 1000, EAVE = 10;
const SPACING = 2.2; // ft between points ≈ 2.1 pts/m²

// points: [x, y, z, class]. zOf(x, y) returns the roof height above the eave or null when (x, y) is off the roof.
function cloud({ zOf, box = [-70, -70, 70, 70], tree = [40, 40], seed = 7, noise = 0.1 }) {
  const rand = rng(seed); const pts = [];
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * Math.sqrt(3); // ~N(0,1)
  for (let x = box[0]; x <= box[2]; x += SPACING) for (let y = box[1]; y <= box[3]; y += SPACING) {
    const jx = x + (rand() - 0.5) * SPACING * 0.6, jy = y + (rand() - 0.5) * SPACING * 0.6;
    const r = zOf(jx, jy);
    if (r == null) pts.push([X0 + jx, Y0 + jy, GROUND_Z + gauss() * 0.05, 2]);
    else pts.push([X0 + jx, Y0 + jy, GROUND_Z + EAVE + r + gauss() * noise, 1]);
  }
  if (tree) for (let i = 0; i < 90; i++) { // a 12 ft radius tree canopy NE of the house (centre 40,40), 8–25 ft up
    const a = rand() * Math.PI * 2, d = Math.sqrt(rand()) * 12;
    pts.push([X0 + tree[0] + Math.cos(a) * d, Y0 + tree[1] + Math.sin(a) * d, GROUND_Z + 8 + rand() * 17, 1]);
  }
  return pts;
}
// Gable 40 ft (x) × 30 ft (y), ridge along x at y = 0, pitch 6/12: z rises 0.5 ft per ft toward the ridge.
const gable = (x, y) => (Math.abs(x) <= 20 && Math.abs(y) <= 15 ? 0.5 * (15 - Math.abs(y)) : null);
// Hip 40 × 30, pitch 6/12: z = 0.5 × distance to the nearest eave.
const hip = (x, y) => (Math.abs(x) <= 20 && Math.abs(y) <= 15 ? 0.5 * Math.min(20 - Math.abs(x), 15 - Math.abs(y)) : null);
const ring = f => f.ring;
const planArea = r => { let s = 0; for (let i = 0; i < r.length; i++) { const [x1, y1] = r[i], [x2, y2] = r[(i + 1) % r.length]; s += x1 * y2 - x2 * y1; } return Math.abs(s) / 2; };

test('proj: fromKySingleZoneFt inverts toKySingleZoneFt to within 0.01 ft across Kentucky', () => {
  for (const [lng, lat] of [[-84.2947, 37.7479], [-85.75, 36.3333], [-82.6, 38.4], [-88.9, 37.1], [-84.5689094, 37.9926814]]) {
    const [e, n] = toKySingleZoneFt(lng, lat);
    const [lng2, lat2] = fromKySingleZoneFt(e, n);
    const [e2, n2] = toKySingleZoneFt(lng2, lat2);
    near(e2, e, 0.01, `east ${lng},${lat}`); near(n2, n, 0.01, `north ${lng},${lat}`);
  }
});

test('groundModel: flat ground reads back within 0.1 ft, and a hole in the class-2 points is filled from its neighbours', () => {
  const pts = cloud({ zOf: gable });
  const g = RA.groundModel(pts, 10);
  near(g.zAt(X0 + 50, Y0 - 50), GROUND_Z, 0.1, 'open ground');
  near(g.zAt(X0, Y0), GROUND_Z, 0.1, 'under the house (no ground points there)');
  assert.equal(RA.groundModel(pts.filter(p => p[3] !== 2), 10), null, 'no ground points at all → null');
});

test('buildingCells: a tree canopy touching the eave is not part of the building (rough cells drop out), and the gable still measures', () => {
  // canopy centre 28 ft east of the ridge centre, radius 12 ft: it overlaps the east rake (x = 20) by 4 ft and hangs over it
  const pts = cloud({ zOf: gable, tree: [28, 0] });
  const g = RA.groundModel(pts, 10);
  const b = RA.buildingCells(pts, g, [X0, Y0], { cellFt: 2, minHeightFt: 7, searchFt: 30 });
  assert.equal(b.reason, undefined);
  near(b.cells.size * 4, 1200, 200, 'mask plan area ≈ the house, not house + canopy');
  let beyond = 0; for (const c of b.cells.values()) if (c.x > X0 + 26) beyond++;
  assert.equal(beyond, 0, 'no cell more than 6 ft past the east rake');
  const out = RA.autoMeasure(pts, [X0, Y0], { seed: 3 });
  assert.equal(out.reason, undefined);
  assert.equal(out.facets.length, 2, `2 gable facets, got ${out.facets.length}`);
  const total = out.facets.reduce((s, f) => s + planArea(f.ring), 0);
  near(total, 1200, 120, 'plan area of the two facets');
});

test('buildingCells: the component under the pin is the house, not the tree, and open ground is no_building', () => {
  const pts = cloud({ zOf: gable });
  const g = RA.groundModel(pts, 10);
  const b = RA.buildingCells(pts, g, [X0 + 2, Y0 - 3], { cellFt: 2, minHeightFt: 7, searchFt: 30 });
  assert.equal(b.reason, undefined);
  const plan = b.cells.size * 4;
  near(plan, 1200, 160, 'mask plan area ≈ 40 × 30');
  for (const c of b.cells.values()) assert.ok(c.x < X0 + 24 && c.y < Y0 + 24, 'no tree cell (tree is at +40,+40)');
  const miss = RA.buildingCells(pts, g, [X0 - 60, Y0 - 60], { cellFt: 2, minHeightFt: 7, searchFt: 30 });
  assert.equal(miss.reason, 'no_building');
  const nearPin = RA.buildingCells(pts, g, [X0 + 35, Y0 - 5], { cellFt: 2, minHeightFt: 7, searchFt: 30 }); // 15 ft east of the eave
  assert.equal(nearPin.reason, undefined, 'nearest building within searchFt');
});

test('autoMeasure: gable → 2 facets of ~600 sq ft plan at 6/12 facing north and south; 1 ridge, 2 eaves, 4 rakes', () => {
  const pts = cloud({ zOf: gable });
  const out = RA.autoMeasure(pts, [X0 + 1, Y0 + 1], { cellFt: 2 });
  assert.equal(out.reason, undefined, JSON.stringify(out.stats));
  assert.equal(out.facets.length, 2, `facets: ${out.facets.map(f => `${planArea(ring(f)).toFixed(0)}@${f.pitch}`).join(', ')}`);
  for (const f of out.facets) {
    near(planArea(ring(f)), 600, 36, 'plan area within 6 %');
    assert.equal(f.pitch, 6); assert.equal(f.pitch_source, 'lidar');
    assert.ok(f.ring.length >= 4 && f.ring.length <= 8, `a clean quadrilateral-ish ring, got ${f.ring.length} corners`);
  }
  const az = out.facets.map(f => Math.round(f.azimuth_deg) % 360).sort((a, b) => a - b);
  assert.ok(az[0] <= 5 || az[0] >= 355, `north-facing facet, got ${az}`);
  near(az[1], 180, 5, 'south-facing facet');
  const types = out.edgeTypes.map(e => e.type).sort();
  assert.deepEqual(types, ['eave', 'eave', 'rake', 'rake', 'rake', 'rake', 'ridge'], `edge types ${types}`);
  const ridge = out.edgeTypes.find(e => e.type === 'ridge');
  near(Math.hypot(ridge.b[0] - ridge.a[0], ridge.b[1] - ridge.a[1]), 40, 3, 'ridge length');
  assert.ok(out.stats.points > 0 && out.stats.planes === 2);
});

test('autoMeasure: hip → 4 facets (two ~375, two ~225 sq ft plan) at 6/12; 1 ridge, 4 hips, 4 eaves', () => {
  const pts = cloud({ zOf: hip, seed: 11 });
  const out = RA.autoMeasure(pts, [X0, Y0], { cellFt: 2 });
  assert.equal(out.reason, undefined, JSON.stringify(out.stats));
  assert.equal(out.facets.length, 4, `facets: ${out.facets.map(f => `${planArea(ring(f)).toFixed(0)}@${f.pitch}`).join(', ')}`);
  const areas = out.facets.map(f => planArea(ring(f))).sort((a, b) => a - b);
  near(areas[0], 225, 25); near(areas[1], 225, 25); near(areas[2], 375, 30); near(areas[3], 375, 30);
  for (const f of out.facets) assert.equal(f.pitch, 6);
  const az = out.facets.map(f => Math.round(f.azimuth_deg / 90) * 90 % 360).sort((a, b) => a - b);
  assert.deepEqual(az, [0, 90, 180, 270], `one facet per compass direction, got ${out.facets.map(f => f.azimuth_deg)}`);
  const count = t => out.edgeTypes.filter(e => e.type === t).length;
  assert.equal(count('ridge'), 1); assert.equal(count('hip'), 4); assert.equal(count('eave'), 4); assert.equal(count('rake'), 0); assert.equal(count('valley'), 0);
});

test('autoMeasure fixtures that must fail: random points → no facets; pin on open ground → no_building', () => {
  const rand = rng(3); const pts = [];
  for (let i = 0; i < 3000; i++) pts.push([X0 + (rand() - 0.5) * 140, Y0 + (rand() - 0.5) * 140, GROUND_Z + rand() * 30, rand() < 0.5 ? 2 : 1]);
  const out = RA.autoMeasure(pts, [X0, Y0], { cellFt: 2 });
  assert.equal(out.facets.length, 0, 'noise fits no plane');
  assert.ok(['no_building', 'no_planes'].includes(out.reason), `reason ${out.reason}`);
  const g = RA.autoMeasure(cloud({ zOf: gable }), [X0 - 65, Y0 - 65], { cellFt: 2 });
  assert.equal(g.reason, 'no_building'); assert.equal(g.facets.length, 0);
});

test('autoMeasure output rings are simple, closed-free (open rings), and shared edges coincide exactly between neighbours', () => {
  const out = RA.autoMeasure(cloud({ zOf: hip, seed: 5 }), [X0, Y0], { cellFt: 2 });
  const key = p => `${p[0].toFixed(3)},${p[1].toFixed(3)}`;
  const segs = new Map();
  for (const f of out.facets) {
    const r = f.ring; assert.notDeepEqual(r[0], r[r.length - 1], 'open ring');
    for (let i = 0; i < r.length; i++) { const k = [key(r[i]), key(r[(i + 1) % r.length])].sort().join('|'); segs.set(k, (segs.get(k) || 0) + 1); }
  }
  const shared = [...segs.values()].filter(n => n === 2).length;
  assert.equal(shared, 5, `ridge + 4 hips are shared segments with identical endpoints, got ${shared}`);
});

// A tree over the eave (Marcos's Richmond job, 2026-10-30): branches 4–20 ft above the roof make the cells under them rough,
// the roughness filter drops them, and the measure drew a roof with a 20-ft notch bitten out of one side. The roof's own
// returns under the branches are still there and come back through the fitted plane. A patch with no return at all
// stays out: the gate's Richmond roof has a deck cut into the roof under its tree, and GAF does not count it.
function canopyOverEave(pts, seed = 11) {
  const rand = rng(seed); const out = [];
  for (const p of pts) { // the branches (10 ft disc) let 60 % of the pulses through to the roof
    const dx = p[0] - X0, dy = p[1] - Y0 - 15, d2 = dx * dx + dy * dy;
    if (p[3] === 1 && d2 <= 100 && rand() > 0.6) continue;
    out.push(p);
  }
  for (let i = 0; i < 150; i++) { // a 10 ft radius disc of branch returns centred on the north eave at (0, 15), 4–20 ft above the roof
    const a = rand() * Math.PI * 2, d = Math.sqrt(rand()) * 10; const x = Math.cos(a) * d, y = 15 + Math.sin(a) * d;
    const r = gable(x, y); out.push([X0 + x, Y0 + y, GROUND_Z + EAVE + (r ?? 0) + 4 + rand() * 16, 1]);
  }
  return out;
}

test('autoMeasure: a tree canopy over the north eave does not bite a notch out of the roof: the returns under the branches are recovered', () => {
  const pts = canopyOverEave(cloud({ zOf: gable, tree: null }));
  const g = RA.groundModel(pts, 10);
  const b = RA.buildingCells(pts, g, [X0, Y0], { cellFt: 2 });
  assert.ok(b.rough instanceof Map && b.rough.size > 0, 'buildingCells reports the cells the roughness filter dropped');
  const out = RA.autoMeasure(pts, [X0 + 1, Y0 + 1], { cellFt: 2 });
  assert.equal(out.reason, undefined, JSON.stringify(out.stats));
  assert.equal(out.facets.length, 2, `facets: ${out.facets.map(f => `${planArea(ring(f)).toFixed(0)}@${f.pitch}`).join(', ')}`);
  for (const f of out.facets) {
    near(planArea(ring(f)), 600, 60, 'plan area within 10 % (no notch)');
    assert.equal(f.pitch, 6);
    assert.ok(f.ring.length >= 4 && f.ring.length <= 8, `a clean quadrilateral-ish ring, got ${f.ring.length} corners`);
  }
  assert.ok(out.stats.recovered > 0, `cells recovered under the canopy, stats ${JSON.stringify(out.stats)}`);
  const types = out.edgeTypes.map(e => e.type).sort();
  assert.deepEqual(types, ['eave', 'eave', 'rake', 'rake', 'rake', 'rake', 'ridge'], `edge types ${types}`);
});

// The other way round (benchmark B4, 2026-10-30): a low tree beside the eave, branches from under the eave to above it. The
// roof plane extended past the eave runs through that canopy, so some branch returns sit on it by chance and the plane
// could grow a spike into the tree. Under a real roof the plane is the floor of the cell (nothing returns from beneath a
// roof); in a canopy beside the eave returns lie below the plane too, and that is what keeps the tree out.
test('recoverUnderCanopy: a low tree beside the south eave does not grow the roof into the canopy', () => {
  const rand = rng(5); const pts = cloud({ zOf: gable, tree: null });
  for (let i = 0; i < 160; i++) { // 10 ft radius canopy centred 7 ft past the south eave, 6–14 ft up (the eave is at 10 ft)
    const a = rand() * Math.PI * 2, d = Math.sqrt(rand()) * 10;
    pts.push([X0 + Math.cos(a) * d, Y0 - 22 + Math.sin(a) * d, GROUND_Z + 6 + rand() * 8, 1]);
  }
  const out = RA.autoMeasure(pts, [X0 + 1, Y0 + 1], { cellFt: 2 });
  assert.equal(out.reason, undefined, JSON.stringify(out.stats));
  assert.equal(out.facets.length, 2, `facets: ${out.facets.map(f => `${planArea(ring(f)).toFixed(0)}@${f.pitch}`).join(', ')}`);
  for (const f of out.facets) {
    near(planArea(ring(f)), 600, 60, 'plan area within 10 %');
    for (const [, y] of f.ring) assert.ok(y >= Y0 - 17.5, `no vertex more than 2.5 ft past the south eave, got ${(y - Y0).toFixed(1)}`);
    assert.ok(f.ring.length >= 4 && f.ring.length <= 8, `a clean ring, got ${f.ring.length} corners`);
  }
});

// Benchmark B7 (2026-10-31): a tree over the whole lower half of one slope. The plane's clear cells sit near the ridge only,
// and a band built from those cells alone stops the recovery one row under them: the facet ends mid-slope, 8 % of the roof
// gone. Every eave of a roof is at the eave height its clear facets show, so a plane may grow down to the building's
// lowest eave, never below it (a tree beside the eave stays out: the plane extended past the eave is under eave height).
test('recoverUnderCanopy: a canopy over the lower half of the south slope: the facet still reaches the eave', () => {
  const rand = rng(17); const base = cloud({ zOf: gable, tree: null }); const pts = [];
  for (const p of base) { // the branches over the lower 7 ft of the south slope let 60 % of the pulses through
    const x = p[0] - X0, y = p[1] - Y0;
    if (p[3] === 1 && Math.abs(x) <= 20 && y <= -8 && y >= -15 && rand() > 0.6) continue;
    pts.push(p);
  }
  for (let i = 0; i < 320; i++) { // branch returns over that part of the slope, 4–20 ft above the roof
    const x = (rand() - 0.5) * 44, y = -15 + rand() * 8; const r = gable(x, y);
    pts.push([X0 + x, Y0 + y, GROUND_Z + EAVE + (r ?? 0) + 4 + rand() * 16, 1]);
  }
  const out = RA.autoMeasure(pts, [X0 + 1, Y0 + 1], { cellFt: 2 });
  assert.equal(out.reason, undefined, JSON.stringify(out.stats));
  assert.equal(out.facets.length, 2, `facets: ${out.facets.map(f => `${planArea(ring(f)).toFixed(0)}@${f.pitch}`).join(', ')}`);
  for (const f of out.facets) {
    near(planArea(ring(f)), 600, 60, 'plan area within 10 % (the covered slope reaches the eave)');
    assert.equal(f.pitch, 6);
    for (const [, y] of f.ring) assert.ok(y >= Y0 - 17.5, `no vertex more than 2.5 ft past the south eave, got ${(y - Y0).toFixed(1)}`);
  }
  assert.ok(out.stats.recovered > 0, `cells recovered under the canopy, stats ${JSON.stringify(out.stats)}`);
});
