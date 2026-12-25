// public/field-zoom-steps.js — the zoom ladder of the proposal / template document canvas (Roofr RX-w3-36). Pure: no DOM, no storage.
// Shared by public/field-zoom.js (the browser) and the tests. Percent values are whole numbers; 100 is the page as designed.
export const ZOOM_STEPS = Object.freeze([50, 75, 90, 100, 110, 125, 150, 200]);
export const ZOOM_DEFAULT = 100;

// Snap any value (a stored string, a typo, junk) to the nearest step; junk becomes 100.
export function clampZoom(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return ZOOM_DEFAULT;
  let best = ZOOM_STEPS[0];
  for (const s of ZOOM_STEPS) if (Math.abs(s - n) < Math.abs(best - n)) best = s;
  return best;
}
// The next step up; stays at 200.
export function nextZoom(v) {
  const c = clampZoom(v);
  const i = ZOOM_STEPS.indexOf(c);
  return ZOOM_STEPS[Math.min(i + 1, ZOOM_STEPS.length - 1)];
}
// The next step down; stays at 50.
export function prevZoom(v) {
  const c = clampZoom(v);
  const i = ZOOM_STEPS.indexOf(c);
  return ZOOM_STEPS[Math.max(i - 1, 0)];
}
export function resetZoom() { return ZOOM_DEFAULT; }

// Ctrl/Cmd + '=' or '+' (in), '-' (out), '0' (reset) → 'in' | 'out' | 'reset' | null. Alt/Shift-only combos are left to the browser.
export function zoomKeyAction(e) {
  if (!e || !(e.ctrlKey || e.metaKey) || e.altKey) return null;
  const k = e.key;
  if (k === '=' || k === '+') return 'in';
  if (k === '-' || k === '_') return 'out';
  if (k === '0') return 'reset';
  return null;
}
// Apply an action to a level.
export function applyZoomAction(v, action) {
  if (action === 'in') return nextZoom(v);
  if (action === 'out') return prevZoom(v);
  if (action === 'reset') return resetZoom();
  return clampZoom(v);
}
