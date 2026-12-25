// test/field.measure-pages.align.test.js — the editor tools of lane G (RX-w7-31 / 32): Align to line, the 1 and 10 degree steps and
// the page wiring. Pure geometry, no map, no database. Corners are [lng, lat] near Richmond, KY.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { alignRingToLine, bearingDeg, turnToParallel, ROTATE_STEPS } from '../public/field-measure-tools.js';
import { planAreaSqft, centroid, offsetLngLat } from '../public/field-geometry.js';

const O = [-84.2947, 37.7479];
const at = (eastFt, northFt) => offsetLngLat(O, eastFt, northFt);
const RECT = [at(0, 0), at(40, 0), at(40, 25), at(0, 25)]; // a 40 x 25 ft rectangle, edges run due east / north

const norm180 = (d) => ((d % 180) + 180) % 180;

test('bearings: due north is 0, due east is 90, and a turn to parallel is the short way round', () => {
  assert.ok(Math.abs(bearingDeg(O, at(0, 0), at(0, 50))) < 0.01);
  assert.ok(Math.abs(bearingDeg(O, at(0, 0), at(50, 0)) - 90) < 0.01);
  assert.equal(turnToParallel(0, 10), 10);
  assert.equal(turnToParallel(10, 0), -10);
  assert.equal(turnToParallel(5, 175), -10);   // 175 degrees and 355 are the same line as -5; the short turn is -10
  assert.equal(turnToParallel(0, 180), 0);
});

test('RX-w7-32 Align to line: an edge of the facet ends up parallel to the line and the area is unchanged', () => {
  for (const want of [12, 33, 77, 135, -20]) {
    const line = [at(0, 0), at(100 * Math.sin(want * Math.PI / 180), 100 * Math.cos(want * Math.PI / 180))];
    const out = alignRingToLine(RECT, line[0], line[1]);
    assert.ok(out, `aligned for ${want}`);
    const o = centroid(out.ring);
    const e = bearingDeg(o, out.ring[out.edge], out.ring[(out.edge + 1) % out.ring.length]);
    const diff = Math.abs(norm180(e) - norm180(want)); const d = Math.min(diff, 180 - diff);
    assert.ok(d < 0.05, `edge bearing ${e} vs line ${want}`);
    assert.ok(Math.abs(planAreaSqft(out.ring) - planAreaSqft(RECT)) < 0.5, 'turning does not change the plan area');
  }
});

test('RX-w7-32 Align to line leaves a facet that already runs along the line as it is, and picks the nearest edge (a turn of 45 degrees or less)', () => {
  const same = alignRingToLine(RECT, at(0, 0), at(0, 90));
  assert.equal(same.deg, 0);
  const out = alignRingToLine(RECT, at(0, 0), at(60, 60));
  assert.ok(Math.abs(out.deg) <= 45.0001);
});

test('Align to line refuses what it cannot use (fixtures that must fail)', () => {
  assert.equal(alignRingToLine(RECT, at(1, 1), at(1, 1)), null);          // a line of no length
  assert.equal(alignRingToLine([at(0, 0), at(5, 5)], at(0, 0), at(9, 0)), null); // not a facet
  assert.equal(alignRingToLine(RECT, null, at(1, 1)), null);
});

test('RX-w7-31 the rotate steps are 1 and 10 degrees, and the page wires them', () => {
  assert.deepEqual(ROTATE_STEPS, [1, 10]);
  const page = fs.readFileSync(new URL('../public/field-measure.js', import.meta.url), 'utf8');
  assert.match(page, /import \{[^}]*\bwire as wireTools\b[^}]*\} from '\.\/field-measure-tools\.js'/);
  assert.match(page, /state\.tools = wireTools\(/);
  assert.match(page, /state\.tools\?\.handle\(b\.dataset\.cmd, b\)/);
  const tools = fs.readFileSync(new URL('../public/field-measure-tools.js', import.meta.url), 'utf8');
  for (const cmd of ["'crosshair'", "'numbers'", "'align-line'", "'delete-all-lines'"]) assert.ok(tools.includes(cmd), cmd);
  assert.match(tools, /Press the button again to confirm/, 'Delete all lines asks twice');
});
