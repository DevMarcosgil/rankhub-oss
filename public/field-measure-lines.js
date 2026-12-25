// public/field-measure-lines.js — the "Draw lines" mode of the roof measure page (loaded by field-measure.js). Click-click draws one
// straight segment; segments are not auto-joined. When a loop of them closes it becomes a facet (same shape Draw facet makes), the
// lines' types carry over to the facet edges. A selected line shows its length, can be dragged by either end, and takes an exact
// length in feet. All geometry is in ./field-lines.js (tested without a browser); this file is only map events and the side panel.
import { EDGE_TYPES, edgeKey, snapToGrid } from './field-geometry.js';
import { SNAP_PX, lengthFt, lineColor, rubberColor, setLineType, snapEnd, endsOf, findLoopFor, findAnyLoop, applyClosure, closeChain, openHint, endAtLength, movePoints, facetsValid, deleteEdge } from './field-lines.js';
import { addSegment, nearestOnSegments, weldFacets, raiseOrder } from './field-topology.js';

const TOUCH_SNAP_PX = 12; // a finger is a bigger pointer than a mouse
const OURS = ['measure-facets', 'measure-edges', 'measure-edges-hit', 'measure-lines', 'measure-lines-hit', 'measure-line-ends', 'measure-handles', 'measure-handles-hit'];

const empty = { type: 'FeatureCollection', features: [] };
const feat = (geometry, properties = {}) => ({ type: 'Feature', properties, geometry });
const newId = () => (globalThis.crypto?.randomUUID ? crypto.randomUUID() : `ln${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);

export function initLines(ctx) {
  const { state, x, map, msg, commit, render, computed, redrawFeatures, colors, untagged } = ctx;
  const angled = ctx.angled || untagged; // HC-08b: the half-drawn line turns this colour when it is not square to the line it continues
  const visible = ctx.visible || computed; // G7: the picked layer's facets and edges (every one when no layer is picked)
  const $ = (id) => document.getElementById(id);
  const labels = x.edge_labels || {};
  let rubber = null; // the pointer position while a segment is half drawn

  map.addSource('measure-lines', { type: 'geojson', data: empty });
  map.addLayer({ id: 'measure-lines', type: 'line', source: 'measure-lines', paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'width'] } });
  map.addLayer({ id: 'measure-lines-hit', type: 'line', source: 'measure-lines', filter: ['==', ['get', 'kind'], 'line'], paint: { 'line-color': untagged, 'line-width': 44, 'line-opacity': 0 } });
  map.addLayer({ id: 'measure-line-ends', type: 'circle', source: 'measure-lines', filter: ['==', ['get', 'kind'], 'end'], paint: { 'circle-radius': 4, 'circle-color': untagged, 'circle-stroke-color': '#111827', 'circle-stroke-width': 1.5 } });
  map.addSource('measure-handles', { type: 'geojson', data: empty });
  map.addLayer({ id: 'measure-handles', type: 'circle', source: 'measure-handles', paint: { 'circle-radius': 11, 'circle-color': '#ffffff', 'circle-stroke-color': '#111827', 'circle-stroke-width': 3 } });
  map.addLayer({ id: 'measure-handles-hit', type: 'circle', source: 'measure-handles', paint: { 'circle-radius': 24, 'circle-color': untagged, 'circle-opacity': 0 } }); // 48 px across: a finger target

  const pick = (r) => ({ lines: r.lines, facets: r.facets, edgeTypes: r.edgeTypes });
  const selected = () => {
    if (state.selectedLine) { const l = state.lines.find((k) => k.id === state.selectedLine); return l ? { a: l.a, b: l.b, draft: true } : null; }
    if (state.selectedEdge) { const e = computed().edges.find((k) => k.id === state.selectedEdge); return e ? { a: e.a, b: e.b, draft: false, edge: e } : null; }
    return null;
  };
  const project = (p) => map.project(p);
  const ends = () => endsOf(state.lines, state.facets);
  const radius = () => (state.pointerType === 'touch' ? TOUCH_SNAP_PX : SNAP_PX);
  const place = (lngLat, from = ends()) => {
    let p = snapEnd([lngLat.lng, lngLat.lat], from, project, radius());
    if (state.grid && x.center && p[0] === lngLat.lng && p[1] === lngLat.lat) p = snapToGrid([p], [x.center.lng, x.center.lat], state.gridFt, state.bearing)[0];
    return p;
  };

  // Terra Draw adds its own outline layers after ours; they would hide the colored edges. Ours go back on top whenever that happens.
  function raise() {
    const style = map.getStyle && map.getStyle();
    if (!style) return;
    for (const id of raiseOrder(style.layers.map((l) => l.id), OURS)) map.moveLayer(id);
  }
  map.on('idle', raise);

  function legend() {
    const box = document.createElement('div');
    box.className = 'roofr-map-legend'; box.setAttribute('aria-label', 'Line colors');
    const row = (c, t) => { const r = document.createElement('div'); const s = document.createElement('span'); s.className = 'roofr-swatch'; s.style.background = c; r.append(s, ` ${t}`); return r; };
    box.append(row(untagged, 'Untagged'), ...EDGE_TYPES.map((t) => row(colors[t] || untagged, labels[t] || t)));
    (document.getElementById('rm-legend') || map.getContainer()).append(box);
  }

  // ----- panel -----
  function syncPanel() {
    const s = selected(), pick = $('measure-edge');
    const show = (state.tool === 'edges' || state.tool === 'lines');
    if (pick) pick.hidden = !show;
    const sel = $('measure-edge-type'), ft = $('measure-edge-ft'), del = $('measure-line-delete');
    if (del) del.hidden = !(state.selectedLine || state.selectedEdge);
    if (ft) { ft.disabled = !s; ft.value = s ? String(Math.round(lengthFt(s.a, s.b) * 100) / 100) : ''; }
    if (sel) {
      const t = state.selectedLine ? state.lines.find((l) => l.id === state.selectedLine)?.type : s?.edge?.type;
      if (t) sel.value = t; else sel.selectedIndex = -1;
    }
    const len = $('measure-edge-len');
    if (len && s) len.textContent = `${Math.round(lengthFt(s.a, s.b) * 100) / 100} ft${s.draft ? ' · open line (not part of a shape yet)' : s.edge.facet_ids.length > 1 ? ' · shared by two facets' : ' · outer edge'}`;
  }
  function renderLines() {
    const feats = [];
    for (const l of state.lines) {
      feats.push(feat({ type: 'LineString', coordinates: [l.a, l.b] }, { kind: 'line', id: l.id, color: lineColor(l.type, colors, untagged), width: l.id === state.selectedLine ? 6 : 3 }));
      feats.push(feat({ type: 'Point', coordinates: l.a }, { kind: 'end' }), feat({ type: 'Point', coordinates: l.b }, { kind: 'end' }));
    }
    if (state.pending) {
      feats.push(feat({ type: 'Point', coordinates: state.pending }, { kind: 'end' }));
      if (rubber) feats.push(feat({ type: 'LineString', coordinates: [state.pending, rubber] }, { kind: 'rubber', color: rubberColor(state.lines, state.pending, rubber, { untagged, angled }), width: 2 }));
    }
    map.getSource('measure-lines')?.setData({ type: 'FeatureCollection', features: feats });
    if (state.labelUi) { const c = visible(); state.labelUi.update({ edges: c.edges, facets: c.facets, lines: state.lines, rubber: state.pending && rubber ? { a: state.pending, b: rubber } : null, units: state.units }); }
    const s = selected();
    map.getSource('measure-handles')?.setData(s && state.tool === 'lines' ? { type: 'FeatureCollection', features: [feat({ type: 'Point', coordinates: s.a }, { which: 'a' }), feat({ type: 'Point', coordinates: s.b }, { which: 'b' })] } : empty);
    const hint = $('measure-lines-hint');
    if (hint) hint.textContent = state.tool === 'lines' || state.lines.length ? openHint(state.lines) : ''; // always in the layout (min-height) so it never shifts the map under a finger
    const close = document.querySelector('[data-cmd="close-shape"]');
    if (close) close.hidden = state.tool !== 'lines';
    syncPanel();
  }

  // ----- closing -----
  function closeLoop(loop, quiet = false) {
    const r = applyClosure(state.lines, loop);
    state.lines = r.lines;
    state.facets.push({ id: newId(), ring: r.ring, pitch: state.defaultPitch, pitch_source: 'drawn', pitch_locked: false, lidar: null, azimuth_deg: null });
    state.selectedFacet = state.facets[state.facets.length - 1].id;
    Object.assign(state.edgeTypes, r.edgeTypes);
    state.selectedLine = null; state.selectedEdge = null;
    redrawFeatures();
    if (!quiet) commit();
    msg('Shape closed: it is now a facet.');
  }
  function closeShape() {
    const loop = findAnyLoop(state.lines, state.facets);
    if (loop) return closeLoop(loop);
    const seed = closeChain(state.lines, state.selectedLine);
    if (!seed) return msg(state.lines.length ? 'Close shape needs one chain of three or more lines with two loose ends.' : 'Draw some lines first.', true);
    const line = { id: newId(), a: seed.a, b: seed.b };
    const before = { lines: state.lines, facets: state.facets, edgeTypes: state.edgeTypes };
    try { Object.assign(state, pick(addSegment(state, line.id, line.a, line.b))); } catch (e) { return msg(e.message, true); }
    const loop2 = findLoopFor(state.lines, line.id, state.facets);
    if (!loop2) { Object.assign(state, before); return msg('That shape would cross itself or overlap a facet. Move an end first.', true); }
    closeLoop(loop2);
  }

  // Corners a few pixels apart are one corner: the same boundary drawn twice becomes one shared side (tags follow).
  function weld() {
    const w = weldFacets(state.facets, state.edgeTypes);
    if (!w.changed) return;
    state.facets = w.facets; state.edgeTypes = w.edgeTypes;
    redrawFeatures(); commit();
    msg('Corners that were almost on top of each other were joined, so shared sides are one line.');
  }

  // ----- selection, type, length -----
  function selectLine(id) {
    state.selectedLine = id; state.selectedEdge = null;
    const l = state.lines.find((k) => k.id === id);
    if (state.paintType && l && l.type !== state.paintType) return setType(state.paintType); // palette armed: the click paints
    render();
  }
  function setType(type) {
    if (state.selectedLine) { state.lines = setLineType(state.lines, state.selectedLine, type); commit(); }
    else if (state.selectedEdge) { state.edgeTypes[state.selectedEdge] = type; commit(); }
  }
  function applyChange(from, to) {
    const r = movePoints(state, from, to);
    if (!facetsValid(r.facets)) { msg('That would make a facet cross itself, so it was not applied.', true); return false; }
    state.lines = r.lines; state.facets = r.facets; state.edgeTypes = r.edgeTypes;
    state.selectedEdge = null; // its id changed with its corner; the caller re-picks it
    return true;
  }
  function setLength(value) {
    const s = selected();
    if (!s) return msg('Click a line first.', true);
    let to;
    try { to = endAtLength(s.a, s.b, Number(value)); } catch (e) { return msg(e.message, true); }
    const id = state.selectedEdge, a = s.a, b = s.b;
    if (!applyChange(b, to)) return;
    redrawFeatures(); commit();
    if (id) { const e = computed().edges.find((k) => k.id === edgeKey(a, to)); if (e) { state.selectedEdge = e.id; } }
    msg(`Line set to ${Number(value)} ft; joined lines followed.`);
    render();
  }
  // Delete line: an open line goes; a facet side opens the facet into lines (redraw the side, the shape closes again); a side
  // two facets share joins them into one. Undo brings any of it back.
  function deleteSelectedLine() {
    const id = state.selectedLine || state.selectedEdge;
    if (!id) return msg('Click a line first.', true);
    let r;
    try { r = deleteEdge(state, id); } catch (e) { return msg(e.message, true); }
    state.lines = r.lines; state.facets = r.facets; state.edgeTypes = r.edgeTypes;
    state.selectedLine = null; state.selectedEdge = null;
    if (!state.facets.some((f) => f.id === state.selectedFacet)) state.selectedFacet = state.facets.length ? state.facets[state.facets.length - 1].id : null;
    if (r.opened || r.merged) redrawFeatures();
    commit();
    msg(r.opened ? 'Line deleted: that facet is open lines again. Draw the missing side and the shape closes.' : r.merged ? 'Line deleted: the two facets are now one.' : 'Line deleted.');
  }

  // ----- map events -----
  // The side under a tap, found from our own data in screen pixels (22 px each side of a touch, 10 px for a mouse), nearest first.
  function sideAt(point) {
    const reach = state.pointerType === 'touch' ? 22 : 10;
    let best = null, bestD = reach;
    const test = (a, b, hit) => {
      const A = project(a), B = project(b), dx = B.x - A.x, dy = B.y - A.y, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.min(1, Math.max(0, ((point.x - A.x) * dx + (point.y - A.y) * dy) / l2)) : 0;
      const d = Math.hypot(point.x - (A.x + dx * t), point.y - (A.y + dy * t));
      if (d <= bestD) { best = hit; bestD = d; }
    };
    for (const e of visible().edges) test(e.a, e.b, { id: e.id });
    for (const l of state.lines) test(l.a, l.b, { id: l.id, line: true });
    return best;
  }
  const hitAt = (point, layers) => map.queryRenderedFeatures([[point.x - SNAP_PX, point.y - SNAP_PX], [point.x + SNAP_PX, point.y + SNAP_PX]], { layers });
  function onTap(ev) {
    if (state.tool !== 'lines' || x.read_only || state.dragged) return;
    let p = place(ev.lngLat);
    const onEnd = ends().some((e) => e[0] === p[0] && e[1] === p[1]); // a tap on the very pixel of an end gives that end's exact coordinates
    if (!state.pending) {
      if (!onEnd) {
        const hit = sideAt(ev.point);
        if (hit) { if (hit.line) return selectLine(hit.id); state.selectedLine = null; return ctx.pickEdge(hit.id); }
      }
      state.pending = p; state.selectedLine = null; rubber = null; render();
      return msg('Tap where this line ends.');
    }
    if (!onEnd) p = nearestOnSegments([ev.lngLat.lng, ev.lngLat.lat], state, project, radius()) || p; // ending on the middle of a segment splits it there
    const a = state.pending; state.pending = null; rubber = null;
    const id = newId();
    let r;
    try { r = addSegment(state, id, a, p); } catch (e) { render(); return msg(e.message, true); }
    Object.assign(state, pick(r));
    let closed = 0;
    for (const lid of r.ids) { const loop = findLoopFor(state.lines, lid, state.facets); if (loop) { closeLoop(loop, true); closed += 1; } }
    redrawFeatures();
    commit(); // one tap pair is one undo step: the segment (and any shape it closed, any crossing it split)
    msg(closed ? 'Shape closed: it is now a facet.' : 'Line added. Start the next one; join the ends to make a shape.');
  }
  function onMove(ev) { if (state.tool === 'lines' && state.pending) { rubber = place(ev.lngLat); renderLines(); } }

  function startDrag(ev) {
    if (state.tool !== 'lines' || x.read_only || !ev.features?.length) return;
    ev.preventDefault();
    const s = selected(); if (!s) return;
    const which = ev.features[0].properties.which;
    let cur = which === 'a' ? s.a : s.b;
    const start = cur, snap = JSON.stringify([state.lines, state.facets, state.edgeTypes]);
    const fixed = ends().filter((e) => Math.hypot(e[0] - start[0], e[1] - start[1]) > 1e-9); // never snap onto the end being dragged
    let moved = false;
    map.dragPan.disable();
    const move = (e) => {
      const to = place(e.lngLat, fixed);
      if (to[0] === cur[0] && to[1] === cur[1]) return;
      const r = movePoints(state, cur, to);
      state.lines = r.lines; state.facets = r.facets; state.edgeTypes = r.edgeTypes; cur = to; moved = true; state.dragged = true; render();
    };
    const up = () => {
      map.off('mousemove', move); map.off('touchmove', move); map.off('mouseup', up); map.off('touchend', up);
      map.dragPan.enable();
      if (!moved) return;
      setTimeout(() => { state.dragged = false; }, 400);
      if (!facetsValid(state.facets)) {
        [state.lines, state.facets, state.edgeTypes] = JSON.parse(snap); redrawFeatures(); render();
        return msg('That would make a facet cross itself, so the end went back.', true);
      }
      if (state.selectedEdge) { const e = computed().edges.find((k) => k.id === edgeKey(which === 'a' ? cur : s.a, which === 'a' ? s.b : cur)); state.selectedEdge = e ? e.id : null; }
      redrawFeatures(); commit();
    };
    map.on('mousemove', move); map.on('touchmove', move); map.on('mouseup', up); map.on('touchend', up);
  }

  // A tap is a pointer down and up within 10 px and 600 ms, read straight from the pointer events (mouse, pen and finger alike),
  // so it does not depend on the browser turning a touch into a click.
  const box = map.getCanvasContainer(); let down = null;
  box.addEventListener('pointerdown', (e) => { state.pointerType = e.pointerType; if (e.isPrimary !== false) down = { x: e.clientX, y: e.clientY, t: Date.now() }; });
  box.addEventListener('pointerup', (e) => {
    const d = down; down = null;
    if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10 || Date.now() - d.t > 600) return;
    const r = box.getBoundingClientRect(), point = { x: e.clientX - r.left, y: e.clientY - r.top };
    onTap({ point, lngLat: map.unproject([point.x, point.y]) });
  });
  map.on('mousemove', onMove);
  map.on('mousedown', 'measure-handles-hit', startDrag);
  map.on('touchstart', 'measure-handles-hit', startDrag);
  map.on('mouseenter', 'measure-handles-hit', () => { if (state.tool === 'lines') map.getCanvas().style.cursor = 'grab'; });
  map.on('mouseleave', 'measure-handles-hit', () => { map.getCanvas().style.cursor = state.tool === 'lines' ? 'crosshair' : ''; });
  legend();

  return {
    render: renderLines, raise, setType, setLength, closeShape, deleteSelectedLine,
    onTool(t) {
      state.pending = null; rubber = null;
      if (t !== 'lines') state.selectedLine = null;
      // Starting the next line on the end of the last one is two quick taps in the same spot: that must not zoom the map.
      if (t === 'lines') weld();
      raise();
      if (t === 'lines') { map.doubleClickZoom.disable(); map.getCanvas().style.cursor = 'crosshair'; } else map.doubleClickZoom.enable();
      renderLines();
    },
    cancel() { if (state.pending) { state.pending = null; rubber = null; renderLines(); msg('Line cancelled.'); return true; } return false; },
  };
}
