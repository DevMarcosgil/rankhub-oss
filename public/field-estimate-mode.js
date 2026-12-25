// External CSP-safe controller for Sketch Apply Items mode (views/partials/est-estimate-mode.ejs).
// 1. Guards #em-drop against duplicate form submissions and resets on bfcache pageshow.
// 2. Listens for rh-sketch-select from the drawing canvas so clicking a room, wall, block, or roof face
//    selects its apply target in Step 2 (#em-target-select) or toggles its multi-room checkbox in Step 3.

function bindDropGuard(doc) {
  const form = doc.getElementById('em-drop');
  if (!form || form.dataset.emBound) return;
  form.dataset.emBound = '1';
  const submit = form.querySelector('button[type="submit"]');
  if (!submit) return;
  form.addEventListener('submit', (event) => {
    if (submit.disabled) {
      event.preventDefault();
      return;
    }
    submit.disabled = true;
  });
  window.addEventListener('pageshow', () => {
    submit.disabled = false;
  });
}

function selectTargetFromCanvas(doc, detail = {}) {
  const areaId = Number(detail.areaId);
  if (!areaId) return;
  const status = doc.getElementById('em-canvas-pick-status');
  const select = doc.getElementById('em-target-select');
  if (select) {
    const preferred = String(select.dataset.preferredSurface || '').trim();
    const opts = Array.from(select.querySelectorAll('option')).filter((o) => o.value);
    let match = null;
    if (detail.blockIndex != null && detail.blockIndex >= 0) {
      const bkKey = `${areaId}:block:${detail.blockIndex}`;
      match = opts.find((o) => o.value === bkKey) || null;
    }
    if (!match && preferred) {
      match = opts.find((o) => o.value.startsWith(`${areaId}:${preferred}:`)) || null;
    }
    if (!match) {
      match = opts.find((o) => o.value.startsWith(`${areaId}:`)) || null;
    }
    if (match) {
      select.value = match.value;
      select.focus();
      if (status) status.textContent = `Selected on drawing: ${detail.name || `Area ${areaId}`} (${match.textContent})`;
    }
    return;
  }
  const multiBox = doc.querySelector(`#em-drop input[name="area_ids"][value="${areaId}"]`);
  if (multiBox) {
    multiBox.checked = !multiBox.checked;
    multiBox.focus();
  }
}

export function bootEstimateMode(doc = (typeof document !== 'undefined' ? document : null)) {
  if (!doc) return;
  bindDropGuard(doc);
  if (!doc.documentElement.dataset.emCanvasBound) {
    doc.documentElement.dataset.emCanvasBound = '1';
    doc.addEventListener('rh-sketch-select', (e) => selectTargetFromCanvas(doc, e.detail || {}));
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => bootEstimateMode());
  else bootEstimateMode();
}
