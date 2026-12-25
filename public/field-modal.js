// public/field-modal.js — Job Board (Field app, Roofr-pattern look, 2026-10-31).
// 1. A card's job link opens the job as a modal over the board: the job page itself, shell-less (?embed=1), in a frame.
//    Esc, the backdrop and the close button close it; if the job changed inside (any navigation after the first load,
//    e.g. a status move or a saved form), the board reloads on close so the cards agree. Ctrl/Cmd/Shift-click, middle
//    click and phones (the page itself is the better fit there) keep the plain link.
// 2. The head's "New job" pill opens the New job panel (a <details>) and scrolls to it.
(function () {
  var board = document.querySelector('.field-board');
  var phone = window.matchMedia ? window.matchMedia('(max-width: 768px), (max-width: 1024px) and (pointer: coarse)') : { matches: false };
  var modal = null, frame = null, title = null, full = null, loads = 0;

  function build() {
    modal = document.createElement('div');
    modal.className = 'field-modal';
    modal.hidden = true;
    modal.innerHTML = '<div class="field-modal-backdrop" data-close></div>' +
      '<div class="field-modal-box" role="dialog" aria-modal="true" aria-label="Job">' +
      '<div class="field-modal-bar"><strong class="field-modal-title"></strong><a class="field-modal-full" href="#">Open full page</a>' +
      '<button type="button" class="icon-btn field-modal-close" data-close aria-label="Close">×</button></div>' +
      '<iframe class="field-modal-frame" title="Job"></iframe></div>';
    document.body.appendChild(modal);
    frame = modal.querySelector('iframe');
    title = modal.querySelector('.field-modal-title');
    full = modal.querySelector('.field-modal-full');
    modal.addEventListener('click', function (e) { if (e.target.closest('[data-close]')) close(); });
    frame.addEventListener('load', function () { loads++; });
  }
  function open(href, label) {
    if (!modal) build();
    var u = new URL(href, location.origin);
    u.searchParams.set('embed', '1');
    loads = 0;
    frame.src = u.toString();
    title.textContent = label || '';
    full.href = href;
    modal.hidden = false;
    document.body.classList.add('field-modal-open');
    modal.querySelector('.field-modal-close').focus();
  }
  function close() {
    if (!modal || modal.hidden) return;
    var changed = loads > 1;
    modal.hidden = true;
    frame.src = 'about:blank';
    document.body.classList.remove('field-modal-open');
    if (changed) location.reload();
  }

  if (board) {
    board.addEventListener('click', function (e) {
      var a = e.target.closest('a[href*="/field/job?"]');
      if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button || phone.matches) return;
      if (a.closest('form') || a.target) return;
      e.preventDefault();
      var card = a.closest('.field-card');
      var code = card ? card.querySelector('.mono') : null;
      open(a.getAttribute('href'), code ? code.textContent.trim() : a.textContent.trim());
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  }

  var newJob = document.getElementById('new-job');
  document.querySelectorAll('.crm-actions a[href="#new-job"]').forEach(function (a) {
    a.addEventListener('click', function (e) {
      if (!newJob) return;
      e.preventDefault();
      newJob.open = true;
      newJob.scrollIntoView({ block: 'start', behavior: 'smooth' });
      var first = newJob.querySelector('input:not([type=hidden]), select');
      if (first) first.focus({ preventScroll: true });
    });
  });
})();
