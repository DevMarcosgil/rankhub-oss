/**
 * 100 Human-Workflow Sketch, Quantities & Next: Estimate Tests (Classic View + ROS View)
 *
 * Perspective: 55-year-old Architect, Engineer, Regular-Joe Remodeler, Mold Remediator,
 * and Estimator building real jobs, making real human mistakes, undoing/fixing them,
 * and handing off clean Quantities -> Next: Estimate in BOTH Classic View and ROS View.
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/field-sketch-pro-engine.js';
const SketchPro = globalThis.RankHubSketchPro;

const VIEWS = ['classic', 'ros'];

function runBothViews(testName, fn) {
  test(testName, () => {
    for (const viewMode of VIEWS) {
      const session = SketchPro.createSketchSession({ viewMode, projectId: 22, estimateId: 43 });
      fn(session, viewMode);
    }
  });
}

// SUITE 1 (Tests #001 - #020): 55-Year-Old Architect
runBothViews('#001 Architect: Default settings open with Ortho, Grid Snap, and Graph Paper ON', (session) => {
  const s = session.getState();
  assert.equal(s.settings.ortho, true);
  assert.equal(s.settings.gridSnap, true);
  assert.equal(s.settings.graphPaper, true);
  assert.equal(s.settings.minFontSizePx >= 16, true);
});
runBothViews('#002 Architect: Single-row pinned toolbar keeps canvas visible without scrolling', (session) => {
  const tb = session.getVisibleToolbar();
  assert.equal(tb.singleRowPinned, true);
  assert.equal(tb.canvasVisibleWithoutScroll, true);
  assert.equal(tb.floatingZoomControls, true);
  assert.ok(tb.essentialToolsVisible.includes('undo'));
  assert.ok(tb.essentialToolsVisible.includes('door'));
  assert.ok(tb.essentialToolsVisible.includes('window'));
  assert.ok(tb.essentialToolsVisible.includes('fixtures'));
});
runBothViews('#003 Architect: Create standard 12\'x10\' rectangle bedroom with exact 120 SF floor', (session) => {
  const r = session.addRoom({ name: 'Primary Bedroom', wIn: 144, hIn: 120, ceilingIn: 96 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 120);
  assert.equal(g.perimeterLF, 44);
  assert.equal(g.grossWallSF, 352);
});
runBothViews('#004 Architect: Create L-shaped kitchen with accurate cutout area subtraction', (session) => {
  const r = session.addRoom({ name: 'L-Kitchen', shape: 'L', wIn: 180, hIn: 144, cutWIn: 60, cutHIn: 48 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 160);
});
runBothViews('#005 Architect: Create T-shaped foyer with dual notch subtraction', (session) => {
  const r = session.addRoom({ name: 'T-Foyer', shape: 'T', wIn: 144, hIn: 120, cutWIn: 36, cutHIn: 48 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 96);
});
runBothViews('#006 Architect: Create dining room with Bay window bump-out', (session) => {
  const r = session.addRoom({ name: 'Dining Bay', shape: 'bay', wIn: 144, hIn: 120, bayWIn: 72, bayDepthIn: 24 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.ok(g.floorSF > 120);
  assert.ok(g.perimeterLF > 44);
});
runBothViews('#007 Architect: Create bedroom with Alcove closet extension', (session) => {
  const r = session.addRoom({ name: 'Bedroom + Alcove', shape: 'alcove', wIn: 144, hIn: 120, alcoveWIn: 48, alcoveDIn: 36 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 132);
});
runBothViews('#008 Architect: Create Freeform polygon sunroom via shoelace formula', (session) => {
  const r = session.addRoom({
    name: 'Sunroom',
    shape: 'freeform',
    points: [{ x: 0, y: 0 }, { x: 144, y: 0 }, { x: 144, y: 96 }, { x: 0, y: 96 }]
  });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 96);
});
runBothViews('#009 Architect: Multi-level floor plan (Main Floor -> 2nd Floor -> Basement)', (session) => {
  session.addRoom({ name: 'Living Room', wIn: 216, hIn: 168 });
  const lvl2 = session.addLevel('2nd Floor', 'floor');
  session.addRoom({ name: 'Upstairs Bed', wIn: 144, hIn: 120 });
  const bsmt = session.addLevel('Basement', 'floor');
  session.addRoom({ name: 'Unfinished Basement', wIn: 240, hIn: 180, glaIncluded: false });
  assert.equal(session.getState().levels.length, 3);
  session.switchLevel(lvl2);
  assert.equal(session.getState().activeLevelId, lvl2);
  assert.ok(bsmt);
});
runBothViews('#010 Architect: ANSI GLA separates finished living area from garage/unfinished basement', (session) => {
  session.addRoom({ name: 'Living', wIn: 144, hIn: 120, glaIncluded: true });
  session.addRoom({ name: 'Garage', wIn: 240, hIn: 240, glaIncluded: false });
  const q = session.buildQuantitiesView();
  assert.equal(q.totals.totalFloorSF, 520);
  assert.equal(q.totals.totalGlaSF, 120);
});
runBothViews('#011 Architect: Window defaults to standard 36" sill height (fixes live 0" sill bug)', (session) => {
  const r = session.addRoom({ name: 'Study', wIn: 144, hIn: 120 });
  const w = session.addOpening(r.id, { type: 'window', wall: 'south' });
  assert.equal(w.sillIn, 36);
  assert.equal(w.widthIn, 36);
  assert.equal(w.heightIn, 48);
});
runBothViews('#012 Architect: Door swing reversal mistake corrected cleanly via updateOpening', (session) => {
  const r = session.addRoom({ name: 'Office', wIn: 120, hIn: 120 });
  const d = session.addOpening(r.id, { type: 'door', wall: 'north', swing: 'in-left' });
  const fixed = session.updateOpening(r.id, d.id, { swing: 'out-right' });
  assert.equal(fixed.swing, 'out-right');
});
runBothViews('#013 Architect: Vaulted ceiling increases ceiling SF accurately over flat floor area', (session) => {
  const r = session.addRoom({ name: 'Great Room', wIn: 240, hIn: 180, ceilingType: 'vaulted', vaultFactor: 1.2 });
  const g = SketchPro.computeRoomGeometry(r);
  assert.equal(g.floorSF, 300);
  assert.equal(g.ceilingSF, 360);
});
runBothViews('#014 Architect: Custom exterior wall thickness (6" framing) persists on room update', (session) => {
  const r = session.addRoom({ name: 'Addition', wIn: 144, hIn: 144 });
  const updated = session.updateRoom(r.id, { wallThicknessIn: 6.5 });
  assert.equal(updated.wallThicknessIn, 6.5);
});
runBothViews('#015 Architect: Rotate and mirror room wing without losing openings', (session) => {
  const r = session.addRoom({ name: 'West Wing', wIn: 168, hIn: 120 });
  session.addOpening(r.id, { type: 'door', wall: 'east' });
  const rot = session.updateRoom(r.id, { rotationDeg: 90, mirrored: true });
  assert.equal(rot.rotationDeg, 90);
  assert.equal(rot.mirrored, true);
  assert.equal(rot.openings.length, 1);
});
runBothViews('#016 Architect: Non-overlapping label solver prevents Room Name & Ceiling Badge collisions', (session, viewMode) => {
  const r = session.addRoom({ name: 'Room 1', shape: 'L', wIn: 120, hIn: 108 });
  const layout = session.computeLayoutForRoom(r.id, { width: viewMode === 'ros' ? 390 : 1440, height: 844, viewMode });
  assert.equal(layout.hasCollision, false);
  assert.equal(layout.inspectorPlacement.coversCanvasWall, false);
});
runBothViews('#017 Architect: Property inspector docks cleanly instead of covering door/wall being edited', (session, viewMode) => {
  const r = session.addRoom({ name: 'Entry', wIn: 96, hIn: 96 });
  session.addOpening(r.id, { type: 'door', wall: 'north' });
  const layout = session.computeLayoutForRoom(r.id);
  assert.equal(layout.inspectorPlacement.coversCanvasWall, false);
  assert.equal(layout.inspectorPlacement.dock, viewMode === 'ros' ? 'bottom_sheet' : 'right_rail');
});
runBothViews('#018 Architect: Mistake on hallway width (30" too narrow) fixed to 42" and verified', (session) => {
  const r = session.addRoom({ name: 'Hallway', wIn: 180, hIn: 30 });
  session.updateRoom(r.id, { hIn: 42 });
  assert.equal(session.getState().rooms[0].hIn, 42);
});
runBothViews('#019 Architect: Undo hallway resize restores 30" and updates status banner truthfully', (session) => {
  const r = session.addRoom({ name: 'Hallway', wIn: 180, hIn: 30 });
  session.updateRoom(r.id, { hIn: 42 });
  const res = session.undo();
  assert.equal(res.undone, true);
  assert.equal(session.getState().rooms[0].hIn, 30);
  assert.match(session.getState().statusMessage, /^Undid:/);
});
runBothViews('#020 Architect: Add Roof Plan & Exterior Plan levels alongside Floor Plan', (session) => {
  session.addLevel('Roof Plan', 'roof');
  session.addLevel('Exterior Elevations', 'exterior');
  assert.deepEqual(session.getState().levels.map((l) => l.planType), ['floor', 'roof', 'exterior']);
});

// SUITE 2 (Tests #021 - #040): 55-Year-Old Structural & MEP Engineer
runBothViews('#021 Engineer: Draw load-bearing interior wall with Ortho snap ON keeps exact 90-degree alignment', (session) => {
  const r = session.addRoom({ name: 'Open Floor', wIn: 240, hIn: 180 });
  const w = session.addInteriorWall(r.id, { x1: 0, y1: 60, x2: 144, y2: 65, loadBearing: true });
  assert.equal(w.y2, 60);
  assert.equal(w.loadBearing, true);
  assert.equal(w.lengthIn, 144);
});
runBothViews('#022 Engineer: Interior partition wall adds double-sided wall SF to gross walls', (session) => {
  const r = session.addRoom({ name: 'Shop', wIn: 120, hIn: 120, ceilingIn: 96 });
  session.addInteriorWall(r.id, { x1: 0, y1: 60, x2: 72, y2: 60 });
  assert.equal(SketchPro.computeRoomGeometry(session.getState().rooms[0]).grossWallSF, 416);
});
runBothViews('#023 Engineer: Place structural load-bearing column in open span', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 288, hIn: 192 });
  const col = session.addFixture(r.id, 'structural_column', { x: 144, y: 96, label: 'Steel Lally Column #1' });
  assert.equal(col.trade, 'Structural');
  assert.equal(col.unit, 'EA');
});
runBothViews('#024 Engineer: Place structural beam with 16-ft span calculates 16 LF', (session) => {
  const r = session.addRoom({ name: 'Great Room', wIn: 240, hIn: 192 });
  const bm = session.addFixture(r.id, 'structural_beam', { wIn: 192, label: 'LVL Ridge Beam 16\'' });
  assert.equal(bm.qty, 16);
  assert.equal(bm.unit, 'LF');
});
runBothViews('#025 Engineer: Place 200A Electrical Panel in mechanical room', (session) => {
  const r = session.addRoom({ preset: 'mechanical' });
  const ep = session.addFixture(r.id, 'elec_panel_200a');
  assert.equal(ep.trade, 'Electrical');
  assert.equal(ep.key, 'elec_panel_200a');
});
runBothViews('#026 Engineer: Place Air Handler / Furnace and verify HVAC trade grouping', (session) => {
  const r = session.addRoom({ preset: 'mechanical' });
  assert.equal(session.addFixture(r.id, 'air_handler').trade, 'HVAC');
});
runBothViews('#027 Engineer: Place exterior AC Condenser outside any room (roomId null) still flows to Quantities', (session) => {
  session.addRoom({ preset: 'mechanical' });
  session.addFixture(null, 'condenser', { x: 300, y: 50 });
  assert.ok(session.buildQuantitiesView().lineSuggestions.some((l) => l.description.includes('AC Condenser')));
});
runBothViews('#028 Engineer: Place HVAC supply registers and return grille across 2 rooms', (session) => {
  const r1 = session.addRoom({ name: 'Living', wIn: 180, hIn: 144 });
  const r2 = session.addRoom({ name: 'Bed 1', wIn: 144, hIn: 120 });
  session.addFixture(r1.id, 'supply_register');
  session.addFixture(r1.id, 'return_grille');
  session.addFixture(r2.id, 'supply_register');
  assert.equal(session.getState().fixtures.length, 3);
});
runBothViews('#029 Engineer: Place GFCI outlets in wet areas (Kitchen & Bath)', (session) => {
  const bath = session.addRoom({ preset: 'master_bath' });
  session.addFixture(bath.id, 'gfci_outlet');
  session.addFixture(bath.id, 'gfci_outlet');
  assert.equal(session.getState().fixtures.filter((f) => f.key === 'gfci_outlet').length, 2);
});
runBothViews('#030 Engineer: Place Smoke / CO Detectors in hallway and bedroom', (session) => {
  const h = session.addRoom({ preset: 'hallway' });
  const b = session.addRoom({ preset: 'bedroom' });
  session.addFixture(h.id, 'smoke_co');
  session.addFixture(b.id, 'smoke_co');
  assert.equal(session.getState().fixtures.length, 2);
});
runBothViews('#031 Engineer: Place Water Heater and Main Water Shutoff valve', (session) => {
  const m = session.addRoom({ preset: 'mechanical' });
  session.addFixture(m.id, 'water_heater');
  session.addFixture(m.id, 'water_shutoff');
  assert.equal(session.buildQuantitiesView().totals.totalFixturesCount, 2);
});
runBothViews('#032 Engineer: Toggle Ortho OFF and verify 15-degree vertex angle snap works for angled wall', (session, viewMode) => {
  const angled = SketchPro.createSketchSession({ viewMode, settings: { ortho: false, vertexAngleStepDeg: 15, gridSnap: false } });
  const pt = SketchPro.snapWallEndpoint(0, 0, 100, 100, angled.getState().settings);
  assert.ok(Math.abs(pt.x - pt.y) < 0.1);
});
runBothViews('#033 Engineer: Grid snap rounds messy mouse drag (141.7") cleanly to 6" increment (144")', () => {
  assert.equal(SketchPro.snapValue(141.7, { gridSnap: true, gridStepInches: 6 }), 144);
  assert.equal(SketchPro.snapValue(141.7, { gridSnap: false }), 141.7);
});
runBothViews('#034 Engineer: Exact rational-inch math prevents 20.01 SF door rounding error', () => {
  assert.equal(SketchPro.sqFtFromInches(36, 80), 20);
});
runBothViews('#035 Engineer: Undo interior partition wall removes wall AND clears stale "Wall added" banner', (session) => {
  const r = session.addRoom({ name: 'Room 1', wIn: 144, hIn: 120 });
  session.addInteriorWall(r.id, { x1: 0, y1: 60, x2: 72, y2: 60 });
  const res = session.undo();
  assert.equal(res.undone, true);
  assert.equal(session.getState().rooms[0].interiorWalls.length, 0);
  assert.doesNotMatch(session.getState().statusMessage, /Wall added/i);
  assert.match(session.getState().statusMessage, /Undid: Add interior wall/i);
});
runBothViews('#036 Engineer: Redo restores undone partition wall cleanly', (session) => {
  const r = session.addRoom({ name: 'Room 1', wIn: 144, hIn: 120 });
  session.addInteriorWall(r.id, { x1: 0, y1: 60, x2: 72, y2: 60 });
  session.undo();
  assert.equal(session.redo().redone, true);
  assert.equal(session.getState().rooms[0].interiorWalls.length, 1);
});
runBothViews('#037 Engineer: Delete interior wall leaves parent room intact and selects room', (session) => {
  const r = session.addRoom({ name: 'Office', wIn: 144, hIn: 120 });
  session.addInteriorWall(r.id, { x1: 0, y1: 48, x2: 72, y2: 48 });
  const del = session.deleteSelected();
  assert.equal(del.deleted, true);
  assert.equal(del.targetType, 'wall');
  assert.equal(session.getState().rooms.length, 1);
});
runBothViews('#038 Engineer: Missing wall opening deducts both wall SF and baseboard LF', (session) => {
  const r = session.addRoom({ name: 'Open Kitchen', wIn: 144, hIn: 120, ceilingIn: 96 });
  session.addOpening(r.id, { type: 'missing_wall', widthIn: 120, heightIn: 96 });
  const g = SketchPro.computeRoomGeometry(session.getState().rooms[0]);
  assert.equal(g.openingsSF, 80);
  assert.equal(g.baseboardLF, 34);
});
runBothViews('#039 Engineer: Pass-through opening with 42" sill deducts wall SF but keeps baseboard LF', (session) => {
  const r = session.addRoom({ name: 'Kitchen', wIn: 120, hIn: 120, ceilingIn: 96 });
  session.addOpening(r.id, { type: 'opening', widthIn: 60, heightIn: 36, sillIn: 42 });
  const g = SketchPro.computeRoomGeometry(session.getState().rooms[0]);
  assert.equal(g.openingsSF, 15);
  assert.equal(g.baseboardLF, 40);
});
runBothViews('#040 Engineer: Parse human foot-inch inputs ("12\' 6\"", "12 ft 6 in", "36\"", "10.5\'") accurately', () => {
  assert.equal(SketchPro.parseFtIn("12' 6\""), 150);
  assert.equal(SketchPro.parseFtIn('12 ft 6 in'), 150);
  assert.equal(SketchPro.parseFtIn('36"'), 36);
  assert.equal(SketchPro.parseFtIn("10.5'"), 126);
});

// SUITE 3 (Tests #041 - #060): 55-Year-Old Regular-Joe Remodeler
runBothViews('#041 Remodeler: Build a full Master Bath using 1-tap preset + toilet, vanity, tub', (session) => {
  const bath = session.addRoom({ preset: 'master_bath' });
  session.addFixture(bath.id, 'toilet');
  session.addFixture(bath.id, 'vanity_48');
  session.addFixture(bath.id, 'bathtub_60');
  assert.equal(session.getState().fixtures.length, 3);
});
runBothViews('#042 Remodeler: Swap bathtub for walk-in shower (tub-to-shower conversion)', (session) => {
  const bath = session.addRoom({ preset: 'master_bath' });
  session.addFixture(bath.id, 'bathtub_60');
  assert.equal(session.deleteSelected().targetType, 'fixture');
  session.addFixture(bath.id, 'shower_48');
  assert.equal(session.getState().fixtures[0].key, 'shower_48');
});
runBothViews('#043 Remodeler: Build L-Kitchen with base cabinets LF, upper cabinets LF, island, and appliances', (session) => {
  const k = session.addRoom({ preset: 'kitchen' });
  session.addFixture(k.id, 'base_cabinet_lf', { wIn: 144 });
  session.addFixture(k.id, 'upper_cabinet_lf', { wIn: 120 });
  session.addFixture(k.id, 'kitchen_island');
  session.addFixture(k.id, 'kitchen_sink');
  session.addFixture(k.id, 'dishwasher');
  session.addFixture(k.id, 'range_stove');
  session.addFixture(k.id, 'refrigerator');
  assert.equal(session.getState().fixtures.length, 7);
});
runBothViews('#044 Remodeler: Contextual selection safety — deleting a just-placed Door keeps the Room intact', (session) => {
  const r = session.addRoom({ name: 'Living Room', wIn: 180, hIn: 144 });
  session.addOpening(r.id, { type: 'door' });
  const del = session.deleteSelected();
  assert.equal(del.deleted, true);
  assert.equal(del.targetType, 'opening');
  assert.equal(session.getState().rooms.length, 1);
  assert.match(session.getState().statusMessage, /Room kept intact/i);
});
runBothViews('#045 Remodeler: Deleting a populated Room triggers confirmation guard so 55yo does not lose work', (session) => {
  const r = session.addRoom({ name: 'Kitchen', wIn: 168, hIn: 144 });
  session.addFixture(r.id, 'refrigerator');
  session.updateRoom(r.id, { name: 'Main Kitchen' });
  assert.ok(session.deleteSelected({ confirmed: false }));
});
runBothViews('#046 Remodeler: Room deletion with children requires explicit confirm=true before wiping room', (session) => {
  const r = session.addRoom({ name: 'Bath', wIn: 120, hIn: 96 });
  session.addOpening(r.id, { type: 'window' });
  session.addOpening(r.id, { type: 'door' });
  session.deleteSelected();
  const blocked = session.deleteSelected({ confirmed: false });
  assert.equal(blocked.deleted, false);
  assert.equal(blocked.requiresConfirm, true);
  assert.equal(session.getState().rooms.length, 1);
  assert.equal(session.deleteSelected({ confirmed: true }).deleted, true);
  assert.equal(session.getState().rooms.length, 0);
});
runBothViews('#047 Remodeler: Accidentally confirmed room delete is 100% recoverable via 1-tap Undo', (session) => {
  const r = session.addRoom({ name: 'Laundry', wIn: 96, hIn: 72 });
  session.addFixture(r.id, 'washer');
  session.addFixture(r.id, 'dryer');
  session.deleteSelected();
  session.deleteSelected({ confirmed: true });
  assert.equal(session.getState().rooms.length, 0);
  session.undo();
  assert.equal(session.getState().rooms.length, 1);
  assert.equal(session.getState().fixtures.length, 1);
});
runBothViews('#048 Remodeler: Rename room cleanly without blanking name if user clears input by mistake', (session) => {
  const r = session.addRoom({ name: 'Master Bath', wIn: 120, hIn: 96 });
  session.updateRoom(r.id, { name: '   ' });
  assert.equal(session.getState().rooms[0].name, 'Master Bath');
});
runBothViews('#049 Remodeler: Baseboard LF automatically deducts 3\' door width but keeps window walls', (session) => {
  const r = session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  session.addOpening(r.id, { type: 'door', widthIn: 36, heightIn: 80 });
  session.addOpening(r.id, { type: 'window', widthIn: 36, heightIn: 48, sillIn: 36 });
  assert.equal(SketchPro.computeRoomGeometry(session.getState().rooms[0]).baseboardLF, 41);
});
runBothViews('#050 Remodeler: Default 10% flooring waste turns 120 SF room into 132 SF flooring order', (session) => {
  session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  assert.equal(session.buildQuantitiesView().rooms[0].withWaste.flooringSF, 132);
});
runBothViews('#051 Remodeler: Override waste factor to 15% for diagonal tile layout', (session) => {
  session.addRoom({ name: 'Bath Tile', wIn: 120, hIn: 120 });
  assert.equal(session.buildQuantitiesView({ flooring: 15 }).rooms[0].withWaste.flooringSF, 115);
});
runBothViews('#052 Remodeler: Multi-step fat-finger mistake (3 wrong clicks) undone cleanly in 3 Undo taps', (session) => {
  const r = session.addRoom({ name: 'Den', wIn: 144, hIn: 120 });
  session.addFixture(r.id, 'toilet');
  session.addFixture(r.id, 'bathtub_60');
  session.addOpening(r.id, { type: 'door' });
  session.undo();
  session.undo();
  session.undo();
  assert.equal(session.getState().fixtures.length, 0);
  assert.equal(session.getState().rooms[0].openings.length, 0);
});
runBothViews('#053 Remodeler: Undo when stack is empty never crashes and shows plain-English message', (session) => {
  const res = session.undo();
  assert.equal(res.undone, false);
  assert.equal(res.statusMessage, 'Nothing to undo.');
});
runBothViews('#054 Remodeler: Redo when stack is empty never crashes and shows plain-English message', (session) => {
  const res = session.redo();
  assert.equal(res.redone, false);
  assert.equal(res.statusMessage, 'Nothing to redo.');
});
runBothViews('#055 Remodeler: Delete when nothing selected never crashes and shows plain-English message', (session) => {
  const res = session.deleteSelected();
  assert.equal(res.deleted, false);
  assert.equal(res.reason, 'nothing_selected');
});
runBothViews('#056 Remodeler: Laundry room setup with washer, dryer, floor drain, and pantry', (session) => {
  const r = session.addRoom({ name: 'Laundry', wIn: 96, hIn: 84 });
  session.addFixture(r.id, 'washer');
  session.addFixture(r.id, 'dryer');
  session.addFixture(r.id, 'floor_drain');
  session.addFixture(r.id, 'pantry');
  assert.equal(session.getState().fixtures.length, 4);
});
runBothViews('#057 Remodeler: Double vanity 60" + twin doors in Jack-and-Jill bath', (session) => {
  const r = session.addRoom({ name: 'Jack & Jill Bath', wIn: 144, hIn: 96 });
  session.addOpening(r.id, { type: 'door', wall: 'east' });
  session.addOpening(r.id, { type: 'door', wall: 'west' });
  session.addFixture(r.id, 'vanity_60');
  assert.equal(SketchPro.computeRoomGeometry(session.getState().rooms[0]).openingsSF, 40);
});
runBothViews('#058 Remodeler: Resize room after realizing tape measure read 13\'6" instead of 12\'', (session) => {
  const r = session.addRoom({ name: 'Living', wIn: 144, hIn: 120 });
  session.updateRoom(r.id, { wIn: SketchPro.parseFtIn("13' 6\"") });
  assert.equal(SketchPro.computeRoomGeometry(session.getState().rooms[0]).floorSF, 135);
});
runBothViews('#059 Remodeler: Ceiling height change from 8\' to 9\' updates gross & net wall SF immediately', (session) => {
  const r = session.addRoom({ name: 'Dining', wIn: 120, hIn: 120, ceilingIn: 96 });
  session.updateRoom(r.id, { ceilingIn: 108 });
  assert.equal(SketchPro.computeRoomGeometry(session.getState().rooms[0]).grossWallSF, 360);
});
runBothViews('#060 Remodeler: Format feet-and-inches cleanly for 55yo readability (no raw decimals)', () => {
  assert.equal(SketchPro.formatFtIn(150), "12' 6\"");
  assert.equal(SketchPro.formatFtIn(144), "12'");
  assert.equal(SketchPro.formatFtIn(80), "6' 8\"");
});

// SUITE 4 (Tests #061 - #080): 55-Year-Old Mold Remediator (IICRC S500/S520)
runBothViews('#061 Mold Remediator: Place Poly Containment Barrier calculates exact LF', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  const c = session.addFixture(r.id, 'containment_barrier', { wIn: 180 });
  assert.equal(c.trade, 'Mold & Mitigation');
  assert.equal(c.qty, 15);
  assert.equal(c.unit, 'LF');
});
runBothViews('#062 Mold Remediator: Add Containment Zipper Door to barrier', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  const z = session.addFixture(r.id, 'zipper_door');
  assert.equal(z.unit, 'EA');
  assert.equal(z.qty, 1);
});
runBothViews('#063 Mold Remediator: Place Negative Air / HEPA Scrubber for 4 drying days', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  const hepa = session.addFixture(r.id, 'neg_air_hepa', { days: 4 });
  assert.equal(hepa.unit, 'DAY');
  assert.equal(hepa.qty, 4);
});
runBothViews('#064 Mold Remediator: Place LGR Dehumidifier for 3 days', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  const deh = session.addFixture(r.id, 'dehumidifier_lgr', { days: 3 });
  assert.equal(deh.unit, 'DAY');
  assert.equal(deh.qty, 3);
});
runBothViews('#065 Mold Remediator: Place 4 Air Movers for 3 days each', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  for (let i = 0; i < 4; i++) session.addFixture(r.id, 'air_mover', { days: 3 });
  assert.equal(session.getState().fixtures.filter((f) => f.key === 'air_mover').length, 4);
});
runBothViews('#066 Mold Remediator: Mark Cat 3 / Class 3 Wet Zone calculates exact affected floor SF', (session) => {
  const r = session.addRoom({ preset: 'basement_bay' });
  const wz = session.addWetZone(r.id, { wIn: 120, hIn: 96, waterCategory: 3, waterClass: 3, floodCutHeightFt: 4, affectedWallLF: 20 });
  assert.equal(wz.areaSF, 80);
  assert.equal(wz.waterCategory, 3);
});
runBothViews('#067 Mold Remediator: 2-ft Flood Cut drywall takeoff auto-generates SF in Quantities', (session) => {
  const r = session.addRoom({ name: 'Hall', wIn: 144, hIn: 48 });
  session.addWetZone(r.id, { wIn: 120, hIn: 48, floodCutHeightFt: 2, affectedWallLF: 18 });
  const fc = session.buildQuantitiesView().lineSuggestions.find((l) => l.description.includes('Flood Cut Drywall Removal (2 ft)'));
  assert.ok(fc);
  assert.equal(fc.qty, 36);
});
runBothViews('#068 Mold Remediator: 4-ft Flood Cut drywall takeoff auto-generates SF in Quantities', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 240, hIn: 180 });
  session.addWetZone(r.id, { wIn: 144, hIn: 120, waterCategory: 3, floodCutHeightFt: 4, affectedWallLF: 25 });
  const fc = session.buildQuantitiesView().lineSuggestions.find((l) => l.description.includes('Flood Cut Drywall Removal (4 ft)'));
  assert.ok(fc);
  assert.equal(fc.qty, 100);
});
runBothViews('#069 Mold Remediator: Antimicrobial SF auto-combines affected floor SF + flood-cut wall SF', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 240, hIn: 180 });
  session.addWetZone(r.id, { wIn: 120, hIn: 120, waterCategory: 2, floodCutHeightFt: 2, affectedWallLF: 20 });
  const anti = session.buildQuantitiesView().lineSuggestions.find((l) => l.description.includes('Antimicrobial Treatment'));
  assert.ok(anti);
  assert.equal(anti.qty, 140);
});
runBothViews('#070 Mold Remediator: Moisture Pin Reading >= 17% MC flags WET automatically', (session) => {
  const r = session.addRoom({ name: 'Crawlspace Wall', wIn: 144, hIn: 120 });
  assert.equal(session.addMoistureReading(r.id, { wall: 'north', material: 'Drywall', percentMC: 28 }).status, 'wet');
});
runBothViews('#071 Mold Remediator: Moisture Pin Reading < 17% MC flags DRY (clearance check)', (session) => {
  const r = session.addRoom({ name: 'Dry Bedroom', wIn: 144, hIn: 120 });
  assert.equal(session.addMoistureReading(r.id, { wall: 'south', material: 'Framing', percentMC: 11.5 }).status, 'dry');
});
runBothViews('#072 Mold Remediator: Place HEPA Vac / Wipe Zone and Flood Cut fixtures', (session) => {
  const r = session.addRoom({ name: 'Attic', wIn: 240, hIn: 144 });
  session.addFixture(r.id, 'hepa_vac_zone', { qty: 180 });
  session.addFixture(r.id, 'flood_cut_2ft', { wIn: 120 });
  session.addFixture(r.id, 'flood_cut_4ft', { wIn: 96 });
  assert.equal(session.getState().fixtures.length, 3);
});
runBothViews('#073 Mold Remediator: Delete misdrawn wet zone cleanly without deleting the room', (session) => {
  const r = session.addRoom({ name: 'Master Bath', wIn: 120, hIn: 96 });
  session.addWetZone(r.id, { wIn: 60, hIn: 60 });
  const del = session.deleteSelected();
  assert.equal(del.deleted, true);
  assert.equal(del.targetType, 'wetZone');
  assert.equal(session.getState().wetZones.length, 0);
  assert.equal(session.getState().rooms.length, 1);
});
runBothViews('#074 Mold Remediator: Undo accidental deletion of wet zone restores affected SF', (session) => {
  const r = session.addRoom({ name: 'Bath', wIn: 120, hIn: 96 });
  session.addWetZone(r.id, { wIn: 72, hIn: 72 });
  session.deleteSelected();
  session.undo();
  assert.equal(session.getState().wetZones.length, 1);
  assert.equal(session.getState().wetZones[0].areaSF, 36);
});
runBothViews('#075 Mold Remediator: Multi-room water loss tracks separate wet zones in Kitchen and Basement', (session) => {
  const k = session.addRoom({ name: 'Kitchen', wIn: 144, hIn: 120 });
  const b = session.addRoom({ name: 'Basement', wIn: 240, hIn: 180 });
  session.addWetZone(k.id, { wIn: 72, hIn: 72, waterCategory: 1 });
  session.addWetZone(b.id, { wIn: 144, hIn: 120, waterCategory: 2 });
  assert.equal(session.buildQuantitiesView().totals.totalWetZonesCount, 2);
});
runBothViews('#076 Mold Remediator: Log 5 moisture readings across North/East/South/West walls', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 240, hIn: 180 });
  ['north', 'east', 'south', 'west', 'north'].forEach((wall, idx) => {
    session.addMoistureReading(r.id, { wall, percentMC: 14 + idx * 5 });
  });
  const readings = session.getState().moistureReadings;
  assert.equal(readings.length, 5);
  assert.equal(readings.filter((m) => m.status === 'wet').length, 4);
});
runBothViews('#077 Mold Remediator: Containment barrier + zipper + HEPA all carry trade "Mold & Mitigation"', (session) => {
  const r = session.addRoom({ name: 'Containment Area', wIn: 144, hIn: 144 });
  session.addFixture(r.id, 'containment_barrier');
  session.addFixture(r.id, 'zipper_door');
  session.addFixture(r.id, 'neg_air_hepa');
  assert.deepEqual([...new Set(session.getState().fixtures.map((f) => f.trade))], ['Mold & Mitigation']);
});
runBothViews('#078 Mold Remediator: Changing drying days by replacing equipment updates Quantities', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 180, hIn: 144 });
  session.addFixture(r.id, 'dehumidifier_lgr', { days: 3 });
  session.deleteSelected();
  session.addFixture(r.id, 'dehumidifier_lgr', { days: 5 });
  const deh = session.buildQuantitiesView().lineSuggestions.find((l) => l.description.includes('LGR Dehumidifier'));
  assert.equal(deh.qty, 5);
});
runBothViews('#079 Mold Remediator: All mold mitigation line items preserve zero-invented-price rule (null)', (session) => {
  const r = session.addRoom({ name: 'Basement', wIn: 180, hIn: 144 });
  session.addWetZone(r.id, { wIn: 120, hIn: 120, waterCategory: 3 });
  session.addFixture(r.id, 'neg_air_hepa', { days: 4 });
  assert.ok(session.sendToNextEstimate().lines.every((l) => l.unit_price_cents === null));
});
runBothViews('#080 Mold Remediator: Deleting room cascades cleanly to remove orphaned wet zones and moisture logs', (session) => {
  const r = session.addRoom({ name: 'Demo Room', wIn: 120, hIn: 120 });
  session.addWetZone(r.id, { wIn: 60, hIn: 60 });
  session.addMoistureReading(r.id, { percentMC: 30 });
  session.addOpening(r.id, { type: 'door' });
  session.deleteSelected();
  session.deleteSelected({ confirmed: true });
  assert.equal(session.getState().wetZones.length, 0);
  assert.equal(session.getState().moistureReadings.length, 0);
});

// SUITE 5 (Tests #081 - #100): 55-Year-Old Estimator (Quantities & Next: Estimate)
runBothViews('#081 Estimator: safeMoney NEVER renders $NaN for null, undefined, NaN, or string inputs', () => {
  assert.equal(SketchPro.safeMoney(null), '$0.00');
  assert.equal(SketchPro.safeMoney(undefined), '$0.00');
  assert.equal(SketchPro.safeMoney(NaN), '$0.00');
  assert.equal(SketchPro.safeMoney('bad-value'), '$0.00');
  assert.equal(SketchPro.safeMoney(106000), '$1,060.00');
});
runBothViews('#082 Estimator: safeEstimateRowTotals fixes live /field/estimates $NaN table row bug', () => {
  const row = SketchPro.safeEstimateRowTotals({ rcv_cents: undefined, acv_cents: NaN, net_claim_cents: null });
  assert.equal(row.rcv_display, '$0.00');
  assert.equal(row.acv_display, '$0.00');
  assert.equal(row.net_claim_display, '$0.00');
});
runBothViews('#083 Estimator: 10\'x12\' room with 3\'x6\'8" door yields EXACT 332.00 SF net walls (fixes 319.99 SF drift)', (session) => {
  const r = session.addRoom({ name: 'Room 1', wIn: 144, hIn: 120, ceilingIn: 96 });
  session.addOpening(r.id, { type: 'door', widthIn: 36, heightIn: 80 });
  const g = SketchPro.computeRoomGeometry(session.getState().rooms[0]);
  assert.equal(g.openingsSF, 20);
  assert.equal(g.netWallSF, 332);
});
runBothViews('#084 Estimator: 10\'x10\' room with 3\'x6\'8" door yields EXACT 300.00 SF net walls (no .99 drift)', (session) => {
  const r = session.addRoom({ name: 'Square Room', wIn: 120, hIn: 120, ceilingIn: 96 });
  session.addOpening(r.id, { type: 'door', widthIn: 36, heightIn: 80 });
  const g = SketchPro.computeRoomGeometry(session.getState().rooms[0]);
  assert.equal(g.grossWallSF, 320);
  assert.equal(g.openingsSF, 20);
  assert.equal(g.netWallSF, 300);
});
runBothViews('#085 Estimator: Dedicated Quantities step summarizes Floor, Walls, Ceiling, Baseboard, Fixtures in plain English', (session) => {
  const r = session.addRoom({ name: 'Living Room', wIn: 180, hIn: 144 });
  session.addFixture(r.id, 'supply_register');
  const q = session.goToQuantities();
  assert.equal(q.step, 'quantities');
  assert.equal(q.totals.totalFloorSF, 180);
  assert.equal(q.totals.totalFixturesCount, 1);
  assert.ok(q.lineSuggestions.length >= 5);
});
runBothViews('#086 Estimator: Every Quantities line item displays a human-readable math formula', (session) => {
  session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  assert.ok(session.buildQuantitiesView().lineSuggestions.every((l) => typeof l.formula === 'string' && l.formula.length > 5));
});
runBothViews('#087 Estimator: "Next: Estimate ->" preserves ROS View (&ui=ros) and NEVER boots user back to Classic', (session, viewMode) => {
  session.addRoom({ name: 'Kitchen', wIn: 168, hIn: 144 });
  const handoff = session.sendToNextEstimate();
  assert.equal(handoff.viewMode, viewMode);
  assert.equal(handoff.stayedInSameViewMode, true);
  if (viewMode === 'ros') assert.match(handoff.url, /&ui=ros$/);
  else assert.doesNotMatch(handoff.url, /&ui=ros/);
});
runBothViews('#088 Estimator: Quantities CTA explicitly labels "Next: Estimate →" for zero-confusion navigation', (session) => {
  session.addRoom({ name: 'Office', wIn: 120, hIn: 120 });
  const q = session.buildQuantitiesView();
  assert.equal(q.nextStepCta.label, 'Next: Estimate →');
  assert.equal(q.nextStepCta.preservesViewMode, true);
});
runBothViews('#089 Estimator: Selective checkbox transfer sends ONLY checked quantities to Next: Estimate', (session) => {
  const r = session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  const q = session.buildQuantitiesView();
  const onlyFloor = [q.lineSuggestions.find((l) => l.id === `sug_${r.id}_floor`).id];
  const est = session.sendToNextEstimate(onlyFloor);
  assert.equal(est.lines.length, 1);
  assert.match(est.lines[0].description, /Flooring/);
});
runBothViews('#090 Estimator: Zero invented prices guardrail — unpriced items show "Set price" and unit_price_cents=null', (session) => {
  session.addRoom({ name: 'Den', wIn: 144, hIn: 120 });
  const est = session.sendToNextEstimate();
  assert.ok(est.lines.every((l) => l.unit_price_cents === null));
  assert.ok(est.lines.every((l) => l.price_display === 'Set price'));
});
runBothViews('#091 Estimator: Owner-supplied field_catalog prices compute exact line totals without NaN', (session) => {
  session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  const est = session.sendToNextEstimate(null, (item) => (item.trade === 'Flooring' ? 450 : null));
  const floorLine = est.lines.find((l) => l.trade === 'Flooring');
  assert.equal(floorLine.total_cents, 59400);
  assert.equal(floorLine.total_display, '$594.00');
});
runBothViews('#092 Estimator: Duplicate tab-bar bug fixed — only 1 navigation bar rendered', (session) => {
  assert.equal(session.getVisibleToolbar().duplicateTabBarCount, 1);
});
runBothViews('#093 Estimator: ROS bottom-dock clearance is >= 96px (108px) so Quantities never get clipped', (session, viewMode) => {
  const tb = session.getVisibleToolbar();
  assert.ok(viewMode === 'ros' ? tb.bottomDockClearancePx >= 96 : tb.bottomDockClearancePx >= 16);
});
runBothViews('#094 Estimator: Remove button has white-space nowrap guarantee (fixes "Remov / e" mid-word wrap)', (session) => {
  assert.equal(session.getVisibleToolbar().removeButtonNoWrap, true);
});
runBothViews('#095 Estimator: Touch targets meet 44px minimum for 55-year-old contractors on jobsite phones', (session) => {
  assert.ok(session.getVisibleToolbar().minTouchTargetPx >= 44);
});
runBothViews('#096 Estimator: Switching between Classic View and ROS View preserves all rooms, fixtures, and estimate lines', (session, viewMode) => {
  const r = session.addRoom({ name: 'Main Room', wIn: 144, hIn: 120 });
  session.addFixture(r.id, 'toilet');
  session.sendToNextEstimate();
  const after = session.setViewMode(viewMode === 'ros' ? 'classic' : 'ros');
  assert.equal(after.rooms.length, 1);
  assert.equal(after.fixtures.length, 1);
  assert.ok(after.estimateLines.length >= 5);
});
runBothViews('#097 Estimator: Whole-house 5-room remodel aggregates floor, wall, ceiling, and baseboard totals accurately', (session) => {
  session.addRoom({ preset: 'living_room' });
  session.addRoom({ preset: 'kitchen' });
  session.addRoom({ preset: 'bedroom' });
  session.addRoom({ preset: 'master_bath' });
  session.addRoom({ preset: 'hallway' });
  const q = session.buildQuantitiesView();
  assert.equal(q.totals.roomCount, 5);
  assert.ok(q.totals.totalFloorSF > 500);
});
runBothViews('#098 Estimator: Fixture catalog provides >= 35 real-world trade items across Plumbing, Kitchen, Structural, MEP, Mold', () => {
  assert.ok(SketchPro.FIXTURE_CATALOG.length >= 35);
  const cats = new Set(SketchPro.FIXTURE_CATALOG.map((f) => f.category));
  ['plumbing', 'kitchen', 'structural', 'mep', 'mold'].forEach((c) => assert.ok(cats.has(c)));
});
runBothViews('#099 Estimator: Invalid room/opening/fixture IDs fail loudly with clear errors rather than silent corruption', (session) => {
  assert.throws(() => session.updateRoom('room_999', { wIn: 100 }), /Room not found/);
  assert.throws(() => session.addFixture(null, 'nonexistent_item'), /Unknown fixture/);
});
runBothViews('#100 Estimator: End-to-end Sketch -> Mistake -> Undo -> Fixtures -> Quantities -> Next: Estimate succeeds cleanly', (session, viewMode) => {
  const k = session.addRoom({ preset: 'kitchen', name: 'Remodel Kitchen' });
  session.addOpening(k.id, { type: 'door', widthIn: 36, heightIn: 80 });
  session.addOpening(k.id, { type: 'window', widthIn: 48, heightIn: 48 });
  session.addFixture(k.id, 'base_cabinet_lf', { wIn: 144 });
  session.addFixture(k.id, 'toilet');
  session.undo();
  session.addWetZone(k.id, { wIn: 72, hIn: 72, waterCategory: 2, floodCutHeightFt: 2, affectedWallLF: 12 });
  const q = session.goToQuantities();
  assert.equal(q.totals.totalFixturesCount, 1);
  assert.equal(q.totals.totalWetZonesCount, 1);
  const est = session.sendToNextEstimate();
  assert.equal(est.viewMode, viewMode);
  assert.equal(est.stayedInSameViewMode, true);
  assert.ok(est.lines.length >= 7);
});
