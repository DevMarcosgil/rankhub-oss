// Android ARCore scan (mobile/plugins/roomscan/android) -> Sketch rooms, through the same converter
// the iPhone and WebXR paths use. No database. The fixture is emitted by the Kotlin geometry core
// (FixtureMain.kt in the plugin's test sources); expected numbers are hand arithmetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { roomFromScan, floorsFromScan } from '../public/field-roomscan.js';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/scan/android-arcore-floor.json', import.meta.url), 'utf8'));

const areaOf = (vertices) => {
  let area = 0;
  vertices.forEach((p, i) => {
    const q = vertices[(i + 1) % vertices.length];
    area += p[0] * q[1] - q[0] * p[1];
  });
  return Math.abs(area) / 2;
};
const spanOf = (vertices) => {
  const xs = vertices.map((p) => p[0]); const ys = vertices.map((p) => p[1]);
  return [Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
};

test('the Android floor payload converts to both rooms with hand-checked numbers', () => {
  const floor = floorsFromScan(fixture);
  assert.equal(floor.error, undefined);
  assert.equal(floor.rooms.length, 2);

  const [kitchen, bath] = floor.rooms;
  // Kitchen: 4 m x 5 m, ceiling 2.6 m. Inch-rounded: 13.0833 ft x 16.4167 ft, ceiling 8.5 ft.
  assert.equal(kitchen.row.appearance.attrs.name, 'Kitchen');
  assert.equal(kitchen.row.vertices_pt.length, 4);
  assert.equal(kitchen.ceiling_ft, 8.5);
  const [kw, kd] = spanOf(kitchen.row.vertices_pt);
  assert.ok(Math.abs(kw - 13.0833) < 0.01 && Math.abs(kd - 16.4167) < 0.01, `kitchen span ${kw} x ${kd}`);
  const ka = areaOf(kitchen.row.vertices_pt);
  assert.ok(ka > 213 && ka < 217, `kitchen area ${ka} sq ft (exact 20 m2 = 215.28, inch rounding drifts it)`);

  // Bath: L-shape, 24 m2, ceiling 2.44 m = 8.0 ft at inch precision.
  assert.equal(bath.row.appearance.attrs.name, 'Bath');
  assert.equal(bath.row.vertices_pt.length, 6);
  assert.equal(bath.ceiling_ft, 8.0);
  const ba = areaOf(bath.row.vertices_pt);
  assert.ok(ba > 250 && ba < 266, `bath area ${ba} sq ft (exact 24 m2 = 258.33, inch rounding drifts it)`);
});

test('a single Android room converts on the one-room path too', () => {
  const room = roomFromScan(fixture.rooms[0], { id: 'one', name: 'Kitchen' });
  assert.equal(room.error, undefined);
  assert.equal(room.walls, 4);
  assert.equal(room.ceiling_ft, 8.5);
  assert.equal(room.row.appearance.attrs.source, 'scan');
});
