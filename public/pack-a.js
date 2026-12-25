'use strict';

(function initPackAUI() {
  if (typeof document === 'undefined') return;

  document.addEventListener('click', function handlePackAClick(event) {
    const btn = event.target.closest('[data-pack-a-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-pack-a-action');
    const panel = btn.closest('[data-pack-a-root]');
    if (!panel) return;
    const statusEl = panel.querySelector('[data-pack-a-status]');
    if (!statusEl) return;

    if (action === 'toggle-markups-print') {
      const next = btn.getAttribute('aria-pressed') !== 'true';
      btn.setAttribute('aria-pressed', String(next));
      statusEl.textContent = next
        ? 'Print preview will include your measurements and markups.'
        : 'Print preview will show the clean plan pages without markups.';
    } else if (action === 'export-takeoff-csv') {
      statusEl.textContent = 'Preparing CSV takeoff summary from saved measurements.';
    } else if (action === 'export-takeoff-xml') {
      statusEl.textContent = 'Preparing XML takeoff summary from saved measurements.';
    }
  });
})();
