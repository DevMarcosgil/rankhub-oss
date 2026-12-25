// public/field-zoom.js — "−  100%  +" on the proposal / template editor canvas (Roofr RX-w3-36). View only: CSS zoom on the wrapper,
// nothing is saved to the server. The level is remembered per browser in localStorage. Ctrl/Cmd + = / - / 0 work only while focus
// is inside the editor, so the browser's own zoom keeps working everywhere else.
import { clampZoom, applyZoomAction, zoomKeyAction, resetZoom, ZOOM_DEFAULT } from './field-zoom-steps.js';

const KEY = 'rankhub.field.editorZoom';
const bar = document.querySelector('[data-zoom-bar]');
const canvas = document.querySelector('[data-zoom-canvas]');
if (bar && canvas) {
  const label = bar.querySelector('[data-zoom-reset]');
  const outBtn = bar.querySelector('[data-zoom-out]');
  const inBtn = bar.querySelector('[data-zoom-in]');
  let level = ZOOM_DEFAULT;
  try { level = clampZoom(window.localStorage.getItem(KEY) == null ? ZOOM_DEFAULT : window.localStorage.getItem(KEY)); } catch (e) { level = ZOOM_DEFAULT; }

  const paint = () => {
    canvas.style.zoom = level === 100 ? '' : String(level / 100);
    if (label) label.textContent = level + '%';
    if (outBtn) outBtn.disabled = level <= 50;
    if (inBtn) inBtn.disabled = level >= 200;
  };
  // Keep the point that sits in the middle of the window where it is: measure it in canvas units before, scroll to it after.
  const set = (next) => {
    next = clampZoom(next);
    if (next === level) return;
    const r = canvas.getBoundingClientRect();
    const mid = window.innerHeight / 2;
    const frac = r.height > 0 ? (mid - r.top) / r.height : 0;
    level = next; paint();
    try { window.localStorage.setItem(KEY, String(level)); } catch (e) { /* private mode: the level just is not remembered */ }
    const r2 = canvas.getBoundingClientRect();
    window.scrollBy(0, (r2.top + frac * r2.height) - mid);
  };
  if (outBtn) outBtn.addEventListener('click', () => set(applyZoomAction(level, 'out')));
  if (inBtn) inBtn.addEventListener('click', () => set(applyZoomAction(level, 'in')));
  if (label) label.addEventListener('click', () => set(resetZoom()));
  document.addEventListener('keydown', (e) => {
    const action = zoomKeyAction(e);
    if (!action) return;
    const t = e.target;
    if (!(t instanceof Node) || !(canvas.contains(t) || bar.contains(t))) return; // focus outside the editor: the browser zooms the page
    e.preventDefault();
    set(applyZoomAction(level, action));
  });
  paint();
}
