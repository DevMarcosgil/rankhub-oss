// The Sketch tab (PR B): ?tab=sketch renders the drawing surface, the toolbar buttons and the module script; a saved floor sketch is embedded
// in the page; the save round trip posts the wire document the page builds (sketch-save, ?format=json) and a stale revision is a 409.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-est-sketchpage-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { reduce } from '../public/field-plan-state.js';
import * as M from '../public/field-sketch-model.js';
import * as S from '../public/field-sketch-shapes.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const has = (html, ...needles) => { for (const n of needles) assert.ok(html.includes(n), `page lacks ${JSON.stringify(n)}`); };
const dataOf = (html) => JSON.parse(html.match(/id="sk-data">([\s\S]*?)<\/script>/)[1]);
async function start(t, jobId) {
  const r = await t.b.post(`/field/estimates?project=${t.projectId}`, { project: t.projectId, action: 'create', job_id: jobId, name: 'Sketch claim', kind: 'structure' });
  const id = Number((String(r.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
  assert.ok(id, `create: ${r.statusCode}`);
  return id;
}
const page = (t, id, extra = '') => t.html(`/field/estimate?project=${t.projectId}&id=${id}${extra}`);
// The document the page would build for a 12 x 10 kitchen with a 3 x 7 door on wall 0 and a 3 x 4 window on wall 2.
function kitchenDoc() {
  let s = M.loadState({ markups: [], units: 'ftin' });
  s = reduce(s, { type: 'select-tool', tool: 'area' });
  for (const p of [[0, 0], [12, 0], [12, 10], [0, 10]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), {});
  s = M.settle(reduce(s, { type: 'close-shape' }), {});
  const m = s.markups[0];
  s = reduce(s, { type: 'set-attrs', id: m.id, attrs: { name: 'Kitchen', openings: [M.makeOpening(m, 0, 'door', { w_ft: 3, h_ft: 7 }), M.makeOpening(m, 2, 'window', { w_ft: 3, h_ft: 4 })] } });
  return M.buildDocument(s);
}

test('the Sketch tab is in the tab row and renders the canvas root, the toolbar buttons and the module script', async () => {
  const t = await H.tenant('sk-page-1@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const html = await page(t, id, '&tab=sketch');
  has(html, 'tab=sketch', 'id="sk-root"', 'id="sk-data"', 'field-estimate-sketch.js', 'field-estimate-sketch.css', 'type="module"');
  for (const mode of ['select', 'room', 'subroom', 'door', 'window', 'opening', 'missing', 'corner']) has(html, `data-sk-mode="${mode}"`);
  for (const b of ['sk-undo', 'sk-redo', 'sk-delete', 'sk-units', 'sk-save', 'sk-del-sketch', 'sk-w', 'sk-h', 'sk-at', 'sk-name', 'sk-ceil', 'sk-ctype', 'sk-wallin', 'sk-wall-len', 'sk-qty-body', 'sk-total']) has(html, `id="${b}"`);
  has(html, 'Freeform', 'Missing wall', 'Subroom', 'not saved yet', 'data-sk-shape="l"', 'data-sk-tab="view"', 'id="sk-rename"', 'id="sk-mirror"');
  assert.ok(!/id="sk-del-sketch"[^>]*onsubmit/.test(html), 'no native confirm on the sketch');
  const data = dataOf(html);
  assert.deepEqual([data.estimate, data.kind, data.sketch, data.can_edit, data.locked], [id, 'floor', null, true, false]);
  const other = await page(t, id, '&tab=estimate');
  assert.ok(!other.includes('id="sk-root"'), 'only the Sketch tab carries the surface');
});

test('save round trip: the document the page builds saves, the room becomes an area, and the saved sketch is embedded on reload; a stale revision is 409', async () => {
  const t = await H.tenant('sk-page-2@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const doc = kitchenDoc();
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const post = (revision) => t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision, kind: 'floor', data: JSON.stringify(doc) });
  const r = await post(1);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body).result;
  assert.equal(out.areas.length, 1);
  for (const [k, v] of Object.entries({ Floor: 120, Walls: 352, WallsSubs: 319 })) assert.equal(out.areas[0].quantities[k], v, k);
  assert.ok(Number.isInteger(out.sketch.data.markups[0].appearance.attrs.area_id), 'the area id is written back into the shape');
  assert.equal(out.revision, 2);
  const html = await page(t, id, '&tab=sketch');
  const data = dataOf(html);
  assert.equal(data.revision, 2);
  assert.equal(data.sketch.data.markups.length, 1);
  assert.equal(data.sketch.data.markups[0].appearance.attrs.name, 'Kitchen');
  assert.equal(data.sketch.data.markups[0].appearance.attrs.openings.length, 2);
  has(html, 'saved, revision 1');
  const stale = await post(1);
  assert.equal(stale.statusCode, 409);
  assert.match(JSON.parse(stale.body).flash, /changed/i);
  // the page's own loader reads what the server stored
  const back = M.loadState(data.sketch.data);
  assert.equal(M.shapeQuantities(back.markups[0]).WallsSubs, 319);
  const del = await t.b.post(url, { project: t.projectId, action: 'sketch-delete', id, revision: 2, kind: 'floor' });
  assert.equal(del.statusCode, 200, del.body.slice(0, 200));
  assert.equal(dataOf(await page(t, id, '&tab=sketch')).sketch, null);
});

test('a room from the gallery saves: the open top of an alcove stays a missing wall, a pasted copy becomes its own area, a mirrored room keeps its numbers', async () => {
  const t = await H.tenant('sk-page-gallery@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  let n = 0;
  let s = M.loadState({ markups: [], units: 'ftin' });
  s = M.withShapes(s, [S.roomRow(S.shapeOutline('alcove', [10, 10], [22, 20]), { id: 'bay1', name: 'Nook' })]);
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const save = (revision, st) => t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision, kind: 'floor', data: JSON.stringify(M.buildDocument(st)) });
  const r1 = await save(1, s);
  assert.equal(r1.statusCode, 200, r1.body.slice(0, 300));
  const one = JSON.parse(r1.body).result;
  assert.equal(one.areas.length, 1);
  assert.equal(one.areas[0].quantities.Floor, 120);
  assert.equal(one.sketch.data.markups[0].appearance.seg_tags[0], S.MISSING, 'the missing wall survives the save');
  const before = one.areas[0].quantities;
  const rows = S.pasteRows(s.markups.map(M.wireOf), { idgen: () => `copy${++n}`, taken: ['Nook'] });
  const s2 = S.mirrorGroup(M.withShapes(s, rows), 'bay1');
  const r2 = await save(2, s2);
  assert.equal(r2.statusCode, 200, r2.body.slice(0, 300));
  const two = JSON.parse(r2.body).result;
  assert.equal(two.areas.length, 2);
  assert.ok(two.areas.some((a) => a.name === 'Nook 2'));
  const nook = two.areas.find((a) => a.name === 'Nook');
  for (const k of ['Floor', 'Walls', 'PerimeterFloor']) assert.equal(nook.quantities[k], before[k], k);
});

test('a locked estimate opens the sketch read-only', async () => {
  const t = await H.tenant('sk-page-3@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const lock = await t.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'lock', id, revision: 1 });
  assert.equal(lock.statusCode, 302);
  const data = dataOf(await page(t, id, '&tab=sketch'));
  assert.deepEqual([data.locked, data.can_edit], [true, false]);
});

// ---------- roof plan (PR C) ----------
import * as RM from '../public/field-sketch-math.js';
// The document the page would build for a 40 x 30 gable at 6/12 (Add gable), then renamed and with a skylight cut from the north face.
function gableDoc() {
  let s = M.loadState({ markups: [], units: 'ftin' });
  s = M.withShapes(s, RM.roofPreset('gable', { width_ft: 30, length_ft: 40, pitch: 6, x0: 10, y0: 10, name: 'Gable 1', idgen: M.newId }));
  const north = s.markups[0];
  s = reduce(s, { type: 'set-attrs', id: north.id, attrs: { name: 'Main roof' } });
  s = reduce(s, { type: 'select-tool', tool: 'area' });
  for (const p of [[20, 12], [22, 12], [22, 14], [20, 14]]) s = M.settle(reduce(s, { type: 'add-point', pt: p }), { sketch: 'roof', mode: 'hole' });
  s = M.settle(reduce(s, { type: 'close-shape' }), { sketch: 'roof', mode: 'hole' });
  return M.buildDocument(s);
}

test('?kind=roof renders the roof toolbar, presets, edge tag select and waste table; the floor tools are not there; kind rides in the data block', async () => {
  const t = await H.tenant('sk-page-4@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const html = await page(t, id, '&tab=sketch&kind=roof');
  has(html, 'Roof plan sketch', 'kind=floor', 'kind=roof', 'data-sk-mode="face"', 'data-sk-mode="hole"', 'Draw face', 'Hole', 'Add corner', 'Skylight', 'Triangle opening', 'Gable dormer', 'Add unequal rafters', 'Roof properties', 'Roof plan from this measure', 'id="sk-roof-mirror"', 'id="sk-soffit"', 'id="sk-fascia"');
  for (const preset of ['gable', 'hip', 'shed']) has(html, `data-sk-preset="${preset}"`);
  for (const b of ['sk-pre-w', 'sk-pre-l', 'sk-pre-pitch', 'sk-fname', 'sk-pitch', 'sk-autotag', 'sk-edge-tag', 'sk-edge-auto', 'sk-edge-len', 'sk-hname', 'sk-src-measure', 'sk-src-sketch', 'sk-qty-body', 'sk-edges-body', 'sk-roof-body', 'sk-waste-body', 'sk-waste-qty']) has(html, `id="${b}"`);
  for (const tag of ['eave', 'rake', 'ridge', 'hip', 'valley', 'step', 'wall']) has(html, `<option value="${tag}">${tag}</option>`);
  for (const gone of ['data-sk-mode="room"', 'data-sk-mode="door"', 'id="sk-ceil"', 'id="sk-wall-len"']) assert.ok(!html.includes(gone), `the roof page has no ${gone}`);
  has(html, 'Reference only. Nothing here changes a line');
  assert.ok(!/id="sk-del-sketch"[^>]*(onclick|onsubmit)/.test(html), 'no native confirm on the roof sketch');
  const data = dataOf(html);
  assert.deepEqual([data.kind, data.sketch, data.areas, data.measures.length > 0], ['roof', null, [], true]);
  const floor = await page(t, id, '&tab=sketch');
  has(floor, 'data-sk-mode="room"', 'Floor plan sketch');
  assert.ok(!floor.includes('data-sk-preset'), 'the floor page has no roof presets');
  assert.equal(dataOf(floor).kind, 'floor');
});

test('a door keeps its casing, type, hinge and swing through a save; a bad hinge is refused', async () => {
  const t = await H.tenant('sk-page-door@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const roomRow = S.roomRow(S.shapeOutline('rect', [10, 10], [22, 20]), { id: 'k1', name: 'Kitchen' });
  roomRow.appearance.attrs = { ...roomRow.appearance.attrs, openings: [{ id: 'd1', seg: 0, kind: 'door', w_ft: 3, h_ft: 7, at_ft: 2, count: 1, casing_in: 3.5, type: 'Exterior/entry', hinge: 'b', swing: 'out' }, { id: 'w1', seg: 1, kind: 'window', w_ft: 4, h_ft: 4, at_ft: 1, count: 1, from_floor_ft: 2, type: 'Picture', material: 'Vinyl window' }] };
  const s = M.withShapes(M.loadState({ markups: [], units: 'ftin' }), [roomRow]);
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const doc = M.buildDocument(s);
  const r = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 1, kind: 'floor', data: JSON.stringify(doc) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body).result;
  const rows = out.sketch.data.markups[0].appearance.attrs.openings;
  assert.deepEqual([rows[0].casing_in, rows[0].type, rows[0].hinge, rows[0].swing], [3.5, 'Exterior/entry', 'b', 'out']);
  assert.deepEqual([rows[1].from_floor_ft, rows[1].type, rows[1].material], [2, 'Picture', 'Vinyl window']);
  assert.equal(out.areas[0].quantities.Doors, 21);
  assert.equal(out.areas[0].quantities.Windows, 16);
  const bad = JSON.parse(JSON.stringify(doc));
  bad.markups[0].appearance.attrs.openings[0].hinge = 'left';
  const r2 = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 2, kind: 'floor', data: JSON.stringify(bad) });
  assert.equal(r2.statusCode, 400, r2.body.slice(0, 200));
});

test('plan properties and base molding save; a bad value is refused', async () => {
  const t = await H.tenant('sk-page-props@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const row = S.roomRow(S.shapeOutline('rect', [10, 10], [22, 20]), { id: 'k1', name: 'Kitchen' });
  row.appearance.attrs = { ...row.appearance.attrs, base_in: 5.5, wall_base: { 1: 6 } };
  const s = { ...M.withShapes(M.loadState({ markups: [], units: 'ftin' }), [row]), props: { name: 'Main floor', ceiling_ft: 9, casing_in: 4, locks: ['ceiling_ft', 'nonsense'] } };
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const doc = M.buildDocument(s);
  const r = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 1, kind: 'floor', data: JSON.stringify(doc) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const saved = JSON.parse(r.body).result.sketch.data;
  assert.deepEqual(saved.props, { name: 'Main floor', ceiling_ft: 9, casing_in: 4, locks: ['ceiling_ft'] });
  assert.equal(saved.markups[0].appearance.attrs.base_in, 5.5);
  assert.equal(saved.markups[0].appearance.attrs.wall_base[1], 6);
  const r2 = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 2, kind: 'floor', data: JSON.stringify({ ...doc, props: { casing_in: 500 } }) });
  assert.equal(r2.statusCode, 400, r2.body.slice(0, 200));
});

test('roof save round trip: the page posts kind=roof, each face becomes a roof area, the saved roof sketch is embedded on ?kind=roof and the floor sketch stays separate', async () => {
  const t = await H.tenant('sk-page-5@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const doc = gableDoc();
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const r = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 1, kind: 'roof', data: JSON.stringify(doc) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const out = JSON.parse(r.body).result;
  assert.equal(out.areas.length, 2);
  assert.deepEqual(out.areas.map((a) => a.kind), ['roof', 'roof']);
  assert.deepEqual(out.areas.map((a) => a.name), ['Main roof', 'Gable 1 south']);
  assert.equal(out.sketch.kind, 'roof');
  // 40 x 30 gable less the 2 x 2 skylight on the north face: (1,200 - 4) x 1.118034
  assert.equal(out.sketch.totals.area_sqft, 1337.17);
  assert.equal(out.sketch.totals.ridge_ft, 40); assert.equal(out.sketch.totals.eave_ft, 80); assert.equal(out.sketch.totals.rake_ft, 67.08);
  assert.equal(out.areas[1].quantities.Squares, 6.71);
  const roofHtml = await page(t, id, '&tab=sketch&kind=roof');
  const data = dataOf(roofHtml);
  assert.equal(data.kind, 'roof');
  assert.equal(data.sketch.data.markups.length, 3);
  assert.deepEqual(data.sketch.data.markups.map((m) => m.appearance.attrs.kind), ['roof_face', 'roof_face', 'hole']);
  assert.equal(data.sketch.data.markups[2].appearance.attrs.parent, data.sketch.data.markups[0].id);
  assert.deepEqual(data.areas.map((a) => [a.name, a.from, a.has_sketch, a.measure_id]), [['Main roof', 'sketch', true, null], ['Gable 1 south', 'sketch', true, null]]);
  has(roofHtml, 'saved, revision 1');
  // the page's loader reads it back and the live numbers agree with the server
  const back = M.loadState(data.sketch.data);
  assert.equal(RM.roofTotals(M.buildDocument(back).markups).totals.area_sqft, 1337.17);
  // the floor tab is a different sketch
  assert.equal(dataOf(await page(t, id, '&tab=sketch')).sketch, null);
  const floorSave = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 2, kind: 'floor', data: JSON.stringify(kitchenDoc()) });
  assert.equal(floorSave.statusCode, 200, floorSave.body.slice(0, 200));
  assert.equal(dataOf(await page(t, id, '&tab=sketch&kind=roof')).sketch.data.markups.length, 3, 'the roof sketch is untouched');
  // a room on a roof sketch is refused
  const bad = await t.b.post(url, { project: t.projectId, action: 'sketch-save', id, revision: 3, kind: 'roof', data: JSON.stringify(kitchenDoc()) });
  assert.equal(bad.statusCode, 400);
  const del = await t.b.post(url, { project: t.projectId, action: 'sketch-delete', id, revision: 3, kind: 'roof' });
  assert.equal(del.statusCode, 200, del.body.slice(0, 200));
  assert.equal(dataOf(await page(t, id, '&tab=sketch&kind=roof')).sketch, null);
});

test('the Use sketch switch: a roof area with a measure shows on the roof page, area-quantities-from flips its source, and the page data follows', async () => {
  const t = await H.tenant('sk-page-6@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const post = (body) => t.b.post(url, { project: t.projectId, id, ...body });
  const area = await post({ action: 'area-save', revision: 1, area: JSON.stringify({ kind: 'roof', name: 'Main roof', measure_id: f.measure_id, geometry: {} }) });
  assert.equal(area.statusCode, 200, area.body.slice(0, 300));
  const roofId = JSON.parse(area.body).result.area.id;
  let revision = JSON.parse(area.body).result.revision;
  const doc = gableDoc();
  doc.markups[0].appearance.attrs.area_id = roofId;
  const saved = await post({ action: 'sketch-save', revision, kind: 'roof', data: JSON.stringify(doc) });
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 300));
  revision = JSON.parse(saved.body).result.revision;
  let data = dataOf(await page(t, id, '&tab=sketch&kind=roof'));
  const row = data.areas.find((a) => a.id === roofId);
  assert.deepEqual([row.measure_id, row.from, row.has_sketch], [f.measure_id, 'measure', true]);
  assert.ok(data.measures.some((m) => m.id === f.measure_id && m.area_sqft > 0), 'the measure SF is on the page for the comparison');
  const flip = await post({ action: 'area-quantities-from', revision, area_id: roofId, quantities_from: 'sketch' });
  assert.equal(flip.statusCode, 200, flip.body.slice(0, 300));
  const flipped = JSON.parse(flip.body).result;
  assert.equal(flipped.area.quantities.Squares, 6.66, 'the north face less the skylight: 596 x 1.118034 = 666.35 SF');
  assert.equal(flipped.revision, revision + 1);
  data = dataOf(await page(t, id, '&tab=sketch&kind=roof'));
  assert.equal(data.areas.find((a) => a.id === roofId).from, 'sketch');
  const back = await post({ action: 'area-quantities-from', revision: flipped.revision, area_id: roofId, quantities_from: 'measure' });
  assert.equal(back.statusCode, 200, back.body.slice(0, 300));
  assert.equal(dataOf(await page(t, id, '&tab=sketch&kind=roof')).areas.find((a) => a.id === roofId).from, 'measure');
});

test('view: the page shows every Show toggle, and the other plan comes along only on the Sketch tab', async () => {
  const t = await H.tenant('sk-page-2@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const html = await page(t, id, '&tab=sketch&kind=roof');
  has(html, 'id="sk-super"', 'Superimpose floor plan');
  has(await page(t, id, '&tab=sketch&kind=floor'), 'id="sk-show-dims"', 'Interior dimensions', 'id="sk-show-ext"', 'Exterior dimensions', 'id="sk-show-arrows"', 'Dimension arrows');
  assert.match(html, /id="sk-super"[^>]*disabled/, 'nothing to lay over yet');
  assert.deepEqual(dataOf(html).other, { kind: 'floor', shapes: [] });
  const r = await t.b.post(`/field/estimate?format=json&project=${t.projectId}`, { project: t.projectId, id, action: 'sketch-save', revision: 1, kind: 'floor', data: JSON.stringify(kitchenDoc()) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const roofPage = await page(t, id, '&tab=sketch&kind=roof');
  const other = dataOf(roofPage).other;
  assert.equal(other.kind, 'floor');
  assert.equal(other.shapes.length, 1);
  assert.equal(other.shapes[0].vertices_pt.length, 4);
  assert.doesNotMatch(roofPage, /id="sk-super"[^>]*disabled/);
  has(await page(t, id, '&tab=sketch&kind=floor'), 'Superimpose roof plan');
});

test('blueprint: saved with the plan, comes back on reload, a bad one is refused', async () => {
  const t = await H.tenant('sk-page-bp@example.com');
  const f = await seedRoofr(t);
  const id = await start(t, f.job.id);
  const url = `/field/estimate?format=json&project=${t.projectId}`;
  const doc = kitchenDoc();
  doc.props = { blueprint: { doc_id: 5, x_ft: 1, y_ft: 2, w_ft: 40, h_ft: 20, transparent: true } };
  const r = await t.b.post(url, { project: t.projectId, id, action: 'sketch-save', revision: 1, kind: 'floor', data: JSON.stringify(doc) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const html = await page(t, id, '&tab=sketch&kind=floor');
  has(html, 'id="sk-bp-file"', 'Set scale', 'Transparent rooms');
  const data = dataOf(html);
  assert.deepEqual(data.sketch.data.props.blueprint, doc.props.blueprint);
  assert.equal(data.job_id, f.job.id);
  doc.props.blueprint.w_ft = -3;
  const bad = await t.b.post(url, { project: t.projectId, id, action: 'sketch-save', revision: JSON.parse(r.body).result.revision, kind: 'floor', data: JSON.stringify(doc) });
  assert.equal(bad.statusCode, 400);
});
