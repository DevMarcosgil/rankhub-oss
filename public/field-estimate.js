// public/field-estimate.js — small helpers for the estimate page forms. Nothing here is needed to save: without it every
// section of the area form simply stays visible and the server reads only the fields of the chosen kind.
(function () {
  'use strict';
  // Collapsible panels (Sheets and rolls, Item picker): shut by default. The head button opens or shuts the
  // body; the choice is remembered on this device so a panel the estimator keeps open stays open.
  document.querySelectorAll('[data-collapse-btn]').forEach(function (btn) {
    var body = document.getElementById(btn.getAttribute('aria-controls') || '');
    if (!body) return;
    var word = btn.querySelector('.est-collapse-word');
    var key = 'rankhub.estPanel.' + body.id;
    function show(open) {
      body.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (word) word.textContent = open ? 'Hide' : 'Show';
    }
    if (!body.hasAttribute('data-server-open')) {
      // A panel the server opened itself (a picker search in flight) keeps the server's state.
      try {
        var saved = window.localStorage.getItem(key);
        if (saved === 'open') show(true);
        else if (saved === 'shut') show(false);
      } catch (e) { /* no storage: the server-rendered state stands */ }
    }
    btn.addEventListener('click', function () {
      var open = body.hidden;
      show(open);
      try { window.localStorage.setItem(key, open ? 'open' : 'shut'); } catch (e) { /* no storage: this visit only */ }
    });
  });
  // The area form shows the fieldsets of the picked kind: <fieldset data-for-kind="room exterior">.
  document.querySelectorAll('[data-kind-form]').forEach(function (form) {
    var select = form.querySelector('[data-kind-select]');
    if (!select) return;
    function apply() {
      form.querySelectorAll('[data-for-kind]').forEach(function (fs) {
        var kinds = fs.getAttribute('data-for-kind').split(/\s+/);
        var show = kinds.indexOf(select.value) >= 0;
        fs.hidden = !show;
        fs.disabled = !show; // a hidden fieldset sends nothing
      });
    }
    select.addEventListener('change', apply);
    apply();
  });
  // Use this copies a typed waste percent. An empty box does not submit, so it cannot be stored as 0 from this button.
  document.querySelectorAll('[data-roof-waste]').forEach(function (box) {
    var btn = box.querySelector('[data-rw-use]');
    var input = box.querySelector('#rw-waste');
    var note = box.querySelector('[data-rw-note]');
    if (!btn || !input) return;
    btn.addEventListener('click', function (e) {
      if (String(input.value || '').trim() !== '') return;
      e.preventDefault();
      if (note) note.textContent = 'Type a waste percent, then press Use this. Nothing was filled in.';
    });
  });
})();
