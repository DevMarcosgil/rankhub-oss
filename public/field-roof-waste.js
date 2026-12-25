// public/field-roof-waste.js — suggested roof waste from the 2026-11-01 side-by-side on 111 Bob O Link.
// Recorded arithmetic: rake (end-wall) feet times 0.276, plus 1 percent breakage, divided by roof area.
// Valley and starter coefficients were not on that table, so they are not assumed. A typed row amount is
// added as square feet when the estimator typed one. Nothing writes the line until Use this is pressed.
export const RAKE_WASTE_FACTOR = 0.276;
export const BREAKAGE_FRACTION = 0.01;

export function rakeWastePercent(areaSf, rakeLf, extraSf = 0) {
  const area = Number(areaSf);
  const rake = Number(rakeLf);
  const extra = Number(extraSf);
  if (!Number.isFinite(area) || area <= 0) return null;
  if (!Number.isFinite(rake) || rake < 0) return null;
  const add = Number.isFinite(extra) && extra > 0 ? extra : 0;
  const pct = ((rake * RAKE_WASTE_FACTOR) + (area * BREAKAGE_FRACTION) + add) / area * 100;
  if (!Number.isFinite(pct) || pct < 0 || pct > 1000) return null;
  return Math.round(pct * 100) / 100;
}

function extraSf(box) {
  let extra = 0;
  box.querySelectorAll('input[name="i_rw_amt"]').forEach((el) => {
    const n = Number(String(el.value).replace(/,/g, ''));
    if (Number.isFinite(n) && n > 0) extra += n;
  });
  return extra;
}

export function bindRoofWaste(root) {
  const scope = root && root.querySelector ? root : null;
  if (!scope) return;
  scope.querySelectorAll('[data-roof-waste]').forEach((box) => {
    if (box.dataset.rwBound) return;
    box.dataset.rwBound = '1';
    const note = box.querySelector('[data-rw-suggest]');
    const fill = box.querySelector('[data-rw-fill]');
    const waste = box.querySelector('#rw-waste');
    const paint = () => {
      const pct = rakeWastePercent(box.getAttribute('data-area'), box.getAttribute('data-rake'), extraSf(box));
      if (pct == null) {
        if (note) note.hidden = true;
        if (fill) fill.hidden = true;
        return;
      }
      if (note) {
        note.hidden = false;
        note.textContent = `Rake length and 1 percent breakage come to ${pct} percent. Valley and starter count only when you type an amount. Nothing is copied until you press Use this.`;
      }
      if (fill) fill.hidden = false;
    };
    if (fill) {
      fill.addEventListener('click', () => {
        const pct = rakeWastePercent(box.getAttribute('data-area'), box.getAttribute('data-rake'), extraSf(box));
        if (pct == null || !waste) return;
        waste.value = String(pct);
        waste.focus();
      });
    }
    box.addEventListener('input', paint);
    paint();
  });
}

if (typeof document !== 'undefined') {
  const go = () => bindRoofWaste(document);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
  else go();
}
