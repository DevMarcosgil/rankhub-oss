// test/field.proj.test.js — no database. WGS84 → NAD83 / Kentucky Single Zone (ftUS), EPSG:3089, the CRS of every KyFromAbove
// COPC tile (read from the N113E313 header 2026-10-04). Reference values from proj4js 2.22.0 with the epsg.io definition.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toKySingleZoneFt, crsOf, EPSG_3089_PROJ4, US_FT_PER_M, FE_FT, FN_FT } from '../src/field/proj.js';
import { offsetLngLat } from '../src/field/geometry.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} expected ${b} ± ${tol}, got ${a}`);

test('constants are the published EPSG:3089 values', () => {
  assert.equal(EPSG_3089_PROJ4, '+proj=lcc +lat_0=36.3333333333333 +lon_0=-85.75 +lat_1=37.0833333333333 +lat_2=38.6666666666667 +x_0=1500000 +y_0=999999.999898399 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=us-ft +no_defs +type=crs');
  near(US_FT_PER_M, 3.28083333333, 1e-10); assert.equal(FE_FT, 4921250); assert.equal(FN_FT, 3280833.333);
});

test('forward projection matches proj4js to 0.02 ft at Richmond, Lexington and the test origin', () => {
  const r = toKySingleZoneFt(-84.2947, 37.7479); near(r[0], 5341990.121, 0.02, 'Richmond E'); near(r[1], 3799178.421, 0.02, 'Richmond N');
  const l = toKySingleZoneFt(-84.4947, 38.0406); near(l[0], 5282738.541, 0.02, 'Lexington E'); near(l[1], 3904907.010, 0.02, 'Lexington N');
  const o = toKySingleZoneFt(-84.29, 37.75); near(o[0], 5343336.860, 0.02); near(o[1], 3799964.186, 0.02);
  // The Richmond point lies inside the N113E313 LAS header bounds (X 5,340,000–5,345,000; Y 3,795,000–3,800,000 ftUS).
  assert.ok(r[0] > 5340000 && r[0] < 5345000 && r[1] > 3795000 && r[1] < 3800000);
  // The tile centre, inverse-projected by proj4js, lands back on the centre.
  const c = toKySingleZoneFt(-84.29302729, 37.74326908); near(c[0], 5342500, 0.1, 'centre E'); near(c[1], 3797500, 0.1, 'centre N');
});

test('a 40 ft east step is 40 ft in the projected frame (grid scale between the standard parallels is within 1e-4)', () => {
  const a = toKySingleZoneFt(-84.29, 37.75), b = toKySingleZoneFt(...offsetLngLat([-84.29, 37.75], 40, 0));
  near(Math.hypot(b[0] - a[0], b[1] - a[1]), 40, 0.02);
  const c = toKySingleZoneFt(...offsetLngLat([-84.29, 37.75], 0, 30));
  near(Math.hypot(c[0] - a[0], c[1] - a[1]), 30, 0.02);
});

test('crsOf recognises the KyFromAbove compound WKT and refuses others (fixture that must fail)', () => {
  const ky = 'COMPD_CS["NAD83 / Kentucky Single Zone (ftUS) + NAVD88 height (ftUS) - Geoid12B (ftUS)",PROJCS["NAD83 / Kentucky Single Zone (ftUS)",GEOGCS["NAD83",DATUM["North_American_Datum_1983",SPHEROID["GRS 1980",6378137,298.257222101,AUTHORITY["EPSG","7019"]]]],PROJECTION["Lambert_Conformal_Conic_2SP"],UNIT["US survey foot",0.304800609601219,AUTHORITY["EPSG","9003"]],AXIS["X",EAST],AXIS["Y",NORTH],AUTHORITY["EPSG","3089"]],VERT_CS["NAVD88 height (ftUS)"]]';
  assert.equal(crsOf(ky), 'EPSG:3089');
  assert.equal(crsOf('PROJCS["WGS 84 / Pseudo-Mercator",AUTHORITY["EPSG","3857"]]'), null);
  assert.equal(crsOf(''), null); assert.equal(crsOf(undefined), null);
});
