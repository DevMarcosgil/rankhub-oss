// public/crm-tasks.js — W1.2 Tasks page: the description toolbar, "tick all", and dragging a card on the task board.
// Nothing here talks to the server by itself: a drop sets the card's own Move form and submits it, so the server does the move.
(function () {
  'use strict';
  // Formatted description: the editable box is copied into the hidden textarea when the form is sent. The server cleans it again.
  document.querySelectorAll('.rich-field').forEach(function (box) {
    var edit = box.querySelector('.rich-edit'); var area = box.querySelector('textarea'); var form = box.closest('form');
    box.querySelectorAll('[data-cmd]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        edit.focus();
        var cmd = btn.getAttribute('data-cmd');
        if (cmd === 'createLink') {
          var url = window.prompt('Link address (https://...)');
          if (url && /^(https?:\/\/|mailto:)/i.test(url)) document.execCommand('createLink', false, url);
        } else document.execCommand(cmd, false, null);
      });
    });
    if (form) form.addEventListener('submit', function () { area.value = edit.innerHTML; });
  });
  // Tasks overhaul: select-all means every row the current filter returned (the list is capped at 500
  // server-side, and only those rows are rendered), and the bulk bar always shows how many are picked.
  var countEl = document.querySelector('[data-bulk-count]');
  var syncCount = function () {
    var boxes = document.querySelectorAll('input[name="ids"][form="bulk-form"]');
    var n = Array.prototype.filter.call(boxes, function (b) { return b.checked; }).length;
    if (countEl) countEl.textContent = n + ' selected';
    return n;
  };
  document.querySelectorAll('input[name="ids"][form="bulk-form"]').forEach(function (b) { b.addEventListener('change', syncCount); });
  document.querySelectorAll('[data-bulk-all]').forEach(function (all) {
    all.addEventListener('click', function () {
      var boxes = document.querySelectorAll('input[name="ids"][form="bulk-form"]');
      var on = Array.prototype.some.call(boxes, function (b) { return !b.checked; });
      boxes.forEach(function (b) { b.checked = on; });
      syncCount();
    });
    if (all.type === 'checkbox') all.addEventListener('change', function () {
      document.querySelectorAll('input[name="ids"][form="bulk-form"]').forEach(function (b) { b.checked = all.checked; });
      syncCount();
    });
  });
  syncCount();
  // Mass delete: the confirm states the exact count before anything is sent.
  var bulkForm = document.getElementById('bulk-form');
  if (bulkForm) bulkForm.addEventListener('submit', function (e) {
    var op = bulkForm.elements.op && bulkForm.elements.op.value;
    if (op !== 'delete') return;
    var n = syncCount();
    if (!n) { e.preventDefault(); window.alert('Tick at least one task first.'); return; }
    if (!window.confirm('Delete ' + n + ' task' + (n === 1 ? '' : 's') + '? An owner or admin can restore them from Deleted.')) { e.preventDefault(); return; }
    if (bulkForm.elements.confirm) bulkForm.elements.confirm.value = '1';
  });
  var board = document.querySelector('[data-task-board]');
  if (board) {
    var dragged = null;
    board.addEventListener('dragstart', function (e) {
      var card = e.target.closest ? e.target.closest('.task-card') : null;
      if (!card) return;
      dragged = card; card.classList.add('dragging');
      if (e.dataTransfer) { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', card.getAttribute('data-task')); }
    });
    board.addEventListener('dragend', function () { if (dragged) dragged.classList.remove('dragging'); dragged = null; board.querySelectorAll('.drop-target').forEach(function (c) { c.classList.remove('drop-target'); }); });
    board.querySelectorAll('.task-col').forEach(function (col) {
      col.addEventListener('dragover', function (e) { if (dragged) { e.preventDefault(); col.classList.add('drop-target'); } });
      col.addEventListener('dragleave', function () { col.classList.remove('drop-target'); });
      col.addEventListener('drop', function (e) {
        e.preventDefault(); col.classList.remove('drop-target');
        if (!dragged) return;
        var form = dragged.querySelector('.task-card-move'); var sel = form && form.querySelector('select[name="to"]');
        if (!sel || sel.value === col.getAttribute('data-col')) return;
        sel.value = col.getAttribute('data-col'); form.submit();
      });
    });
  }
}());
