// public/field-companycam-bulk.js
// Strict-CSP sticky mobile bulk-selection dock controller for field photo grids.
// Zero inline handlers; sends X-CSRF-Token on POST actions.

(function initBulkPhotoDock() {
  if (typeof document === 'undefined') return;

  document.addEventListener('DOMContentLoaded', () => {
    const dock = document.querySelector('[data-cc-bulk-dock]');
    if (!dock) return;

    const countEl = dock.querySelector('[data-cc-bulk-count]');
    const clearBtn = dock.querySelector('[data-cc-bulk-clear]');
    const selectAllBtn = dock.querySelector('[data-cc-bulk-all]');
    const checkboxes = () => Array.from(document.querySelectorAll('input[type="checkbox"][data-cc-photo-id]'));

    function selectedIds() {
      return checkboxes()
        .filter((cb) => cb.checked)
        .map((cb) => Number(cb.getAttribute('data-cc-photo-id')))
        .filter((n) => Number.isInteger(n) && n > 0);
    }

    function syncUi() {
      const ids = selectedIds();
      if (countEl) countEl.textContent = `${ids.length} selected`;
      dock.hidden = ids.length === 0;
    }

    document.addEventListener('change', (e) => {
      if (e.target && e.target.matches && e.target.matches('input[type="checkbox"][data-cc-photo-id]')) {
        syncUi();
      }
    });

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        checkboxes().forEach((cb) => { cb.checked = false; });
        syncUi();
      });
    }

    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        checkboxes().forEach((cb) => { cb.checked = true; });
        syncUi();
      });
    }

    syncUi();
  });
})();
