// test/field.lidar.test.js — no database, no network. Tile lookup from the gz index, point-in-polygon, the COPC traversal through
// a fake Copc (a real COPC fixture needs LAZ compression, which nothing in this repo can produce — the traversal is tested with
// lidarDeps.Copc replaced; the live file was read once by hand on 2026-10-04, see the plan's "Verified library facts"), and the
// RANSAC plane fit on synthetic roofs. Fixture that MUST fail: random points → unverified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../src/field/lidar.js';
import { toKySingleZoneFt } from '../src/field/proj.js';
import { offsetLngLat } from '../src/field/geometry.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);
const O = [-84.29, 37.75]; const off = (e, n) => offsetLngLat(O, e, n);

test('tileFor: Richmond → N113E313 (Phase 2 COPC), Lexington → N092E301 (Phase 3), outside Kentucky → null, Phase 1 and mis-named files → copc 0', () => {
  const g = L.loadGrid();
  assert.equal(g.crs, 'EPSG:3857'); assert.equal(g.tiles.length, 46160); assert.equal(L.loadGrid(), g, 'memoised');
  assert.deepEqual(L.tileFor(-84.2947, 37.7479), { tilename: 'N113E313', key: 'elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', copc: 1 });
  assert.deepEqual(L.tileFor(-84.4947, 38.0406), { tilename: 'N092E301', key: 'elevation/PointCloud/Phase3/N092E301_LAS_Phase3.copc.laz', copc: 1 });
  assert.equal(L.tileFor(-84.29302729, 37.74326908).tilename, 'N113E313', 'tile centre');
  assert.equal(L.tileFor(-120, 37), null); assert.equal(L.tileFor(0, 0), null);
  assert.deepEqual(L.tileFor(-84.807808, 38.854987), { tilename: 'N032E282', key: 'elevation/PointCloud/Phase1/N032E282.laz', copc: 0 });
  assert.equal(L.tileFor(-84.066837, 38.564240).copc, 0, 'N053E325 is a Phase 2 file with a mis-spelled extension (.copz.laz) — not range-readable');
  // Edge strip: the test roof centroid (37.750041, -84.289921) is inside the EPSG:3857 boxes of both N112E313 and
  // N113E313, but its EPSG:3089 point (Y 3,799,979.5) is 20 ft inside N113E313's square (Y 3,795,000–3,800,000).
  assert.deepEqual(L.gridSquare('N113E313'), [5340000, 3795000, 5345000, 3800000], 'matches the live N113E313 LAS header bounds');
  assert.equal(L.gridSquare('weird'), null);
  assert.equal(L.tileFor(-84.28992094776576, 37.75004119225033).tilename, 'N113E313', 'overlap strip resolved in the EPSG:3089 frame');
  assert.equal(L.tileFor(-84.28992, 37.75030).tilename, 'N112E313', '~90 ft further north is the next tile');
  const wm = L.toWebMercator(-84.2947, 37.7479);
  assert.ok(wm[0] > -9384435 && wm[0] < -9382480 && wm[1] > 4542241 && wm[1] < 4544204, 'Richmond in Web Mercator falls inside the N113E313 index row');
  near(L.toWebMercator(0, 0)[0], 0, 1e-9); near(L.toWebMercator(180, 0)[0], 20037508.34, 0.01);
});

test('pointInRing: square, outside, concave notch, bbox-outside', () => {
  const sq = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(L.pointInRing(5, 5, sq), true); assert.equal(L.pointInRing(15, 5, sq), false); assert.equal(L.pointInRing(-1, 5, sq), false);
  const ell = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]];
  assert.equal(L.pointInRing(7, 7, ell), false, 'inside the notch'); assert.equal(L.pointInRing(2, 8, ell), true); assert.equal(L.pointInRing(7, 2, ell), true);
});

function plane(a, b, { w = 40, h = 30, step = 1.5, z0 = 100, noise = 0.05, seed = 7 } = {}) {
  let s = seed; const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const pts = [];
  for (let x = 0; x <= w; x += step) for (let y = 0; y <= h; y += step) pts.push([x, y, z0 + a * x + b * y + (rnd() * 2 - 1) * noise]);
  return pts;
}

test('fitPlane: synthetic 4/12, 8/12 and 12/12 roofs fit within 0.3/12 with the right downslope azimuth', async () => {
  // z = z0 + a·x + b·y with x east, y north: a > 0 rises to the east, so the roof drains (downslope azimuth) to the west.
  const four = await L.fitPlane(plane(4 / 12, 0));
  assert.equal(four.pitch_source, 'lidar'); assert.equal(four.pitch, 4); near(four.slope12, 4, 0.3); near(four.azimuth_deg, 270, 3, 'drops to the west'); assert.ok(four.rms_ft <= 0.05); assert.ok(four.inliers >= 500); assert.equal(four.points, 567);
  const eight = await L.fitPlane(plane(0, 8 / 12));
  assert.equal(eight.pitch, 8); near(eight.slope12, 8, 0.3); near(eight.azimuth_deg, 180, 3, 'drops to the south');
  const twelve = await L.fitPlane(plane(Math.SQRT1_2, Math.SQRT1_2));
  assert.equal(twelve.pitch, 12); near(twelve.slope12, 12, 0.3); near(twelve.azimuth_deg, 225, 3, 'drops to the south-west');
  const north = await L.fitPlane(plane(0, -8 / 12));
  assert.ok(north.azimuth_deg >= 0 && north.azimuth_deg < 360, `azimuth stays in [0, 360): ${north.azimuth_deg}`); near(Math.min(north.azimuth_deg, 360 - north.azimuth_deg), 0, 3, 'drains north');
  const flat = await L.fitPlane(plane(0, 0));
  assert.equal(flat.pitch, 0); assert.equal(flat.azimuth_deg, null, 'a flat roof has no downslope');
  const steep = await L.fitPlane(plane(-20 / 12, 0));
  assert.equal(steep.pitch, 18, 'clamped to PITCH_MAX');
  // Real tiles are EPSG:3089 ftUS (x ≈ 5.3 million): the least-squares refit must not lose precision at that magnitude.
  const far = await L.fitPlane(plane(4 / 12, 0).map(([x, y, z]) => [x + 5343300, y + 3799900, z]));
  assert.equal(far.pitch_source, 'lidar'); near(far.slope12, 4, 0.3); near(far.azimuth_deg, 270, 3); assert.ok(far.rms_ft <= 0.05);
  const again = await L.fitPlane(plane(4 / 12, 0));
  assert.deepEqual(again, four, 'seeded RANSAC is deterministic');
});

test('fitPlane fixtures that must fail: random points → unverified (poor_fit); fewer than 30 points → unverified (too_few_points); trees over a roof still fit', async () => {
  let s = 3; const rnd = () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; };
  const cloud = Array.from({ length: 400 }, () => [rnd() * 40, rnd() * 30, 100 + rnd() * 30]); // 30 ft of random height: no plane holds 30 points within ±0.15 ft
  const bad = await L.fitPlane(cloud);
  assert.equal(bad.pitch, null); assert.equal(bad.pitch_source, 'unverified'); assert.equal(bad.reason, 'poor_fit'); assert.ok(bad.rms_ft === null || bad.rms_ft > 0.15 || bad.inliers < 30);
  const few = await L.fitPlane(plane(-4 / 12, 0).slice(0, 20));
  assert.equal(few.pitch, null); assert.equal(few.reason, 'too_few_points'); assert.equal(few.points, 20);
  assert.equal((await L.fitPlane([])).reason, 'too_few_points');
  // 25 % of the points are a tree canopy 8–20 ft above the roof: RANSAC ignores them.
  const roof = plane(-6 / 12, 0); const canopy = roof.filter((_, i) => i % 4 === 0).map(([x, y, z]) => [x, y, z + 8 + (x % 7) + (y % 5)]);
  const mixed = await L.fitPlane([...roof, ...canopy]);
  assert.equal(mixed.pitch, 6); near(mixed.slope12, 6, 0.3); assert.ok(mixed.inliers >= roof.length * 0.9);
});

// Fake Copc: the real N113E313 cube (5,000 ft, EPSG:3089) with a root page holding the depth-0 node and three depth-1
// quadrants, plus one sub-page holding a depth-2 node. The test ring at 37.75,-84.29 projects to x ≈ 5,343,337–5,343,377,
// y ≈ 3,799,964–3,799,994 ft, which sits in quadrant 1-1-1-0 and depth-2 cell 2-2-3-0 (cells are 1,250 ft at depth 2).
function fakeCopc({ wkt, nodes, pointsByKey }) {
  const requested = [];
  const keyOf = new Map(Object.entries(nodes).map(([k, n]) => [n, k]));
  const copc = { header: { pointCount: 42, min: [5340000, 3795000, 885], max: [5345000, 3800000, 1247] }, info: { cube: [5340000, 3795000, 885, 5345000, 3800000, 5885], rootHierarchyPage: { pageOffset: 1, pageLength: 1 } }, wkt };
  const Copc = {
    create: async () => copc,
    loadHierarchyPage: async (_g, page) => page.pageOffset === 1
      ? { nodes: { '0-0-0-0': nodes['0-0-0-0'], '1-0-0-0': nodes['1-0-0-0'], '1-1-1-0': nodes['1-1-1-0'] }, pages: { '2-2-3-0': { pageOffset: 2, pageLength: 1 } } }
      : { nodes: { '2-2-3-0': nodes['2-2-3-0'] }, pages: {} },
    loadPointDataView: async (_g, _c, node, opts) => {
      const key = keyOf.get(node);
      requested.push({ key, include: opts.include });
      const pts = pointsByKey[key] || [];
      return { pointCount: pts.length, dimensions: {}, getter: name => i => pts[i][{ X: 0, Y: 1, Z: 2, Classification: 3 }[name]] };
    },
  };
  return { Copc, requested };
}
const KY_WKT = 'COMPD_CS["NAD83 / Kentucky Single Zone (ftUS) + NAVD88 height (ftUS)",PROJCS["NAD83 / Kentucky Single Zone (ftUS)",AUTHORITY["EPSG","3089"]],VERT_CS["NAVD88 height (ftUS)"]]';

test('pointsInFacets: walks only intersecting nodes and pages, projects rings to EPSG:3089, drops ground/noise classes, assigns points per ring', async () => {
  const S = [off(0, 15), off(40, 15), off(40, 0), O]; const N = [off(0, 30), off(40, 30), off(40, 15), off(0, 15)];
  const ft = ([lng, lat]) => toKySingleZoneFt(lng, lat);
  const inS = ft(off(20, 7)), inN = ft(off(20, 22)), out = ft(off(100, 100));
  const nodes = { '0-0-0-0': { pointCount: 4 }, '1-0-0-0': { pointCount: 5 }, '1-1-1-0': { pointCount: 6 }, '2-2-3-0': { pointCount: 2 } };
  const pointsByKey = {
    '0-0-0-0': [[...inS, 950.1, 1], [...inN, 955.2, 1], [...out, 900, 1], [...inS, 930, 2]],
    '1-1-1-0': [[...inS, 951, 1], [...inS, 952, 6], [...inN, 956, 1], [...inN, 940, 7], [...inN, 940, 18], [...out, 901, 1]],
    '2-2-3-0': [[...inN, 957, 1], [...inS, 920, 9]],
    '1-0-0-0': [[...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1]],
  };
  const fake = fakeCopc({ wkt: KY_WKT, nodes, pointsByKey });
  const saved = L.lidarDeps.Copc; L.lidarDeps.Copc = fake.Copc;
  try {
    const got = await L.pointsInFacets('elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', [S, N], { fetch: async () => { throw new Error('the fake Copc never fetches'); } });
    assert.equal(got.crs, 'EPSG:3089');
    assert.deepEqual(fake.requested.map(r => r.key), ['0-0-0-0', '1-1-1-0', '2-2-3-0'], 'the south-west quadrant 1-0-0-0 never loads; the sub-page is followed');
    assert.deepEqual(fake.requested[0].include, ['X', 'Y', 'Z', 'Classification']);
    assert.equal(got.points.length, 2);
    assert.deepEqual(got.points[0].map(p => p[2]), [950.1, 951, 952], 'facet S: ground (2) and water (9) dropped, building (6) kept');
    assert.deepEqual(got.points[1].map(p => p[2]), [955.2, 956, 957], 'facet N: low (7) and high (18) noise dropped');
    assert.equal(got.nodes, 3); assert.equal(got.decoded, 12);
    const one = await L.pointsInFacet('elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', S, { fetch: async () => { throw new Error('never'); } });
    assert.equal(one.length, 3);
    // minDepth skips the coarse root node.
    fake.requested.length = 0;
    const deep = await L.pointsInFacets('x', [S], { fetch: async () => { throw new Error('never'); }, minDepth: 1 });
    assert.deepEqual(fake.requested.map(r => r.key), ['1-1-1-0', '2-2-3-0']); assert.equal(deep.points[0].length, 2);
  } finally { L.lidarDeps.Copc = saved; }
});

test('pointsInFacets refuses a tile that is not EPSG:3089 (fixture that must fail) and stops on abort', async () => {
  const empty = { '0-0-0-0': { pointCount: 0 }, '1-0-0-0': { pointCount: 0 }, '1-1-1-0': { pointCount: 0 }, '2-2-3-0': { pointCount: 0 } };
  const fake = fakeCopc({ wkt: 'PROJCS["WGS 84 / Pseudo-Mercator",AUTHORITY["EPSG","3857"]]', nodes: empty, pointsByKey: {} });
  const saved = L.lidarDeps.Copc; L.lidarDeps.Copc = fake.Copc;
  try {
    await assert.rejects(L.pointsInFacets('x', [[O, off(10, 0), off(10, 10)]], { fetch: async () => { throw new Error('never'); } }), e => e instanceof L.CrsUnsupportedError && e.code === 'crs_unsupported');
    const ac = new AbortController(); ac.abort();
    L.lidarDeps.Copc = fakeCopc({ wkt: KY_WKT, nodes: empty, pointsByKey: {} }).Copc;
    await assert.rejects(L.pointsInFacets('x', [[O, off(10, 0), off(10, 10)]], { fetch: async () => { throw new Error('never'); }, signal: ac.signal }), { name: 'AbortError' });
  } finally { L.lidarDeps.Copc = saved; }
});

test('makeGetter sends a closed-open byte range and rejects a non-206 answer', async () => {
  const calls = [];
  const fetch = async (url, opts) => { calls.push({ url, range: opts.headers.Range }); return new Response(new Uint8Array([1, 2, 3]), { status: 206 }); };
  const get = L.makeGetter('https://example.test/a.laz', { fetch });
  assert.deepEqual([...(await get(10, 13))], [1, 2, 3]); assert.equal(calls[0].range, 'bytes=10-12');
  const bad = L.makeGetter('https://example.test/a.laz', { fetch: async () => new Response('', { status: 403 }) });
  await assert.rejects(bad(0, 1), /HTTP 403/);
  const whole = L.makeGetter('https://example.test/a.laz', { fetch: async () => new Response(new Uint8Array(10), { status: 200 }) });
  await assert.rejects(whole(0, 1), /HTTP 200/, 'a server that ignores Range is refused, not read whole');
});

test('pointsInBox: every class (ground included) inside a EPSG:3089 box, each point with its class; the walk touches only intersecting nodes', async () => {
  const ft = ([lng, lat]) => toKySingleZoneFt(lng, lat);
  const inS = ft(off(20, 7)), inN = ft(off(20, 22)), out = ft(off(100, 100));
  const nodes = { '0-0-0-0': { pointCount: 4 }, '1-0-0-0': { pointCount: 5 }, '1-1-1-0': { pointCount: 6 }, '2-2-3-0': { pointCount: 2 } };
  const pointsByKey = {
    '0-0-0-0': [[...inS, 950.1, 1], [...inN, 955.2, 1], [...out, 900, 1], [...inS, 930, 2]],
    '1-1-1-0': [[...inS, 951, 1], [...inS, 952, 6], [...inN, 956, 1], [...inN, 940, 7], [...inN, 940, 18], [...out, 901, 1]],
    '2-2-3-0': [[...inN, 957, 1], [...inS, 920, 9]],
    '1-0-0-0': [[...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1], [...inS, 1, 1]],
  };
  const fake = fakeCopc({ wkt: KY_WKT, nodes, pointsByKey });
  const saved = L.lidarDeps.Copc; L.lidarDeps.Copc = fake.Copc;
  try {
    const box = [Math.min(inS[0], inN[0]) - 5, Math.min(inS[1], inN[1]) - 5, Math.max(inS[0], inN[0]) + 5, Math.max(inS[1], inN[1]) + 5];
    const got = await L.pointsInBox('elevation/PointCloud/Phase2/N113E313_LAS_Phase2.copc.laz', box, { fetch: async () => { throw new Error('the fake Copc never fetches'); } });
    assert.equal(got.crs, 'EPSG:3089');
    assert.deepEqual(fake.requested.map(r => r.key), ['0-0-0-0', '1-1-1-0', '2-2-3-0'], 'the south-west quadrant never loads');
    assert.deepEqual(got.points.map(p => [p[2], p[3]]).sort((a, b) => a[0] - b[0]), [[920, 9], [930, 2], [940, 7], [940, 18], [950.1, 1], [951, 1], [952, 6], [955.2, 1], [956, 1], [957, 1]], 'ground, water and noise come back with their class; the far point does not');
    for (const p of got.points) assert.equal(p.length, 4);
    assert.equal(got.decoded, 12);
    await assert.rejects(L.pointsInBox('x', [1, 2, 3], { fetch: async () => { throw new Error('never'); } }), /box/);
  } finally { L.lidarDeps.Copc = saved; }
});
