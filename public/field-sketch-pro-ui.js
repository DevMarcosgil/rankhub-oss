/**
 * RankHub Sketch Pro UI Controller (v2.3, CSP-clean — zero inline event handlers)
 * Connects views/partials/est-sketch-pro-shell.ejs & est-quantities-next.ejs to:
 *   - window.RankHubSketchPro (engine)
 *   - window.RankHubSketchProCanvas (2D SVG renderer, snapping, assemblies, printable export)
 *   - window.RankHubSketchProInteractions (drag/resize, fixture wall-snap, calibration, RoomScan, photo pins, persistence)
 */
(function () {
  'use strict';
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  function init() {
    var root = document.querySelector('.rh-sketch-pro');
    if (!root || !window.RankHubSketchPro) return;

    var engine = window.RankHubSketchPro;
    var canvasMod = window.RankHubSketchProCanvas || null;
    var interact = window.RankHubSketchProInteractions || null;

    var viewMode = root.getAttribute('data-view-mode') === 'ros' ? 'ros' : 'classic';
    var projectId = Number(root.getAttribute('data-project-id') || '22');
    var estimateId = Number(root.getAttribute('data-estimate-id') || '0');

    var session = engine.createSketchSession({ viewMode: viewMode, projectId: projectId, estimateId: estimateId });
    var pinStore = canvasMod ? canvasMod.createPhotoPinStore() : null;
    var calibrator = interact ? interact.createBlueprintCalibrator() : null;
    var persistence = interact ? interact.createPersistenceBridge() : null;
    var assemblyLines = [];
    var blueprintImageUrl = null;
    var calibratingMode = false;
    var scalePxPerInch = 2;
    var dragState = null;
    var autosaveTimer = null;

    window.__rankhubSketchProSession = session;

    var statusEl = root.querySelector('[data-rh-status]');
    var svgStageEl = root.querySelector('[data-rh-svg-stage]');
    var qtyBodyEl = root.querySelector('[data-rh-qty-tbody]');
    var kpiFloorEl = root.querySelector('[data-rh-kpi="floor"]');
    var kpiWallsEl = root.querySelector('[data-rh-kpi="walls"]');
    var kpiBaseEl = root.querySelector('[data-rh-kpi="baseboard"]');
    var kpiFixEl = root.querySelector('[data-rh-kpi="fixtures"]');
    var nextBtnEl = root.querySelector('[data-rh-action="next-estimate"]');
    var photoFileInput = root.querySelector('[data-rh-file="photo"]');
    var blueprintFileInput = root.querySelector('[data-rh-file="blueprint"]');

    function setStatus(msg) {
      if (statusEl) statusEl.textContent = msg || session.getState().statusMessage;
    }

    function scheduleAutoSave() {
      if (!persistence) return;
      if (autosaveTimer) window.clearTimeout(autosaveTimer);
      autosaveTimer = window.setTimeout(function () {
        persistence.saveSketch(session, {
          pinStore: pinStore,
          blueprintCalibration: calibrator ? calibrator.getCalibration() : null,
          assemblyLines: assemblyLines
        });
      }, 2000);
    }

    function renderCanvas() {
      if (!svgStageEl || !canvasMod) return;
      var st = session.getState();
      svgStageEl.innerHTML = canvasMod.renderFloorPlanSvg(st, {
        scalePxPerInch: scalePxPerInch,
        photoPins: pinStore ? pinStore.listPins() : [],
        blueprintImageUrl: blueprintImageUrl
      });
    }

    function renderQuantities() {
      var q = session.buildQuantitiesView();
      if (kpiFloorEl) kpiFloorEl.textContent = q.totals.totalFloorSF + ' SF';
      if (kpiWallsEl) kpiWallsEl.textContent = q.totals.totalNetWallSF + ' SF';
      if (kpiBaseEl) kpiBaseEl.textContent = q.totals.totalBaseboardLF + ' LF';
      if (kpiFixEl) kpiFixEl.textContent = String(q.totals.totalFixturesCount);

      if (qtyBodyEl) {
        qtyBodyEl.innerHTML = '';
        var combinedLines = q.lineSuggestions.concat(assemblyLines);
        combinedLines.forEach(function (item) {
          var tr = document.createElement('tr');
          var tdCheck = document.createElement('td');
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = true;
          cb.setAttribute('data-rh-line-id', item.id);
          cb.style.width = '20px';
          cb.style.height = '20px';
          tdCheck.appendChild(cb);

          var tdDesc = document.createElement('td');
          var strong = document.createElement('strong');
          strong.textContent = item.description;
          var span = document.createElement('span');
          span.className = 'rh-qty-formula';
          span.textContent = item.trade + (item.formula ? (' · ' + item.formula) : '');
          tdDesc.appendChild(strong);
          tdDesc.appendChild(span);

          var tdQty = document.createElement('td');
          tdQty.textContent = item.qty + ' ' + item.unit;

          var tdPrice = document.createElement('td');
          var badge = document.createElement('span');
          badge.className = 'rh-qty-price-needed';
          badge.textContent = 'Set price in Estimate';
          tdPrice.appendChild(badge);

          tr.appendChild(tdCheck);
          tr.appendChild(tdDesc);
          tr.appendChild(tdQty);
          tr.appendChild(tdPrice);
          qtyBodyEl.appendChild(tr);
        });
      }
    }

    function renderAll(customStatus, skipAutoSave) {
      setStatus(customStatus);
      renderCanvas();
      renderQuantities();
      if (!skipAutoSave) scheduleAutoSave();
    }

    function getActiveRoom() {
      var st = session.getState();
      var selectedId = st.selected && st.selected.roomId;
      if (selectedId) {
        for (var i = 0; i < st.rooms.length; i++) {
          if (st.rooms[i].id === selectedId) return st.rooms[i];
        }
      }
      return st.rooms[0] || null;
    }

    // Native File Pickers for Blueprint Trace Overlay & Jobsite Photos
    if (blueprintFileInput) {
      blueprintFileInput.addEventListener('change', function () {
        var file = blueprintFileInput.files && blueprintFileInput.files[0];
        if (!file) return;
        blueprintImageUrl = window.URL.createObjectURL(file);
        renderAll('Blueprint loaded (' + file.name + '). Tap "Calibrate Scale" to set exact scale.', true);
      });
    }

    if (photoFileInput && interact && pinStore) {
      photoFileInput.addEventListener('change', function () {
        var file = photoFileInput.files && photoFileInput.files[0];
        if (!file) return;
        var pRoom = getActiveRoom();
        if (!pRoom) {
          setStatus('Add a room first before pinning a jobsite photo.');
          return;
        }
        interact.attachJobPhotoToPin(pinStore, {
          roomId: pRoom.id,
          tag: 'Field',
          filename: file.name,
          photoId: 'local_' + Date.now()
        });
        renderAll('Pinned photo (' + file.name + ') to ' + pRoom.name + '.');
      });
    }

    // Pointer Drag (Room Move, Corner Resize Handle, Fixture Wall-Snap) & 2-Point Calibration
    if (svgStageEl && interact) {
      svgStageEl.addEventListener('pointerdown', function (ev) {
        var rect = svgStageEl.getBoundingClientRect();
        var localPt = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };

        if (calibratingMode && calibrator) {
          var step = calibrator.tapPoint(localPt);
          setStatus(step.message);
          if (step.step === 'need_distance') {
            var realDist = window.prompt("Enter the real wall length between your two taps (e.g. 14' 6\"):", "12' 0\"");
            if (realDist) {
              try {
                var cal = calibrator.confirmDistance(realDist);
                scalePxPerInch = cal.calibration.pixelsPerInch;
                calibratingMode = false;
                renderAll('Blueprint calibrated: ' + cal.calibration.pixelsPerFoot + ' px/ft.');
              } catch (err) {
                setStatus('Calibration error: ' + err.message);
              }
            }
          }
          return;
        }

        var st = session.getState();

        // 1. Corner Resize Handle
        var resizeEl = ev.target.closest('[data-resize-handle]');
        if (resizeEl) {
          var resizeRoomId = resizeEl.getAttribute('data-room-id');
          var resizeRoom = st.rooms.find(function (r) { return r.id === resizeRoomId; });
          if (resizeRoom) {
            dragState = {
              mode: 'resize-room',
              roomId: resizeRoomId,
              startClientX: ev.clientX,
              startClientY: ev.clientY,
              origRoom: Object.assign({}, resizeRoom)
            };
          }
          return;
        }

        // 2. Fixture Drag & Auto Wall-Snap
        var fixEl = ev.target.closest('[data-fixture-id]');
        if (fixEl) {
          var fixId = fixEl.getAttribute('data-fixture-id');
          var fixture = st.fixtures.find(function (f) { return f.id === fixId; });
          if (fixture) {
            dragState = {
              mode: 'drag-fixture',
              fixtureId: fixId,
              startClientX: ev.clientX,
              startClientY: ev.clientY,
              origFixture: Object.assign({}, fixture)
            };
          }
          return;
        }

        // 3. Room Move
        var roomEl = ev.target.closest('[data-room-id]');
        if (!roomEl) return;
        var roomId = roomEl.getAttribute('data-room-id');
        var room = st.rooms.find(function (r) { return r.id === roomId; });
        if (!room) return;

        dragState = {
          mode: 'drag-room',
          roomId: roomId,
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          origRoom: Object.assign({}, room)
        };
      });

      window.addEventListener('pointerup', function (ev) {
        if (!dragState) return;
        var dx = ev.clientX - dragState.startClientX;
        var dy = ev.clientY - dragState.startClientY;
        var activeDrag = dragState;
        dragState = null;

        if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
        var st = session.getState();

        if (activeDrag.mode === 'resize-room') {
          var resized = interact.computeResizedRoomDimensions(activeDrag.origRoom, dx, dy, { scalePxPerInch: scalePxPerInch });
          session.updateRoom(activeDrag.roomId, { wIn: resized.wIn, hIn: resized.hIn });
          renderAll('Resized room to ' + resized.label + '.');
        } else if (activeDrag.mode === 'drag-fixture') {
          var fx = st.fixtures.find(function (f) { return f.id === activeDrag.fixtureId; });
          if (fx) {
            var parentRoom = st.rooms.find(function (r) { return r.id === fx.roomId; }) || null;
            var snappedFx = interact.computeDraggedFixturePosition(activeDrag.origFixture, dx, dy, parentRoom, { scalePxPerInch: scalePxPerInch });
            fx.x = snappedFx.x;
            fx.y = snappedFx.y;
            fx.rotationDeg = snappedFx.rotationDeg;
            renderAll(snappedFx.wall ? ('Fixture snapped flush to ' + snappedFx.wall + ' wall.') : 'Fixture moved.');
          }
        } else if (activeDrag.mode === 'drag-room') {
          var nextPos = interact.computeDraggedRoomPosition(activeDrag.origRoom, dx, dy, st.rooms, { scalePxPerInch: scalePxPerInch });
          var room = st.rooms.find(function (r) { return r.id === activeDrag.roomId; });
          if (room) {
            room.x = nextPos.x;
            room.y = nextPos.y;
            renderAll(nextPos.snappedToWall ? 'Room snapped flush to adjacent wall.' : 'Room moved on 6" grid.');
          }
        }
      });
    }

    // Event delegation (zero inline onclick)
    root.addEventListener('click', function (ev) {
      var btn = ev.target.closest('[data-rh-action], [data-rh-fixture], [data-rh-preset], [data-rh-assembly]');
      if (!btn) return;

      var presetKey = btn.getAttribute('data-rh-preset');
      if (presetKey) {
        session.addRoom({ preset: presetKey });
        renderAll();
        return;
      }

      var fixtureKey = btn.getAttribute('data-rh-fixture');
      if (fixtureKey) {
        var targetRoom = getActiveRoom();
        session.addFixture(targetRoom ? targetRoom.id : null, fixtureKey);
        renderAll();
        return;
      }

      var assemblyKey = btn.getAttribute('data-rh-assembly');
      if (assemblyKey && canvasMod) {
        var asmRoom = getActiveRoom() || session.addRoom({ preset: 'bedroom' });
        var asmResult = canvasMod.applyScopeAssembly(assemblyKey, asmRoom);
        assemblyLines = assemblyLines.concat(asmResult.lines);
        renderAll('Added ' + (asmResult.label || asmResult.assemblyKey) + ' (' + asmResult.lines.length + ' lines, set prices in Estimate).');
        return;
      }

      var action = btn.getAttribute('data-rh-action');
      if (action === 'undo') {
        session.undo();
        renderAll();
      } else if (action === 'redo') {
        session.redo();
        renderAll();
      } else if (action === 'delete') {
        var res = session.deleteSelected({ confirmed: false });
        if (res.requiresConfirm && window.confirm(res.prompt)) {
          session.deleteSelected({ confirmed: true });
        }
        renderAll();
      } else if (action === 'add-door') {
        var dRoom = getActiveRoom();
        if (dRoom) session.addOpening(dRoom.id, { type: 'door' });
        renderAll();
      } else if (action === 'add-window') {
        var wRoom = getActiveRoom();
        if (wRoom) session.addOpening(wRoom.id, { type: 'window' });
        renderAll();
      } else if (action === 'rotate-fixture' && canvasMod) {
        var stRot = session.getState();
        var lastFix = stRot.fixtures[stRot.fixtures.length - 1];
        if (lastFix) {
          var rotated = canvasMod.rotateFixture(lastFix, 90);
          lastFix.rotationDeg = rotated.rotationDeg;
          renderAll('Rotated ' + lastFix.label + ' to ' + lastFix.rotationDeg + '°.');
        } else {
          setStatus('Add a fixture first, then tap Rotate 90°.');
        }
      } else if (action === 'upload-blueprint' && blueprintFileInput) {
        blueprintFileInput.click();
      } else if (action === 'calibrate-blueprint' && calibrator) {
        calibrator.reset();
        calibratingMode = true;
        setStatus('Blueprint calibration ON: Tap Point 1 on a wall of known length.');
      } else if (action === 'import-scan' && interact) {
        var rawJson = window.prompt('Paste RoomScan / LiDAR JSON payload:', '{"rooms":[{"name":"Scanned Room","width_ft":14,"length_ft":12,"height_ft":8}]}');
        if (rawJson) {
          try {
            var imported = interact.importRoomScanPayload(session, JSON.parse(rawJson));
            renderAll('Imported ' + imported.importedRooms + ' scanned room(s) and ' + imported.importedOpenings + ' opening(s).');
          } catch (err) {
            setStatus('Invalid scan JSON: ' + err.message);
          }
        }
      } else if (action === 'pin-photo') {
        if (photoFileInput) {
          photoFileInput.click();
        } else if (interact && pinStore) {
          var pRoom = getActiveRoom();
          if (pRoom) {
            interact.attachJobPhotoToPin(pinStore, { roomId: pRoom.id, tag: 'Field', caption: 'Jobsite photo' });
            renderAll('Pinned photo to ' + pRoom.name + '.');
          }
        }
      } else if (action === 'print-report' && canvasMod) {
        var html = canvasMod.buildPrintableReportHtml(session, {
          title: 'RankHub Floor Plan & Drying Log',
          photoPins: pinStore ? pinStore.listPins() : []
        });
        var win = window.open('', '_blank');
        if (win) {
          win.document.open();
          win.document.write(html);
          win.document.close();
          setStatus('Opened printable floor plan & drying log.');
        }
      } else if (action === 'save-sketch' && persistence) {
        persistence.saveSketch(session, {
          pinStore: pinStore,
          blueprintCalibration: calibrator ? calibrator.getCalibration() : null,
          assemblyLines: assemblyLines
        }).then(function (saveRes) {
          setStatus(saveRes.message);
        });
      } else if (action === 'zoom-in') {
        scalePxPerInch = Math.min(6, scalePxPerInch + 0.5);
        renderAll('Zoom: ' + Math.round(scalePxPerInch * 50) + '%.', true);
      } else if (action === 'zoom-out') {
        scalePxPerInch = Math.max(0.5, scalePxPerInch - 0.5);
        renderAll('Zoom: ' + Math.round(scalePxPerInch * 50) + '%.', true);
      } else if (action === 'zoom-fit') {
        scalePxPerInch = 2;
        renderAll('Zoom reset to Fit (100%).', true);
      } else if (action === 'next-estimate') {
        ev.preventDefault();
        var checked = Array.prototype.slice.call(root.querySelectorAll('[data-rh-line-id]:checked'))
          .map(function (el) { return el.getAttribute('data-rh-line-id'); });
        if (persistence) {
          persistence.postCheckedLinesToEstimate(session, checked, assemblyLines).then(function (postRes) {
            setStatus('Transferred ' + postRes.lineCount + ' line(s) to Estimate.');
            if (nextBtnEl && nextBtnEl.getAttribute('data-rh-navigate') === 'true') {
              window.location.assign(postRes.redirectUrl);
            }
          });
        } else {
          var fallback = session.sendToNextEstimate(checked);
          setStatus();
          if (nextBtnEl && nextBtnEl.getAttribute('data-rh-navigate') === 'true') {
            window.location.assign(fallback.url);
          }
        }
      }
    });

    // Auto-hydrate offline backup on load if present
    if (persistence) {
      var backup = persistence.loadOfflineBackup(projectId, estimateId);
      if (backup && Array.isArray(backup.rooms) && backup.rooms.length > 0 && session.getState().rooms.length === 0) {
        backup.rooms.forEach(function (r) {
          session.addRoom({
            name: r.name,
            shape: r.shape || 'rectangle',
            x: r.x,
            y: r.y,
            wIn: r.wIn,
            hIn: r.hIn,
            ceilingIn: r.ceilingIn
          });
        });
        renderAll('Recovered ' + backup.rooms.length + ' room(s) from offline backup.', true);
        return;
      }
    }

    renderAll(null, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
