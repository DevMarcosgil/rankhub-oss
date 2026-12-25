// Lane B (GHL parity, 2026-11-13), loaded only by Calendar setup pages whose flags are on.
// D-A2-098 (CRM_RENTAL_ICS_IMPORT): a chosen .ics file is read in the browser into the text box, so the import is an ordinary form post.
// D-A2-097 (CRM_RENTAL_GRID_DRAG): press on a free night of the rental grid and drag along the row; on release the Rentals tab opens
// with those nights in "Book a stay". Enter or Space on a free night picks that one night. Only free nights next to each other count.
(function () {
  'use strict';
  var MAX = 1000000;
  document.querySelectorAll('[data-ics-form]').forEach(function (form) {
    var file = form.querySelector('[data-ics-file]');
    var text = form.querySelector('[data-ics-text]');
    if (!file || !text) return;
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) return;
      if (f.size > MAX) { text.value = ''; file.setCustomValidity('That file is over 1 MB. Export a shorter date range.'); file.reportValidity(); return; }
      file.setCustomValidity('');
      f.text().then(function (t) { text.value = t; });
    });
  });

  var table = document.querySelector('table[data-rg-drag]');
  if (!table) return;
  // A sideways finger move stays in this grid. It must not chain into the browser's back swipe.
  document.documentElement.style.overscrollBehaviorX = 'contain';
  var project = table.getAttribute('data-rg-drag');
  var nextDay = function (d) { return new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10); };
  var cellsOf = function (row) { return Array.prototype.slice.call(row.querySelectorAll('td')); };
  var pick = null; // { row, from: index }
  var span = function (row, a, b) {
    var cells = cellsOf(row); var step = b >= a ? 1 : -1; var out = [cells[a]];
    for (var i = a + step; step > 0 ? i <= b : i >= b; i += step) { if (!cells[i].hasAttribute('data-day')) break; out.push(cells[i]); }
    return out;
  };
  var mark = function (list) {
    table.querySelectorAll('td.rg-pick').forEach(function (c) { c.classList.remove('rg-pick'); });
    list.forEach(function (c) { c.classList.add('rg-pick'); });
  };
  var go = function (row, list) {
    var days = list.map(function (c) { return c.getAttribute('data-day'); }).sort();
    var q = new URLSearchParams({ project: project, tab: 'rentals', listing: row.getAttribute('data-listing'), start: days[0], end: nextDay(days[days.length - 1]) });
    window.location.assign('/crm/calendar-setup?' + q.toString() + '#book-stay');
  };
  // Mouse and pen: press, drag, release. Touch: the grid keeps its own finger scrolling (touch-action pan-x pan-y), so a swipe scrolls it;
  // a quick tap picks that one night; holding a night for a moment (LONG ms, without moving) starts a drag, and then the finger no longer scrolls.
  // The cell under the pointer is found from its position, because a touch is captured by the cell it started on.
  var LONG = 350; var SLOP = 8;
  var cellAt = function (x, y) { var el = document.elementFromPoint(x, y); return el && el.closest ? el.closest('td') : null; };
  var extend = function (p, td) {
    if (!td || td.closest('tr') !== p.row) return;
    p.list = span(p.row, p.from, cellsOf(p.row).indexOf(td));
    mark(p.list);
  };
  var end = function () { if (pick && pick.timer) clearTimeout(pick.timer); pick = null; mark([]); };
  table.addEventListener('pointerdown', function (e) {
    var td = e.target.closest('td[data-day]'); if (!td) return;
    var row = td.closest('tr[data-listing]'); if (!row) return;
    if (e.target.releasePointerCapture) { try { e.target.releasePointerCapture(e.pointerId); } catch (x) { /* not captured */ } }
    var touch = e.pointerType === 'touch';
    pick = { row: row, from: cellsOf(row).indexOf(td), list: [td], touch: touch, active: !touch, moved: false, x: e.clientX, y: e.clientY, id: e.pointerId };
    if (!touch) { e.preventDefault(); mark(pick.list); return; }
    var p = pick;
    p.timer = setTimeout(function () { if (pick === p && !p.moved) { p.active = true; mark(p.list); } }, LONG);
  });
  table.addEventListener('pointermove', function (e) {
    if (!pick || e.pointerId !== pick.id) return;
    if (pick.touch && !pick.active) { if (Math.abs(e.clientX - pick.x) > SLOP || Math.abs(e.clientY - pick.y) > SLOP) { pick.moved = true; clearTimeout(pick.timer); } return; }
    extend(pick, cellAt(e.clientX, e.clientY));
  });
  table.addEventListener('pointerover', function (e) { if (pick && !pick.touch) extend(pick, e.target.closest('td')); });
  // Once a hold has started a drag the page must not scroll under the finger (a touchmove that has not scrolled yet can still be cancelled).
  table.addEventListener('touchmove', function (e) {
    if (!pick || !pick.touch) return;
    var t = e.touches && e.touches[0];
    if (!pick.active && t) {
      var dx = Math.abs(t.clientX - pick.x); var dy = Math.abs(t.clientY - pick.y);
      if (dx > SLOP || dy > SLOP) {
        pick.moved = true; clearTimeout(pick.timer);
        // Keep a sideways swipe inside the grid instead of letting it become browser Back.
        if (dx > dy && e.cancelable) e.preventDefault();
      }
    }
    if (pick.active && e.cancelable) e.preventDefault();
  }, { passive: false });
  document.addEventListener('pointerup', function (e) {
    if (!pick || (e.pointerId !== undefined && pick.id !== undefined && e.pointerId !== pick.id)) return;
    var p = pick; clearTimeout(p.timer); pick = null;
    // A finger that travelled is a scroll, even when the move event has not been delivered yet.
    var travelled = (e.clientX || e.clientY) && (Math.abs(e.clientX - p.x) > SLOP || Math.abs(e.clientY - p.y) > SLOP);
    if (p.touch && !p.active && (p.moved || travelled)) { mark([]); return; }
    go(p.row, p.list);
  });
  document.addEventListener('pointercancel', end); // the browser took the gesture (a scroll): nothing is picked
  table.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var td = e.target.closest('td[data-day]'); if (!td) return;
    e.preventDefault();
    go(td.closest('tr[data-listing]'), [td]);
  });
})();
