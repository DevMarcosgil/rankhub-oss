/* Blog post editor: timed auto-save and "load the auto-saved version" (GHL parity W5.4, D-A4-065). No framework. The server keeps the
   auto-saved text in a separate slot, so the live post never changes until the editor's own Save is pressed. */
(function () {
  'use strict';
  var form = document.querySelector('form[data-w54-autosave]');
  if (!form) return;
  var status = document.getElementById('w54-autosave-status');
  var FIELDS = ['title', 'slug', 'excerpt', 'body', 'image_url', 'author_name', 'category_id', 'meta_title', 'meta_description', 'canonical_url'];
  var csrf = function () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; };
  function say(t) { if (status) status.textContent = t; }
  function values() { var o = {}; FIELDS.forEach(function (k) { var el = form.elements[k]; if (el) o[k] = el.value; }); return o; }
  var last = JSON.stringify(values()), busy = false;
  var postId = form.getAttribute('data-w54-post') || '';

  function save() {
    if (busy) return;
    var now = values();
    var snap = JSON.stringify(now);
    if (snap === last || (!now.title && !now.body)) return;
    busy = true; say('Saving...');
    var body = new URLSearchParams();
    ['project', 'site_id'].forEach(function (n) { var el = form.elements[n]; if (el) body.set(n, el.value); });
    body.set('action', 'autosave-post'); body.set('_csrf', csrf());
    if (postId) body.set('post_id', postId);
    FIELDS.forEach(function (k) { if (now[k] !== undefined) body.set(k, now[k]); });
    fetch((form.getAttribute('action') || location.pathname) + '?format=json', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body: body })
      .then(function (res) { return res.json().catch(function () { return null; }).then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (r) {
        busy = false;
        if (!r.ok) { say((r.data && (r.data.error || r.data.message)) || 'Not auto-saved.'); return; }
        last = snap;
        var id = r.data && r.data.result && r.data.result.id;
        if (id && !postId) {
          postId = String(id);
          var hid = form.elements.post_id;
          if (!hid) { hid = document.createElement('input'); hid.type = 'hidden'; hid.name = 'post_id'; form.appendChild(hid); }
          hid.value = postId;
        }
        say('Auto-saved at ' + new Date().toLocaleTimeString());
      })
      .catch(function () { busy = false; say('Not auto-saved: no connection.'); });
  }
  setInterval(save, 30000);

  var load = document.getElementById('w54-autosave-load'), data = document.getElementById('w54-autosave-data');
  if (load && data) {
    load.addEventListener('click', function () {
      var f; try { f = JSON.parse(data.textContent); } catch (e) { return; }
      FIELDS.forEach(function (k) { var el = form.elements[k]; if (el && f[k] !== undefined) el.value = f[k]; });
      var note = document.getElementById('w54-autosave-note'); if (note) note.textContent = 'The auto-saved text is loaded. Press Save post to keep it.';
      last = JSON.stringify(values());
    });
  }
})();
