// public/field-job-autosave.js — "Changes auto-saved" for the job page Overview form (Roofr lane L5, RX-w1-31).
// The "Edit job details" form (data-job-autosave) saves the fields the user changed 1.5 s after the last edit, as JSON,
// without leaving the page. Only the fields that were edited are sent, so an untouched Repair Price can never replace a
// picked bid by accident. It is the same update as the Save job button (same checks), so an error is shown, never
// swallowed, and the user's text stays where it is. One save runs at a time and every save carries the newest revision;
// a save from another tab or user is refused (409) and nothing is overwritten.
// Status, Workflow, Sales Rep and Crew are NOT saved here: they move the job or change who is on it, so they stay with
// the Save job button (and the status control at the top of the page). Without this script the Save button works as before.
(function () {
  var note = document.querySelector('[data-job-autosave-status]');
  var form = document.querySelector('form[data-job-autosave]');
  if (!note || !form || !window.fetch || !window.URLSearchParams || !window.Promise) return;
  var url = note.getAttribute('data-job-autosave-url');
  if (!url) return;
  var FIELDS = ['company', 'type', 'address', 'lead_source', 'squares', 'estimated_minutes', 'price', 'description',
    'date_received', 'date_sales', 'date_contract', 'date_permit_app', 'date_material_del', 'date_build_start', 'date_build_end', 'date_completed'];
  note.hidden = false;
  var DELAY = 1500;
  var dirty = {}; var timer = null; var saving = null; var failed = false;
  function say(text, bad) { note.textContent = text; note.style.color = bad ? 'var(--bad)' : ''; }
  function revisionInputs() { return Array.prototype.slice.call(form.querySelectorAll('input[name=revision]')); }
  function revision() { var all = revisionInputs(); return all.length ? all[0].value : ''; }
  function names() { return Object.keys(dirty); }
  function bodyOf(list) {
    var p = new URLSearchParams();
    list.forEach(function (n) { var el = form.elements[n]; if (el && typeof el.value === 'string') p.set(n, el.value); });
    p.set('revision', revision());
    return p.toString();
  }
  function setRevision(from, to) {
    // The revision is on this form and on any other job form with the same value (Location and QR); each is the job's own.
    Array.prototype.slice.call(document.querySelectorAll('input[name=revision]')).forEach(function (i) { if (i.value === from) i.value = to; });
  }
  function sendOnce() {
    var list = names(); dirty = {};
    var old = revision();
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: bodyOf(list) })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'The server did not answer in the expected way.' }; }); })
      .then(function (r) {
        if (r && r.ok) { setRevision(old, String(r.revision)); return true; }
        list.forEach(function (n) { dirty[n] = true; }); failed = true;
        say('Not saved: ' + ((r && r.error) || 'unknown error') + ' Your edits are still on this page; use the Save job button to see it.', true);
        return false;
      })
      .catch(function () {
        list.forEach(function (n) { dirty[n] = true; }); failed = true;
        say('Not saved: no connection. Your edits are still on this page.', true);
        return false;
      });
  }
  function flush() {
    if (saving) return saving;
    clearTimeout(timer); timer = null;
    if (!names().length) return Promise.resolve(true);
    say('Saving…', false);
    saving = sendOnce().then(function (ok) {
      saving = null;
      if (ok) { say('Changes auto-saved', false); if (names().length) return flush(); }
      return ok;
    });
    return saving;
  }
  function later() { clearTimeout(timer); say('Unsaved changes…', false); timer = setTimeout(flush, DELAY); }
  function onEdit(e) {
    var t = e.target; var n = t && t.getAttribute ? t.getAttribute('name') : null;
    if (!n || FIELDS.indexOf(n) < 0) return; // status, workflow, sales rep, crew and the rest wait for the Save button
    dirty[n] = true; failed = false; later();
  }
  form.addEventListener('input', onEdit);
  form.addEventListener('change', onEdit);
  // The Save button: let a save in flight finish so the form carries the newest revision, then send the whole form as usual.
  form.addEventListener('submit', function (e) {
    if (!saving && !timer) { failed = false; dirty = {}; return; }
    e.preventDefault(); clearTimeout(timer); timer = null;
    (saving || Promise.resolve(true)).then(function () {
      var rev = form.querySelector('input[name=revision]'); if (rev) rev.value = revision();
      failed = false; dirty = {}; form.submit();
    });
  });
  window.addEventListener('beforeunload', function (e) {
    if (!timer && !saving && !failed) return;
    e.preventDefault(); e.returnValue = '';
  });
})();
