// public/field-files.js — lane F (RX-w2-35/38/41): the file manager's drop zone, selection bar and preview dialog.
// No library. Works without JavaScript too: the upload form posts as before and every file has a plain link.
(function () {
  'use strict';

  // Drop zone: dropping files on the zone fills the form's file input and shows the names. The user still presses Upload.
  var zone = document.querySelector('[data-dropzone]');
  if (zone) {
    var input = zone.querySelector('input[type=file]');
    var names = zone.querySelector('[data-dropzone-names]');
    var show = function () { if (names) names.textContent = input && input.files.length ? Array.prototype.map.call(input.files, function (f) { return f.name; }).join(', ') : ''; };
    ['dragenter', 'dragover'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.add('dragging'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { zone.addEventListener(ev, function (e) { e.preventDefault(); zone.classList.remove('dragging'); }); });
    zone.addEventListener('drop', function (e) {
      if (!input || !e.dataTransfer || !e.dataTransfer.files.length) return;
      input.files = e.dataTransfer.files; show();
    });
    if (input) input.addEventListener('change', show);
  }

  // Selection bar: "N selected", Unselect all, and the bar only shows while something is ticked.
  var bar = document.querySelector('[data-bulk-bar]');
  var boxes = Array.prototype.slice.call(document.querySelectorAll('input[data-doc-box]'));
  function count() {
    var n = boxes.filter(function (b) { return b.checked; }).length;
    if (bar) { bar.hidden = n === 0; var c = bar.querySelector('[data-bulk-count]'); if (c) c.textContent = n + (n === 1 ? ' file selected' : ' files selected'); }
  }
  boxes.forEach(function (b) { b.addEventListener('change', count); });
  var clear = document.querySelector('[data-bulk-clear]');
  if (clear) clear.addEventListener('click', function () { boxes.forEach(function (b) { b.checked = false; }); count(); });
  count();

  // Preview dialog with a pager: images and PDFs open in place, with Download.
  var dlg = document.querySelector('dialog[data-preview]');
  var dataEl = document.querySelector('script[data-preview-items]');
  if (!dlg || !dataEl || typeof dlg.showModal !== 'function') return;
  var items = [];
  try { items = JSON.parse(dataEl.textContent || '[]'); } catch (e) { items = []; }
  var at = 0;
  var stage = dlg.querySelector('[data-preview-stage]');
  var title = dlg.querySelector('[data-preview-title]');
  var dl = dlg.querySelector('[data-preview-download]');
  function render() {
    var it = items[at]; if (!it) return;
    stage.textContent = '';
    var el = document.createElement(it.kind === 'image' ? 'img' : 'iframe');
    el.src = it.src; el.setAttribute('title', it.name); if (it.kind === 'image') el.alt = it.name;
    stage.appendChild(el);
    title.textContent = it.name + ' (' + (at + 1) + ' of ' + items.length + ')';
    dl.href = it.download;
  }
  function move(d) { if (!items.length) return; at = (at + d + items.length) % items.length; render(); }
  document.querySelectorAll('[data-preview-open]').forEach(function (a) {
    a.addEventListener('click', function (e) {
      var id = Number(a.getAttribute('data-preview-open'));
      var i = items.findIndex(function (it) { return it.id === id; });
      if (i < 0) return;
      e.preventDefault(); at = i; render(); dlg.showModal();
    });
  });
  dlg.querySelector('[data-preview-prev]').addEventListener('click', function () { move(-1); });
  dlg.querySelector('[data-preview-next]').addEventListener('click', function () { move(1); });
  dlg.querySelector('[data-preview-close]').addEventListener('click', function () { dlg.close(); });
  dlg.addEventListener('close', function () { stage.textContent = ''; });
  dlg.addEventListener('keydown', function (e) { if (e.key === 'ArrowLeft') move(-1); else if (e.key === 'ArrowRight') move(1); });
})();
