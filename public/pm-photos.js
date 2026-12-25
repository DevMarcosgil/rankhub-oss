// Listing photos (/pm/listing-photos, 2026-11-01): before/after slider, upload with the caps checked first, and the live
// queue. Talks only to RankHub (/pm/listing-photos/...), which calls the photo service on the server.
(function () {
  'use strict';
  var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  var MB = 1048576;
  var size = function (n) { return n >= MB ? (n / MB).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; };
  var ext = function (name) { var m = /\.([A-Za-z0-9]+)$/.exec(name || ''); return m ? m[1].toLowerCase() : ''; };

  // ---------- before / after ----------
  var cmp = document.querySelector('[data-lp-compare]');
  var range = document.querySelector('[data-lp-range]');
  if (cmp && range) {
    var set = function () { cmp.style.setProperty('--lp-at', range.value + '%'); };
    range.addEventListener('input', set); set();
  }

  // ---------- upload ----------
  var drop = document.querySelector('[data-lp-drop]');
  if (drop) {
    var input = drop.querySelector('[data-lp-files]');
    var send = drop.querySelector('[data-lp-send]');
    var picked = drop.querySelector('[data-lp-picked]');
    var msg = drop.querySelector('[data-lp-msg]');
    var bar = drop.querySelector('[data-lp-progress]');
    var maxFiles = Number(drop.dataset.maxFiles), maxBatch = Number(drop.dataset.maxBatch), maxFile = Number(drop.dataset.maxFile);
    var allowed = String(drop.dataset.ext || '').split(',');
    var files = [];
    var check = function (list) { // the same rules as src/realty/lux-photos.js checkDrop
      if (!list.length) return 'Choose at least one photo.';
      if (list.length > maxFiles) return 'That is ' + list.length + ' photos. Send at most ' + maxFiles + ' at a time; split them into smaller drops.';
      var total = 0;
      for (var i = 0; i < list.length; i++) {
        var f = list[i];
        if (allowed.indexOf(ext(f.name)) < 0) return f.name + ' is not a photo the editor reads. Use ' + allowed.join(', ').toUpperCase() + '.';
        if (f.size > maxFile) return f.name + ' is ' + size(f.size) + '. Each photo must be ' + Math.round(maxFile / MB) + ' MB or less.';
        if (f.size === 0) return f.name + ' is empty. Choose it again from the camera roll.';
        total += f.size;
      }
      if (total > maxBatch) return 'These photos add up to ' + size(total) + '. One drop may be ' + Math.round(maxBatch / MB) + ' MB at most; send them in two drops.';
      return null;
    };
    var choose = function (list) {
      files = Array.prototype.slice.call(list || []);
      var problem = check(files);
      picked.textContent = files.length ? files.length + (files.length === 1 ? ' photo chosen' : ' photos chosen') : '';
      msg.textContent = problem || '';
      send.disabled = !!problem;
    };
    input.addEventListener('change', function () { choose(input.files); });
    drop.addEventListener('dragover', function (e) { e.preventDefault(); drop.classList.add('lp-over'); });
    drop.addEventListener('dragleave', function () { drop.classList.remove('lp-over'); });
    drop.addEventListener('drop', function (e) { e.preventDefault(); drop.classList.remove('lp-over'); choose(e.dataTransfer && e.dataTransfer.files); });
    send.addEventListener('click', function () {
      var problem = check(files);
      if (problem) { msg.textContent = problem; return; }
      var fd = new FormData();
      files.forEach(function (f) { fd.append('files', f, f.name); });
      var xhr = new XMLHttpRequest();
      xhr.open('POST', drop.dataset.upload);
      xhr.setRequestHeader('X-CSRF-Token', csrf);
      xhr.setRequestHeader('Accept', 'application/json');
      send.disabled = true; bar.hidden = false; bar.value = 0; msg.textContent = 'Sending...';
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) bar.value = Math.round((e.loaded / e.total) * 100); };
      xhr.onload = function () {
        var body = {}; try { body = JSON.parse(xhr.responseText); } catch (err) { /* not JSON */ }
        bar.hidden = true;
        if (xhr.status >= 200 && xhr.status < 300) { msg.textContent = body.message || 'Sent.'; input.value = ''; files = []; picked.textContent = ''; poll(true); setTimeout(function () { location.reload(); }, 1500); }
        else { msg.textContent = body.message || 'The upload did not go through. Try again.'; send.disabled = false; }
      };
      xhr.onerror = function () { bar.hidden = true; msg.textContent = 'The connection dropped. Check the signal and press Send again.'; send.disabled = false; };
      xhr.send(fd);
    });
  }

  // ---------- live queue: every 3 s while something is being edited, else every 15 s ----------
  var box = document.querySelector('[data-lp-queue]');
  var timer = null;
  var activeBefore = box ? Number(box.dataset.active || 0) : 0;
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function render(q) {
    var list = box.querySelector('[data-lp-jobs]');
    list.textContent = '';
    q.jobs.forEach(function (j) {
      var card = el('div', 'lp-job');
      var top = el('div', 'lp-job-top'); top.appendChild(el('span', 'lp-name', j.name)); top.appendChild(el('span', 'chip' + (j.tone ? ' chip-' + j.tone : ''), j.statusLabel));
      card.appendChild(top);
      card.appendChild(el('div', 'muted small', j.stage + (j.attempt ? ' · try ' + j.attempt : '')));
      var b = el('div', 'lp-bar'); var fill = el('span'); fill.style.width = j.progress + '%'; b.appendChild(fill); card.appendChild(b);
      if (j.error) card.appendChild(el('p', 'small lp-err', j.error));
      list.appendChild(card);
    });
    box.querySelector('[data-lp-empty]').hidden = q.jobs.length > 0;
    var off = document.querySelector('[data-lp-offline]');
    if (off) { off.hidden = !!q.online; var seen = off.querySelector('[data-lp-seen]'); if (seen) seen.textContent = q.lastSeen ? 'Last seen ' + new Date(q.lastSeen).toLocaleString() + '.' : ''; }
    if (q.active < activeBefore) box.querySelector('[data-lp-ready]').hidden = false;
    activeBefore = q.active;
  }
  function poll(now) {
    if (!box) return;
    clearTimeout(timer);
    var go = function () {
      fetch(box.dataset.url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (q) { if (q && q.jobs) render(q); timer = setTimeout(go, activeBefore > 0 ? 3000 : 15000); })
        .catch(function () { timer = setTimeout(go, 15000); });
    };
    if (now) go(); else timer = setTimeout(go, activeBefore > 0 ? 3000 : 15000);
  }
  poll(false);
})();
