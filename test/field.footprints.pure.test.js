// RX-w7-14 (migration 525): the building-footprint service — tile math, area math, provider parsing, the
// fallback chain and the estimator overlay — with no network and no database. The area expectations are
// hand-derived: a 30.48 m (100 ft) square at Lexington KY must come out at ~10,000 sq ft, and the level-9
// quadkey for the city was computed by hand from the tile coordinates (x 135, y 197 -> 032000313).
import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import * as fp from '../src/field/footprints.js';

const LAT = 38.0406, LNG = -84.5037;
// Degree offsets for ~30.48 m at this latitude (1 deg lat ~ 110,999 m; 1 deg lng ~ 87,730 m at 38 deg).
const DLAT = 30.48 / 110999, DLNG = 30.48 / 87730;
const square = (lat, lng, dLat = DLAT, dLng = DLNG) => [[lng, lat], [lng + dLng, lat], [lng + dLng, lat + dLat], [lng, lat + dLat], [lng, lat]];

test('tile math: hand-derived quadkeys', () => {
  assert.deepEqual(fp.tileXY(LAT, LNG, 9), { x: 135, y: 197 });
  assert.equal(fp.quadkeyFor(LAT, LNG), '032000313');
  assert.equal(fp.quadkeyFor(0, 0), '300000000');
  assert.equal(fp.quadkeyFor(LAT, LNG, 12).length, 12);
});

test('area math: a 100 ft square is ~10,000 sq ft, and structures are labeled nearest first', () => {
  const near = square(LAT, LNG);
  const far = square(LAT + 0.001, LNG); // ~111 m north: still in range, farther from the point
  const out = fp.labelStructures([far, near], { lat: LAT, lng: LNG });
  assert.equal(out.length, 2);
  assert.equal(out[0].label, 'A');
  assert.ok(Math.abs(out[0].sqft - 10000) / 10000 < 0.03, `expected ~10000, got ${out[0].sqft}`);
  assert.equal(out[1].label, 'B');
});

test('labelStructures drops sheds under 50 sq ft, buildings beyond the radius, and caps at five', () => {
  const tiny = square(LAT, LNG, DLAT / 10, DLNG / 10); // ~100 sq ft -> kept? no: 10x10 ft = 100 sq ft, kept; use smaller
  const shed = square(LAT, LNG, DLAT / 20, DLNG / 20); // ~25 sq ft
  const remote = square(LAT + 0.01, LNG); // ~1.1 km away
  const many = Array.from({ length: 7 }, (_, i) => square(LAT + i * 0.0002, LNG));
  const out = fp.labelStructures([tiny, shed, remote, ...many], { lat: LAT, lng: LNG });
  assert.ok(out.length <= 5);
  assert.ok(out.every((s) => s.sqft >= 50));
  assert.ok(out.every((s) => s.ring.every(([, la]) => la < LAT + 0.005))); // the remote building never appears
});

test('parseGeojsonl reads Polygon and MultiPolygon lines and skips junk', () => {
  const lines = [
    JSON.stringify({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [square(LAT, LNG)] } }),
    'not json',
    JSON.stringify({ geometry: { type: 'MultiPolygon', coordinates: [[square(LAT, LNG)], [square(LAT, LNG + 0.001)]] } }),
    JSON.stringify({ geometry: { type: 'Point', coordinates: [LNG, LAT] } }),
  ].join('\n');
  const rings = fp.parseGeojsonl(lines);
  assert.equal(rings.length, 3);
  assert.equal(rings[0].length, 5);
});

test('parseOverpass reads way geometry in [lng, lat] order', () => {
  const rings = fp.parseOverpass({ elements: [
    { type: 'way', geometry: [{ lat: LAT, lon: LNG }, { lat: LAT, lon: LNG + DLNG }, { lat: LAT + DLAT, lon: LNG + DLNG }] },
    { type: 'node', lat: LAT, lon: LNG },
    { type: 'way', geometry: [{ lat: LAT, lon: LNG }] },
  ] });
  assert.equal(rings.length, 1);
  assert.deepEqual(rings[0][0], [LNG, LAT]);
});

const csvFor = (rows) => ['Country,QuadKey,Url', ...rows.map(([qk, url]) => `"United States",${qk},${url},` )].join('\n');
const gz = (text) => zlib.gzipSync(Buffer.from(text));

test('microsoft provider: index row -> gzipped tile -> labeled structures', async () => {
  const qk = fp.quadkeyFor(LAT, LNG);
  const geojsonl = JSON.stringify({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [square(LAT, LNG)] } });
  const fetch = async (url) => {
    if (String(url).includes('dataset-links.csv')) return { ok: true, text: async () => csvFor([[qk, 'https://tiles.example/tile.geojsonl.gz']]) };
    if (String(url).includes('tile.geojsonl.gz')) return { ok: true, arrayBuffer: async () => gz(geojsonl) };
    throw new Error(`unexpected fetch ${url}`);
  };
  const out = await fp.microsoftStructures(LAT, LNG, fetch);
  assert.equal(out.source, 'microsoft');
  assert.equal(out.structures.length, 1);
  assert.equal(out.structures[0].label, 'A');
  assert.ok(Math.abs(out.structures[0].sqft - 10000) / 10000 < 0.03);
});

test('provider chain: Microsoft first, OpenStreetMap when it has no tile, honest empty when both fail', async () => {
  let overpassCalls = 0;
  const fetch = async (url, opts = {}) => {
    if (String(url).includes('dataset-links.csv')) return { ok: true, text: async () => csvFor([['032000313', 'https://tiles.example/x.gz']]) };
    if (String(url).includes('tiles.example')) return { ok: true, arrayBuffer: async () => gz(JSON.stringify({ geometry: { type: 'Polygon', coordinates: [square(LAT, LNG)] } })) };
    if (String(url).includes('overpass')) {
      overpassCalls += 1;
      const m = decodeURIComponent(String(opts.body || '')).match(/around:\d+,(-?[\d.]+),(-?[\d.]+)/);
      const la = Number(m[1]), ln = Number(m[2]);
      return { ok: true, json: async () => ({ elements: [{ type: 'way', geometry: square(la, ln).map(([lon, lat]) => ({ lat, lon })) }] }) };
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const ms = await fp.footprintsForPoint(LAT, LNG, fetch); // quadkey 032000313 is in the fixture index
  assert.equal(ms.source, 'microsoft');
  assert.equal(overpassCalls, 0); // the fallback is not touched when Microsoft answers
  const osm = await fp.footprintsForPoint(0, 0, fetch); // quadkey 300000000: no Microsoft tile
  assert.equal(osm.source, 'osm');
  assert.equal(osm.structures.length, 1);
  const dead = async (url) => {
    if (String(url).includes('dataset-links.csv')) return { ok: true, text: async () => csvFor([['032000313', 'https://tiles.example/x.gz']]) };
    throw new Error('network down');
  };
  const empty = await fp.footprintsForPoint(0, 0, dead);
  assert.equal(empty.source, '');
  assert.deepEqual(empty.structures, []);
});

test('overlay points: the aerial center is 50/50 and north is up', () => {
  const [center] = fp.overlayPoints([[LNG, LAT]], { lat: LAT, lng: LNG });
  assert.deepEqual(center, { x: 50, y: 50 });
  const [north] = fp.overlayPoints([[LNG, LAT + 0.0005]], { lat: LAT, lng: LNG });
  assert.ok(north.y < 50 && north.x === 50);
});

test('point from overlay: a tapped corner round-trips back to the same lng/lat', () => {
  const spots = [[LNG, LAT], [LNG + 0.0004, LAT + 0.0003], [LNG - 0.0006, LAT - 0.0002], [LNG + 0.0001, LAT - 0.00055]];
  for (const [lo, la] of spots) {
    const [pt] = fp.overlayPoints([[lo, la]], { lat: LAT, lng: LNG });
    const back = fp.pointFromOverlay(pt.x, pt.y, { lat: LAT, lng: LNG });
    assert.ok(Math.abs(back[0] - lo) < 0.00002, `lng drift: ${back[0]} vs ${lo}`);
    assert.ok(Math.abs(back[1] - la) < 0.00002, `lat drift: ${back[1]} vs ${la}`);
  }
  assert.deepEqual(fp.pointFromOverlay(50, 50, { lat: LAT, lng: LNG }).map((n) => Math.round(n * 1e5) / 1e5), [Math.round(LNG * 1e5) / 1e5, Math.round(LAT * 1e5) / 1e5]);
});

test('unrotate point: the tracer rotation turns a corner back to the photo frame', () => {
  // field-measure-image.js rotatePoints on a square frame: a right turn maps [x, y] -> [size - y, x].
  const turn = ([x, y], s = 640) => [s - y, x];
  const p = [123, 456];
  for (const by of [90, 180, 270]) {
    let q = p;
    for (let n = 0; n < by / 90; n++) q = turn(q);
    assert.deepEqual(fp.unrotatePoint(q[0], q[1], by), p, `rotation ${by}`);
  }
  assert.deepEqual(fp.unrotatePoint(p[0], p[1], 0), p);
});

test('address key is stable per rounded coordinate and the tile template is Esri World Imagery', () => {
  assert.equal(fp.addressKeyOf(LAT, LNG), fp.addressKeyOf(LAT + 0.000001, LNG));
  assert.match(fp.ORTHO_TILE_TEMPLATE, /server\.arcgisonline\.com.*World_Imagery.*\{z\}\/\{y\}\/\{x\}/);
  assert.match(fp.ATTRIBUTION.microsoft, /Microsoft/);
});
