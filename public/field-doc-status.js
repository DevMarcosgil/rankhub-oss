// public/field-doc-status.js - RX-w2-37: the light poll on a file list that shows a PDF still being checked.
// The list renders the script tag only when a row is 'processing' (data-ids = those files). Every 4 seconds it asks
// GET /field/documents/status?project=..&ids=.. and swaps each chip to "checked" or "needs attention" with the reason.
// It stops when nothing is left to check, and after 20 tries (the server shows a file stuck for 15 minutes as failed by itself).
// Without JavaScript the list still shows "checking" and a page reload shows the result.
(function () {
  'use strict';
  var tag = document.currentScript || document.querySelector('script[data-ids][src*="field-doc-status"]');
  if (!tag || !window.fetch) return;
  var project = tag.getAttribute('data-project') || '';
  var pending = String(tag.getAttribute('data-ids') || '').split(',').filter(Boolean);
  var tries = 0;
  function chipOf(id) { return document.querySelector('[data-doc-status="' + id + '"]'); }
  function apply(item) {
    var chip = chipOf(item.id);
    if (!chip) return;
    if (item.status === 'ready') { chip.textContent = 'checked'; chip.className = 'chip chip-good'; chip.removeAttribute('title'); }
    else if (item.status === 'failed') {
      chip.textContent = 'needs attention'; chip.className = 'chip'; chip.setAttribute('title', item.note || '');
      var row = chip.closest('td');
      if (row && !row.querySelector('[data-doc-status-note]')) {
        var small = document.createElement('small');
        small.className = 'muted'; small.setAttribute('data-doc-status-note', String(item.id)); small.textContent = item.note || '';
        row.appendChild(document.createElement('br')); row.appendChild(small);
      }
    }
  }
  function tick() {
    if (!pending.length || tries >= 20) return;
    tries += 1;
    fetch('/field/documents/status?project=' + encodeURIComponent(project) + '&ids=' + encodeURIComponent(pending.join(',')), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : { items: [] }; })
      .then(function (body) {
        (body.items || []).forEach(function (item) { if (item.status !== 'processing') { apply(item); pending = pending.filter(function (id) { return id !== String(item.id); }); } });
        if (pending.length) setTimeout(tick, 4000);
      })
      .catch(function () { if (pending.length) setTimeout(tick, 8000); });
  }
  setTimeout(tick, 2500);
})();
