/**
 * RankHub Sketch Pro Interactions, Persistence, RoomScan Bridge & Photo Picker (v2.2)
 * Isomorphic UMD (Browser + Node) — Zero external dependencies, CSP-clean.
 *
 * Covers:
 *  - Direct Touch & Mouse Drag-and-Drop (rooms, corner resize handles, fixtures)
 *  - 2-Point Blueprint Tap Scale Calibration workflow
 *  - LiDAR / Pixel RoomScan JSON importer into Sketch Pro rooms
 *  - Real Job Photo Picker binding (photoId + tag + caption)
 *  - Debounced DB Auto-Save + Offline localStorage crash-recovery
 *  - Real "Next: Estimate ->" POST payload builder & ROS (&ui=ros) handoff
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('./field-sketch-pro-engine.js'),
      require('./field-sketch-pro-canvas.js')
    );
  } else {
    root.RankHubSketchProInteractions = factory(
      root.RankHubSketchPro,
      root.RankHubSketchProCanvas
    );
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function (Engine, Canvas) {
  'use strict';

  function round2(n) {
    return Engine ? Engine.round2(n) : Math.round((Number(n) || 0) * 100) / 100;
  }

  // --- 1. LiDAR / Pixel RoomScan Importer ---

  function importRoomScanPayload(session, scanPayload) {
    if (!session) throw new Error('Sketch session is required.');
    const rawRooms = Array.isArray(scanPayload)
      ? scanPayload
      : (scanPayload && Array.isArray(scanPayload.rooms) ? scanPayload.rooms : []);
    if (rawRooms.length === 0) {
      return { importedRooms: 0, importedOpenings: 0, roomIds: [] };
    }

    const createdIds = [];
    let openingCount = 0;
    let cursorX = 0;

    for (const src of rawRooms) {
      const wIn = src.wIn != null ? Number(src.wIn) : Math.round((Number(src.width_ft) || 12) * 12);
      const hIn = src.hIn != null ? Number(src.hIn) : Math.round((Number(src.length_ft) || 10) * 12);
      const ceilingIn = src.ceilingIn != null ? Number(src.ceilingIn) : Math.round((Number(src.height_ft) || 8) * 12);

      const room = session.addRoom({
        name: src.name || `Scanned Room ${createdIds.length + 1}`,
        shape: src.shape || 'rectangle',
        x: src.x != null ? Number(src.x) : cursorX,
        y: src.y != null ? Number(src.y) : 0,
        wIn,
        hIn,
        ceilingIn
      });
      createdIds.push(room.id);
      cursorX += room.wIn;

      const doors = Array.isArray(src.doors) ? src.doors : [];
      for (const d of doors) {
        session.addOpening(room.id, {
          type: 'door',
          wall: d.wall || 'north',
          widthIn: d.widthIn || Math.round((Number(d.width_ft) || 3) * 12),
          heightIn: d.heightIn || Math.round((Number(d.height_ft) || 6.6667) * 12),
          swing: d.swing || 'in-right'
        });
        openingCount++;
      }

      const windows = Array.isArray(src.windows) ? src.windows : [];
      for (const w of windows) {
        session.addOpening(room.id, {
          type: 'window',
          wall: w.wall || 'south',
          widthIn: w.widthIn || Math.round((Number(w.width_ft) || 3) * 12),
          heightIn: w.heightIn || Math.round((Number(w.height_ft) || 4) * 12),
          sillIn: w.sillIn != null ? Number(w.sillIn) : 36
        });
        openingCount++;
      }
    }

    return {
      importedRooms: createdIds.length,
      importedOpenings: openingCount,
      roomIds: createdIds
    };
  }

  // --- 2. Direct Pointer / Touch Drag & Corner Resize Math ---

  function computeDraggedRoomPosition(room, deltaPxX, deltaPxY, allRooms, options) {
    const opts = options || {};
    const scale = Number(opts.scalePxPerInch) || 2;
    const settings = opts.settings || Engine.DEFAULT_SETTINGS;
    const rawX = (Number(room.x) || 0) + (Number(deltaPxX) || 0) / scale;
    const rawY = (Number(room.y) || 0) + (Number(deltaPxY) || 0) / scale;
    const snappedGrid = {
      id: room.id,
      levelId: room.levelId,
      x: Engine.snapValue(rawX, settings),
      y: Engine.snapValue(rawY, settings),
      wIn: room.wIn,
      hIn: room.hIn
    };
    const wallSnap = Canvas.snapRoomToAdjacentWall(snappedGrid, allRooms, opts.wallSnapToleranceIn || 12);
    return {
      x: wallSnap.x,
      y: wallSnap.y,
      snappedToWall: wallSnap.snapped,
      snappedTo: wallSnap.snappedTo
    };
  }

  function computeResizedRoomDimensions(room, deltaPxX, deltaPxY, options) {
    const opts = options || {};
    const scale = Number(opts.scalePxPerInch) || 2;
    const settings = opts.settings || Engine.DEFAULT_SETTINGS;
    const minIn = Number(opts.minDimensionIn) || 24;
    const newW = Math.max(minIn, Engine.snapValue((Number(room.wIn) || 120) + (Number(deltaPxX) || 0) / scale, settings));
    const newH = Math.max(minIn, Engine.snapValue((Number(room.hIn) || 120) + (Number(deltaPxY) || 0) / scale, settings));
    return {
      wIn: newW,
      hIn: newH,
      label: `${Engine.formatFtIn(newW)} × ${Engine.formatFtIn(newH)}`
    };
  }

  function computeDraggedFixturePosition(fixture, deltaPxX, deltaPxY, room, options) {
    const opts = options || {};
    const scale = Number(opts.scalePxPerInch) || 2;
    const moved = Object.assign({}, fixture, {
      x: round2((Number(fixture.x) || 0) + (Number(deltaPxX) || 0) / scale),
      y: round2((Number(fixture.y) || 0) + (Number(deltaPxY) || 0) / scale)
    });
    if (opts.snapToWall !== false && room) {
      return Canvas.snapFixtureToWall(moved, room, opts.marginIn || 0);
    }
    return { x: moved.x, y: moved.y, rotationDeg: moved.rotationDeg || 0, wall: null };
  }

  // --- 3. Interactive 2-Point Blueprint Tap Calibration State Machine ---

  function createBlueprintCalibrator() {
    let p1 = null;
    let p2 = null;
    let calibration = null;
    return {
      reset() {
        p1 = null;
        p2 = null;
        calibration = null;
      },
      tapPoint(pt) {
        if (!p1) {
          p1 = { x: Number(pt.x) || 0, y: Number(pt.y) || 0 };
          return { step: 'need_p2', p1, message: 'Point 1 set. Tap the other end of the known wall.' };
        }
        p2 = { x: Number(pt.x) || 0, y: Number(pt.y) || 0 };
        return { step: 'need_distance', p1, p2, message: 'Point 2 set. Enter the real wall length (e.g., 14\' 6").' };
      },
      confirmDistance(distanceStr) {
        if (!p1 || !p2) throw new Error('Tap two points on the blueprint first.');
        calibration = Canvas.calibrateBlueprintScale(p1, p2, distanceStr);
        return { step: 'calibrated', calibration };
      },
      getCalibration() {
        return calibration;
      }
    };
  }

  // --- 4. Real Job Photo Pin Linker ---

  function attachJobPhotoToPin(pinStore, spec) {
    if (!pinStore) throw new Error('Photo pin store is required.');
    if (!spec || !spec.roomId) throw new Error('Room ID is required for photo pin.');
    return pinStore.addPin({
      roomId: spec.roomId,
      levelId: spec.levelId || 'lvl_1',
      x: spec.x != null ? Number(spec.x) : 24,
      y: spec.y != null ? Number(spec.y) : 24,
      tag: spec.tag || 'Field',
      caption: spec.caption || (spec.filename ? `Photo: ${spec.filename}` : 'Jobsite photo'),
      photoId: spec.photoId || null
    });
  }

  // --- 5. Persistence Bridge (DB Auto-Save + Offline Crash Recovery + Next: Estimate POST) ---

  function serializeSketchPayload(session, extras) {
    const st = session.getState();
    const ex = extras || {};
    return {
      schemaVersion: 'sketch-pro-2.2',
      projectId: st.projectId,
      estimateId: st.estimateId,
      viewMode: st.viewMode,
      savedAt: new Date().toISOString(),
      levels: st.levels,
      rooms: st.rooms,
      fixtures: st.fixtures,
      wetZones: st.wetZones,
      moistureReadings: st.moistureReadings,
      photoPins: ex.pinStore ? ex.pinStore.listPins() : (ex.photoPins || []),
      blueprintCalibration: ex.blueprintCalibration || null,
      assemblyLines: Array.isArray(ex.assemblyLines) ? ex.assemblyLines : []
    };
  }

  function createPersistenceBridge(options) {
    const opts = options || {};
    const fetchFn = opts.fetchFn || (typeof fetch === 'function' ? fetch : null);
    const storage = opts.storage || (typeof localStorage !== 'undefined' ? localStorage : null);

    function backupKey(projectId, estimateId) {
      return `rankhub_sketch_pro_backup_${projectId}_${estimateId}`;
    }

    async function saveSketch(session, extras) {
      const payload = serializeSketchPayload(session, extras);
      const key = backupKey(payload.projectId, payload.estimateId);

      // Always write local offline backup first (crash-proof in basements with zero signal)
      if (storage && typeof storage.setItem === 'function') {
        storage.setItem(key, JSON.stringify(payload));
      }

      const endpoint = opts.saveEndpoint ||
        `/field/estimate/${encodeURIComponent(payload.estimateId)}/sketch?project=${encodeURIComponent(payload.projectId)}`;

      if (!fetchFn) {
        return { savedToServer: false, savedOffline: true, backupKey: key, payload };
      }

      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
          body: JSON.stringify(payload)
        });
        if (!res || !res.ok) {
          return {
            savedToServer: false,
            savedOffline: true,
            status: res ? res.status : 0,
            backupKey: key,
            message: 'Saved offline backup (server unavailable — will sync when online).'
          };
        }
        return {
          savedToServer: true,
          savedOffline: true,
          status: res.status,
          backupKey: key,
          message: 'Sketch saved to RankHub.'
        };
      } catch (err) {
        return {
          savedToServer: false,
          savedOffline: true,
          error: err.message,
          backupKey: key,
          message: 'Saved offline backup (connection lost).'
        };
      }
    }

    function loadOfflineBackup(projectId, estimateId) {
      if (!storage || typeof storage.getItem !== 'function') return null;
      const raw = storage.getItem(backupKey(projectId, estimateId));
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }

    async function postCheckedLinesToEstimate(session, selectedIds, extraAssemblyLines, catalogPriceLookup) {
      const handoff = session.sendToNextEstimate(selectedIds, catalogPriceLookup);
      const assemblies = Array.isArray(extraAssemblyLines)
        ? extraAssemblyLines.filter((l) => !selectedIds || selectedIds.length === 0 || selectedIds.includes(l.id))
        : [];

      // Enforce zero invented prices across both quantity lines and scope assemblies
      const allLines = handoff.lines.concat(assemblies.map((a) => Object.assign({}, a, {
        unit_price_cents: Number.isFinite(a.unit_price_cents) ? a.unit_price_cents : null
      })));

      const st = session.getState();
      const postBody = {
        projectId: st.projectId,
        estimateId: st.estimateId,
        viewMode: st.viewMode,
        lines: allLines
      };

      const endpoint = opts.linesEndpoint ||
        `/field/estimate/${encodeURIComponent(st.estimateId)}/lines/from-sketch?project=${encodeURIComponent(st.projectId)}`;

      let posted = false;
      let status = 0;
      if (fetchFn) {
        try {
          const res = await fetchFn(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
            body: JSON.stringify(postBody)
          });
          status = res ? res.status : 0;
          posted = Boolean(res && res.ok);
        } catch (_) {
          posted = false;
        }
      }

      return {
        postedToServer: posted,
        status,
        redirectUrl: handoff.url, // Preserves &ui=ros in ROS View
        viewMode: st.viewMode,
        lineCount: allLines.length,
        lines: allLines,
        zeroInventedPrices: allLines.every((l) => l.unit_price_cents === null || typeof catalogPriceLookup === 'function')
      };
    }

    return {
      saveSketch,
      loadOfflineBackup,
      postCheckedLinesToEstimate
    };
  }

  return {
    importRoomScanPayload,
    computeDraggedRoomPosition,
    computeResizedRoomDimensions,
    computeDraggedFixturePosition,
    createBlueprintCalibrator,
    attachJobPhotoToPin,
    serializeSketchPayload,
    createPersistenceBridge
  };
}));
