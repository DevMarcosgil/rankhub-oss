// Phone layout helpers. Field and SEO keep this shell on compact touch devices in either orientation.
(function () {
  var root = document.documentElement;
  root.classList.add('m-js');
  var workspace = document.body.dataset.app === 'field' || document.body.dataset.app === 'seo';
  var phoneQuery = workspace ? '(max-width: 768px), (max-width: 1024px) and (pointer: coarse)' : '(max-width: 768px)';
  var phone = window.matchMedia ? window.matchMedia(phoneQuery) : { matches: false, addEventListener: function () {} };
  function load(k) { try { return window.localStorage.getItem(k); } catch (e) { return null; } }
  function save(k, v) { try { window.localStorage.setItem(k, v); } catch (e) { /* storage blocked: fine */ } }

  // Keyboard open: hide the bottom tabs so they never sit on top of the field being typed in.
  function isTextField(el) {
    if (!el || !el.tagName) return false;
    var t = el.tagName.toLowerCase();
    if (t === 'textarea' || t === 'select' || el.isContentEditable) return true;
    if (t !== 'input') return false;
    return !/^(button|submit|reset|checkbox|radio|range|color|file|image|hidden)$/i.test(el.type || '');
  }
  function syncKeyboard() {
    var vv = window.visualViewport;
    var shrunk = vv ? (window.innerHeight - vv.height) > 150 : false;
    document.body.classList.toggle('kbd-open', phone.matches && (shrunk || isTextField(document.activeElement)));
  }
  window.addEventListener('resize', syncKeyboard);
  if (phone.addEventListener) phone.addEventListener('change', syncKeyboard);
  document.addEventListener('focusin', syncKeyboard);
  document.addEventListener('focusout', function () { setTimeout(syncKeyboard, 50); });
  if (window.visualViewport) window.visualViewport.addEventListener('resize', syncKeyboard);

  document.addEventListener('DOMContentLoaded', function () {
    // More sheet: a <details>, so it works without this; here a backdrop tap, the close button or Escape closes it.
    var more = document.querySelector('[data-m-more]');
    if (more) {
      more.addEventListener('click', function (ev) {
        // The backdrop is the details' own ::before, so a tap on it targets the details element itself.
        if (ev.target === more) { ev.preventDefault(); more.open = false; }
      });
      more.addEventListener('toggle', function () {
        document.body.classList.toggle('m-sheet-open', more.open);
        if (workspace && phone.matches && more.open && closeBtn) closeBtn.focus();
      });
      function closeMore() {
        more.open = false;
        if (workspace && phone.matches) more.querySelector('summary').focus();
      }
      document.addEventListener('keydown', function (ev) {
        if (!workspace || !phone.matches || !more.open || ev.key !== 'Tab') return;
        var items = Array.from(more.querySelectorAll('.m-sheet a, .m-sheet button, .m-sheet summary')).filter(function (el) { return el.getClientRects().length && !el.disabled; });
        var first = items[0], last = items[items.length - 1];
        if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
      });
      document.addEventListener('click', function (ev) { if (more.open && !more.contains(ev.target)) more.open = false; });
      document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && more.open) { ev.preventDefault(); closeMore(); } });
      var closeBtn = more.querySelector('[data-m-close]');
      if (closeBtn) closeBtn.addEventListener('click', function (ev) { ev.preventDefault(); closeMore(); });
    }

    // Job Board: search and filters fold behind one button on a phone.
    var ft = document.querySelector('[data-board-filters-toggle]');
    var fp = document.getElementById('board-filters');
    if (ft && fp) ft.addEventListener('click', function () { var on = !fp.classList.contains('open'); fp.classList.toggle('open', on); ft.setAttribute('aria-expanded', on ? 'true' : 'false'); });

    // Job Board: one status column at a time, picked by the tabs or a sideways swipe. Drag-and-drop stays for desktop
    // (SortableJS still runs; on a phone the card's Move control is the way to change status).
    var tabs = document.querySelector('[data-board-tabs]');
    var board = document.querySelector('.field-board');
    if (tabs && board) {
      var cols = Array.prototype.slice.call(board.querySelectorAll('.field-col'));
      var btns = Array.prototype.slice.call(tabs.querySelectorAll('button[data-col]'));
      var key = 'rh.m.board.col';
      function show(i, scroll) {
        if (!cols.length) return;
        i = Math.max(0, Math.min(cols.length - 1, i));
        cols.forEach(function (c, ci) { if (ci === i) c.setAttribute('data-m-show', ''); else c.removeAttribute('data-m-show'); });
        btns.forEach(function (b, bi) { b.setAttribute('aria-pressed', bi === i ? 'true' : 'false'); });
        if (scroll && btns[i] && btns[i].scrollIntoView) btns[i].scrollIntoView({ block: 'nearest', inline: 'center' });
        save(key, String(i));
        board.setAttribute('data-m-col', String(i));
      }
      // Fix loop Dec 8 2026 (stress test #3): after a search/filter the page reloads with matches,
      // but the remembered column (e.g. an empty Needs Bid) won and hid the match behind another
      // stage pill. On a filtered load, ignore the remembered column and open the first stage
      // that actually contains a match.
      var qs = new URLSearchParams(location.search);
      // Stress test #61b: the Starred filter (and the other board filters) count as filtered too —
      // a starred-only load must open the first stage with a match, not the remembered empty stage.
      var filtered = ['search', 'status', 'type', 'sales_rep', 'crew', 'from', 'to', 'stages', 'starred', 'label', 'group', 'no_address', 'work_type', 'preset', 'workflow', 'mine', 'location', 'updated', 'close', 'lead_source', 'source', 'owner'].some(function (p) { return (qs.get(p) || '').trim() !== ''; });
      var start = filtered ? NaN : Number(load(key));
      if (!(start >= 0 && start < cols.length)) {
        start = 0;
        for (var k = 0; k < btns.length; k++) { var n = Number((btns[k].querySelector('.count-pill') || {}).textContent || 0); if (n > 0) { start = k; break; } }
      }
      board.classList.add('m-one');
      show(start, false);
      // Stress test #38: the column was remembered but not the scroll — opening a job and coming
      // back dumped the user at the top of the column. Remember the scroll per board URL and
      // restore it on load; pagehide saves it on every exit (job tap, tab switch, back).
      var skey = 'rh.m.board.scroll.' + location.pathname + location.search;
      var savedY = Number(load(skey) || 0);
      if (savedY > 0) requestAnimationFrame(function () { setTimeout(function () { window.scrollTo(0, savedY); }, 60); });
      window.addEventListener('pagehide', function () { save(skey, String(Math.round(window.scrollY || 0))); });
      btns.forEach(function (b, bi) { b.addEventListener('click', function () { show(bi, true); }); });
      var x0 = null, y0 = null;
      board.addEventListener('touchstart', function (e) { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
      board.addEventListener('touchend', function (e) {
        if (x0 == null || !phone.matches) return;
        var t = e.changedTouches[0]; var dx = t.clientX - x0, dy = t.clientY - y0; x0 = null;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) show(Number(board.getAttribute('data-m-col') || 0) + (dx < 0 ? 1 : -1), true);
      }, { passive: true });
    }
  });
})();
