// test/measure-ui-wave4.pure.test.js — Roofr side-by-side wave 4 (2026-10-31, gap row G7 of the private LOG): Roofr's layer
// list (All layers / A / B) hides every other layer while you draw one roof over another. RankHub's layer is the facet's
// structure (blank = Main): a Layer picker in the Facets panel shows one structure on the map, or all of them.
// No database, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { structureNames, layerFacets } from '../public/field-geometry.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const facets = [
  { id: 'a', structure: '' },
  { id: 'b', structure: 'Garage' },
  { id: 'c', structure: 'House' },
  { id: 'd' },
  { id: 'e', structure: 'Garage' },
];

test('G7 layers: structureNames lists Main first, then every structure once, alphabetically', () => {
  assert.deepEqual(structureNames(facets), ['', 'Garage', 'House']);
  assert.deepEqual(structureNames([]), ['']);
  assert.deepEqual(structureNames(null), ['']);
});

test('G7 layers: layerFacets keeps one structure, "*" keeps all, blank means Main (a facet with no structure is Main)', () => {
  assert.deepEqual(layerFacets(facets, '*').map((f) => f.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(layerFacets(facets, undefined).map((f) => f.id), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(layerFacets(facets, 'Garage').map((f) => f.id), ['b', 'e']);
  assert.deepEqual(layerFacets(facets, '').map((f) => f.id), ['a', 'd']);
  assert.deepEqual(layerFacets(facets, 'Barn'), []);
});

test('G7 layers: the page has the Layer picker and the map, list, labels and hit-tests follow it', () => {
  const view = read('../views/tools/field-measure.ejs');
  assert.ok(view.includes('id="measure-layer"'), 'layer picker');
  const page = read('../public/field-measure.js');
  assert.match(page, /layerFacets\(/, 'the editor filters through layerFacets');
  assert.match(page, /function visible\(/, 'a visible() view of the computed facets and edges');
  assert.match(page, /'measure-layer'/, 'the picker is wired');
  const lines = read('../public/field-measure-lines.js');
  assert.match(lines, /visible\(\)/, 'the line module labels and hit-tests the visible layer only');
});
