// The facet list and the totals/waste tables live in public/field-measure-panels.js: the editor module stayed over its
// 600-line budget after the G6/G7 panels (est2 CI run on main ebe9f72, 604 lines), so the two renderers that only need
// the page's element helpers moved out. Pure: a tiny DOM stand-in is enough to see the rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { initPanels } from '../public/field-measure-panels.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

// Minimal element stand-in: tag, attrs, children; replaceChildren swaps the children.
const node = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat(), replaceChildren(...k) { this.kids = k; }, append(...k) { this.kids.push(...k); } });
const el = (tag, attrs = {}, ...kids) => node(tag, attrs, ...kids);
const text = (n) => (typeof n === 'string' ? n : (n.kids || []).map(text).join(''));

test('field-measure.js imports the panels module and stays within 600 lines; the module serves the facet list and totals', () => {
  const page = read('../public/field-measure.js');
  assert.match(page, /import \{ initPanels \} from '\.\/field-measure-panels\.js'/);
  assert.ok(page.split('\n').length <= 600, `${page.split('\n').length} lines`);
  assert.match(page, /panels\.renderFacets\(/); assert.match(page, /panels\.renderTotals\(/);
  assert.doesNotMatch(page, /^function renderFacets\(/m); assert.doesNotMatch(page, /^function renderTotals\(/m);
  const mod = read('../public/field-measure-panels.js');
  assert.doesNotMatch(mod, /https?:\/\//); assert.doesNotMatch(mod, /#[0-9a-f]{3,6}\b/i, 'tokens only, no hex colours');
});

test('renderFacets numbers facets as in the report whatever layer is shown; renderTotals writes one row per measure key', () => {
  const doc = { 'measure-facets': node('ol'), 'measure-totals': node('tbody'), 'measure-waste': node('tbody') };
  const $ = (id) => doc[id];
  const x = { read_only: false, limits: { pitch_min: 0, pitch_max: 18 }, measure_keys: ['area_sqft', 'eave_ft'], labels: { area_sqft: 'Roof area (sq ft)' } };
  const state = { selectedFacet: 'b' };
  const fmt = (n, d = 2) => Number(n || 0).toFixed(d);
  const panels = initPanels({ state, x, el, fmt, $ });
  const a = { id: 'a', pitch: 4, pitch_source: 'drawn', area_sqft: 100, structure: '' }, b = { id: 'b', pitch: 6, pitch_source: 'drawn', area_sqft: 200, structure: 'Garage' };
  panels.renderFacets([b], [a, b]);
  assert.equal(doc['measure-facets'].kids.length, 1);
  assert.match(text(doc['measure-facets'].kids[0]), /^Facet 2 /, 'numbered as in the whole report, not as 1 on its layer');
  assert.equal(doc['measure-facets'].kids[0].attrs['aria-current'], 'true');
  panels.renderFacets([], [a, b]);
  assert.equal(text(doc['measure-facets'].kids[0]), 'No facets on this layer.');
  panels.renderTotals({ area_sqft: 1234.5, eave_ft: 10, predominant_pitch: '6/12', waste: [{ pct: 0, area_sqft: 1234.5, squares: 12.35 }, { pct: 10, recommended: true, area_sqft: 1358, squares: 13.58 }] });
  assert.equal(doc['measure-totals'].kids.length, 3);
  assert.equal(text(doc['measure-totals'].kids[0]), 'Roof area (sq ft)1235');
  assert.equal(doc['measure-waste'].kids[1].attrs.class, 'roofr-recommended');
});
