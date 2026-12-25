// public/field-job-panel-autosave.js — "Changes auto-saved" for the job page's other field forms (Roofr L5, RX-w1-31).
// The Overview "Edit job details" form has its own script (field-job-autosave.js, edited fields only, dedicated route).
// The Insurance claim form and the Custom fields form save through their own tool actions, so this script posts the
// WHOLE form — exactly what its Save button sends, hidden fields, revision and all — to the form's own action with
// format=json, 1.5 s after the last edit. Whole-form is safe here: the claim form's server save is revision-checked
// (a stale save is refused 409 and nothing is written) and the custom-fields form is whole-form by design (cf_form=1:
// a blank field is a cleared field, an unticked box is an unticked box). The claim payment and credit forms are money
// actions with idempotency keys and are never marked, so they never autosave. An error is shown, never swallowed,
// and the user's text stays where it is. Without this script the Save buttons work as before.
(function () {
  if (!window.fetch || !window.FormData || !window.URLSearchParams || !window.Promise) return;
  var DELAY = 1500;
  var forms = Array.prototype.slice.call(document.querySelectorAll('form[data-panel-autosave]'));
  if (!forms.length) return;
  var anyUnsaved = false;
  function refreshGuard() {
    anyUnsaved = forms.some(function (f) { return f._panelDirty || f._panelFailed; });
  }
  forms.forEach(function (form) {
    if (form._panelAutosaveBound) return;
    form._panelAutosaveBound = true;
    var note = form.querySelector('[data-panel-autosave-status]');
    if (!note) return;
    note.hidden = false;
    var timer = null; var saving = null;
    form._panelDirty = false; form._panelFailed = false;
    function say(text, bad) { note.textContent = text; note.style.color = bad ? 'var(--bad)' : ''; }
    function url() {
      var a = form.getAttribute('action') || '';
      return a + (a.indexOf('?') >= 0 ? '&' : '?') + 'format=json';
    }
    function body() { return new URLSearchParams(new FormData(form)).toString(); }
    function setRevision(v) {
      if (v == null) return;
      Array.prototype.slice.call(form.querySelectorAll('input[name=revision]')).forEach(function (i) { i.value = String(v); });
    }
    function sendOnce() {
      form._panelDirty = false;
      return fetch(url(), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: body() })
        .then(function (r) { return r.json().catch(function () { return null; }).then(function (vm) { return { status: r.status, vm: vm }; }); })
        .then(function (res) {
          var vm = res.vm;
          if (res.status < 400 && vm && vm.state !== 'error' && !vm.error) {
            if (vm.result && vm.result.revision != null) setRevision(vm.result.revision);
            form._panelFailed = false;
            return true;
          }
          form._panelDirty = true; form._panelFailed = true;
          say('Not saved: ' + ((vm && (vm.message || vm.error)) || 'the server did not answer in the expected way.') + ' Your edits are still on this page; use the form’s Save button to see it.', true);
          return false;
        })
        .catch(function () {
          form._panelDirty = true; form._panelFailed = true;
          say('Not saved: no connection. Your edits are still on this page.', true);
          return false;
        });
    }
    function flush() {
      if (saving) return saving;
      clearTimeout(timer); timer = null;
      if (!form._panelDirty) return Promise.resolve(true);
      say('Saving…', false);
      saving = sendOnce().then(function (ok) {
        saving = null; refreshGuard();
        if (ok) { say('Changes auto-saved', false); if (form._panelDirty) return flush(); }
        return ok;
      });
      return saving;
    }
    function later() { clearTimeout(timer); say('Unsaved changes…', false); timer = setTimeout(flush, DELAY); }
    function onEdit() { form._panelDirty = true; form._panelFailed = false; refreshGuard(); later(); }
    form.addEventListener('input', onEdit);
    form.addEventListener('change', onEdit);
    // The form's own Save button: let a save in flight finish so the form carries the newest revision, then submit as usual.
    form.addEventListener('submit', function (e) {
      if (!saving && !timer) { form._panelDirty = false; form._panelFailed = false; refreshGuard(); return; }
      e.preventDefault(); clearTimeout(timer); timer = null;
      (saving || flush()).then(function () { form._panelDirty = false; form._panelFailed = false; refreshGuard(); form.submit(); });
    });
  });
  window.addEventListener('beforeunload', function (e) {
    refreshGuard();
    if (!anyUnsaved) return;
    e.preventDefault(); e.returnValue = '';
  });
})();
