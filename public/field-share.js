// Share + reports front end (photos lane 5). One file, feature-detected by data attributes:
//   public pages   [data-fs-refresh] live timeline (fetches ?format=json every N seconds)
//                  [data-fs-comment] guest comment   [data-fs-upload] guest upload (client-side thumb)   [data-fs-compare] before/after slider
//                  [data-fs-autoprint] opens the print dialog (report ?print=1)
//   internal pages [data-fs-copy="url"] copy link   [data-snippets] textarea/input gets an "Insert snippet" menu (library from /api/v1/field/snippets)
(function () {
  'use strict';
  function csrf() { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
  function guestName() { try { return localStorage.getItem('rh_guest_name') || ''; } catch (e) { return ''; } }
  function saveGuestName(v) { try { localStorage.setItem('rh_guest_name', v); } catch (e) { /* private mode */ } }

  // ---------- live timeline / gallery rendering ----------
  function cardNode(p, allowComment) {
    var fig = el('figure', 'gp-card'); fig.setAttribute('data-photo', p.id);
    var a = el('a', 'gp-img'); a.href = p.download_url; a.title = 'Download this photo';
    var img = el('img'); img.src = p.thumb_url; img.alt = p.caption || ('Photo ' + p.id); img.loading = 'lazy'; a.appendChild(img); fig.appendChild(a);
    var cap = el('figcaption');
    if (p.caption) cap.appendChild(el('span', 'gp-cap', p.caption));
    var meta = el('span', 'gp-meta'); meta.appendChild(el('span', 'chip', p.stage)); meta.appendChild(document.createTextNode(' ' + (p.day || ''))); cap.appendChild(meta); fig.appendChild(cap);
    if (allowComment) {
      var ul = el('ul', 'gp-comments'); ul.setAttribute('data-comments', p.id);
      (p.comments || []).forEach(function (c) { var li = el('li'); li.appendChild(el('strong', null, c.author)); li.appendChild(document.createTextNode(' ' + c.body)); ul.appendChild(li); });
      fig.appendChild(ul);
      var form = el('form', 'gp-comment'); form.setAttribute('data-fs-comment', ''); form.setAttribute('data-photo', p.id); form.action = '#';
      var input = el('input'); input.name = 'body'; input.maxLength = 500; input.placeholder = 'Add a comment'; input.required = true; input.setAttribute('aria-label', 'Comment on photo ' + p.id);
      var btn = el('button', 'btn-ghost', 'Post'); btn.type = 'submit';
      form.appendChild(input); form.appendChild(btn); bindComment(form); fig.appendChild(form);
    }
    return fig;
  }
  function render(root, data) {
    var live = root.querySelector('[data-fs-live]'); if (!live) return;
    var focus = document.activeElement; var typing = focus && live.contains(focus) && /^(INPUT|TEXTAREA)$/.test(focus.tagName) && focus.value;
    if (typing) return; // never wipe a half-typed comment
    live.textContent = '';
    if (!data.photos.length) live.appendChild(el('p', 'muted gp-empty', 'No photos yet. This page updates by itself.'));
    var allow = !!data.allow_comment;
    if (data.kind === 'timeline') {
      (data.days || []).forEach(function (g) {
        live.appendChild(el('h2', 'gp-day', g.label));
        var grid = el('div', 'gp-grid'); g.photos.forEach(function (p) { grid.appendChild(cardNode(p, allow)); }); live.appendChild(grid);
      });
    } else {
      var grid2 = el('div', 'gp-grid'); data.photos.forEach(function (p) { grid2.appendChild(cardNode(p, allow)); }); live.appendChild(grid2);
    }
    var c = root.querySelector('[data-fs-count]'); if (c) c.textContent = String(data.count);
    root.setAttribute('data-count', String(data.count));
    var archive = root.querySelector('[data-fs-archive]');
    if (archive && archive.children.length !== data.download_parts) {
      archive.textContent = '';
      for (var part = 1; part <= data.download_parts; part++) {
        var label = data.download_parts === 1 ? 'Download all photos (.zip)' : 'Download photos ' + part + ' of ' + data.download_parts + ' (.zip)';
        var link = el('a', 'btn', label);
        link.href = '/g/' + root.dataset.token + '/photos.zip?part=' + part;
        link.download = '';
        archive.appendChild(link);
      }
    }
  }
  function refresh(root) {
    var url = '/' + root.getAttribute('data-prefix') + '/' + root.getAttribute('data-token') + '?format=json';
    return fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { if (d) render(root, d); }).catch(function () { /* offline: keep what is shown */ });
  }
  document.querySelectorAll('[data-fs-refresh]').forEach(function (root) {
    var secs = Math.max(15, Number(root.getAttribute('data-fs-refresh')) || 60);
    setInterval(function () { if (!document.hidden) refresh(root); }, secs * 1000);
    document.addEventListener('visibilitychange', function () { if (!document.hidden) refresh(root); });
  });

  // ---------- guest comments ----------
  function bindComment(form) {
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var root = form.closest('[data-fs-link]'); var nameInput = root && root.querySelector('[data-fs-guest-name]');
      var name = (nameInput && nameInput.value.trim()) || guestName();
      if (!name) { if (nameInput) { nameInput.focus(); nameInput.setCustomValidity('Add your name first'); nameInput.reportValidity(); nameInput.setCustomValidity(''); } return; }
      saveGuestName(name);
      var body = form.elements.body.value.trim(); if (!body) return;
      fetch('/g/' + root.getAttribute('data-token') + '/comments', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf() }, body: JSON.stringify({ photo_id: form.getAttribute('data-photo'), author: name, body: body }) })
        .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
        .then(function (res) {
          if (!res.ok) { alert(res.j.message || 'Could not post that comment.'); return; }
          var ul = form.parentNode.querySelector('.gp-comments'); var li = el('li'); li.appendChild(el('strong', null, res.j.author)); li.appendChild(document.createTextNode(' ' + res.j.body)); ul.appendChild(li); form.elements.body.value = '';
        });
    });
  }
  document.querySelectorAll('[data-fs-comment]').forEach(bindComment);
  document.querySelectorAll('[data-fs-guest-name]').forEach(function (i) { i.value = guestName(); i.addEventListener('change', function () { saveGuestName(i.value.trim()); }); });

  // ---------- guest upload ----------
  function makeThumb(file) {
    return new Promise(function (resolve) {
      if (!/^image\//.test(file.type) || !window.createImageBitmap) return resolve(null);
      createImageBitmap(file).then(function (bmp) {
        var scale = Math.min(1, 400 / Math.max(bmp.width, bmp.height)); var c = document.createElement('canvas'); c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        var q = 0.7; (function pack() { c.toBlob(function (b) { if (b && b.size > 150 * 1024 && q > 0.3) { q -= 0.15; pack(); } else resolve(b); }, 'image/jpeg', q); })();
      }).catch(function () { resolve(null); });
    });
  }
  function uuid() { return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); }); }
  document.querySelectorAll('[data-fs-upload]').forEach(function (form) {
    var root = form.closest('[data-fs-link]'); var status = form.querySelector('[data-fs-upload-status]');
    if (form.elements.guest_name && !form.elements.guest_name.value) form.elements.guest_name.value = guestName();
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var name = form.elements.guest_name.value.trim(); var files = Array.prototype.slice.call(form.elements.files.files); if (!name || !files.length) return;
      saveGuestName(name); var btn = form.querySelector('button[type=submit]'); btn.disabled = true; var done = 0; var failed = 0;
      function one() {
        if (!files.length) { btn.disabled = false; status.textContent = done + ' uploaded' + (failed ? ', ' + failed + ' failed' : '') + '.'; form.elements.files.value = ''; if (root) refresh(root); return; }
        var f = files.shift(); status.textContent = 'Uploading ' + (done + failed + 1) + '...';
        makeThumb(f).then(function (thumb) {
          var fd = new FormData(); fd.append('client_uuid', uuid()); fd.append('guest_name', name);
          fd.append('original', f, f.name); if (thumb) fd.append('thumb', thumb, 'thumb.jpg');
          return fetch('/g/' + root.getAttribute('data-token') + '/upload', { method: 'POST', headers: { 'X-CSRF-Token': csrf() }, body: fd });
        }).then(function (r) { if (r.ok) done += 1; else failed += 1; }).catch(function () { failed += 1; }).then(one);
      }
      one();
    });
  });

  // ---------- before / after slider ----------
  document.querySelectorAll('[data-fs-compare]').forEach(function (fig) {
    var box = fig.querySelector('.gp-compare'); var range = fig.querySelector('input[type=range]'); if (!box || !range) return;
    function set() { box.style.setProperty('--pos', range.value + '%'); }
    range.addEventListener('input', set); set();
  });

  // ---------- print ----------
  if (document.querySelector('[data-fs-autoprint]')) {
    window.addEventListener('load', function () { setTimeout(function () { window.print(); }, 400); });
  }

  // ---------- internal: copy link ----------
  document.querySelectorAll('[data-fs-copy]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var url = new URL(btn.getAttribute('data-fs-copy'), location.origin).href;
      var done = function () { var t = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = t; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, function () { window.prompt('Copy this link', url); });
      else window.prompt('Copy this link', url);
    });
  });

  // ---------- internal: snippet insertion into any caption / report field ----------
  var snippetsPromise = null;
  function loadSnippets(project) {
    if (!snippetsPromise) snippetsPromise = fetch('/api/v1/field/snippets' + (project ? '?project=' + encodeURIComponent(project) : ''), { headers: { Accept: 'application/json' }, credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : { items: [] }; }).then(function (j) { return j.items || []; }).catch(function () { return []; });
    return snippetsPromise;
  }
  function insertAt(field, text) {
    var s = field.selectionStart; var e = field.selectionEnd;
    if (typeof s !== 'number') { field.value += text; } else { field.value = field.value.slice(0, s) + text + field.value.slice(e); field.selectionStart = field.selectionEnd = s + text.length; }
    field.dispatchEvent(new Event('input', { bubbles: true })); field.focus();
  }
  window.RankHubSnippets = { insertAt: insertAt, load: loadSnippets };
  document.querySelectorAll('textarea[data-snippets], input[data-snippets]').forEach(function (field) {
    var project = field.getAttribute('data-project') || (document.querySelector('[data-fs-project]') || {}).value || new URLSearchParams(location.search).get('project') || '';
    loadSnippets(project).then(function (items) {
      if (!items.length) return;
      var sel = el('select', 'fs-snip'); sel.setAttribute('aria-label', 'Insert a saved text snippet');
      var first = el('option', null, 'Insert snippet'); first.value = ''; sel.appendChild(first);
      items.forEach(function (s) { var o = el('option', null, s.name); o.value = s.id; sel.appendChild(o); });
      sel.addEventListener('change', function () { var s = items.filter(function (i) { return String(i.id) === sel.value; })[0]; if (s) insertAt(field, s.body); sel.value = ''; });
      field.parentNode.insertBefore(sel, field.nextSibling);
    });
  });
})();
