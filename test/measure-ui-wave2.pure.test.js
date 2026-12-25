// test/measure-ui-wave2.pure.test.js — Roofr side-by-side wave 2 (2026-10-31, gap rows G4 / G5 / G8 of the private LOG):
// decimal-feet labels behind an ft/in toggle, Reset view / Zoom in / Zoom out on the map toolbar, a Dormer flag per facet,
// and Roofr's edge names. No database, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as G from '../public/field-geometry.js';
import { lengthText, edgeLabels } from '../public/field-labels.js';
import { TOOL_COMMANDS } from '../public/field-measure-tools.js';

const O = [-84.29, 37.75];
const P = (e, n) => G.offsetLngLat(O, e, n);
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('G8 units: lengthText prints ft-in by default and decimal feet when units is ft', () => {
  assert.equal(lengthText(25.49), '25ft 6in');
  assert.equal(lengthText(25.49, 'ftin'), '25ft 6in');
  assert.equal(lengthText(25.49, 'ft'), '25.5 ft');
  assert.equal(lengthText(40, 'ft'), '40.0 ft');
  assert.equal(lengthText(null, 'ft'), '');
});

test('G8 units: edgeLabels takes the units option and every label follows it', () => {
  const east = { id: 'e', a: O, b: P(40, 0), type: 'eave', length_ft: 40 };
  const diag = { id: 'd', a: O, b: P(10, 10), type: 'hip', length_ft: 14.14 };
  assert.deepEqual(edgeLabels([east, diag]).map((l) => l.text), ['40ft', '14ft 2in']);
  assert.deepEqual(edgeLabels([east, diag], { units: 'ft' }).map((l) => l.text), ['40.0 ft', '14.1 ft']);
});

test('G8 toolbar: reset view, zoom in, zoom out and the units toggle are commands the page wires', () => {
  for (const c of ['reset-view', 'zoom-in', 'zoom-out', 'units']) assert.ok(TOOL_COMMANDS.includes(c), c);
  const view = read('../views/tools/field-measure.ejs');
  for (const c of ['reset-view', 'zoom-in', 'zoom-out', 'units']) assert.ok(view.includes(`data-cmd="${c}"`), `button ${c}`);
  const page = read('../public/field-measure.js');
  assert.match(page, /resetView/, 'the editor hands resetView to the tools');
  assert.match(page, /units: state\.units/, 'labels follow state.units');
  const lines = read('../public/field-measure-lines.js');
  assert.match(lines, /units: state\.units/, 'line labels follow state.units too');
});

test('G5 Dormer: facetsOf keeps dormer only when true, next to two_story and two_layer', async () => {
  const M = await import('../src/field/measure.js');
  const ring = [P(0, 10), P(20, 10), P(20, 0), P(0, 0)];
  const [a, b, c] = M.facetsOf([
    { id: 'a', ring, pitch: 6, dormer: true },
    { id: 'b', ring, pitch: 6, dormer: false },
    { id: 'c', ring, pitch: 6, dormer: 'on', two_story: true },
  ]);
  assert.equal(a.dormer, true);
  assert.equal('dormer' in b, false, 'false is not stored');
  assert.equal(c.dormer, true); assert.equal(c.two_story, true);
  const panels = read('../public/field-measure-panels.js'); // the facet list moved out of the editor (600-line budget)
  assert.match(panels, /data-dormer/, 'the facet list has the Dormer tick box');
  assert.match(read('../public/field-measure.js'), /dormer/, 'the editor stores the tick');
});

test('G4 edge names match Roofr: Parapet wall, the flashings and Transition', async () => {
  const { EDGE_LABEL } = await import('../src/field/pdf.js');
  assert.equal(EDGE_LABEL.parapet, 'Parapet wall');
  assert.equal(EDGE_LABEL.step, 'Step flashing');
  assert.equal(EDGE_LABEL.wall, 'Wall flashing');
  assert.equal(EDGE_LABEL.curb, 'Curb flashing');
  assert.equal(EDGE_LABEL.transition, 'Transition');
});
