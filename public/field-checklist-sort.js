// Job page, Checklists tab: drag a step to reorder it (SortableJS 1.15.7, vendored: public/vendor/Sortable.min.js).
// Drop submits the hidden #checklist-reorder form with the new order and the order the page showed (the server's
// revision guard: a checklist changed on another phone since this page loaded gets a 409 and nothing moves). Only the
// handle starts a drag, so the checkbox, notes and buttons on each row keep working. jobs.edit only (the server checks).
(() => {
  const form = document.getElementById('checklist-reorder');
  if (!form || typeof window.Sortable !== 'function') return;
  const ids = (tbody) => [...tbody.querySelectorAll('tr[data-item]')].map((tr) => tr.dataset.item);
  document.querySelectorAll('tbody.checklist-items[data-sortable="1"]').forEach((tbody) => {
    const before = ids(tbody);
    window.Sortable.create(tbody, {
      handle: '.checklist-handle', draggable: 'tr[data-item]', animation: 120, ghostClass: 'dragging',
      onEnd: () => {
        const after = ids(tbody);
        if (after.join() === before.join()) return;
        form.elements.checklist_id.value = tbody.dataset.checklist;
        form.elements.order.value = after.join(',');
        form.elements.expected.value = before.join(',');
        form.submit();
      },
    });
  });
})();
