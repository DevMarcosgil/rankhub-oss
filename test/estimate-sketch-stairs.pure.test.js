// Stairways (S6): three types, typed properties, and two quantities that stay empty until someone types them.
// There is no formula for Stair floor area or Stair edge length. A test that only checks a happy
// number would not catch a guessed formula, so these tests also pin the empty case and a case with risers, rise and run.
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stairQuantities, normalizeStairGeometry, areaQuantities, QUANTITY_SOURCES, STAIR_TYPES, STAIR_TYPE_LABELS } from '../src/field/estimating-math.js';
import { stairGeometry, sketchAreas } from '../src/field/sketch-math.js';
import { stairOutline, stairRow, nextStairName } from '../public/field-sketch-shapes.js';
import { quantityStrip } from '../src/field/estimating-labels.js';
import { drawStair } from '../public/field-sketch-draw.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const LABELS = ['Stairway', 'Stairs with a landing and a return', 'Stairs with a landing and a second flight'];

test('the three stairway types use these words and nothing else', () => {
  assert.deepEqual(STAIR_TYPES, ['stairway', 'landing_return', 'landing_second']);
  assert.deepEqual(STAIR_TYPES.map((id) => STAIR_TYPE_LABELS[id]), LABELS);
});

test('empty stair quantities stay null, and a typed 0 stays 0', () => {
  const empty = stairQuantities({});
  assert.equal(empty.FloorSurfaceStairs, null);
  assert.equal(empty.FloorPerimeterStairs, null);
  const zero = stairQuantities({ floor_surface_sf: 0, floor_perimeter_ft: 0 });
  assert.equal(zero.FloorSurfaceStairs, 0);
  assert.equal(zero.FloorPerimeterStairs, 0);
  const typed = stairQuantities({ floor_surface_sf: '42.5', floor_perimeter_ft: 18 });
  assert.equal(typed.FloorSurfaceStairs, 42.5);
  assert.equal(typed.FloorPerimeterStairs, 18);
});

test('risers, rise, run and the plan symbol do not produce a stair quantity', () => {
  const q = stairQuantities({
    risers: 14, rise_ft: 7 / 12, run_ft: 10 / 12, overhang_ft: 0.75, polygon: [[0, 0], [12, 0], [12, 10], [0, 10]],
  });
  assert.equal(q.FloorSurfaceStairs, null);
  assert.equal(q.FloorPerimeterStairs, null);
  assert.ok(!QUANTITY_SOURCES.includes('FloorSurfaceStairs') && !QUANTITY_SOURCES.includes('FloorPerimeterStairs'));
});

test('normalize keeps typed fields and rejects a bad type, a fractional riser count and a negative surface', () => {
  const ok = normalizeStairGeometry({ stair_type: 'landing_return', risers: '13', rise_ft: "9' 6\"", run_ft: 0.833, overhang_ft: '', ceiling_type: '', base_in: 3.5, floor_surface_sf: '', floor_perimeter_ft: null });
  assert.equal(ok.ok, true);
  assert.equal(ok.geometry.risers, 13);
  assert.equal(ok.geometry.rise_ft, 9.5);
  assert.equal(ok.geometry.run_ft, 0.83);
  assert.equal(ok.geometry.overhang_ft, null);
  assert.equal(ok.geometry.ceiling_type, null);
  assert.equal(ok.geometry.base_in, 3.5);
  assert.equal(ok.geometry.floor_surface_sf, null);
  assert.equal(ok.geometry.floor_perimeter_ft, null);
  assert.equal(normalizeStairGeometry({ stair_type: 'spiral' }).ok, false);
  assert.equal(normalizeStairGeometry({ stair_type: 'stairway', risers: 1.5 }).ok, false);
  assert.equal(normalizeStairGeometry({ stair_type: 'stairway', floor_surface_sf: -1 }).ok, false);
});

test('a stair shape becomes an area whose quantities are only the typed ones', () => {
  const outline = stairOutline([10, 10], [22, 20]);
  assert.equal(outline.vertices.length, 4);
  const row = stairRow(outline, { id: 'st1', name: 'Stairway', stair_type: 'stairway' });
  row.appearance.attrs.risers = 14;
  row.appearance.attrs.rise_ft = 7 / 12;
  row.appearance.attrs.run_ft = 10 / 12;
  const areas = sketchAreas('floor', [row]).areas;
  assert.equal(areas.length, 1);
  assert.equal(areas[0].kind, 'stair');
  assert.equal(areas[0].geometry.floor_surface_sf, null);
  assert.equal(areas[0].geometry.floor_perimeter_ft, null);
  assert.equal(areas[0].geometry.polygon.length, 4);
  const q = areaQuantities({ kind: 'stair', geometry: areas[0].geometry });
  assert.deepEqual(q, { FloorSurfaceStairs: null, FloorPerimeterStairs: null });
  const geo = stairGeometry({ ...row, appearance: { ...row.appearance, attrs: { ...row.appearance.attrs, floor_surface_sf: 30, floor_perimeter_ft: '' } } });
  assert.equal(geo.floor_surface_sf, 30);
  assert.equal(geo.floor_perimeter_ft, null);
});

test('the quantities strip shows an empty stair as empty, not as 0', () => {
  const empty = quantityStrip({ kind: 'stair', name: 'Stairway', quantities: { FloorSurfaceStairs: null, FloorPerimeterStairs: null } });
  assert.deepEqual(empty.map((q) => q.label), ['Stair floor area', 'Stair edge length']);
  assert.deepEqual(empty.map((q) => q.value), ['', '']);
  assert.deepEqual(empty.map((q) => q.unit), ['', '']);
  const typed = quantityStrip({ kind: 'stair', quantities: { FloorSurfaceStairs: 12.5, FloorPerimeterStairs: 0 } });
  assert.equal(typed[0].value, 12.5);
  assert.equal(typed[0].unit, 'SF');
  assert.equal(typed[1].value, 0);
  assert.equal(typed[1].unit, 'LF');
});

test('a second stair of the same type gets a distinct name, and the page has the buttons and the quantity boxes', () => {
  assert.equal(nextStairName([{ attrs: { name: 'Stairway' } }], 'Stairway'), 'Stairway 2');
  const ejs = readFileSync(new URL('../views/partials/est-sketch.ejs', import.meta.url), 'utf8');
  assert.ok(ejs.includes('data-sk-stair="<%= s.id %>"'));
  assert.ok(ejs.includes('Stair floor area'));
  assert.ok(ejs.includes('Stair edge length'));
  assert.ok(ejs.includes('Nothing here is calculated'));
  const form = readFileSync(new URL('../views/partials/est-area-form.ejs', import.meta.url), 'utf8');
  assert.ok(form.includes('name="a_stair_type"'));
  assert.ok(form.includes('Stair floor area'));
  assert.ok(form.includes('not calculated'));
});

test('the stair symbol paints its type name and no area number', () => {
  const calls = [];
  const ctx = new Proxy({ measureText: () => ({ width: 10 }) }, { get: (t, k) => (k in t ? t[k] : (...a) => { calls.push([k, ...a]); }) });
  drawStair(ctx, { vertices_pt: [[0, 0], [12, 0], [12, 10], [0, 10]] }, { toScreen: (p) => [p[0] * 10, p[1] * 10], label: 'Stairs with a landing and a return', showNames: true });
  const texts = calls.filter((c) => c[0] === 'fillText').map((c) => c[1]);
  assert.deepEqual(texts, ['Stairs with a landing and a return']);
  assert.ok(!texts.some((t) => String(t).includes('SF') || String(t).includes('0')));
});

test('field_estimate_stair_save is refused until confirm is true', () => {
  const refused = toRestCall('field_estimate_stair_save', { id: 1, revision: 1, stair_type: 'stairway', project: 1 });
  assert.equal(refused.local.isError, true);
  assert.match(refused.local.content[0].text, /confirm_required/);
  const sent = toRestCall('field_estimate_stair_save', { confirm: true, id: 1, revision: 1, stair_type: 'landing_second', floor_surface_sf: 'blank', project: 1 });
  assert.equal(sent.local, undefined);
  assert.equal(sent.body.action, 'stair-save');
  assert.equal(sent.body.params.stair_type, 'landing_second');
  assert.equal(sent.body.params.floor_surface_sf, 'blank');
});
