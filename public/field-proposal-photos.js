// public/field-proposal-photos.js — Roofr L3 (RX-w8-08): "Add photos from this device" in the proposal builder.
// A chosen file is sent to the job through the job photo upload (POST /api/v1/field/photos/upload, the same type, size and magic-byte
// checks and the same store as every other photo of the job: no second place for photos). The new photo then appears in the Photos
// list ticked, with a caption box, and the change event lets the builder's autosave (or Save and reprice) add it to the proposal.
// The server checks on save that each ticked photo belongs to this job.
(function () {
  var box = document.querySelector('[data-rp-upload]');
  if (!box || !window.fetch || !window.FormData) return;
  var input = box.querySelector('[data-rp-file]');
  var status = box.querySelector('[data-rp-status]');
  var project = box.getAttribute('data-project');
  var job = box.getAttribute('data-job');
  var busy = false;
  function csrf() { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; }
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
  }
  function say(text, bad) { if (status) { status.textContent = text; status.style.color = bad ? 'var(--bad)' : ''; } }
  function addRow(id, caption, hasThumb) {
    var list = document.querySelector('.roofr-photos');
    if (!list || list.querySelector('input[name=photo_ids][value="' + id + '"]')) return;
    var row = document.createElement('div'); row.className = 'rp-item';
    var lab = document.createElement('label');
    var cb = document.createElement('input'); cb.type = 'checkbox'; cb.name = 'photo_ids'; cb.value = String(id); cb.checked = true;
    var sp = document.createElement('span'); sp.textContent = ' ' + (caption || ('#' + id));
    lab.appendChild(cb); lab.appendChild(sp);
    var cap = document.createElement('input'); cap.name = 'caption__' + id; cap.maxLength = 160; cap.placeholder = 'Caption on this proposal';
    cap.setAttribute('aria-label', 'Caption for photo ' + id + ' on this proposal');
    row.appendChild(lab); row.appendChild(cap);
    if (hasThumb) {
      var mark = document.createElement('button'); mark.type = 'button'; mark.className = 'btn-ghost';
      mark.dataset.markPhoto = String(id); mark.textContent = 'Annotate photo'; row.appendChild(mark);
    }
    list.appendChild(row);
    var sel = document.querySelector('select[name=cover_photo_id]');
    if (sel) { var o = document.createElement('option'); o.value = String(id); o.textContent = caption || ('Photo #' + id); sel.appendChild(o); }
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function send(file) {
    var fd = new FormData();
    fd.append('client_uuid', uuid());
    fd.append('job_id', job);
    fd.append('device', (navigator.userAgent || '').slice(0, 120));
    var original = file;
    if ((!file.type || file.type === 'application/octet-stream') && /\.hei[cf]$/i.test(file.name)) original = file.slice(0, file.size, /\.heif$/i.test(file.name) ? 'image/heif' : 'image/heic');
    fd.append('original', original, file.name || 'photo.jpg');
    return fetch('/api/v1/field/photos/upload?project=' + encodeURIComponent(project) + '&job_id=' + encodeURIComponent(job), { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf(), Accept: 'application/json' } })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error((j && (j.message || j.error)) || ('upload refused (' + r.status + ')')); return j; }); });
  }
  if (!input) return;
  input.addEventListener('change', function () {
    var files = Array.prototype.slice.call(input.files || []);
    if (!files.length || busy) return;
    busy = true; var done = 0; var failed = 0; var last = '';
    say('Uploading 1 of ' + files.length + '…', false);
    files.reduce(function (chain, f) {
      return chain.then(function () {
        return send(f).then(function (j) { var ph = j.photo || {}; addRow(j.id || ph.id, ph.caption || '', ph.has_thumb); done++; })
          .catch(function (e) { failed++; last = e.message; })
          .then(function () { say('Uploading ' + Math.min(done + failed + 1, files.length) + ' of ' + files.length + '…', false); });
      });
    }, Promise.resolve()).then(function () {
      busy = false; input.value = '';
      if (failed) say(done + ' added, ' + failed + ' not added: ' + last, true);
      else say(done + (done === 1 ? ' photo' : ' photos') + ' added to the job and ticked here.', false);
    });
  });
})();
