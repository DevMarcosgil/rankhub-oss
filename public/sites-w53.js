/* Page builder add-ons (GHL parity W5.3): the timed auto-save of the draft and the device width preview. No framework.
   The server keeps the auto-save in its own slot (nothing live changes) and the builder script exposes window.__sbSnapshot. */
(function () {
  'use strict';
  // Font upload (site page): the chosen file is read in the browser and sent as base64. The server checks the real file type, size and name again.
  Array.prototype.forEach.call(document.querySelectorAll('input[data-w53-font]'), function (inp) {
    inp.addEventListener('change', function () {
      var f = inp.files && inp.files[0], hid = inp.form && inp.form.elements.data;
      if (!f || !hid) return;
      if (f.size > 400 * 1024) { window.alert('Choose a font file up to 400 KB.'); inp.value = ''; hid.value = ''; return; }
      var r = new FileReader();
      r.onload = function () { hid.value = String(r.result || ''); var n = inp.form.elements.name; if (n && !n.value) n.value = f.name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9 _-]+/g, ' ').trim().slice(0, 40); };
      r.readAsDataURL(f);
    });
  });
  var form = document.getElementById('sb-form');
  if (!form) return;
  var csrf = function () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; };
  var status = document.getElementById('w53-autosave-status');
  function say(t) { if (status) status.textContent = t; }
  var last = null, busy = false;
  function save() {
    if (busy || typeof window.__sbSnapshot !== 'function') return;
    var snap = window.__sbSnapshot();
    if (last === null) { last = snap; return; }
    if (snap === last) return;
    busy = true; say('Saving...');
    var body = new URLSearchParams();
    body.set('action', 'autosave-page'); body.set('_csrf', csrf()); body.set('content', snap);
    ['project', 'page_id'].forEach(function (n) { var el = form.elements[n]; if (el) body.set(n, el.value); });
    fetch((form.getAttribute('action') || location.pathname) + '?format=json', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body: body.toString() })
      .then(function (res) { return res.json().catch(function () { return null; }).then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (r) { busy = false; if (!r.ok) { say((r.data && (r.data.error || r.data.message)) || 'Not auto-saved.'); return; } last = snap; say('Auto-saved at ' + new Date().toLocaleTimeString() + '. Press Save page to keep it in the draft.'); })
      .catch(function () { busy = false; say('Not auto-saved: no connection.'); });
  }
  setInterval(save, 45000);

  // Device width preview: draws the same saved draft in a frame of the chosen width.
  var frame = document.getElementById('sb-preview'), width = document.getElementById('w53-width');
  function setWidth(px) {
    if (!frame) return;
    var n = Number(px) || 0;
    if (n) n = Math.max(240, Math.min(2000, n));
    if (!n) { frame.classList.remove('w53-sized'); frame.style.width = ''; return; }
    frame.classList.add('w53-sized'); frame.style.width = n + 'px';
    if (width) width.value = String(n);
  }
  Array.prototype.forEach.call(document.querySelectorAll('[data-w53-width]'), function (b) {
    b.addEventListener('click', function () { setWidth(b.getAttribute('data-w53-width')); });
  });
  if (width) width.addEventListener('change', function () { setWidth(width.value); });
})();
