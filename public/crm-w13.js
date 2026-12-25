// public/crm-w13.js — W1.3: keep the board layout (column widths, folded stages, list sort) on the server so it follows the person (D-A1-070),
// and switch the companies "Export ticked" button on only while something is ticked (F-060). No library. With a failed request the layout
// still works until the page is reloaded; nothing here is needed to read or move a deal.
(function () {
  'use strict';
  var csrf = function () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; };
  var post = function (url, params) {
    params._csrf = csrf();
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body: new URLSearchParams(params).toString() }).catch(function () { /* the layout stays for this page only */ });
  };

  // ---------- companies: Export ticked is disabled until a company is ticked ----------
  var bulk = document.getElementById('company-bulk');
  if (bulk) {
    var exp = bulk.querySelector('[data-export-ticked]');
    var boxes = function () { return [].slice.call(bulk.querySelectorAll('input[type=checkbox][name=ids]')); };
    var all = bulk.querySelector('[data-tick-all]');
    var refresh = function () {
      var n = boxes().filter(function (b) { return b.checked; }).length;
      if (exp) { exp.disabled = n === 0; exp.setAttribute('aria-disabled', n === 0 ? 'true' : 'false'); exp.textContent = n ? 'Export ticked (' + n + ')' : 'Export ticked'; }
      if (all) { all.checked = n > 0 && n === boxes().length; }
    };
    bulk.addEventListener('change', function (e) { if (e.target === all) { boxes().forEach(function (b) { b.checked = all.checked; }); } refresh(); });
    refresh();
  }

  // ---------- card fields: at most N ticked ----------
  var form = document.querySelector('[data-card-form]');
  if (form) {
    var max = Number(form.getAttribute('data-max')) || 7;
    var limit = function () {
      var list = [].slice.call(form.querySelectorAll('input[name=fields]'));
      var on = list.filter(function (b) { return b.checked; }).length;
      list.forEach(function (b) { if (!b.checked) b.disabled = on >= max; });
      var out = form.querySelector('[data-card-count]'); if (out) out.textContent = on + ' of ' + max;
    };
    form.addEventListener('change', limit); limit();
  }

  // ---------- list sort is kept ----------
  var sel = document.querySelector('form.crm-sort select[name=sort]');
  var holder = document.querySelector('[data-sort-url]');
  if (sel && holder) sel.addEventListener('change', function () { post(holder.getAttribute('data-sort-url'), { action: 'save-board-layout', pipeline_id: holder.getAttribute('data-pipeline'), sort: sel.value }); });

  // ---------- board layout ----------
  var kanban = document.querySelector('.kanban[data-layout-url]');
  if (!kanban) return;
  var url = kanban.getAttribute('data-layout-url');
  var pipeline = kanban.getAttribute('data-pipeline');
  var layout = {};
  try { layout = JSON.parse(kanban.getAttribute('data-layout') || '{}') || {}; } catch (e) { layout = {}; }
  var widths = layout.widths || {};
  var MIN = 180; var MAX = 640;
  var timer = null;
  function cols() { return [].slice.call(kanban.querySelectorAll('.kanban-col[data-stage]')); }
  function setWidth(col, w) { w = Math.max(MIN, Math.min(MAX, Math.round(w))); col.style.flex = '0 0 ' + w + 'px'; col.style.width = w + 'px'; col.style.setProperty('--kanban-user-width', w + 'px'); widths[col.getAttribute('data-stage')] = w; }
  function folded() { return cols().filter(function (c) { return c.classList.contains('folded'); }).map(function (c) { return c.getAttribute('data-stage'); }); }
  function save() {
    clearTimeout(timer);
    timer = setTimeout(function () {
      var p = { action: 'save-board-layout', pipeline_id: pipeline, widths: JSON.stringify(widths), folded: folded().join(',') };
      if (layout.sort) p.sort = layout.sort;
      post(url, p);
    }, 350);
  }
  cols().forEach(function (col) {
    var id = col.getAttribute('data-stage');
    if (widths[id]) setWidth(col, widths[id]);
    var head = col.querySelector('.kanban-col-head'); if (!head) return;
    var grip = document.createElement('span');
    grip.className = 'col-grip'; grip.setAttribute('role', 'separator'); grip.setAttribute('aria-orientation', 'vertical'); grip.setAttribute('tabindex', '0');
    grip.setAttribute('title', 'Drag to resize this stage (or use the arrow keys)'); grip.setAttribute('aria-label', 'Resize ' + (col.getAttribute('aria-label') || 'stage'));
    head.appendChild(grip);
    grip.addEventListener('pointerdown', function (e) {
      e.preventDefault(); var x0 = e.clientX; var w0 = col.getBoundingClientRect().width;
      var move = function (ev) { setWidth(col, w0 + (ev.clientX - x0)); };
      var up = function () { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); save(); };
      document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
    });
    grip.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault(); setWidth(col, col.getBoundingClientRect().width + (e.key === 'ArrowRight' ? 20 : -20)); save();
    });
    var fold = col.querySelector('[data-fold]');
    if (fold) fold.addEventListener('click', function () { save(); });
  });
  // The stages this person folded on another browser: fold them here too (crm-fold.js has already run).
  (layout.folded || []).forEach(function (id) {
    var col = kanban.querySelector('.kanban-col[data-stage="' + id + '"]');
    if (col && !col.classList.contains('folded')) { var b = col.querySelector('[data-fold]'); if (b) b.click(); }
  });
  var reset = document.querySelector('[data-layout-reset]');
  if (reset) reset.addEventListener('click', function () {
    widths = {}; cols().forEach(function (c) { c.style.flex = ''; c.style.width = ''; c.style.removeProperty('--kanban-user-width'); });
    post(url, { action: 'save-board-layout', pipeline_id: pipeline, reset: '1' });
  });
}());
