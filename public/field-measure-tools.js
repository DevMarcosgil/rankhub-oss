// public/field-measure-tools.js — small editor tools for the roof measure page (Roofr parity lane G, RX-w7-31 / 32): fine rotate
// steps, a crosshair cursor, show/hide numbers, Align to line and Delete all lines. The geometry is pure (no map, no DOM) so
// test/field.measure-pages.align.test.js runs it in Node; wire() is the only part that touches the page.
import { enuFeet, rotateRing, openRing, centroid, clearPitch } from './field-geometry.js';

export const TOOL_COMMANDS = ['reset-view', 'zoom-in', 'zoom-out', 'units', 'delete-pitches', 'delete-facet']; // Roofr bottom bar (side-by-side wave 2): reset view, zoom, ft/in; help center HC-08a / HC-08c: Delete all pitches, Delete facet
export const ROTATE_STEPS = [1, 10]; // degrees: the two steps the toolbar offers (the old 15 degree buttons stay)

const DEG = 180 / Math.PI;
// Compass bearing of the segment a to b in degrees [0, 360): 0 = north, 90 = east, on the local east-north plane of `origin`.
// The cursor when the pointer is over nothing in particular. An empty string hands back to the map's grab hand.
export const restCursor = (tool, crosshairOn) => (tool === 'lines' || crosshairOn ? 'crosshair' : '');
export function bearingDeg(origin, a, b) {
  const [ax, ay] = enuFeet(origin, a); const [bx, by] = enuFeet(origin, b);
  const d = Math.atan2(bx - ax, by - ay) * DEG;
  return ((d % 360) + 360) % 360;
}
// Smallest signed turn, in (-90, 90], that makes a line with bearing `from` parallel to one with bearing `to`.
export function turnToParallel(from, to) {
  let d = (((to - from) % 180) + 180) % 180; // 0..180
  if (d > 90) d -= 180;
  return d;
}
// Rotate a facet about its centre so the edge nearest in direction to the reference line becomes exactly parallel to it.
// Returns { ring, deg, edge } (edge = index of the edge used) or null when the ring or the line is unusable.
export function alignRingToLine(ring, a, b) {
  const r = openRing(ring);
  if (r.length < 3 || !a || !b || (a[0] === b[0] && a[1] === b[1])) return null;
  const o = centroid(r);
  const want = bearingDeg(o, a, b);
  let best = null;
  for (let i = 0; i < r.length; i++) {
    const p = r[i]; const q = r[(i + 1) % r.length];
    if (p[0] === q[0] && p[1] === q[1]) continue;
    const turn = turnToParallel(bearingDeg(o, p, q), want);
    if (!best || Math.abs(turn) < Math.abs(best.turn)) best = { turn, edge: i };
  }
  if (!best) return null;
  return { ring: rotateRing(r, best.turn), deg: Math.round(best.turn * 1000) / 1000, edge: best.edge };
}

// ---------- the page part ----------
// ctx = { state, map, msg, commit, render, rotate, byId }. Adds the new toolbar commands next to the ones field-measure.js has.
export function wire(ctx) {
  const { state, map, msg } = ctx;
  const root = document.querySelector('.roofr-measure');
  let armed = false; let armTimer = null;
  const press = (b, on) => b?.setAttribute('aria-pressed', String(on));
  return {
    handle(cmd, button) {
      if (cmd.startsWith('rotate-left-') || cmd.startsWith('rotate-right-')) {
        const step = Number(cmd.split('-').pop());
        if (!ROTATE_STEPS.includes(step)) return true;
        ctx.rotate(cmd.startsWith('rotate-left-') ? -step : step);
        return true;
      }
      if (cmd === 'reset-view') { ctx.resetView?.(); msg('View reset: north up, roof in view.'); return true; }
      if (cmd === 'zoom-in') { map?.zoomIn({ duration: 150 }); return true; }
      if (cmd === 'zoom-out') { map?.zoomOut({ duration: 150 }); return true; }
      if (cmd === 'units') {
        state.units = state.units === 'ft' ? 'ftin' : 'ft'; press(button, state.units === 'ftin');
        ctx.render(); msg(state.units === 'ft' ? 'Lengths in decimal feet.' : 'Lengths in feet and inches.');
        return true;
      }
      if (cmd === 'crosshair') {
        const on = !root?.classList.contains('r-crosshair');
        root?.classList.toggle('r-crosshair', on); press(button, on);
        if (map) map.getCanvas().style.cursor = on ? 'crosshair' : '';
        msg(on ? 'Crosshair on.' : 'Crosshair off.');
        return true;
      }
      if (cmd === 'numbers') {
        const hide = !root?.classList.contains('r-hide-numbers');
        root?.classList.toggle('r-hide-numbers', hide); press(button, !hide);
        msg(hide ? 'Numbers hidden.' : 'Numbers shown.');
        return true;
      }
      if (cmd === 'align-line') {
        const f = ctx.byId(state.selectedFacet); const l = state.lines.find((k) => k.id === state.selectedLine);
        if (!f) { msg('Pick a facet in the list first.', true); return true; }
        if (!l) { msg('Click a line on the map first. The facet turns to match it.', true); return true; }
        const out = alignRingToLine(f.ring, l.a, l.b);
        if (!out) { msg('That facet cannot be aligned to that line.', true); return true; }
        f.ring = out.ring; ctx.commit(); ctx.render();
        msg(Math.abs(out.deg) < 0.05 ? 'That facet already runs along the line.' : `Facet turned ${Math.abs(out.deg).toFixed(1)} degrees to run along the line.`);
        return true;
      }
      if (cmd === 'delete-pitches') { // Roofr Facets tab "Delete all pitches" (help center HC-08a): every unlocked facet goes to 0/12
        const n = state.facets.filter((f) => !f.pitch_locked && Number(f.pitch) > 0).length;
        if (!n) { msg('No pitch to delete: every facet is 0/12 or locked.'); return true; }
        state.facets = clearPitch(state.facets); ctx.commit(); ctx.render();
        msg(`Pitch deleted on ${n} facet${n === 1 ? '' : 's'} (now 0/12). Undo brings them back.`);
        return true;
      }
      if (cmd === 'delete-facet') { // Roofr Facets tab "Delete facet" (help center HC-08c): the selected facet, from the toolbar
        if (!state.selectedFacet) { msg('Pick a facet first: click it on the map or in the list.', true); return true; }
        ctx.facetCmd?.('delete', state.selectedFacet);
        return true;
      }
      if (cmd === 'delete-all-lines') {
        if (!state.lines.length) { msg('There are no lines to delete.'); return true; }
        if (!armed) {
          armed = true; button && (button.textContent = 'Press again to delete all');
          msg(`This removes all ${state.lines.length} lines. Press the button again to confirm.`, true);
          armTimer = setTimeout(() => { armed = false; if (button) button.textContent = 'Delete all lines'; }, 6000);
          return true;
        }
        clearTimeout(armTimer); armed = false; if (button) button.textContent = 'Delete all lines';
        state.lines = []; state.selectedLine = null; ctx.commit(); ctx.render();
        msg('All lines deleted. Undo brings them back.');
        return true;
      }
      return false;
    },
  };
}

// A roof report can only review closed, saved geometry. Keep the editor open on error.
export async function reviewRoof({ state, save, msg, reviewUrl }) {
  if (state.pending || state.lines.length || state.draw?.getModeState() === 'drawing') {
    return msg('Finish the open roof face or remove its open lines before review.', true);
  }
  if (!state.facets.length) return msg('Draw and close at least one roof face before review.', true);
  if (state.draft?.stale && !document.querySelector('[data-cmd="restore-draft"]')?.hidden) {
    return msg('Restore or discard the older draft in More roof tools before review.', true);
  }
  if (state.dirty && !await save()) return;
  location.assign(reviewUrl);
}
