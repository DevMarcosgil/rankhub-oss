// Bulk job actions live filter (Dec 20, 2026): stage chips + search narrow the bulk list in place.
// The list is the board's own job set (the board handler builds bulkItems from the same jobs array
// the columns render, each item carrying its stage). A filtered list therefore equals the board
// column for that stage exactly — the "197 vs 35" confusion was the panel opening unfiltered while
// the board showed one column. Hidden rows are unchecked as they hide, so the submitted job_ids are
// always exactly the selected visible jobs (the server's strict bulk-ID validation stays as-is).

export function bulkStages(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const stage = String(item?.status || '');
    if (stage && !out.includes(stage)) out.push(stage);
  }
  return out;
}

// The server's per-action cap (MAX_BULK_ITEMS in src/field/roofr-bulk-and-ids.js). The panel used
// to claim "up to 100" while listing every job; the count line now enforces the same cap visibly.
export const BULK_MAX = 100;

export function filterBulkItems(items, { stage = '', query = '' } = {}) {
  const st = String(stage || '');
  const q = String(query || '').trim().toLowerCase();
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (st && String(item?.status || '') !== st) return false;
    if (q && !String(item?.label || '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function mount() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-bulk-filter]').forEach((form) => {
    const rows = [...form.querySelectorAll('[data-bulk-item]')];
    if (!rows.length) return;
    const items = rows.map((row) => ({
      row,
      status: row.getAttribute('data-stage') || '',
      label: row.getAttribute('data-label') || row.textContent || '',
      check: row.querySelector('[data-bulk-check]'),
    }));
    const chips = [...form.querySelectorAll('[data-bulk-chip]')];
    const search = form.querySelector('[data-bulk-search]');
    const count = form.querySelector('[data-bulk-count]');
    const allBox = form.querySelector('[data-bulk-all]');
    // Start on the board's applied status filter when it names a stage this list has, else All.
    let stage = form.getAttribute('data-bulk-default-stage') || '';
    if (stage && !items.some((i) => i.status === stage)) stage = '';

    function apply() {
      const visible = new Set(filterBulkItems(items, { stage, query: search?.value || '' }));
      let shown = 0;
      let selected = 0;
      for (const item of items) {
        const isVisible = visible.has(item);
        item.row.hidden = !isVisible;
        if (!isVisible && item.check) item.check.checked = false; // a hidden job is never submitted
        if (isVisible) {
          shown++;
          if (item.check?.checked) selected++;
        }
      }
      if (count) count.textContent = `${shown} of ${items.length} shown · ${selected} selected${selected > BULK_MAX ? ` · over the ${BULK_MAX} per-action limit — untick some` : ''}`;
      const submit = form.querySelector('button[type="submit"]');
      if (submit) submit.disabled = selected > BULK_MAX;
      if (allBox) {
        allBox.checked = shown > 0 && selected === shown;
        allBox.indeterminate = selected > 0 && selected < shown;
      }
      for (const chip of chips) chip.setAttribute('aria-pressed', String((chip.getAttribute('data-bulk-chip') || '') === stage));
    }

    chips.forEach((chip) => chip.addEventListener('click', () => { stage = chip.getAttribute('data-bulk-chip') || ''; apply(); }));
    search?.addEventListener('input', apply);
    allBox?.addEventListener('change', () => {
      const visible = new Set(filterBulkItems(items, { stage, query: search?.value || '' }));
      for (const item of items) if (visible.has(item) && item.check) item.check.checked = allBox.checked;
      apply();
    });
    form.addEventListener('change', (e) => { if (e.target?.hasAttribute('data-bulk-check')) apply(); });
    apply();
  });
}

mount();
