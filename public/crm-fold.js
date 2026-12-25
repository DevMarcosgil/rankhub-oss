// public/crm-fold.js — W1.2 (F-142): fold a stage column on the deals board to a thin strip, and open it again.
// The choice is this browser's only (localStorage), per pipeline, as in GoHighLevel. No request is made; with storage blocked the fold
// still works until the page is reloaded.
(function () {
  'use strict';
  var kanban = document.querySelector('.kanban');
  if (!kanban) return;
  var pipeline = kanban.getAttribute('data-pipeline') || 'x';
  var storeKey = 'crm-fold:' + pipeline;
  var folded = {};
  try { folded = JSON.parse(window.localStorage.getItem(storeKey) || '{}') || {}; } catch (e) { folded = {}; }
  function save() { try { window.localStorage.setItem(storeKey, JSON.stringify(folded)); } catch (e) { /* storage may be blocked */ } }
  function apply(col, on) {
    col.classList.toggle('folded', on);
    var btn = col.querySelector('[data-fold]');
    if (btn) { btn.setAttribute('aria-expanded', on ? 'false' : 'true'); btn.setAttribute('title', on ? 'Open this stage' : 'Fold this stage'); var t = btn.querySelector('.fold-sign'); if (t) t.textContent = on ? '+' : '−'; }
  }
  kanban.querySelectorAll('.kanban-col').forEach(function (col) {
    var id = col.getAttribute('data-stage');
    apply(col, !!folded[id]);
    var btn = col.querySelector('[data-fold]');
    if (btn) btn.addEventListener('click', function () {
      var on = !col.classList.contains('folded');
      apply(col, on);
      if (on) folded[id] = 1; else delete folded[id];
      save();
    });
  });
}());
