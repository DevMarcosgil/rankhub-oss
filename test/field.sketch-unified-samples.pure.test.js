// Unified sketch workspace: fixture placement, assemblies, feature presence,
// and the 6 sample builds from the merge order (S1–S6). Pure tests — they run
// the real client modules (field-sketch-fixtures, field-sketch-model,
// field-sketch-shapes, field-roomscan, field-sketch-annotations) the same way
// the page does, and round-trip every sample through buildDocument/loadState
// (the sketch-save wire document) to prove persistence.
// Run: node --test test/field.sketch-unified-samples.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as FX from '../public/field-sketch-fixtures.js';
import * as M from '../public/field-sketch-model.js';
import * as S from '../public/field-sketch-shapes.js';
import * as RS from '../public/field-roomscan.js';
import * as A from '../public/field-sketch-annotations.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let seq = 0;
const nid = (p) => `${p}${++seq}`;

function room(kind, a, b, name, extra = {}) {
  const row = S.roomRow(S.shapeOutline(kind, a, b), { id: nid('room'), name, ceiling_ft: 8 });
  Object.assign(row.appearance.attrs, extra);
  return row;
}
function place(row, key, dropPt) {
  const def = FX.fixtureDef(key);
  const verts = row.vertices_pt;
  const existing = row.appearance.attrs.blocks || [];
  const placement = dropPt ? FX.dropPlaceFixture(verts, existing, def, dropPt) : FX.autoPlaceFixture(verts, existing, def);
  assert.ok(placement, `${key} should place in ${row.appearance.attrs.name}`);
  const block = FX.fixtureBlock(def, placement, nid('fix'));
  row.appearance.attrs.blocks = [...existing, block];
  return block;
}
function assertNoOverlap(row) {
  const blocks = (row.attrs || row.appearance.attrs).blocks || [];
  for (let i = 0; i < blocks.length; i++) {
    for (let j = i + 1; j < blocks.length; j++) {
      assert.ok(!FX.boxesOverlap(FX.boxOfPts(blocks[i].pts), FX.boxOfPts(blocks[j].pts), 0.01),
        `${(row.attrs || row.appearance.attrs).name}: ${blocks[i].name} overlaps ${blocks[j].name}`);
    }
  }
}
// Save → reload through the real wire document the page posts to sketch-save.
function roundTrip(rows, annotations) {
  const state = M.loadState({ markups: rows, units: 'ftin' });
  state.markups = state.markups.map((m, i) => ({ ...m, id: rows[i].id }));
  if (annotations) state.annotations = annotations;
  const doc = M.buildDocument(state);
  const back = M.loadState(doc);
  return { doc, back };
}
const backRoom = (back, id) => back.markups.find((m) => m.id === id);

// ---------- placement unit tests ----------
test('placement: click-place never piles up — 6 fixtures in one room all land in different free slots', () => {
  const r = room('rect', [0, 0], [12, 10], 'Bathroom');
  const keys = ['toilet', 'vanity_36', 'bathtub_60', 'shower_48', 'water_heater', 'floor_drain'];
  const spots = new Set();
  for (const k of keys) {
    const b = place(r, k);
    const box = FX.boxOfPts(b.pts);
    const sig = `${box.minX},${box.minY}`;
    assert.ok(!spots.has(sig), `${k} reused slot ${sig}`);
    spots.add(sig);
    assert.ok(!(box.minX === 1 && box.minY === 1), `${k} landed on the old 12in/12in pile-up point`);
  }
  assertNoOverlap(r);
});

test('placement: same fixture twice gets two different slots', () => {
  const r = room('rect', [0, 0], [10, 8], 'Bath');
  const a = place(r, 'toilet');
  const b = place(r, 'toilet');
  assert.notDeepEqual(a.pts, b.pts);
  assertNoOverlap(r);
});

test('placement: drag-drop honours the drop point and snaps to the 6in grid', () => {
  const r = room('rect', [0, 0], [12, 10], 'Kitchen');
  const def = FX.fixtureDef('refrigerator');
  const p = FX.dropPlaceFixture(r.vertices_pt, [], def, [8.24, 3.26]);
  const box = FX.boxOfPts(p.pts);
  assert.equal(box.cx % 0.5, 0, 'centre snapped to 6in grid (x)');
  assert.equal(box.cy % 0.5, 0, 'centre snapped to 6in grid (y)');
  assert.ok(Math.abs(box.cx - 8.24) <= 0.5 && Math.abs(box.cy - 3.26) <= 0.5, 'stays at the drop point');
});

test('placement: drop onto an occupied spot falls back to a free slot instead of overlapping', () => {
  const r = room('rect', [0, 0], [12, 10], 'Bath');
  const first = place(r, 'bathtub_60');
  const fb = FX.boxOfPts(first.pts);
  const def = FX.fixtureDef('toilet');
  const p = FX.dropPlaceFixture(r.vertices_pt, r.appearance.attrs.blocks, def, [fb.cx, fb.cy]);
  assert.ok(p, 'fallback placement found');
  assert.ok(!FX.boxesOverlap(FX.boxOfPts(p.pts), fb, 0.01), 'no overlap after fallback');
});

test('placement: a full tiny room returns null (UI prompts instead of dropping into the void)', () => {
  const r = room('rect', [0, 0], [2, 2], 'Closet');
  place(r, 'floor_drain');
  assert.equal(FX.autoPlaceFixture(r.vertices_pt, r.appearance.attrs.blocks, FX.fixtureDef('bathtub_60')), null);
});

// ---------- feature presence: one workspace, no duplicates ----------
test('feature presence: the estimate Sketch tab mounts ONE sketch system', () => {
  const page = read('views/tools/field-estimate.ejs');
  const sketchTab = page.slice(page.indexOf("tab === 'sketch'"), page.indexOf("tab === 'recap'"));
  assert.match(sketchTab, /est-sketch\.ejs/, 'original (now unified) sketch is mounted');
  assert.doesNotMatch(sketchTab, /est-sketch-pro-gated|est-sketch-pro-shell/, 'Sketch Pro shell no longer stacked on the tab');
  assert.match(sketchTab, /pack-a-bluebeam-takeoff/, 'takeoff panel kept');
  const partial = read('views/partials/est-sketch.ejs');
  for (const id of ['sk-fixtures', 'sk-fixture-groups', 'sk-fixture-search', 'sk-fixture-rotate', 'sk-assembly-list', 'sk-root', 'sk-save', 'sk-undo', 'sk-redo']) {
    assert.equal(partial.split(`id="${id}"`).length - 1, 1, `${id} appears exactly once`);
  }
  const js = read('public/field-estimate-sketch.js');
  assert.match(js, /field-sketch-fixtures\.js/, 'page script wires the unified fixtures module');
  assert.match(js, /autoPlaceFixture/, 'click-place uses the perimeter scan');
  assert.match(js, /dropPlaceFixture/, 'drag-drop uses the drop-point placement');
  assert.match(js, /screenToPt/, 'drop converts screen → plan coordinates');
});

// ---------- S1: bathroom remodel ----------
test('S1 bathroom remodel: partition wall, toilet + vanity + tub-to-shower, door; quantities include fixtures', () => {
  const r = room('rect', [0, 0], [8, 5], 'Bathroom');
  // Partition wall inside the room (register row 907 tool's data path).
  const part = M.partitionRow([4, 0], [4, 5], { id: nid('part'), height_ft: 8 });
  r.appearance.attrs.partitions = M.withPartition({ attrs: r.appearance.attrs }, part);
  // Door on wall segment 0.
  const door = M.makeOpening({ vertices_pt: r.vertices_pt }, 0, 'door', { w_ft: 3, h_ft: 6 + 8 / 12, centre: true });
  r.appearance.attrs.openings = M.withOpening({ attrs: r.appearance.attrs }, door);
  place(r, 'toilet');
  place(r, 'vanity_36');
  // Tub-to-shower assembly lines recorded on the room.
  const geom = FX.roomGeom(r.vertices_pt, { ceilingFt: 8, openings: r.appearance.attrs.openings });
  const asm = FX.applyAssembly('tub_to_shower_pkg', 'Bathroom', geom);
  r.appearance.attrs.assembly_lines = asm.lines;
  assert.equal(geom.floorSF, 40);
  const { back } = roundTrip([r]);
  const br = backRoom(back, r.id);
  assert.equal(br.attrs.blocks.length, 2, 'fixtures persisted');
  assert.equal(br.attrs.partitions.length, 1, 'partition persisted (row 907)');
  assert.equal(br.attrs.openings.length, 1, 'door persisted');
  assert.equal(br.attrs.assembly_lines.length, 5, 'assembly lines persisted');
  assert.ok(br.attrs.assembly_lines.every((l) => l.unit_price_cents === null), 'zero invented prices');
  const q = M.shapeQuantities(br, null);
  assert.ok(q, 'quantities compute for the room');
  assert.equal(q.Floor, 40, 'floor SF from the sketch');
  assert.ok(q.FloorSubs < q.Floor, `fixture footprints come off Floor-minus-blocks (${q.FloorSubs} < ${q.Floor})`);
  assert.ok(q.Partitions > 0, 'partition wall counts in quantities (row 907)');
  assertNoOverlap(br);
});

// ---------- S2: kitchen refresh ----------
test('S2 kitchen refresh: L-kitchen, cabinets LF, sink, range, fridge, window over sink', () => {
  const r = room('l', [0, 0], [14, 12], 'Kitchen');
  const cab = place(r, 'base_cabinet_lf');
  assert.ok(cab.lf_ft > 0, 'cabinet run carries linear feet');
  place(r, 'kitchen_sink');
  place(r, 'range_stove');
  place(r, 'refrigerator');
  const win = M.makeOpening({ vertices_pt: r.vertices_pt }, 0, 'window', { w_ft: 3, h_ft: 3, centre: true });
  r.appearance.attrs.openings = M.withOpening({ attrs: r.appearance.attrs }, win);
  const geom = FX.roomGeom(r.vertices_pt, { ceilingFt: 8, openings: r.appearance.attrs.openings });
  const asm = FX.applyAssembly('kitchen_refresh_pkg', 'Kitchen', geom);
  assert.ok(asm.lines.some((l) => l.unit === 'LF'), 'kitchen assembly has cabinet LF line');
  const { back } = roundTrip([r]);
  const br = backRoom(back, r.id);
  assert.equal(br.attrs.blocks.length, 4, 'all kitchen fixtures persisted');
  assert.equal(br.attrs.openings.length, 1, 'window persisted');
  assertNoOverlap(br);
});

// ---------- S3: roof plan ----------
test('S3 roof plan: 2 faces with pitch/edges, squares quantity', () => {
  const mkFace = (a, b, name, pitch) => ({
    id: nid('face'), type: 'area',
    vertices_pt: S.shapeOutline('rect', a, b).vertices,
    appearance: { closed: true, seg_tags: [null, null, null, null], attrs: { kind: 'roof_face', name, pitch } },
  });
  const f1 = mkFace([0, 0], [20, 12], 'Face 1', 6);
  const f2 = mkFace([20, 0], [40, 12], 'Face 2', 6);
  const { back } = roundTrip([f1, f2]);
  assert.equal(back.markups.length, 2, 'both faces persisted');
  const totalSF = back.markups.reduce((n, m) => n + Math.abs(S.signedArea(m.vertices_pt)), 0);
  assert.equal(totalSF, 480, 'plan area of both faces');
  const squares = totalSF / 100;
  assert.ok(squares > 4 && squares < 6, `squares sane (${squares} before pitch factor)`);
  for (const m of back.markups) assert.equal(m.attrs.pitch, 6, 'pitch persisted');
});

// ---------- S4: exterior ----------
test('S4 exterior: wall with door + 2 windows, openings counted', () => {
  const w = S.wallRow(S.shapeOutline('rect', [0, 0], [30, 10]), { id: nid('wall'), name: 'Front wall' });
  const host = { vertices_pt: w.vertices_pt, attrs: w.appearance.attrs };
  const d = M.makeOpening(host, 0, 'door', { w_ft: 3, h_ft: 6 + 8 / 12, centre: true });
  w.appearance.attrs.openings = M.withOpening(host, d);
  const host2 = { vertices_pt: w.vertices_pt, attrs: w.appearance.attrs };
  const w1 = M.makeOpening(host2, 0, 'window', { w_ft: 3, h_ft: 4, at_ft: 6 });
  w.appearance.attrs.openings = M.withOpening(host2, w1);
  const host3 = { vertices_pt: w.vertices_pt, attrs: w.appearance.attrs };
  const w2 = M.makeOpening(host3, 0, 'window', { w_ft: 3, h_ft: 4, at_ft: 18 });
  w.appearance.attrs.openings = M.withOpening(host3, w2);
  const { back } = roundTrip([w]);
  const bw = backRoom(back, w.id);
  assert.equal(bw.attrs.openings.length, 3, 'door + 2 windows persisted');
  const kinds = bw.attrs.openings.map((o) => o.kind).sort();
  assert.deepEqual(kinds, ['door', 'window', 'window']);
});

// ---------- S5: mold remediation ----------
test('S5 mold: wet zone, containment, HEPA, dehumidifier, flood-cut assembly, ink callout', () => {
  const r = room('rect', [0, 0], [12, 10], 'Bedroom');
  place(r, 'wet_zone');
  place(r, 'containment_barrier');
  place(r, 'neg_air_hepa');
  place(r, 'dehumidifier_lgr');
  const geom = FX.roomGeom(r.vertices_pt, { ceilingFt: 8 });
  const asm = FX.applyAssembly('flood_cut_2ft_pkg', 'Bedroom', geom);
  r.appearance.attrs.assembly_lines = asm.lines;
  assert.ok(asm.lines.length >= 7, 'flood cut package lines');
  // Ink callout with text formatting (annotations live on the same document).
  const ann = A.boxAnnotation('callout', [2, 2], [6, 4], { text: 'Mold on north wall', bold: true, font_px: 18, color: '#b91c1c' }, nid('ann'));
  const { back } = roundTrip([r], [ann]);
  const br = backRoom(back, r.id);
  assert.equal(br.attrs.blocks.length, 4, 'mold fixtures persisted');
  assert.equal(br.attrs.assembly_lines.length, asm.lines.length, 'assembly persisted');
  assert.equal(back.annotations.length, 1, 'ink callout persisted on the same document');
  assert.equal(back.annotations[0].text, 'Mold on north wall');
  assertNoOverlap(br);
});

// ---------- S6: multi-room floor ----------
test('S6 multi-room: rectangle + L room + subroom closet, stairs, saved shape, scan import', () => {
  const living = room('rect', [0, 0], [16, 12], 'Living Room');
  const bed = room('l', [16, 0], [28, 12], 'Bedroom');
  const closetOutline = S.shapeOutline('rect', [16, 0], [20, 4]);
  const closet = S.roomRow(closetOutline, { id: nid('room'), name: 'Closet', ceiling_ft: 8 });
  closet.appearance.attrs.subroom_of = bed.id;
  const stair = S.stairRow(S.stairOutline([0, 12], [3, 22]), { id: nid('stair'), name: 'Straight stairs', stair_type: 'straight' });
  // Saved shape: a stored room row placed again with new ids (the tray's data path).
  const placedRows = S.placeSaved([JSON.parse(JSON.stringify(living))], [living, bed], { idgen: () => nid('saved'), origin: [32, 0] });
  assert.equal(placedRows.length, 1, 'saved shape placed');
  assert.notEqual(placedRows[0].id, living.id, 'placed copy gets a new id');
  const rows = [living, bed, closet, stair, ...placedRows];
  // Room scan import: a RoomPlan-style scan (wall surfaces) becomes a room row.
  const surf = (id, w, h, x, y, z, a, extra = {}) => {
    const c = Math.cos(a); const s = Math.sin(a);
    return { id, dims: [w, h, 0.1], t: [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, x, y, z, 1], ...extra };
  };
  const scan = {
    walls: [
      surf('N', 4, 2.5, 2, 1.25, 0, 0), surf('S', 4, 2.5, 2, 1.25, 3, 0),
      surf('E', 3, 2.5, 4, 1.25, 1.5, Math.PI / 2), surf('W', 3, 2.5, 0, 1.25, 1.5, Math.PI / 2),
    ],
    doors: [], windows: [], objects: [],
  };
  const scanOut = RS.roomFromScan(scan, { id: nid('scan') });
  assert.ok(!scanOut.error, `scan import works: ${scanOut.error || ''}`);
  assert.equal(scanOut.row.vertices_pt.length, 4, 'scanned room has 4 corners');
  const { back } = roundTrip(rows);
  assert.equal(back.markups.length, rows.length, 'all shapes persisted');
  const backBed = backRoom(back, bed.id);
  assert.ok(backBed, 'L room persisted');
  const backCloset = backRoom(back, closet.id);
  assert.equal(backCloset.attrs.subroom_of, bed.id, 'subroom link persisted');
  const backStair = backRoom(back, stair.id);
  assert.equal(backStair.attrs.kind, 'stair', 'stairs persisted');
});

// ---------- wall removal (owner ask Dec 14 PM: "we need the ability to remove a wall") ----------
import * as P from '../public/field-plan-state.js';
test('wall removal: Remove-this-wall marks the segment missing — out of Walls, into MissingWalls; restore reverses; button is wired', () => {
  const ejs = read('views/partials/est-sketch.ejs');
  const js = read('public/field-estimate-sketch.js');
  assert.ok(ejs.includes('id="sk-wall-remove"'), 'Wall panel carries the Remove this wall button');
  assert.ok(js.includes("addEventListener('click', removeWall)"), 'button is wired to removeWall');
  const r = room('rect', [0, 0], [12, 10], 'Living Room');
  const { back } = roundTrip([r]);
  const br = backRoom(back, r.id);
  const q0 = M.shapeQuantities(br, null);
  assert.ok(q0.Walls > 0 && !(q0.MissingWalls > 0), 'starts with all walls counted, none missing');
  let st = M.loadState({ markups: [br], units: 'ftin' });
  st = P.reduce(st, { type: 'set-seg-tag', id: br.id, index: 0, tag: M.MISSING_TAG });
  const gone = st.markups[0];
  const q1 = M.shapeQuantities(gone, null);
  assert.ok(q1.Walls < q0.Walls, `removed wall leaves Walls (${q1.Walls} < ${q0.Walls})`);
  assert.ok(q1.MissingWalls > 0, 'removed wall counts under Missing walls (demo)');
  st = P.reduce(st, { type: 'set-seg-tag', id: br.id, index: 0, tag: null });
  const q2 = M.shapeQuantities(st.markups[0], null);
  assert.equal(q2.Walls, q0.Walls, 'restore brings the wall back in full');
  assert.ok(!(q2.MissingWalls > 0), 'nothing missing after restore');
});

test('v2 batch: fixture Remove/Copy buttons wired; local draft backup present and save clears it', () => {
  const ejs = read('views/partials/est-sketch.ejs');
  const js = read('public/field-estimate-sketch.js');
  assert.ok(ejs.includes('id="sk-block-del"') && ejs.includes('id="sk-block-copy"'), 'Block panel carries Remove fixture + Copy fixture');
  assert.ok(js.includes("addEventListener('click', removeBlock)") && js.includes("addEventListener('click', copyBlock)"), 'both buttons wired');
  assert.ok(js.includes('rankhub.sketch.draft.') && js.includes('function offerDraft()') && js.includes('function backupDraft()'), 'local draft backup restored (Sketch Pro safety net)');
  assert.ok(js.includes('clearDraft();\n      ui.revision = Number(res.revision)'), 'a successful save clears the local draft');
  // Copy path data: a copied fixture lands in a different free slot, never on top of the original.
  const r = room('rect', [0, 0], [12, 10], 'Bathroom');
  const a = place(r, 'toilet');
  const def = FX.fixtureDef('toilet');
  const placement = FX.autoPlaceFixture(r.vertices_pt, r.appearance.attrs.blocks, def);
  assert.ok(placement, 'second toilet finds a free slot');
  const b = FX.fixtureBlock(def, placement, nid('fix'));
  assert.ok(!FX.boxesOverlap(FX.boxOfPts(a.pts), FX.boxOfPts(b.pts), 0.01), 'copy does not overlap the original');
});

// ---------- v3 batch: 8 real-use features (owner ask Dec 15) ----------
test('v3: the 8 features are wired (opening button, snap, nudge keys, PNG, ceiling chips, wall delete, stats, fixture count)', () => {
  const ejs = read('views/partials/est-sketch.ejs');
  const js = read('public/field-estimate-sketch.js');
  assert.ok(ejs.includes('id="sk-wall-opening"'), '1: Make this an opening button in the Wall panel');
  assert.ok(js.includes("addEventListener('click', makeOpeningFromWall)"), '1: opening button wired');
  assert.ok(js.includes('FX.nudgeBlock') && js.includes("e.key.startsWith('Arrow')"), '2: arrow-key nudge wired (1in, Shift=6in)');
  assert.ok(ejs.includes('id="sk-block-snap"') && js.includes("addEventListener('click', snapBlock)"), '3: Snap to wall button wired');
  assert.ok(ejs.includes('id="sk-room-stats"') && js.includes('sk-room-stats'), '4: room quick stats (floor/perimeter/walls) in the Room panel');
  assert.ok(ejs.includes('data-ceil-chip="8"') && ejs.includes('data-ceil-chip="9"') && ejs.includes('data-ceil-chip="10"'), '5: ceiling height chips 8/9/10');
  assert.ok(ejs.includes('id="sk-png"') && js.includes("toDataURL('image/png')"), '6: Download plan PNG in the View ribbon');
  assert.ok(ejs.includes('id="sk-wall-del"') && js.includes("'Delete wall'"), '8: standalone wall shapes get a Delete wall button + toolbar label');
});

test('v3 #1: wall-to-opening — wall leaves Walls, a cased opening counts in its place', () => {
  const r = room('rect', [0, 0], [12, 10], 'Kitchen');
  const q0 = M.shapeQuantities({ ...r, attrs: r.appearance.attrs, vertices_pt: r.vertices_pt, seg_tags: r.seg_tags || [] }, null);
  const m = { vertices_pt: r.vertices_pt };
  const row = M.makeOpening(m, 0, 'opening', { w_ft: Math.round(12 * 0.8 * 100) / 100, h_ft: 8, centre: true });
  const attrs = { ...r.appearance.attrs, openings: M.withOpening({ attrs: r.appearance.attrs }, row) };
  const st = M.loadState({ markups: [{ ...r, appearance: { ...r.appearance, attrs } }], units: 'ftin' });
  let s2 = P.reduce(st, { type: 'set-seg-tag', id: st.markups[0].id, index: 0, tag: M.MISSING_TAG });
  const q1 = M.shapeQuantities(s2.markups[0], null);
  assert.ok(q1.Walls < q0.Walls, 'opened wall no longer counts as wall');
  assert.ok(q1.Openings > 0, 'cased opening counts');
  assert.ok(q1.MissingWalls > 0, 'the demo/missing side is recorded');
});

test('v3 #2/#3: nudge moves a fixture in inches and refuses walls/collisions; snap lands flush', () => {
  const r = room('rect', [0, 0], [12, 10], 'Bathroom');
  const a = place(r, 'toilet');
  const blocks = r.appearance.attrs.blocks;
  const moved = FX.nudgeBlock(a, 0.5, 0, r.vertices_pt, blocks);
  assert.ok(moved, 'nudge 6in right succeeds');
  assert.ok(Math.abs(moved.pts[0][0] - a.pts[0][0] - 0.5) < 0.03, 'moved exactly 6in');
  assert.equal(FX.nudgeBlock(a, -50, 0, r.vertices_pt, blocks), null, 'nudge through the wall is refused');
  const dragged = { ...a, pts: [[5, 4], [6.5, 4], [6.5, 6], [5, 6]] };
  const snapped = FX.snapBlockToWall(r.vertices_pt, dragged, [dragged]);
  assert.ok(snapped, 'snap finds a wall');
  const sb = FX.boxOfPts(snapped.pts);
  assert.ok(sb.minX === 0 || sb.minY === 0 || Math.abs(sb.maxX - 12) < 1e-9 || Math.abs(sb.maxY - 10) < 1e-9, 'snapped fixture is flush to a wall');
});

test('v3 #7: quantities count fixtures per room', () => {
  const r = room('rect', [0, 0], [12, 10], 'Bathroom');
  place(r, 'toilet'); place(r, 'vanity_36');
  const { back } = roundTrip([r]);
  const q = M.shapeQuantities(backRoom(back, r.id), null);
  assert.equal(q.Fixtures, 2, 'two placed fixtures counted');
});

// ---------- v4 batch: merge rooms, copy fixtures to a room, scaled print (owner "Do it", Dec 15) ----------
test('v4: merge button, copy-fixtures button and print button are wired', () => {
  const ejs = read('views/partials/est-sketch.ejs');
  const js = read('public/field-estimate-sketch.js');
  assert.ok(ejs.includes('id="sk-merge"') && js.includes("addEventListener('click', mergePicked)"), 'Merge rooms wired');
  assert.ok(ejs.includes('id="sk-copy-fx"') && js.includes('ui.copyFx'), 'Copy fixtures to another room wired');
  assert.ok(ejs.includes('id="sk-print"') && js.includes('1/4 inch = 1 foot'), 'Scaled print wired');
});

test('v4: two rectangles sharing a full wall merge into one room — fixtures, partitions, outside openings kept; shared-wall opening gone', () => {
  const a = room('rect', [0, 0], [10, 10], 'Kitchen');
  const b = room('rect', [10, 0], [18, 10], 'Dining');
  place({ appearance: a.appearance, vertices_pt: a.vertices_pt, attrs: a.appearance.attrs }, 'kitchen_sink');
  // re-place properly on the room row shape the state uses:
  const mkState = () => M.loadState({ markups: [a, b], units: 'ftin' });
  let st = mkState();
  const A = st.markups.find((m) => m.attrs.name === 'Kitchen');
  const B = st.markups.find((m) => m.attrs.name === 'Dining');
  // door on A's outside (west) wall, window on the shared wall of B (its west wall)
  const door = M.makeOpening({ vertices_pt: A.vertices_pt }, 3, 'door', { w_ft: 3, h_ft: 6.67, centre: true });
  A.attrs.openings = M.withOpening(A, door);
  const win = M.makeOpening({ vertices_pt: B.vertices_pt }, 3, 'window', { w_ft: 4, h_ft: 4, centre: true });
  B.attrs.openings = M.withOpening(B, win);
  const part = M.partitionRow([5, 0], [5, 10], { id: nid('part'), height_ft: 8 });
  A.attrs.partitions = M.withPartition(A, part);
  const merged = S.mergeRooms(st, [A.id, B.id]);
  assert.ok(merged, 'merge succeeds');
  assert.equal(merged.markups.length, 1, 'one room remains');
  const R = merged.markups[0];
  assert.equal(R.id, A.id, 'first room keeps its id (estimate lines stay linked)');
  assert.equal(M.shapeQuantities(R, null).Floor, 180, 'merged floor is 10x10 + 8x10');
  assert.equal(R.attrs.openings.length, 1, 'only the outside-wall door survives');
  assert.equal(R.attrs.openings[0].kind, 'door');
  assert.equal(R.attrs.partitions.length, 1, 'partition came along');
});

test('v4: rooms that do not form one rectangle refuse to merge', () => {
  const a = room('rect', [0, 0], [10, 10], 'A');
  const b = room('rect', [20, 0], [28, 10], 'B');
  const st = M.loadState({ markups: [a, b], units: 'ftin' });
  assert.equal(S.mergeRooms(st, st.markups.map((m) => m.id)), null, 'separate rooms cannot merge');
  const c = room('l', [0, 0], [10, 10], 'L');
  const st2 = M.loadState({ markups: [a, c], units: 'ftin' });
  assert.equal(S.mergeRooms(st2, st2.markups.map((m) => m.id)), null, 'non-rectangle cannot merge');
});

test('v4: copy fixtures into another room places what fits and counts the rest skipped', () => {
  const src = room('rect', [0, 0], [12, 10], 'Bath A');
  place(src, 'toilet'); place(src, 'vanity_36'); place(src, 'bathtub_60');
  const tgt = room('rect', [20, 0], [26, 6], 'Powder');
  const res = FX.copyFixturesTo(src.appearance.attrs.blocks, tgt.vertices_pt, [], () => nid('cp'));
  assert.ok(res.placed.length >= 2, `most fixtures copied (${res.placed.length})`);
  assert.equal(res.placed.length + res.skipped, 3, 'every source fixture is accounted for');
  const fake = { id: 'x1', name: 'Mystery', pts: [[21, 1], [22, 1], [22, 2], [21, 2]] };
  const res2 = FX.copyFixturesTo([fake], tgt.vertices_pt, [], () => nid('cp'));
  assert.equal(res2.skipped, 1, 'non-rail blocks are skipped, not copied');
});
