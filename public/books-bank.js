// public/books-bank.js — Books PR 4: Books › Bank › Import. Reads the chosen statement file in the browser and puts its
// text in the statement box, so the server only ever receives text it parses itself (src/books/bank-parse.js). The file
// is never uploaded as a file, never stored, never executed; the server re-checks size, encoding and content.
(function () {
  'use strict';
  var box = document.querySelector('[data-statement-text]');
  var file = document.querySelector('[data-statement-file]');
  var name = document.querySelector('[data-statement-name]');
  if (!file || !box) return;
  var MAX = Number(box.getAttribute('data-max-bytes')) || 700000;
  file.addEventListener('change', function () {
    var f = file.files && file.files[0];
    if (!f) return;
    if (f.size > MAX) { box.value = ''; box.placeholder = 'That file is larger than ' + Math.round(MAX / 1000) + ' KB. Export a shorter date range and import it in parts.'; return; }
    var r = new FileReader();
    r.onload = function () { box.value = String(r.result || ''); if (name) name.value = String(f.name || '').slice(0, 255); };
    r.onerror = function () { box.placeholder = 'The file could not be read. Paste its text instead.'; };
    r.readAsText(f);
  });
})();
