// test/field.measure-pages.pure.test.js — the pure rules of the Measurements list and the report preview (Roofr parity lane G, rows
// RX-w7-22..27, 29, 33, 34). No database. Totals are read through the shared MEASURE_KEYS, so the same sums hold for a measure on the
// older eleven-key contract and one on the 14-field contract of PR #290: both shapes are fixtures below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { MEASURE_KEYS } from '../src/field/geometry.js';
import {
  MEASURE_TYPES, TYPE_KEYS, typeOfMeasure, typeClause, groupByJob, listCsv, NO_CREDITS_NOTE, previewTiles, summaryTotals, versionChain, mapsUrl, pitchRows, EDITOR_TIPS,
} from '../src/field/measure-pages.js';

const row = (o) => ({ id: 1, job_id: 10, job_code: 'J-10', address: '12 Oak St', customer_name: 'Pat', assignees: 'Sam', source: 'draw', status: 'draft', accuracy: 'unverified', squares: 20, predominant_pitch: '6/12', waste_pct_recommended: 12, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-02T00:00:00Z', image_scaled: false, parent_measure_id: null, ...o });

test('RX-w7-22 type of a measure: image wins, then import, typed, auto, else aerial', () => {
  assert.equal(typeOfMeasure(row({ source: 'draw+lidar' })), 'aerial');
  assert.equal(typeOfMeasure(row({ source: 'draw', image_scaled: true })), 'own');
  assert.equal(typeOfMeasure(row({ source: 'import_gaf' })), 'imported');
  assert.equal(typeOfMeasure(row({ source: 'manual' })), 'typed');
  assert.equal(typeOfMeasure(row({ source: 'auto' })), 'auto');
  assert.deepEqual(TYPE_KEYS, Object.keys(MEASURE_TYPES));
});

test('RX-w7-22 the type filter is constant SQL for a known type and nothing for anything else (must fail: injection text)', () => {
  for (const k of TYPE_KEYS) assert.match(typeClause(k), /^ AND m\./);
  assert.equal(typeClause(''), '');
  assert.equal(typeClause("aerial'; DROP TABLE x;--"), '');
  assert.equal(typeClause(undefined), '');
});

test('RX-w7-22 grouped by job: counts, newest first, type on each line', () => {
  const g = groupByJob([row({ id: 5, job_id: 10, status: 'final' }), row({ id: 4, job_id: 11, job_code: 'J-11', source: 'manual' }), row({ id: 3, job_id: 10 })]);
  assert.equal(g.length, 2);
  assert.deepEqual([g[0].job_id, g[0].count, g[0].final, g[0].newest.id], [10, 2, 1, 5]);
  assert.equal(g[1].measures[0].type, 'typed');
  assert.deepEqual(groupByJob([]), []);
});

test('RX-w7-23 the page says there are no credits to count', () => {
  assert.match(NO_CREDITS_NOTE, /No report credits/);
});

test('RX-w7-24 list CSV: header, one line per measure, formula guard and quotes', () => {
  const csv = listCsv([row({ id: 2, customer_name: '=HYPERLINK("x")', address: '1 Main, Apt 2' })]);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^measure,job,address,customer,assignee,type,status/);
  assert.match(lines[1], /"1 Main, Apt 2"/);
  assert.ok(lines[1].includes("'=HYPERLINK"), 'a cell that starts with = is neutralised');
  assert.equal(listCsv([]).trim().split('\n').length, 1);
});

const T11 = { area_sqft: 2000, squares: 20, eave_ft: 100, rake_ft: 40, ridge_ft: 30, hip_ft: 0, valley_ft: 10, step_ft: 5, wall_ft: 0, transition_ft: 0, parapet_ft: 0 };
const T14 = { ...T11, curb_ft: 12, area_pitched_sqft: 1800, area_flat_sqft: 200, squares_pitched: 18, squares_flat: 2 };

test('RX-w7-25 / 26 tiles: one per report, a Summary tile only with two finished reports', () => {
  const one = previewTiles([{ id: 1, status: 'final', source: 'draw', squares: 20 }], { measure: 1 });
  assert.equal(one.length, 1); assert.equal(one[0].selected, true);
  const two = previewTiles([{ id: 1, status: 'final', source: 'draw' }, { id: 2, status: 'draft', source: 'manual' }, { id: 3, status: 'final', source: 'draw' }], { summary: true });
  assert.equal(two[0].kind, 'summary'); assert.equal(two[0].selected, true); assert.equal(two.length, 4);
  assert.ok(two.slice(1).every((t) => !t.selected));
  assert.equal(previewTiles([{ id: 1, status: 'final' }, { id: 2, status: 'draft' }], {}).some((t) => t.kind === 'summary'), false, 'one finished report is not a summary');
});

test('RX-w7-26 summary sums only finished reports, on the old and the new key contract', () => {
  const old = summaryTotals([{ id: 1, status: 'final', totals: T11 }, { id: 2, status: 'final', totals: T11 }, { id: 3, status: 'draft', totals: T11 }]);
  assert.equal(old.count, 2); assert.equal(old.totals.area_sqft, 4000); assert.equal(old.totals.squares, 40);
  assert.equal(old.totals.curb_ft, undefined, 'a key no report carries is not invented');
  const mixed = summaryTotals([{ id: 1, status: 'final', totals: T11 }, { id: 2, status: 'final', totals: T14 }]);
  assert.equal(mixed.totals.eave_ft, 200); assert.equal(mixed.totals.curb_ft, MEASURE_KEYS.includes('curb_ft') ? 12 : undefined, 'curb_ft sums once the 14-field contract (PR 290) is in; before it the key is not read');
  assert.deepEqual(summaryTotals([]), { count: 0, ids: [], totals: {} });
});

test('RX-w7-27 versions: the chain is every report linked by parent, labelled, with the shown one marked', () => {
  const ms = [{ id: 1, status: 'final', source: 'draw', parent_measure_id: null, revision: 3 }, { id: 2, status: 'draft', source: 'draw', parent_measure_id: 1, revision: 1 }, { id: 3, status: 'final', source: 'draw', parent_measure_id: 2, revision: 1 }, { id: 9, status: 'final', source: 'import_gaf', parent_measure_id: null, revision: 1 }];
  const v = versionChain(ms, 2);
  assert.deepEqual(v.map((x) => x.id), [1, 2, 3]);
  assert.deepEqual(v.map((x) => x.label), ['Original', 'Edited copy of #1', 'Edited copy of #2']);
  assert.deepEqual(v.map((x) => x.current), [false, true, false]);
  assert.equal(versionChain(ms, 9)[0].label, 'Vendor report');
  assert.deepEqual(versionChain(ms, 404), []);
  const loop = versionChain([{ id: 1, parent_measure_id: 2, status: 'draft' }, { id: 2, parent_measure_id: 1, status: 'draft' }], 1);
  assert.ok(loop.length <= 2, 'a bad parent loop ends');
});

test('RX-w7-33 maps link: pin first, address second, nothing when neither (must fail: bad pin)', () => {
  assert.equal(mapsUrl({ lat: 37.7479, lng: -84.2947, address: 'x' }), 'https://www.google.com/maps/search/?api=1&query=37.747900,-84.294700');
  assert.match(mapsUrl({ address: '12 Oak St, Richmond KY' }), /query=12%20Oak%20St%2C%20Richmond%20KY$/);
  assert.match(mapsUrl({ lat: 999, lng: 0, address: 'A' }), /query=A$/);
  assert.equal(mapsUrl({}), '');
  assert.deepEqual(pitchRows([{ pitch: 6, pitch_source: 'lidar', area_sqft: 812.4 }, { area_sqft: 10 }]), [{ n: 1, pitch: 6, source: 'lidar', area_sqft: 812 }, { n: 2, pitch: null, source: 'drawn', area_sqft: 10 }]);
});

test('RX-w7-34 editor tips are our own short wording', () => {
  assert.equal(EDITOR_TIPS.length, 3);
  for (const t of EDITOR_TIPS) { assert.ok(t.body.length > 40 && t.body.length < 400); assert.doesNotMatch(t.body, /roofr/i); }
});

test('the measure list, editor and preview templates compile and carry the lane G controls', () => {
  const read = (f) => fs.readFileSync(new URL(`../views/tools/${f}`, import.meta.url), 'utf8');
  const list = read('field-measure.ejs'); const prev = read('field-measure-preview.ejs');
  assert.doesNotThrow(() => ejs.compile(list));
  assert.doesNotThrow(() => ejs.compile(prev));
  for (const n of ['name="type"', 'g-grouped', 'Export this list (CSV)', 'Assignee', 'Completed', 'g-credits', 'View on Google Maps', 'View pitch', 'Tips for drawing a report', 'data-cmd="align-line"', 'data-cmd="delete-all-lines"', 'data-cmd="crosshair"', 'data-cmd="rotate-left-1"', 'data-cmd="rotate-right-10"']) assert.ok(list.includes(n), n);
  for (const n of ['g-tiles', 'Create new version', 'Choose a template', 'name="template_id"', 'Versions', 'Summary of', 'g-pdf']) assert.ok(prev.includes(n), n);
});

test('the list export route, the type filter and the upload-makes-a-new-report path are in the source', () => {
  const route = fs.readFileSync(new URL('../src/routes/measure.js', import.meta.url), 'utf8');
  assert.match(route, /\/field\/measures\.csv/);
  // Line endings normalized: on a CRLF checkout (or a tree shipped from one) the function ends with "\r\n}\r\n", the lazy
  // match below runs on to the next LF-only brace and the INSERT check fails on the checkout, not on the code.
  const store = fs.readFileSync(new URL('../src/field/measure.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(store, /typeClause\(input\.type\)/);
  const m = /export async function createImageMeasure[\s\S]*?\n}\n/.exec(store);
  assert.ok(m && /INSERT INTO field_measures/.test(m[0]), 'an uploaded image starts a new measure on the same job (same address and customer)');
});

test("plan takeoff: a source=plan measure is its own type with its own constant SQL filter", () => {
  assert.equal(typeOfMeasure(row({ source: "plan" })), "plan");
  assert.equal(typeClause("plan"), " AND m.source='plan'");
  assert.ok(TYPE_KEYS.includes("plan"));
  assert.equal(MEASURE_TYPES.plan, "Plan takeoff from PDF");
});
