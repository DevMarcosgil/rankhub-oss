/**
 * Sketch Pro v2.2 Full-Loop Tests:
 * Direct Pointer/Touch Drag & Resize, 2-Point Blueprint Tap Calibration,
 * LiDAR/RoomScan Importer, Job Photo Picker, Offline-Safe Autosave,
 * Real "Next: Estimate ->" POST Bridge, and 3-File Wire-In Script.
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import '../public/field-sketch-pro-engine.js';
import '../public/field-sketch-pro-canvas.js';
import '../public/field-sketch-pro-interactions.js';
import * as WireIn from '../scripts/wire-sketch-pro.js';
const SketchPro = globalThis.RankHubSketchPro;
const Canvas = globalThis.RankHubSketchProCanvas;
const Interactions = globalThis.RankHubSketchProInteractions;

test('F01: Dragging room via touch/mouse snaps to 6" grid and flushes wall-to-wall with adjacent room', () => {
  const r1 = { id: 'r1', levelId: 'lvl_1', x: 0, y: 0, wIn: 144, hIn: 120 };
  const r2 = { id: 'r2', levelId: 'lvl_1', x: 200, y: 10, wIn: 120, hIn: 120 };
  // Drag left by 102px (51 inches at 2px/in) -> lands at 149" -> snaps to 144" flush with r1!
  const pos = Interactions.computeDraggedRoomPosition(r2, -102, -16, [r1, r2], { scalePxPerInch: 2 });
  assert.equal(pos.snappedToWall, true);
  assert.equal(pos.x, 144);
  assert.equal(pos.y, 0);
});

test('F02: Pulling corner resize handle updates room dimensions cleanly in 6" snaps with ft-in label', () => {
  const r = { id: 'r1', wIn: 144, hIn: 120 };
  // Drag corner +48px right (+24") and +24px down (+12") -> 14' x 11'
  const res = Interactions.computeResizedRoomDimensions(r, 48, 24, { scalePxPerInch: 2 });
  assert.equal(res.wIn, 168);
  assert.equal(res.hIn, 132);
  assert.equal(res.label, "14' × 11'");
});

test('F03: Corner resize handle enforces 24" minimum so 55yo cannot invert or collapse a room', () => {
  const r = { id: 'r1', wIn: 48, hIn: 48 };
  const res = Interactions.computeResizedRoomDimensions(r, -500, -500, { scalePxPerInch: 2 });
  assert.equal(res.wIn, 24);
  assert.equal(res.hIn, 24);
});

test('F04: Dragging fixture inside room auto-snaps flush to nearest wall', () => {
  const room = { wIn: 120, hIn: 96 };
  const vanity = { x: 40, y: 20, wIn: 36, dIn: 21 };
  const res = Interactions.computeDraggedFixturePosition(vanity, 0, -34, room, { scalePxPerInch: 2, snapToWall: true });
  assert.equal(res.wall, 'north');
  assert.equal(res.y, 0);
  assert.equal(res.rotationDeg, 0);
});

test('F05: 2-Point Blueprint Tap Calibrator guides tap 1 -> tap 2 -> real distance -> exact px/in', () => {
  const cal = Interactions.createBlueprintCalibrator();
  const s1 = cal.tapPoint({ x: 50, y: 100 });
  assert.equal(s1.step, 'need_p2');
  const s2 = cal.tapPoint({ x: 398, y: 100 }); // 348px
  assert.equal(s2.step, 'need_distance');
  const s3 = cal.confirmDistance("14' 6\""); // 174 inches -> 2.0 px/in
  assert.equal(s3.step, 'calibrated');
  assert.equal(s3.calibration.pixelsPerInch, 2);
  assert.equal(cal.getCalibration().pixelsPerFoot, 24);
});

test('F06: Blueprint Calibrator rejects confirmDistance before 2 points are tapped', () => {
  const cal = Interactions.createBlueprintCalibrator();
  cal.tapPoint({ x: 0, y: 0 });
  assert.throws(() => cal.confirmDistance("10'"), /Tap two points/);
});

test('F07: LiDAR / Pixel RoomScan importer converts scanned rooms, doors & windows with 36" window sills', () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros' });
  const scan = {
    rooms: [
      {
        name: 'Scanned Kitchen',
        width_ft: 14,
        length_ft: 12,
        height_ft: 9,
        doors: [{ wall: 'north', width_ft: 3 }],
        windows: [{ wall: 'south', width_ft: 4, height_ft: 4 }]
      },
      {
        name: 'Scanned Bath',
        width_ft: 10,
        length_ft: 8,
        height_ft: 8
      }
    ]
  };
  const out = Interactions.importRoomScanPayload(session, scan);
  assert.equal(out.importedRooms, 2);
  assert.equal(out.importedOpenings, 2);
  const st = session.getState();
  assert.equal(st.rooms[0].wIn, 168);
  assert.equal(st.rooms[0].ceilingIn, 108);
  assert.equal(st.rooms[0].openings[1].sillIn, 36);
});

test('F08: Job Photo Picker links real photoId, tag, and filename caption to room pin', () => {
  const store = Canvas.createPhotoPinStore();
  const pin = Interactions.attachJobPhotoToPin(store, {
    roomId: 'room_1',
    photoId: 'photo_987',
    tag: 'Mold',
    filename: 'north-wall-spores.jpg',
    x: 42,
    y: 18
  });
  assert.equal(pin.photoId, 'photo_987');
  assert.equal(pin.tag, 'Mold');
  assert.match(pin.caption, /north-wall-spores\.jpg/);
});

test('F09: Offline-safe Autosave writes localStorage backup AND posts JSON to RankHub server', async () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros', projectId: 22, estimateId: 43 });
  session.addRoom({ name: 'Basement', wIn: 144, hIn: 120 });

  const memStore = {};
  const mockStorage = {
    setItem: (k, v) => { memStore[k] = v; },
    getItem: (k) => memStore[k] || null
  };
  let postedUrl = null;
  let postedBody = null;
  const mockFetch = async (url, init) => {
    postedUrl = url;
    postedBody = JSON.parse(init.body);
    return { ok: true, status: 200 };
  };

  const bridge = Interactions.createPersistenceBridge({ fetchFn: mockFetch, storage: mockStorage });
  const res = await bridge.saveSketch(session);
  assert.equal(res.savedToServer, true);
  assert.equal(res.savedOffline, true);
  assert.match(postedUrl, /\/field\/estimate\/43\/sketch\?project=22/);
  assert.equal(postedBody.schemaVersion, 'sketch-pro-2.2');

  const recovered = bridge.loadOfflineBackup(22, 43);
  assert.equal(recovered.rooms.length, 1);
  assert.equal(recovered.rooms[0].name, 'Basement');
});

test('F10: Offline-safe Autosave preserves local crash backup when basement cell signal drops', async () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros', projectId: 22, estimateId: 43 });
  session.addRoom({ name: 'Crawlspace', wIn: 120, hIn: 120 });

  const memStore = {};
  const mockStorage = {
    setItem: (k, v) => { memStore[k] = v; },
    getItem: (k) => memStore[k] || null
  };
  const failingFetch = async () => { throw new Error('Network offline'); };

  const bridge = Interactions.createPersistenceBridge({ fetchFn: failingFetch, storage: mockStorage });
  const res = await bridge.saveSketch(session);
  assert.equal(res.savedToServer, false);
  assert.equal(res.savedOffline, true);
  assert.equal(bridge.loadOfflineBackup(22, 43).rooms[0].name, 'Crawlspace');
});

test('F11: Real "Next: Estimate ->" POST sends checked Quantities + Scope Assembly lines with zero invented prices & preserves &ui=ros', async () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros', projectId: 22, estimateId: 43 });
  const r = session.addRoom({ name: 'Basement', wIn: 144, hIn: 120 });
  const asm = Canvas.applyScopeAssembly('flood_cut_2ft_pkg', r, { affectedWallLF: 20 });

  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200 };
  };

  const bridge = Interactions.createPersistenceBridge({ fetchFn: mockFetch });
  const res = await bridge.postCheckedLinesToEstimate(session, [], asm.lines);
  assert.equal(res.postedToServer, true);
  assert.equal(res.viewMode, 'ros');
  assert.match(res.redirectUrl, /&ui=ros$/);
  assert.equal(res.lineCount, 11); // 4 room quantities + 7 flood-cut assembly lines
  assert.ok(res.lines.every((l) => l.unit_price_cents === null));
  assert.equal(captured.body.lines.length, 11);
});

test('F12: Idempotent 3-File Wire-In Script works in --dry-run and live mode without double-patching', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-wire-'));
  fs.mkdirSync(path.join(tmp, 'views/tools'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'src/ui'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'views/tools/field-estimate.ejs'), "<%- include('../partials/est-sketch.ejs') %>\n");
  fs.writeFileSync(path.join(tmp, 'views/tools/field-estimates.ejs'), '<table><tr><td>$NaN</td></tr></table>\n');
  fs.writeFileSync(path.join(tmp, 'src/ui/app-registry.js'), "const apps = [{ id: 'estimate', keywords: ['estimate', 'bid'] }];\n");

  const dry = WireIn.runWireIn(tmp, { dryRun: true });
  assert.ok(dry.every((r) => r.status === 'would_update'));

  const applied = WireIn.runWireIn(tmp, { dryRun: false });
  assert.ok(applied.every((r) => r.status === 'updated'));

  // Second run must be 100% idempotent (already wired)
  const second = WireIn.runWireIn(tmp, { dryRun: false });
  assert.ok(second.every((r) => r.status === 'already_wired_or_skipped'));

  const reg = fs.readFileSync(path.join(tmp, 'src/ui/app-registry.js'), 'utf8');
  assert.match(reg, /'sketch', 'floor plan'/);
  fs.rmSync(tmp, { recursive: true, force: true });
});
