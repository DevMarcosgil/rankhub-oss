// test/measure-help-center.pure.test.js — Roofr help-center parity rows HC-04, HC-08a, HC-08b and HC-08c
// (docs/re/roofr/help-center-2026-10-31.md): whole-foot edge labels on the PDF diagram that are dropped when they do not fit,
// Delete pitch / Delete all pitches, the half-drawn line coloured by its angle, and a Delete facet toolbar button.
// No database, no browser: geometry, the panel renderer on a stand-in DOM, the toolbar module with a stub document, and the PDF
// bytes read back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { PDFDocument, PDFArray, PDFName } from '@cantoo/pdf-lib';
import * as G from '../public/field-geometry.js';
import { rubberColor } from '../public/field-lines.js';
import { TOOL_COMMANDS, wire } from '../public/field-measure-tools.js';
import { initPanels } from '../public/field-measure-panels.js';
import { diagramEdgeLabels } from '../src/field/pdf-labels.js';
import * as M from '../src/field/measure.js';
import * as P from '../src/field/pdf.js';
import { pinOf } from '../src/field/jobs-org.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const O = [-84.29, 37.75];
const pt = (e, n) => G.offsetLngLat(O, e, n);

// ---------- HC-08a: Delete pitch / Delete all pitches ----------
test('HC-08a clearPitch: Delete pitch sets the named facets to 0/12, drawn and unlocked; Delete all pitches skips locked facets', () => {
  const facets = [
    { id: 'a', pitch: 6, pitch_source: 'lidar', lidar: { rms_ft: 0.1 }, pitch_drawn: 5, pitch_locked: true },
    { id: 'b', pitch: 8, pitch_source: 'drawn', pitch_locked: false },
    { id: 'c', pitch: 4, pitch_source: 'drawn', pitch_locked: true },
  ];
  const one = G.clearPitch(facets, ['a']);
  assert.deepEqual(one[0], { id: 'a', pitch: 0, pitch_source: 'drawn', lidar: null, pitch_drawn: null, pitch_locked: false });
  assert.equal(one[1], facets[1]); assert.equal(one[2], facets[2]);
  const all = G.clearPitch(facets);
  assert.equal(all[0].pitch, 6, 'a locked facet keeps its pitch');
  assert.equal(all[1].pitch, 0); assert.equal(all[1].pitch_source, 'drawn');
  assert.equal(all[2].pitch, 4, 'a locked facet keeps its pitch');
  assert.equal(facets[1].pitch, 8, 'the input is not changed');
});

const node = (tag, attrs = {}, ...kids) => ({ tag, attrs, kids: kids.flat(), replaceChildren(...k) { this.kids = k; }, append(...k) { this.kids.push(...k); } });
const el = (tag, attrs = {}, ...kids) => node(tag, attrs, ...kids);
const buttons = (n) => (n.tag === 'button' ? [n] : []).concat(...(n.kids || []).filter((k) => typeof k !== 'string').map(buttons));

test('HC-08a panel: a facet with a pitch gets a Delete pitch button; a 0/12 facet and a read-only page do not', () => {
  const doc = { 'measure-facets': node('ol') };
  const $ = (id) => doc[id];
  const x = { read_only: false, limits: { pitch_min: 0, pitch_max: 18 }, measure_keys: [], labels: {} };
  const panels = initPanels({ state: { selectedFacet: null }, x, el, fmt: (v) => String(v), $ });
  const list = [{ id: 'a', pitch: 6, pitch_source: 'drawn', area_sqft: 100 }, { id: 'b', pitch: 0, pitch_source: 'drawn', area_sqft: 50 }];
  panels.renderFacets(list);
  const acts = (li) => buttons(li).map((b) => b.attrs['data-act']);
  assert.ok(acts(doc['measure-facets'].kids[0]).includes('delete-pitch'), 'facet a');
  assert.ok(!acts(doc['measure-facets'].kids[1]).includes('delete-pitch'), 'facet b is already 0/12');
  const ro = initPanels({ state: { selectedFacet: null }, x: { ...x, read_only: true }, el, fmt: (v) => String(v), $ });
  ro.renderFacets(list);
  assert.equal(buttons(doc['measure-facets'].kids[0]).length, 0, 'read only: no buttons');
});

test('HC-08a / HC-08c toolbar: Delete all pitches and Delete facet are commands the page wires; the facet list routes delete-pitch', () => {
  for (const c of ['delete-pitches', 'delete-facet']) assert.ok(TOOL_COMMANDS.includes(c), c);
  const view = read('../views/tools/field-measure.ejs');
  for (const c of ['delete-pitches', 'delete-facet']) assert.ok(view.includes(`data-cmd="${c}"`), `button ${c}`);
  const page = read('../public/field-measure.js');
  assert.match(page, /wireTools\(\{[^}]*facetCmd/, 'the tools module can delete the selected facet');
  assert.match(page, /'delete-pitch'/, 'the facet list button reaches facetCmd');
  assert.match(page, /clearPitch/, 'the page clears a pitch through the shared helper');
});

test('HC-08a / HC-08c toolbar: handle() clears every unlocked pitch, and deletes the selected facet or asks for one', () => {
  globalThis.document = { querySelector: () => null };
  const calls = [];
  const state = { facets: [{ id: 'a', pitch: 6, pitch_source: 'drawn', pitch_locked: false }, { id: 'b', pitch: 7, pitch_source: 'drawn', pitch_locked: true }], lines: [], selectedFacet: null, units: 'ftin' };
  const ctx = { state, map: null, msg: (t, bad) => calls.push(['msg', t, !!bad]), commit: () => calls.push(['commit']), render: () => calls.push(['render']), rotate: () => {}, byId: (id) => state.facets.find((f) => f.id === id), facetCmd: (act, id) => calls.push(['facet', act, id]) };
  const tools = wire(ctx);
  assert.equal(tools.handle('delete-pitches', null), true);
  assert.equal(state.facets[0].pitch, 0); assert.equal(state.facets[1].pitch, 7, 'locked');
  assert.ok(calls.some((c) => c[0] === 'commit'), 'committed (undo can bring the pitches back)');
  calls.length = 0;
  assert.equal(tools.handle('delete-facet', null), true);
  assert.deepEqual(calls, [['msg', 'Pick a facet first: click it on the map or in the list.', true]]);
  calls.length = 0;
  state.selectedFacet = 'b';
  assert.equal(tools.handle('delete-facet', null), true);
  assert.deepEqual(calls, [['facet', 'delete', 'b']]);
  delete globalThis.document;
});

// ---------- HC-08b: the half-drawn line's colour follows its angle ----------
test('HC-08b rubberColor: square to the line it continues = the untagged colour, on an angle = the angled token, a first line = untagged', () => {
  const pal = { untagged: 'white', angled: 'yellow' };
  const lines = [{ id: 'l1', a: pt(0, 0), b: pt(30, 0) }];
  assert.equal(rubberColor(lines, pt(30, 0), pt(30, 20), pal), 'white', '90 degrees');
  assert.equal(rubberColor(lines, pt(30, 0), pt(30.3, 20), pal), 'white', 'within the tolerance (0.9 degrees off)');
  assert.equal(rubberColor(lines, pt(30, 0), pt(45, 20), pal), 'yellow', '53 degrees');
  assert.equal(rubberColor(lines, pt(30, 0), pt(60, 0), pal), 'white', 'straight on counts as square');
  assert.equal(rubberColor(lines, pt(0, 0), pt(0, -10), pal), 'white', 'continuing from the other end of the line');
  assert.equal(rubberColor([], pt(0, 0), pt(10, 10), pal), 'white', 'nothing to be square to');
  assert.equal(rubberColor(lines, pt(30, 0), pt(30, 0), pal), 'white', 'zero-length rubber');
  const mod = read('../public/field-measure-lines.js');
  assert.match(mod, /rubberColor\(/, 'the line module colours the rubber by angle');
  assert.match(read('../public/field-measure.js'), /angled: token\('--roofr-angled'\)/, 'the page hands the angled token to the line module');
  assert.match(read('../public/skin-field.css'), /--roofr-angled:/, 'the token exists');
});

// ---------- HC-04: PDF diagram edge labels ----------
test('HC-04 diagramEdgeLabels: whole feet on every edge, centred on the edge and dropped when wider than the drawn edge', () => {
  const edges = [
    { id: 'e1', a: pt(0, 0), b: pt(40, 0), length_ft: 40.49, type: 'eave' },
    { id: 'e2', a: pt(40, 0), b: pt(40, 2.4), length_ft: 2.4, type: 'rake' },
    { id: 'e3', a: pt(0, 0), b: pt(0, 25.5), length_ft: 25.5, type: 'rake' },
  ];
  const project = (p) => { const [e, n] = G.enuFeet(O, p); return [100 + e * 2, 100 + n * 2]; };
  const labels = diagramEdgeLabels(edges, { project, textWidth: (s) => s.length * 4, size: 7 });
  assert.deepEqual(labels.map((l) => l.text), ['40 ft', '26 ft'], 'e2 (4.8 pt drawn, 16 pt text) is dropped; 40.49 rounds down, 25.5 rounds up');
  const [a, b] = labels;
  assert.equal(a.id, 'e1');
  assert.ok(Math.abs(a.x - (140 - 10)) < 0.01 && a.y > 100 && a.y < 106, `centred above the edge: ${a.x}, ${a.y}`);
  assert.equal(a.deg, 0);
  assert.equal(b.deg, 90, 'a north-south edge reads upward');
});

const hex = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();
async function pageText(buf, i) {
  const d = await PDFDocument.load(buf); const page = d.getPage(i); const c = page.node.Contents();
  const refs = c instanceof PDFArray ? c.asArray() : [c];
  return refs.map((ref) => { const s = d.context.lookup(ref); const raw = Buffer.from(s.contents); return (String(s.dict.get(PDFName.of('Filter')) || '').includes('FlateDecode') ? zlib.inflateSync(raw) : raw).toString('latin1'); }).join('\n');
}
test('HC-04 report: the diagram page carries the whole-foot edge lengths', async () => {
  const S = { id: 'f1e2d3c4-0000-4000-8000-000000000001', ring: [pt(0, 15), pt(40, 15), pt(40, 0), O], pitch: 6, pitch_source: 'drawn' };
  const N = { id: 'f1e2d3c4-0000-4000-8000-000000000002', ring: [pt(0, 30), pt(40, 30), pt(40, 15), pt(0, 15)], pitch: 6, pitch_source: 'drawn' };
  const facets = M.facetsOf([S, N]);
  const r = M.recompute(facets, {});
  const m = { id: 7, job_id: 3, job: { job_code: '26-07-Test' }, source: 'draw', status: 'final', accuracy: 'unverified', imagery_id: M.IMAGERY_ID, imagery_date: null, ...r, drive_file_id: null, updated_at: '2026-10-31T00:00:00Z' };
  const buf = await P.measureReportPdf(m, { business: { name: 'Example Roofing' }, pages: ['cover', 'diagram'] });
  const p1 = await pageText(buf, 1);
  assert.ok(p1.includes(hex('40 ft')), 'the 40 ft eave is labelled');
  assert.ok(p1.includes(hex('15 ft')) || p1.includes(hex('17 ft')), 'the rakes are labelled (plan 15 ft; sloped 17 ft at 6/12)');
});

// ---------- HC-06: a pin at job create (manual address is the Address box; the pin is typed, pasted or from the phone) ----------
test('HC-06 pinOf: a pasted "lat, lng" pin on the new-job form is a manual pin; blank is none; nonsense is a 400', () => {
  assert.deepEqual(pinOf({ pin: '37.75, -84.29' }), { lat: 37.75, lng: -84.29 });
  assert.deepEqual(pinOf({ pin: ' 37.750001  -84.290001 ' }), { lat: 37.750001, lng: -84.290001 }, 'a space works as well as a comma');
  assert.deepEqual(pinOf({ pin: '37.75, -84.29', lat: '38', lng: '-85' }), { lat: 38, lng: -85 }, 'explicit lat/lng fields win (Use my location)');
  assert.equal(pinOf({ pin: '' }), null);
  assert.equal(pinOf({}), null);
  assert.throws(() => pinOf({ pin: 'Richmond KY' }), /latitude/i, 'an address in the pin box is refused, not geocoded');
  assert.throws(() => pinOf({ pin: '95, 10' }), /latitude/i);
});

test('HC-06 new-job form: an Address box, Use my location and a Pin box that fills the hidden lat/lng', () => {
  const view = read('../views/tools/field-board.ejs');
  const form = view.slice(view.indexOf('id="new-job"'), view.indexOf('id="new-job-from-template"'));
  assert.match(form, /name="address"/, 'manual address');
  assert.match(form, /data-use-location/, 'phone location');
  assert.match(form, /name="pin"/, 'typed or pasted pin');
  assert.match(form, /name="lat"/); assert.match(form, /name="lng"/);
});

// ---------- HC-09a: layers in the uploaded-image tracer ----------
test('HC-09a tracer layers: a layer select on the tracer, the module filters by structure and new facets land on the picked layer', () => {
  const view = read('../views/tools/field-measure.ejs');
  const tracer = view.slice(view.indexOf('r13-image-measure'), view.indexOf('lane4-imported'));
  assert.match(tracer, /id="img-layer"/, 'the layer select');
  const mod = read('../public/field-measure-image.js');
  assert.match(mod, /import \{[^}]*\blayerFacets\b[^}]*\} from '\.\/field-geometry\.js'/, 'the shared layer filter');
  assert.match(mod, /import \{[^}]*\bstructureNames\b[^}]*\} from '\.\/field-geometry\.js'/, 'the shared structure list');
  assert.match(mod, /layerFacets\(state\.facets, state\.layer\)/, 'the list and the drawing use the picked layer');
  assert.match(mod, /structure: state\.layer === '\*' \? '' : state\.layer/, 'a new facet belongs to the picked layer');
  assert.deepEqual(G.layerFacets([{ id: 1, structure: 'Garage' }, { id: 2, structure: '' }], 'Garage').map((f) => f.id), [1]);
});

// ---------- HC-10: the editor on a phone ----------
test('HC-10 phone: a 390 px touch test exists for the editor, touch targets are 44 px and the layout stacks under 900 px', () => {
  const phone = read('./measure-lines-touch.phone.test.js');
  assert.match(phone, /width: 390/); assert.match(phone, /scrollWidth > 390/);
  const css = read('../public/skin-field.css');
  assert.match(css, /@media \(pointer: coarse\), \(max-width: 700px\) \{\s*\.roofr-measure-tools[^}]*min-height: 44px/);
  assert.match(css, /@media \(max-width: 900px\) \{ \.roofr-measure \{ grid-template-columns: 1fr; \}/);
  assert.match(css, /\.roofr-measure-tools \{[^}]*position: sticky/, 'the tool bar stays on screen while the map scrolls (Roofr: a tool drawer)');
});
