// public/field-catalog.js — the catalog editor's mapping picker (RF-02, 2026-10-30). The multi-select is grouped by unit
// (linear feet, square feet, squares); a pick stays inside one group (choosing a field of another group drops the earlier
// picks, the server refuses a mixed list anyway) and the coverage unit label follows the group. No fetch, no storage.
(function () {
  const sel = document.getElementById('cat-mapping');
  const unitEl = document.getElementById('cat-cov-unit');
  if (!sel) return;
  let units = {};
  try { units = JSON.parse(sel.dataset.units || '{}'); } catch { units = {}; }
  const groupOf = (o) => (o && o.parentElement && o.parentElement.dataset ? o.parentElement.dataset.group || null : null);
  let wanted = null; // the group of the option the pointer went down on: it wins when two groups end up selected
  function sync() {
    const picked = Array.prototype.slice.call(sel.selectedOptions);
    const groups = picked.map(groupOf).filter((g, i, a) => g && a.indexOf(g) === i);
    if (groups.length > 1) {
      const keep = wanted && groups.indexOf(wanted) >= 0 ? wanted : groups[groups.length - 1];
      for (const o of picked) if (groupOf(o) !== keep) o.selected = false;
    }
    const g = Array.prototype.slice.call(sel.selectedOptions).map(groupOf)[0] || null;
    if (unitEl) unitEl.textContent = '(' + (g ? units[g] || g : 'typed quantity') + ')';
  }
  sel.addEventListener('mousedown', (e) => { wanted = e.target && e.target.tagName === 'OPTION' ? groupOf(e.target) : wanted; });
  sel.addEventListener('change', sync);
  sync();
})();
