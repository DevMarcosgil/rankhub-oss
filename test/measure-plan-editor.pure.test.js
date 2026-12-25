// test/measure-plan-editor.pure.test.js - the plan takeoff editor's pure reducer (no DOM, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPlanState, reduce, serializePage, parseLengthText, markupMetrics, planTotals, sheetTotals, pageViewports, draftPayload, valueText, actionResult } from '../public/field-plan-state.js';

let n = 0;
const idgen = () => `id${++n}`;
// 100 x 50 pt sheet, 0.5 ft per pt (so 100 pt = 50 ft).
const PAGE = { id: 7, page_no: 1, status: 'ready', crop_box: [0, 0, 100, 50], width_pt: 100, height_pt: 50, rotation: 0, raster_px_per_pt: 2, scale: { ft_per_pt: 0.5, ratio_text: '1 in = 36 ft' } };
const data = (over = {}) => ({ measure: { id: 3, revision: 4 }, pages: [PAGE], markups: [], csrf: 'x', job_id: 1, project: 'p', ...over });
const fresh = (over) => createPlanState(data(over), { idgen });
const run = (s, ...actions) => actions.reduce((st, a) => reduce(st, a), s);
const live = (s, pageId = 7) => s.markups.filter((m) => m.page_id === pageId);

test('createPlanState: first ready page, revision, units default, tool select', () => {
  const s = fresh();
  assert.equal(s.pageId, 7);
  assert.equal(s.revision, 4);
  assert.equal(s.units, 'ftin');
  assert.equal(s.tool, 'select');
  assert.equal(s.dirty, false);
  assert.deepEqual(s.markups, []);
});

test('area: three add-point then close-shape gives one closed area with 3 vertices in pt', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [40, 0] }, { type: 'add-point', pt: [40, 20] }, { type: 'close-shape' });
  const ms = live(s);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].type, 'area');
  assert.deepEqual(ms[0].vertices_pt, [[0, 0], [40, 0], [40, 20]]);
  assert.equal(ms[0].closed, true);
  assert.equal(ms[0].vertex_ids.length, 3);
  assert.equal(ms[0].seg_tags.length, 3);
  assert.equal(s.drawing, null);
  assert.equal(s.dirty, true);
});

test('undo-point removes the last vertex and its id; the last undo drops the empty markup', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [10, 0] });
  s = reduce(s, { type: 'undo-point' });
  assert.deepEqual(live(s)[0].vertices_pt, [[0, 0]]);
  assert.equal(live(s)[0].vertex_ids.length, 1);
  assert.equal(live(s)[0].seg_tags.length, 0);
  s = reduce(s, { type: 'undo-point' });
  assert.equal(live(s).length, 0);
  assert.equal(s.drawing, null);
});

test('count: each add-point adds one marker and never closes', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [5, 5] }, { type: 'add-point', pt: [9, 9] }, { type: 'add-point', pt: [12, 3] });
  const m = live(s)[0];
  assert.equal(m.type, 'count');
  assert.equal(m.vertices_pt.length, 3);
  assert.equal(m.closed, false);
  assert.equal(s.drawing, m.id);
  assert.equal(markupMetrics(m, 0.5).count, 3);
});

test('length of 40 ft: ft-in text flips to decimal ft when units change', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [80, 0] }, { type: 'close-shape' });
  const m = live(s)[0];
  assert.equal(markupMetrics(m, 0.5).ft, 40);
  assert.equal(valueText(m, 0.5, s.units), `40ft`);
  s = reduce(s, { type: 'set-units', units: 'ft' });
  assert.equal(s.units, 'ft');
  assert.equal(valueText(m, 0.5, s.units), '40.0 ft');
});

test('area value is whole square feet', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [40, 0] }, { type: 'add-point', pt: [40, 20] }, { type: 'add-point', pt: [0, 20] }, { type: 'close-shape' });
  const m = live(s)[0];
  assert.equal(valueText(m, 0.5, s.units), '200 sq ft');
});

test('close-shape drops an area with fewer than 3 points and a length with fewer than 2', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [4, 0] }, { type: 'close-shape' });
  assert.equal(live(s).length, 0);
  s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'close-shape' });
  assert.equal(live(s).length, 0);
});

test('add-point on the same spot as the last vertex adds nothing (double tap)', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [3, 4] }, { type: 'add-point', pt: [3, 4] });
  assert.equal(live(s)[0].vertices_pt.length, 1);
  assert.equal(live(s)[0].vertex_ids.length, 1);
});

test('add-point under the select tool does nothing', () => {
  const s = run(fresh(), { type: 'add-point', pt: [1, 1] });
  assert.equal(live(s).length, 0);
  assert.equal(s.dirty, false);
});

test('insert-point splices vertices_pt, vertex_ids and seg_tags in parallel', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [20, 0] }, { type: 'add-point', pt: [20, 20] }, { type: 'close-shape' });
  const id = live(s)[0].id;
  s = reduce(s, { type: 'set-seg-tag', id, index: 0, tag: 'eave' });
  s = reduce(s, { type: 'insert-point', id, index: 1, pt: [10, 0] });
  const m = live(s)[0];
  assert.deepEqual(m.vertices_pt, [[0, 0], [10, 0], [20, 0], [20, 20]]);
  assert.equal(m.vertex_ids.length, 4);
  assert.equal(m.seg_tags.length, 3);
  assert.deepEqual(m.seg_tags, ['eave', 'eave', null]);
});

test('insert-point on a closed shape splits the closing segment', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [10, 0] }, { type: 'add-point', pt: [10, 10] }, { type: 'close-shape' });
  const id = live(s)[0].id;
  s = reduce(s, { type: 'set-seg-tag', id, index: 2, tag: 'rake' });
  s = reduce(s, { type: 'insert-point', id, index: 3, pt: [5, 5] });
  const m = live(s)[0];
  assert.equal(m.vertices_pt.length, 4);
  assert.equal(m.vertex_ids.length, 4);
  assert.deepEqual(m.seg_tags, [null, null, 'rake', 'rake']);
});

test('serializePage: only that page, revision, vertices_pt plain, extras under appearance', () => {
  let s = createPlanState(data({ pages: [PAGE, { ...PAGE, id: 8, page_no: 2 }] }), { idgen });
  s = run(s, { type: 'select-tool', tool: 'area' }, { type: 'set-subject', text: 'Roof' }, { type: 'set-label', text: 'Main' }, { type: 'set-color', color: '#AA0000' },
    { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [10, 0] }, { type: 'add-point', pt: [10, 10] }, { type: 'close-shape' },
    { type: 'set-page', page_id: 8 }, { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [1, 1] }, { type: 'close-shape' });
  const out = serializePage(s, 7);
  assert.equal(out.page_id, 7);
  assert.equal(out.revision, 4);
  assert.equal(out.markups.length, 1);
  const w = out.markups[0];
  assert.equal(w.id, null);
  assert.equal(w.type, 'area');
  assert.equal(w.subject, 'Roof');
  assert.equal(w.label, 'Main');
  assert.equal(w.color, '#aa0000');
  assert.deepEqual(w.vertices_pt, [[0, 0], [10, 0], [10, 10]]);
  assert.equal(w.appearance.vertex_ids.length, 3);
  assert.equal(w.appearance.seg_tags.length, 3);
  assert.deepEqual(w.appearance.attrs, {});
  assert.equal(w.appearance.closed, true);
  assert.equal(serializePage(s, 8).markups[0].type, 'count');
});

test('serializePage skips a shape still being drawn with too few points', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [4, 0] });
  assert.equal(serializePage(s, 7).markups.length, 0);
});

test('serializePage keeps appearance under the server 2000-char cap by dropping vertex_ids', () => {
  let s = run(createPlanState(data(), { idgen: () => `${'u'.repeat(36)}${++n}` }), { type: 'select-tool', tool: 'count' });
  for (let i = 0; i < 80; i++) s = reduce(s, { type: 'add-point', pt: [i, 1] });
  const w = serializePage(s, 7).markups[0];
  assert.ok(JSON.stringify(w.appearance).length <= 2000);
  assert.equal(w.appearance.vertex_ids, undefined);
  assert.equal(w.appearance.closed, false);
  assert.equal(w.vertices_pt.length, 80);
});

test('server markups load with their ids, appearance extras, and round-trip', () => {
  const server = [{ id: 51, page_id: 7, type: 'length', subject: 'Eave', label: '', color: '#112233', vertices_pt: [[0, 0], [30, 0]], value_ft: 15, value_sqft: null, count_n: null, appearance: { vertex_ids: ['a', 'b'], seg_tags: ['eave'], attrs: { note: 1 }, closed: false } }];
  const s = fresh({ markups: server });
  const m = live(s)[0];
  assert.equal(m.server_id, 51);
  assert.deepEqual(m.vertex_ids, ['a', 'b']);
  assert.deepEqual(m.seg_tags, ['eave']);
  assert.deepEqual(m.attrs, { note: 1 });
  const w = serializePage(s, 7).markups[0];
  assert.equal(w.id, 51);
  assert.deepEqual(w.vertices_pt, [[0, 0], [30, 0]]);
  assert.equal(s.dirty, false);
});

test('server markups without appearance still get parallel ids and tags', () => {
  const s = fresh({ markups: [{ id: 9, page_id: 7, type: 'area', subject: 'Roof', label: null, color: '#112233', vertices_pt: [[0, 0], [5, 0], [5, 5]], appearance: null }] });
  const m = live(s)[0];
  assert.equal(m.vertex_ids.length, 3);
  assert.equal(m.seg_tags.length, 3);
  assert.equal(m.closed, true);
  assert.equal(m.label, '');
});

test('set-next-length 10\' from heading east adds a point 10 ft east (20 pt at 0.5 ft/pt)', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [10, 10] }, { type: 'set-next-length', text: "10'" });
  const m = live(s)[0];
  assert.equal(m.vertices_pt.length, 2);
  assert.ok(Math.abs(m.vertices_pt[1][0] - 30) < 1e-9);
  assert.ok(Math.abs(m.vertices_pt[1][1] - 10) < 1e-9);
});

test('set-next-length continues along the heading of the last segment', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [0, 20] }, { type: 'set-next-length', text: '5\'6"' });
  const m = live(s)[0];
  const last = m.vertices_pt[2];
  assert.ok(Math.abs(last[0] - 0) < 1e-9);
  assert.ok(Math.abs(last[1] - (20 + 11)) < 1e-9);
});

test('set-next-length without a start point or without a scale sets a message and adds nothing', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'set-next-length', text: '10' });
  assert.equal(live(s).length, 0);
  assert.match(s.message, /start point/i);
  const noScale = createPlanState(data({ pages: [{ ...PAGE, scale: null }] }), { idgen });
  s = run(noScale, { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'set-next-length', text: '10' });
  assert.equal(live(s)[0].vertices_pt.length, 1);
  assert.match(s.message, /scale/i);
});

test('parseLengthText reads ft-in, ft, inches, plain numbers; rejects junk', () => {
  assert.equal(parseLengthText("12'6\""), 12.5);
  assert.equal(parseLengthText('12\''), 12);
  assert.equal(parseLengthText('6"'), 0.5);
  assert.equal(parseLengthText('12 ft 3 in'), 12.25);
  assert.equal(parseLengthText('12.5'), 12.5);
  assert.equal(parseLengthText('40 ft'), 40);
  assert.ok(Number.isNaN(parseLengthText('abc')));
  assert.ok(Number.isNaN(parseLengthText('')));
  assert.ok(Number.isNaN(parseLengthText('-4')));
});

test('ortho snap pulls the next point onto the dominant axis', () => {
  const s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'toggle-snap', ortho: true }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [30, 4] });
  assert.deepEqual(live(s)[0].vertices_pt[1], [30, 0]);
  assert.equal(s.snap.ortho, true);
  assert.equal(s.snap.points, true);
});

test('subject, label, colour apply to the selected markup; colour must be #rrggbb', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [1, 1] }, { type: 'close-shape' }, { type: 'select-tool', tool: 'select' });
  const id = live(s)[0].id;
  s = run(s, { type: 'select-markup', id }, { type: 'set-subject', text: 'Vents' }, { type: 'set-label', text: 'NE' }, { type: 'set-color', color: '#00ff00' });
  assert.equal(live(s)[0].subject, 'Vents');
  assert.equal(live(s)[0].label, 'NE');
  assert.equal(live(s)[0].color, '#00ff00');
  const bad = reduce(s, { type: 'set-color', color: 'red' });
  assert.equal(live(bad)[0].color, '#00ff00');
});

test('new markups take the current subject, label and colour', () => {
  const s = run(fresh(), { type: 'set-subject', text: 'Eave' }, { type: 'set-color', color: '#123456' }, { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] });
  assert.equal(live(s)[0].subject, 'Eave');
  assert.equal(live(s)[0].color, '#123456');
});

test('set-attrs merges, set-seg-tag sets, delete-markup removes and clears selection', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [9, 0] }, { type: 'close-shape' });
  const id = live(s)[0].id;
  s = run(s, { type: 'set-attrs', id, attrs: { a: 1 } }, { type: 'set-attrs', id, attrs: { b: 2 } }, { type: 'set-seg-tag', id, index: 0, tag: 'ridge' });
  assert.deepEqual(live(s)[0].attrs, { a: 1, b: 2 });
  assert.deepEqual(live(s)[0].seg_tags, ['ridge']);
  s = run(s, { type: 'select-markup', id });
  assert.equal(s.selectedId, id);
  s = reduce(s, { type: 'delete-markup', id });
  assert.equal(live(s).length, 0);
  assert.equal(s.selectedId, null);
});

test('set-page ends an unfinished shape and switches the page', () => {
  const two = createPlanState(data({ pages: [PAGE, { ...PAGE, id: 8, page_no: 2 }] }), { idgen });
  let s = run(two, { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [4, 0] }, { type: 'set-page', page_id: 8 });
  assert.equal(s.pageId, 8);
  assert.equal(s.drawing, null);
  assert.equal(live(s, 7).length, 0);
  s = reduce(s, { type: 'set-page', page_id: 999 });
  assert.equal(s.pageId, 8);
});

test('reduce is pure: the previous state is never mutated', () => {
  const s0 = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] });
  const snap = JSON.stringify(s0.markups);
  reduce(s0, { type: 'add-point', pt: [5, 5] });
  reduce(s0, { type: 'undo-point' });
  assert.equal(JSON.stringify(s0.markups), snap);
});

test('totals group by subject using the page scale', () => {
  const s = run(fresh(), { type: 'set-subject', text: 'Eave' }, { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [80, 0] }, { type: 'close-shape' },
    { type: 'set-subject', text: 'Roof' }, { type: 'select-tool', tool: 'area' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [40, 0] }, { type: 'add-point', pt: [40, 20] }, { type: 'add-point', pt: [0, 20] }, { type: 'close-shape' });
  const t = planTotals(s);
  assert.deepEqual(t.by_subject.map((r) => r.subject), ['Eave', 'Roof']);
  assert.equal(t.length_ft, 40);
  assert.equal(t.area_sqft, 200);
});

test('apply-saved replaces a page with the server copy, fills server ids, clears dirty, sets revision', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [1, 1] }, { type: 'close-shape' });
  assert.equal(s.dirty, true);
  s = reduce(s, { type: 'apply-saved', page_id: 7, revision: 5, markups: [{ id: 77, page_id: 7, type: 'count', subject: 'Count', label: null, color: '#e8590c', vertices_pt: [[1, 1]], appearance: { vertex_ids: ['q'], seg_tags: [], attrs: {}, closed: false } }] });
  assert.equal(s.revision, 5);
  assert.equal(s.dirty, false);
  assert.equal(live(s)[0].server_id, 77);
});

test('draftPayload and restore-draft round-trip every page', () => {
  const s = run(fresh(), { type: 'set-subject', text: 'Vents' }, { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [2, 2] }, { type: 'close-shape' }, { type: 'set-units', units: 'ft' });
  const p = draftPayload(s);
  assert.equal(p.units, 'ft');
  assert.equal(p.pages[7].length, 1);
  const back = reduce(fresh(), { type: 'restore-draft', payload: JSON.parse(JSON.stringify(p)) });
  assert.equal(back.units, 'ft');
  assert.equal(live(back).length, 1);
  assert.equal(live(back)[0].subject, 'Vents');
  assert.equal(back.dirty, true);
});

test('set-scale stores the page scale and new lengths use it', () => {
  const noScale = createPlanState(data({ pages: [{ ...PAGE, scale: null }] }), { idgen });
  const s = reduce(noScale, { type: 'set-scale', page_id: 7, scale: { ft_per_pt: 0.25, ratio_text: '1 in = 18 ft' } });
  assert.equal(s.pages[0].scale.ft_per_pt, 0.25);
});

test('field-plan.js imports under Node with no DOM and re-exports the reducer', async () => {
  const mod = await import('../public/field-plan.js');
  assert.equal(typeof mod.reduce, 'function');
  assert.equal(typeof mod.createPlanState, 'function');
  assert.equal(typeof mod.serializePage, 'function');
  assert.equal(typeof mod.mountPlanCanvas, 'function');
});

// Two sheets: 7 (0.5 ft/pt) and 8 (0.25 ft/pt). Lengths of 80 pt on each: 40 ft on 7, 20 ft on 8.
const PAGE8 = { ...PAGE, id: 8, page_no: 2, scale: { ft_per_pt: 0.25, ratio_text: '1 in = 18 ft' } };
const twoSheets = () => run(createPlanState(data({ pages: [PAGE, PAGE8] }), { idgen }),
  { type: 'set-subject', text: 'Eave' }, { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [80, 0] }, { type: 'close-shape' },
  { type: 'set-page', page_id: 8 },
  { type: 'set-subject', text: 'Eave' }, { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [80, 0] }, { type: 'close-shape' },
  { type: 'set-subject', text: 'Vents' }, { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [5, 5] }, { type: 'add-point', pt: [6, 6] }, { type: 'close-shape' });

test('planTotals sums every sheet with its own scale; sheetTotals only the current sheet', () => {
  const s = twoSheets();
  assert.equal(s.pageId, 8);
  const all = planTotals(s);
  assert.deepEqual(all.by_subject.map((r) => [r.subject, r.length_ft, r.count]), [['Eave', 60, 0], ['Vents', 0, 2]]);
  assert.equal(all.length_ft, 60); assert.equal(all.count, 2);
  const here = sheetTotals(s);
  assert.deepEqual(here.by_subject.map((r) => [r.subject, r.length_ft, r.count]), [['Eave', 20, 0], ['Vents', 0, 2]]);
  const on7 = sheetTotals(reduce(s, { type: 'set-page', page_id: 7 }));
  assert.deepEqual(on7.by_subject.map((r) => [r.subject, r.length_ft, r.count]), [['Eave', 40, 0]]);
  assert.equal(on7.count, 0);
});

test('pageViewports lists the current sheet PDF scales (name + ratio text), skips unusable ones, empty without any', () => {
  const vps = [
    { id: 'abc', name: 'Site', ratio_text: '1 in = 20 ft', ft_per_pt: 20 / 72, bbox_pt: [0, 0, 10, 10] },
    { id: 'def', name: '', ft_per_pt: 8 / 72 },
    { id: 'bad', name: 'Broken', ft_per_pt: 0 },
  ];
  const s = createPlanState(data({ pages: [{ ...PAGE, pdf_viewports: vps }, PAGE8] }), { idgen });
  assert.deepEqual(pageViewports(s), [{ id: 'abc', name: 'Site', ratio_text: '1 in = 20 ft' }, { id: 'def', name: 'Untitled', ratio_text: '1/8 in = 1 ft' }]);
  assert.deepEqual(pageViewports(reduce(s, { type: 'set-page', page_id: 8 })), []);
});

test('restore-draft of a stale draft keeps the server revision, so the next save is a normal save', () => {
  const old = run(fresh(), { type: 'select-tool', tool: 'count' }, { type: 'add-point', pt: [3, 3] }, { type: 'close-shape' });
  const payload = JSON.parse(JSON.stringify(draftPayload(old))); // drafted at revision 4
  const server = createPlanState(data({ measure: { id: 3, revision: 9 } }), { idgen });
  const back = reduce(server, { type: 'restore-draft', payload });
  assert.equal(back.revision, 9);
  assert.equal(back.dirty, true);
  assert.equal(live(back).length, 1);
  assert.equal(serializePage(back, 7).revision, 9);
});

test('actionResult: a plan action reply carries its result at the top level (no `result` wrapper); the poll and Save read it from there', () => {
  // The shape the server sends for plan-status (src/tools/field-plan.js): state, ok, action, then the result spread in.
  const status = { state: 'ok', ok: true, action: 'plan-status', measure_id: 52, revision: 1, pages: [{ id: 1, page_no: 1, status: 'ready' }], flash: 'Status' };
  assert.equal(actionResult(status).pages.length, 1);
  assert.equal(actionResult(status).revision, 1);
  const saved = { state: 'ok', ok: true, action: 'plan-save', revision: 2, page_id: 1, markups: [] };
  assert.equal(actionResult(saved).revision, 2);
  assert.deepEqual(actionResult(null), {});
  assert.deepEqual(actionResult('x'), {});
  // Live defect 2026-10-31: reading json.result gave undefined for every action and the sheet strip never left "preparing".
  assert.equal(status.result, undefined);
});

test('length markup keeps its own unit and independently selected caption fields across save and restore', async () => {
  const { lengthCaption } = await import('../public/field-plan-state.js');
  let s = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0, 0] },
    { type: 'add-point', pt: [20, 0] }, { type: 'set-label', text: 'Ridge' });
  const id = s.drawing;
  s = run(s, { type: 'set-attrs', id, attrs: { length_unit: 'm', caption_label: true, caption_value: true } }, { type: 'close-shape' });
  const row = serializePage(s, 7).markups[0];
  const restored = fresh({ markups: [{ ...row, page_id: 7 }] });
  const m = restored.markups[0];
  assert.equal(valueText(m, 0.5, 'ft'), '3.05 m');
  assert.equal(lengthCaption(m, 0.5, 'ft'), 'Ridge · 3.05 m');
  assert.equal(lengthCaption({ ...m, attrs: { caption_label: true, caption_value: false } }, 0, 'ft'), 'Ridge');
  assert.equal(lengthCaption({ ...m, attrs: { caption_value: false } }, 0.5, 'ft'), '');
  assert.equal(planTotals(restored).length_ft, 10);
  assert.equal(valueText({ ...m, attrs: { length_unit: 'in' } }, 0.5, 'ft'), '120 in');
});

test('open polylength adds vertical travel and a perimeter measures the closing edge without adding area', () => {
  const draw = (tool) => run(fresh(), { type: 'select-tool', tool },
    ...[[0, 0], [6, 0], [6, 8]].map(pt => ({ type: 'add-point', pt })));
  let open = draw('polylength');
  open = run(open, { type: 'set-attrs', id: open.drawing, attrs: { rise_drop_ft: 2 } }, { type: 'close-shape' });
  const closed = reduce(draw('perimeter'), { type: 'close-shape' });
  assert.equal(live(open)[0].closed, false);
  assert.equal(markupMetrics(live(open)[0], .5).ft, 9);
  assert.equal(markupMetrics(live(closed)[0], .5).ft, 12);
  assert.equal(markupMetrics(live(closed)[0], .5).sqft, null);
  assert.equal(live(closed)[0].seg_tags.length, 3);
  assert.equal(serializePage(closed, 7).markups[0].appearance.attrs.path_kind, 'perimeter');
  assert.deepEqual(serializePage(run(fresh(), { type: 'select-tool', tool: 'perimeter' },
    { type: 'add-point', pt: [0, 0] }, { type: 'add-point', pt: [6, 0] }), 7).markups, []);
});

test('loading a legacy open area preserves its closing flag and segment count', () => {
  const state = fresh({ markups: [{ id: 1, type: 'area', page_id: 7, vertices_pt: [[0, 0], [10, 0], [0, 10]],
    appearance: { closed: false, seg_tags: ['roof', 'wall'] } }] });
  assert.equal(state.markups[0].closed, false);
  assert.deepEqual(state.markups[0].seg_tags, ['roof', 'wall']);
});

test('slope applies to individual plan lengths and net areas using the same factor', () => {
  const attrs = { slope: { value: 75, unit: 'grade' } };
  const line = { type: 'length', vertices_pt: [[0,0],[12,0]], attrs };
  const area = { type: 'area', vertices_pt: [[0,0],[10,0],[10,10],[0,10]], attrs: {
    slope: { value: 9, unit: 'pitch' }, cutouts: [[[2,2],[4,2],[4,4],[2,4]]],
  } };
  assert.equal(markupMetrics(line, 1).ft, 15);
  assert.equal(markupMetrics(area, 1).sqft, 120);
  line.attrs = { slope: { unit: 'degrees', value: 45 } };
  assert.ok(Math.abs(markupMetrics(line, 1).ft - 12 * Math.SQRT2) < 1e-9);
});

test('placing a typed 15 ft segment on a 9/12 slope draws a 12 ft horizontal run', () => {
  const initial = run(fresh(), { type: 'select-tool', tool: 'length' }, { type: 'add-point', pt: [0,0] });
  const s = run(initial, { type: 'set-attrs', id: initial.drawing, attrs: { slope: { value: 9, unit: 'pitch' } } },
    { type: 'set-next-length', text: '15 ft' });
  assert.deepEqual(live(s)[0].vertices_pt[1], [24,0]);
  assert.equal(markupMetrics(live(s)[0], 0.5).ft, 15);
});

test('diameter, radius, sector and angle use fixed control points and retain their quantities on reload', () => {
  for (const [tool, points, result] of [
    ['diameter', [[0,0],[20,0]], '10.0 ft'],
    ['radius', [[0,0],[20,0]], '10.0 ft'],
    ['sector', [[0,0],[20,0],[0,35]], '10.0 ft'],
    ['angle', [[20,0],[0,0],[0,35]], '90°'],
  ]) {
    const s = run(fresh(), { type: 'select-tool', tool }, ...points.map(pt => ({ type: 'add-point', pt })), { type: 'close-shape' });
    const markups = serializePage(s, PAGE.id).markups;
    assert.equal(markups.length, 1, tool);
    assert.equal(markups[0].appearance.attrs.path_kind, tool);
    const m = fresh({ markups: markups.map(m => ({ ...m, page_id: PAGE.id })) }).markups[0];
    assert.equal(valueText(m, tool === 'angle' ? 0 : .5, 'ft'), result);
    if (tool === 'angle') assert.equal(markupMetrics(m, .5).ft, null);
  }
});

test('area caption flags independently select depth, volume, bounds, label and perimeter without changing quantities', async () => {
  const { measurementCaption } = await import('../public/field-plan-state.js');
  const m = { type: 'area', label: 'Slab', subject: 'Concrete', vertices_pt: [[0,0],[10,0],[10,8],[0,8]], attrs: {
    depth: { value: 6, unit: 'in' }, caption_value: false, caption_volume: true, caption_depth: true,
    caption_width: true, caption_height: true, caption_label: true, caption_perimeter: true,
  } };
  assert.equal(measurementCaption(m, 1, 'ft'), 'Slab · 40 cu ft · 6 in depth · 36.0 ft perimeter · 10.0 ft wide · 8.0 ft high');
  assert.equal(valueText(m, 1, 'ft'), '80 sq ft · 40 cu ft');
  m.attrs.caption_volume = false;
  assert.doesNotMatch(measurementCaption(m, 1, 'ft'), /cu ft/);
  assert.equal(measurementCaption(m, 0, 'ft'), 'Slab · 6 in depth');
});

test('a legend is one anchored annotation and never enters its own sheet subtotals', () => {
  let s = run(fresh(), { type: 'select-tool', tool: 'count' }, { type: 'set-subject', text: 'Valves' },
    { type: 'add-point', pt: [2,2] }, { type: 'add-point', pt: [8,8] }, { type: 'close-shape' },
    { type: 'select-tool', tool: 'legend' }, { type: 'add-point', pt: [1,1] });
  const rows = serializePage(s, PAGE.id).markups;
  assert.equal(rows.length, 2);
  assert.equal(rows[1].appearance.attrs.legend, true);
  assert.equal(s.drawing, null);
  s = fresh({ markups: rows.map(m => ({ ...m, page_id: PAGE.id })) });
  assert.deepEqual(sheetTotals(s).by_subject.map(v => [v.subject, v.count]), [['Valves',2]]);
});

test('a subject tool reapplies measurement settings to new geometry and ordinary tools clear the preset', async () => {
  const { subjectTool } = await import('../public/field-plan-state.js');
  const tool = subjectTool({ type: 'area', subject: 'Concrete', color: '#334455', label: 'Slab', attrs: {
    cutouts: [[[1,1],[2,1],[1,2]]], depth: { value: 6, unit: 'in' }, caption_depth: true,
  } });
  const triangle = [{ type: 'add-point', pt: [0,0] }, { type: 'add-point', pt: [8,0] }, { type: 'add-point', pt: [0,5] }, { type: 'close-shape' }];
  const s = run(fresh(), { type: 'use-subject-tool', preset: tool }, ...triangle);
  const [m] = live(s);
  assert.equal(m.subject, 'Concrete');
  assert.equal(m.color, '#334455');
  assert.equal(m.vertices_pt.length, 3);
  assert.deepEqual(m.attrs, { depth: { value: 6, unit: 'in' }, caption_depth: true });
  const plain = run(s, { type: 'select-tool', tool: 'area' }, ...triangle);
  assert.equal(live(plain)[1].attrs.depth, undefined);
});

test('metric subject totals convert length, area, wall area and volume using their own dimensions', async () => {
  const { displayTakeoffTotals } = await import('../public/field-plan-state.js');
  const totals = { length_ft: 10, area_sqft: 100, wall_area_sqft: 50, volume_cuft: 1000, count: 3 };
  assert.deepEqual(displayTakeoffTotals(totals, 'metric', 'ft'), ['3.048 m', '9.29 m² · 4.645 m² wall · 28.317 m³', '3']);
  assert.deepEqual(displayTakeoffTotals(totals, 'plan', 'ft'), ['10.0 ft','100 sq ft · 50 sq ft wall · 1000 cu ft','3']);
});
