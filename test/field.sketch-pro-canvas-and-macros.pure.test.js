/**
 * Sketch Pro v2.1 Canvas, Wall-to-Wall Snapping, Blueprint Calibration,
 * Photo Pins, 1-Tap Scope Assemblies & Printable Floor Plan/Drying Log Tests
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import '../public/field-sketch-pro-engine.js';
import '../public/field-sketch-pro-canvas.js';
const SketchPro = globalThis.RankHubSketchPro;
const Canvas = globalThis.RankHubSketchProCanvas;

test('C01: Wall-to-wall room snapping joins adjacent room flush on east edge within 12" tolerance', () => {
  const r1 = { id: 'r1', levelId: 'lvl_1', x: 0, y: 0, wIn: 144, hIn: 120 };
  const moving = { id: 'r2', levelId: 'lvl_1', x: 150, y: 4, wIn: 120, hIn: 120 };
  const res = Canvas.snapRoomToAdjacentWall(moving, [r1], 12);
  assert.equal(res.snapped, true);
  assert.equal(res.x, 144);
  assert.equal(res.y, 0);
  assert.equal(res.snappedTo.roomId, 'r1');
});

test('C02: Wall-to-wall snapping ignores rooms on a different floor level', () => {
  const r1 = { id: 'r1', levelId: 'lvl_1', x: 0, y: 0, wIn: 144, hIn: 120 };
  const upstairs = { id: 'r2', levelId: 'lvl_2', x: 148, y: 0, wIn: 120, hIn: 120 };
  const res = Canvas.snapRoomToAdjacentWall(upstairs, [r1], 12);
  assert.equal(res.snapped, false);
  assert.equal(res.x, 148);
});

test('C03: Fixture wall-snap aligns vanity flush against nearest north wall with 0° rotation', () => {
  const bath = { wIn: 120, hIn: 96 };
  const vanity = { x: 40, y: 6, wIn: 36, dIn: 21 };
  const res = Canvas.snapFixtureToWall(vanity, bath, 0);
  assert.equal(res.wall, 'north');
  assert.equal(res.y, 0);
  assert.equal(res.rotationDeg, 0);
});

test('C04: Fixture wall-snap aligns toilet flush against south wall with 180° rotation', () => {
  const bath = { wIn: 120, hIn: 96 };
  const toilet = { x: 50, y: 65, wIn: 18, dIn: 28 };
  const res = Canvas.snapFixtureToWall(toilet, bath, 0);
  assert.equal(res.wall, 'south');
  assert.equal(res.y, 68);
  assert.equal(res.rotationDeg, 180);
});

test('C05: Fixture rotation handle cycles cleanly in 90° and 15° increments', () => {
  let fx = { id: 'f1', rotationDeg: 270 };
  fx = Canvas.rotateFixture(fx, 90);
  assert.equal(fx.rotationDeg, 0);
  fx = Canvas.rotateFixture(fx, -15);
  assert.equal(fx.rotationDeg, 345);
});

test('C06: 2-Point blueprint scale calibration converts pixels to exact feet/inches', () => {
  const cal = Canvas.calibrateBlueprintScale({ x: 100, y: 50 }, { x: 448, y: 50 }, "14' 6\"");
  assert.equal(cal.realInches, 174);
  assert.equal(cal.pixelsPerInch, 2);
  assert.equal(cal.pixelsPerFoot, 24);
  assert.equal(Canvas.pixelsToInches(288, cal), 144);
});

test('C07: Blueprint calibration rejects zero-distance or invalid inputs cleanly', () => {
  assert.throws(() => Canvas.calibrateBlueprintScale({ x: 10, y: 10 }, { x: 10, y: 10 }, "10'"), /Calibration requires/);
});

test('C08: Photo pins attach to rooms with damage tags and remove cleanly', () => {
  const store = Canvas.createPhotoPinStore();
  const p1 = store.addPin({ roomId: 'room_1', x: 36, y: 12, tag: 'Mold', caption: 'Black growth behind vanity' });
  const p2 = store.addPin({ roomId: 'room_1', x: 80, y: 48, tag: 'Water', caption: 'Saturated tack strip' });
  assert.equal(store.listPins('room_1').length, 2);
  assert.equal(store.removePin(p1.id), true);
  assert.equal(store.listPins('room_1').length, 1);
  assert.equal(store.listPins('room_1')[0].id, p2.id);
});

test('C09: 1-Tap Scope Assembly — Standard 2\' Flood Cut Package builds 7 lines with zero invented prices', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'ros' });
  const r = s.addRoom({ name: 'Basement', wIn: 144, hIn: 120, ceilingIn: 96 });
  const res = Canvas.applyScopeAssembly('flood_cut_2ft_pkg', r, { affectedWallLF: 20 });
  assert.equal(res.lines.length, 7);
  assert.equal(res.lines[0].qty, 40);
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
});

test('C10: 1-Tap Scope Assembly — Tub-to-Shower Conversion includes 15% tile waste & null prices', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'classic' });
  const r = s.addRoom({ preset: 'master_bath' });
  const res = Canvas.applyScopeAssembly('tub_to_shower_pkg', r);
  const floorTile = res.lines.find((l) => l.trade === 'Flooring');
  assert.equal(floorTile.qty, 92);
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
});

test('C11: 1-Tap Scope Assembly — Kitchen Refresh calculates countertop SF and backsplash SF', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'classic' });
  const r = s.addRoom({ preset: 'kitchen' });
  const res = Canvas.applyScopeAssembly('kitchen_refresh_pkg', r, { cabinetLF: 16 });
  const counter = res.lines.find((l) => l.trade === 'Countertops');
  assert.equal(counter.qty, 32);
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
});

test('C12: 1-Tap Scope Assembly — IICRC S520 Mold Remediation Package scales drying days accurately', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'ros' });
  const r = s.addRoom({ preset: 'basement_bay' });
  const res = Canvas.applyScopeAssembly('mold_remediation_full_pkg', r, { days: 4 });
  const hepa = res.lines.find((l) => l.description.includes('HEPA'));
  assert.equal(hepa.qty, 4);
  assert.equal(hepa.unit, 'DAY');
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
});

test('C13: 1-Tap Scope Assembly — Full Room Interior Repaint deducts door openings cleanly', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'classic' });
  const r = s.addRoom({ name: 'Office', wIn: 120, hIn: 120, ceilingIn: 96 });
  s.addOpening(r.id, { type: 'door', widthIn: 36, heightIn: 80 });
  const res = Canvas.applyScopeAssembly('interior_repaint_pkg', s.getState().rooms[0]);
  const walls = res.lines.find((l) => l.description.includes('Paint walls'));
  assert.equal(walls.qty, 300);
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
});

test('C14: Live 2D SVG Renderer renders rooms, door-swing arcs, load-bearing walls, fixtures, wet zones, moisture & photo pins', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'ros' });
  const r = s.addRoom({ name: 'Master Bath', wIn: 120, hIn: 96 });
  s.addOpening(r.id, { type: 'door', wall: 'north', swing: 'in-right' });
  s.addOpening(r.id, { type: 'window', wall: 'south' });
  s.addInteriorWall(r.id, { x1: 0, y1: 48, x2: 60, y2: 48, loadBearing: true });
  s.addFixture(r.id, 'toilet');
  s.addWetZone(r.id, { wIn: 60, hIn: 60, waterCategory: 3, floodCutHeightFt: 4 });
  s.addMoistureReading(r.id, { wall: 'north', percentMC: 26 });

  const pins = Canvas.createPhotoPinStore();
  pins.addPin({ roomId: r.id, x: 24, y: 24, tag: 'Mold', caption: 'North wall spore test' });

  const svg = Canvas.renderFloorPlanSvg(s.getState(), { photoPins: pins.listPins() });
  assert.match(svg, /<svg /);
  assert.match(svg, /Master Bath/);
  assert.match(svg, /data-door-swing="in-right"/);
  assert.match(svg, /data-fixture-id=/);
  assert.match(svg, /data-wet-zone=/);
  assert.match(svg, /data-moisture-pin=/);
  assert.match(svg, /data-photo-pin=/);
  assert.match(svg, /26%/);
});

test('C15: Printable Dimensioned Floor Plan & Drying Log HTML export includes SVG, room takeoff, moisture log & photo pins', () => {
  const s = SketchPro.createSketchSession({ viewMode: 'classic', estimateId: 43 });
  const r = s.addRoom({ name: 'Kitchen', wIn: 144, hIn: 120 });
  s.addMoistureReading(r.id, { wall: 'west', material: 'Drywall', percentMC: 24 });
  const pins = Canvas.createPhotoPinStore();
  pins.addPin({ roomId: r.id, x: 40, y: 40, tag: 'Water', caption: 'Under sink leak' });

  const html = Canvas.buildPrintableReportHtml(s, { photoPins: pins.listPins() });
  assert.match(html, /<!DOCTYPE html>/);
  assert.match(html, /<svg /);
  assert.match(html, /Kitchen/);
  assert.match(html, /24% MC/);
  assert.match(html, /WET/);
  assert.match(html, /Under sink leak/);
});
