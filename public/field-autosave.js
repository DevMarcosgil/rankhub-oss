// public/field-autosave.js — "Changes auto-saved" for the proposal builder (Roofr lane L3, RX-w8-38 / RX-w3-35).
// A form with data-autosave="<url>" posts itself to that url a moment after the last edit, as JSON, without leaving the page.
// It is the same update as the form's own Save button (same checks), so an error is shown, never swallowed. The new revision
// is copied into every revision field on the page so the other forms on it still save.
(function () {
  var form = document.querySelector('form[data-autosave]');
  if (!form || !window.fetch || !window.URLSearchParams || !window.FormData) return;
  var url = form.getAttribute('data-autosave');
  var note = document.createElement('p');
  note.className = 'muted'; note.setAttribute('role', 'status'); note.setAttribute('aria-live', 'polite'); note.setAttribute('data-autosave-status', '');
  var h = form.querySelector('h3');
  if (h && h.parentNode === form) form.insertBefore(note, h.nextSibling); else form.appendChild(note);
  var timer = null; var saving = false; var again = false;
  function say(text, bad) { note.textContent = text; note.style.color = bad ? 'var(--bad)' : ''; }
  function save() {
    if (saving) { again = true; return; }
    saving = true; again = false; say('Saving…', false);
    fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(new FormData(form)).toString() })
      .then(function (r) { return r.json().catch(function () { return { ok: false, error: 'The server did not answer in the expected way.' }; }); })
      .then(function (r) {
        if (r && r.ok) {
          Array.prototype.forEach.call(document.querySelectorAll('input[name=revision]'), function (i) { i.value = r.revision; });
          say('Changes auto-saved', false);
        } else say('Not saved: ' + ((r && r.error) || 'unknown error') + ' Use Save and reprice to see it.', true);
      })
      .catch(function () { say('Not saved: no connection. Your edits are still on this page.', true); })
      .then(function () { saving = false; if (again) save(); });
  }
  function later() { clearTimeout(timer); say('Unsaved changes…', false); timer = setTimeout(save, 1500); }
  form.addEventListener('input', later);
  form.addEventListener('change', later);
  form.addEventListener('submit', function () { clearTimeout(timer); });
})();
