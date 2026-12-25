// Job Board drag-and-drop (SortableJS 1.15.7, vendored: public/vendor/Sortable.min.js). Works with a finger on a phone
// as well as a mouse, which the old HTML5 drag events never did. Dropping a card on another status column submits the
// same checked move as the card's status dropdown: expected_status is the revision guard (a job moved on another device
// since this page loaded gets a 409 and stays where it is). Computed columns (data-status="") take no drops. Without
// Sortable (script blocked) the per-card status dropdown still works.
// Desktop: size the board to the space left below it, so its sideways scrollbar and every column bottom are on
// screen without scrolling the page or zooming out. The CSS height in skin-field.css stays as the no-script fallback.
(() => {
  const board = document.querySelector('.field-board');
  if (!board || !window.matchMedia) return;
  const desk = window.matchMedia('(min-width: 769px)');
  const fit = () => {
    if (!desk.matches) { board.style.height = ''; return; }
    const top = board.getBoundingClientRect().top + window.scrollY;
    board.style.height = Math.max(260, Math.floor(window.innerHeight - top - 16)) + 'px';
  };
  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('load', fit);
})();
(() => {
  const form = document.getElementById('field-move');
  if (!form || typeof window.Sortable !== 'function') return;
  let sent = false;
  document.querySelectorAll('.field-col').forEach((col) => {
    window.Sortable.create(col, {
      group: { name: 'field-board', pull: () => true, put: (to) => !!to.el.dataset.status },
      draggable: '.field-card[draggable="true"]',
      filter: 'form, button, a, select, input, summary', preventOnFilter: false, // the Move/Star controls and links stay clickable
      sort: false, // order inside a column is the server's (days in status); only a column change means anything
      delay: 150, delayOnTouchOnly: true, // a short press starts a drag on touch, so a scroll is still a scroll
      ghostClass: 'dragging', animation: 120,
      onEnd: (evt) => {
        const card = evt.item; const to = evt.to.dataset.status;
        if (sent || !to || evt.from === evt.to || to === card.dataset.status) return;
        sent = true;
        form.elements.job_id.value = card.dataset.job;
        form.elements.expected_status.value = card.dataset.status;
        form.elements.status.value = to;
        form.submit();
      },
    });
  });
})();
