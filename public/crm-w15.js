// W1.5 field widgets on the contact, company, deal and custom record pages: the file and signature fields (upload, draw, remove), the rich text
// editor, and nothing else. The server checks everything again; this only carries the person's click to /crm/field-files.
(function () {
  var csrf = function () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; };
  function send(url, fd) {
    return fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf(), Accept: 'application/json' }, body: fd })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); });
  }
  function note(box, text, bad) { var m = box.querySelector('.cf15-msg'); if (m) { m.textContent = text; m.style.color = bad ? 'var(--bad, #b42318)' : ''; } }
  function body(box, extra) {
    var fd = new FormData(); fd.append('field_id', box.dataset.field); fd.append('record_id', box.dataset.record);
    Object.keys(extra || {}).forEach(function (k) { fd.append(k, extra[k]); }); return fd;
  }
  function done(box, res, what) {
    if (!res.ok) { note(box, (res.j && res.j.error) || 'That did not work.', true); return; }
    note(box, what); setTimeout(function () { window.location.reload(); }, 400);
  }
  function url(box, path) { return path + '?project=' + encodeURIComponent(box.dataset.project); }

  document.addEventListener('change', function (e) {
    var inp = e.target; var box = inp.closest && inp.closest('[data-cf15-file]');
    if (!box || inp.type !== 'file' || !inp.files || !inp.files.length) return;
    note(box, 'Uploading…');
    send(url(box, '/crm/field-files'), body(box, { file: inp.files[0] })).then(function (r) { done(box, r, 'Saved.'); });
  });
  document.addEventListener('click', function (e) {
    var t = e.target;
    var rm = t.closest && t.closest('[data-cf15-remove]');
    if (rm) { var box = rm.closest('[data-cf15-file]'); if (!window.confirm('Remove this?')) return; send(url(box, '/crm/field-files/remove'), body(box)).then(function (r) { done(box, r, 'Removed.'); }); return; }
    var cmd = t.closest && t.closest('.cf15-bar [data-cmd]');
    if (cmd) {
      e.preventDefault(); var ed = cmd.closest('[data-cf15-rich]').querySelector('.cf15-editor'); ed.focus();
      if (cmd.dataset.cmd === 'createLink') { var u = window.prompt('Web address (https://…)'); if (u && /^https?:\/\//i.test(u)) document.execCommand('createLink', false, u); } else document.execCommand(cmd.dataset.cmd, false, null);
      sync(cmd.closest('[data-cf15-rich]'));
    }
  });

  // rich text: the visible editor feeds the hidden textarea that is posted; the server cleans it on save
  function sync(box) { box.querySelector('textarea').value = box.querySelector('.cf15-editor').innerHTML; }
  document.addEventListener('input', function (e) { var box = e.target.closest && e.target.closest('[data-cf15-rich]'); if (box) sync(box); });
  document.addEventListener('submit', function (e) { if (e.target.querySelectorAll) e.target.querySelectorAll('[data-cf15-rich]').forEach(sync); }, true);

  // signature pad
  function pad(box) {
    var c = box.querySelector('canvas.cf15-pad'); if (!c || c.dataset.ready) return; c.dataset.ready = '1';
    var g = c.getContext('2d'); g.lineWidth = 2.5; g.lineCap = 'round'; g.strokeStyle = '#111'; var drawing = false; var inked = false;
    function at(ev) { var r = c.getBoundingClientRect(); return { x: (ev.clientX - r.left) * c.width / r.width, y: (ev.clientY - r.top) * c.height / r.height }; }
    c.style.touchAction = 'none';
    c.addEventListener('pointerdown', function (ev) { drawing = true; inked = true; var p = at(ev); g.beginPath(); g.moveTo(p.x, p.y); c.setPointerCapture(ev.pointerId); });
    c.addEventListener('pointermove', function (ev) { if (!drawing) return; var p = at(ev); g.lineTo(p.x, p.y); g.stroke(); });
    ['pointerup', 'pointercancel'].forEach(function (n) { c.addEventListener(n, function () { drawing = false; }); });
    box.querySelector('[data-cf15-clear]').addEventListener('click', function () { g.clearRect(0, 0, c.width, c.height); inked = false; note(box, ''); });
    box.querySelector('[data-cf15-sign]').addEventListener('click', function () {
      if (!inked) { note(box, 'Draw the signature first.', true); return; }
      var t = document.createElement('canvas'); t.width = c.width; t.height = c.height; var tg = t.getContext('2d'); tg.fillStyle = '#fff'; tg.fillRect(0, 0, t.width, t.height); tg.drawImage(c, 0, 0);
      note(box, 'Saving…'); send(url(box, '/crm/field-files'), body(box, { data_url: t.toDataURL('image/png') })).then(function (r) { done(box, r, 'Signature saved.'); });
    });
  }
  function init() { document.querySelectorAll('[data-cf15-file][data-kind="signature"]').forEach(pad); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
}());
