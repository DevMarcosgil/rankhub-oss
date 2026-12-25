// public/field-template-autosave.js — "Changes auto-saved" for the proposal template editor (Roofr lane L3, RX-w3-35).
// The template page has several forms (details, one per option, items). A form marked data-tpl-autosave="details|option|items"
// is saved on its own a moment after the last edit, as JSON, without leaving the page; the template name is saved by itself
// (section "title") the moment it is typed. It is the same update as that form's Save button (same checks), so an error is
// shown, never swallowed, and the user's text stays where it is. One save runs at a time and every save carries the newest
// revision, so two sections cannot refuse each other; a save from another tab is refused (409) and nothing is overwritten.
// Without this script every Save button works as before. Nothing here creates a template, an option or an item.
(function () {
  var note = document.querySelector('[data-tpl-autosave-status]');
  if (!note || !window.fetch || !window.URLSearchParams || !window.FormData || !window.Promise) return;
  var url = note.getAttribute('data-tpl-autosave-url');
  var forms = Array.prototype.slice.call(document.querySelectorAll('form[data-tpl-autosave]'));
  if (!url || !forms.length) return;
  note.hidden = false;
  var DELAY = 1500;
  var dirty = {}; var order = []; var timer = null; var saving = null; var failed = false;
  function say(text, bad) { note.textContent = text; note.style.color = bad ? 'var(--bad)' : ''; }
  function revisionInputs() { return Array.prototype.slice.call(document.querySelectorAll('input[name=revision]')); }
  function newest() { var all = revisionInputs(); return all.length ? all[0].value : ''; }
  function mark(key, form, section) {
    if (!dirty[key]) { dirty[key] = { form: form, section: section }; order.push(key); }
    failed = false;
  }
  function bodyOf(job) {
    if (job.section === 'title') {
      var name = job.form.querySelector('[data-autosave-title]');
      return new URLSearchParams({ section: 'title', name: name ? name.value : '', revision: newest() }).toString();
    }
    var p = new URLSearchParams(new FormData(job.form));
    p.set('section', job.section); p.set('revision', newest());
    return p.toString();
  }
  function sendOne(key) {
    var job = dirty[key]; delete dirty[key]; order.splice(order.indexOf(key), 1);
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: bodyOf(job) })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'The server did not answer in the expected way.' }; }); })
      .then(function (r) {
        if (r && r.ok) { revisionInputs().forEach(function (i) { i.value = r.revision; }); return true; }
        dirty[key] = job; order.unshift(key); failed = true;
        say('Not saved: ' + ((r && r.error) || 'unknown error') + ' Your edits are still on this page; use the Save button to see it.', true);
        return false;
      })
      .catch(function () {
        dirty[key] = job; order.unshift(key); failed = true;
        say('Not saved: no connection. Your edits are still on this page.', true);
        return false;
      });
  }
  // Saves every changed section, one after the other, newest revision each time. Stops at the first refusal.
  function flush() {
    if (saving) return saving;
    clearTimeout(timer); timer = null;
    if (!order.length) return Promise.resolve(true);
    say('Saving…', false);
    saving = (function next() {
      if (!order.length) return Promise.resolve(true);
      return sendOne(order[0]).then(function (ok) { return ok ? next() : false; });
    })().then(function (ok) {
      saving = null;
      if (ok) { say('Changes auto-saved', false); if (order.length) return flush(); }
      return ok;
    });
    return saving;
  }
  function later() { clearTimeout(timer); say('Unsaved changes…', false); timer = setTimeout(flush, DELAY); }
  function onEdit(form) {
    return function (e) {
      var t = e.target;
      if (t && t.hasAttribute && t.hasAttribute('data-autosave-title')) mark('title', form, 'title');
      else mark(forms.indexOf(form), form, form.getAttribute('data-tpl-autosave'));
      later();
    };
  }
  forms.forEach(function (form) {
    var h = onEdit(form);
    form.addEventListener('input', h);
    form.addEventListener('change', h);
    // The Save button: let any save in flight finish so the form carries the newest revision, then send the form as usual.
    form.addEventListener('submit', function (e) {
      if (!saving && !timer) { failed = false; dirty = {}; order = []; return; }
      e.preventDefault(); clearTimeout(timer); timer = null;
      var wait = saving || Promise.resolve(true);
      wait.then(function () {
        var rev = form.querySelector('input[name=revision]'); if (rev) rev.value = newest();
        failed = false; dirty = {}; order = []; form.submit();
      });
    });
  });
  window.addEventListener('beforeunload', function (e) {
    if (!timer && !saving && !failed) return;
    e.preventDefault(); e.returnValue = '';
  });
})();
