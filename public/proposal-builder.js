// Proposal Builder v2 (2026-12-14) — small client behaviours for the rebuilt proposal page:
// 1. "Advanced columns" toggle for the pricing table (mapping, coverage, waste, tax %, gross profit stay hidden
//    until the owner asks — the default view is Line / Unit cost / Qty / Rate / Price / Show / Section / Remove).
// 2. The cover card mirrors the cover layout + title fields as they are picked, so the Cover step shows what the
//    customer document will open with (Cover 3 navy/amber) before anything is saved.
// No data is sent by this file; saving is the form's own POST and the existing autosave.
(function () {
  document.querySelectorAll('[data-pb-adv-toggle]').forEach(function (box) {
    box.addEventListener('change', function () {
      document.body.classList.toggle('pb-show-adv', !!box.checked);
      document.querySelectorAll('.lb-editor').forEach(function (ed) { ed.classList.toggle('pb-adv-on', !!box.checked); });
    });
  });

  var layoutSel = document.querySelector('[data-pb-cover-layout]');
  var titleInp = document.querySelector('[data-pb-cover-title]');
  var card = document.querySelector('[data-pb-cover-card]');
  if (card && (layoutSel || titleInp)) {
    var NOTES = {
      classic: 'Company block, customer, then the cover photo under the introduction.',
      minimal: 'Text only: no cover photo.',
      photo_top: 'The cover photo opens the document, the title follows.'
    };
    var LABELS = { classic: 'Classic', minimal: 'Minimal', photo_top: 'Photo on top' };
    function sync() {
      var key = layoutSel && LABELS[layoutSel.value] ? layoutSel.value : 'classic';
      var title = titleInp && titleInp.value.trim() ? titleInp.value.trim() : 'Proposal';
      var t = card.querySelector('[data-pb-cover-title-out]'); if (t) t.textContent = title;
      var k = card.querySelector('[data-pb-cover-kicker-out]'); if (k) k.textContent = LABELS[key] + ' cover';
      var n = card.querySelector('[data-pb-cover-note-out]'); if (n) n.textContent = NOTES[key];
    }
    if (layoutSel) layoutSel.addEventListener('change', sync);
    if (titleInp) titleInp.addEventListener('input', sync);
    sync();
  }

  // Proposal Designer (2026-12-14): cover photo grid, editor chips, live preview.
  var coverId = document.getElementById('pb-cover-photo-id');
  document.querySelectorAll('[data-pb-cover-pick]').forEach(function (tile) {
    tile.addEventListener('click', function () {
      document.querySelectorAll('[data-pb-cover-pick]').forEach(function (t) { t.classList.remove('pb-photo-on'); });
      tile.classList.add('pb-photo-on');
      if (coverId) coverId.value = tile.getAttribute('data-pb-cover-pick') || '';
    });
  });

  var pageText = document.getElementById('pb-page-text');
  var docEditor = null; // the Docs-style editor (vendored Vditor) once it is up; see initDocEditor below
  function insertAtCursor(text) {
    if (docEditor) { docEditor.insertValue(text); docEditor.focus(); return; }
    if (!pageText) return;
    var a = pageText.selectionStart || pageText.value.length;
    pageText.value = pageText.value.slice(0, a) + text + pageText.value.slice(a);
    pageText.focus();
    pageText.setSelectionRange(a + text.length, a + text.length);
  }
  document.querySelectorAll('[data-pb-tag]').forEach(function (b) {
    b.addEventListener('click', function () { insertAtCursor('{{' + b.getAttribute('data-pb-tag') + '}}'); });
  });
  document.querySelectorAll('.lh-pill').forEach(function (b) {
    b.addEventListener('click', function () { insertAtCursor(b.getAttribute('data-token') || ''); });
  });

  // Docs-style page editor: the vendored Vditor build (public/vendor/vditor/VENDOR.md — copied and
  // audited, never a CDN or a package dependency) replaces the raw textarea when it loads. The
  // textarea stays as the fallback if the script fails, and the editor's markdown is synced back
  // into it on submit, so the save path (and the 8,000-char cap) is exactly the old one.
  (function initDocEditor() {
    var mount = document.getElementById('pb-doc-editor');
    if (!mount || !pageText || !window.Vditor) return;
    try {
      docEditor = new Vditor('pb-doc-editor', {
        cdn: '/static/vendor/vditor',
        mode: 'wysiwyg',
        lang: (document.documentElement.lang || 'en').indexOf('es') === 0 ? 'es_ES' : 'en_US',
        height: 430,
        cache: { enable: false },
        upload: false,
        counter: { enable: true, max: 8000, type: 'text' },
        toolbar: ['headings', 'bold', 'italic', 'strike', 'line', 'quote', 'list', 'ordered-list', 'check', 'link', 'table', 'undo', 'redo', 'edit-mode', 'preview', 'fullscreen'],
        preview: { markdown: { toc: false, mark: false, footnotes: false, autoSpace: false, fixTermTypo: false }, mathBlockPreview: false, mathInlinePreview: false, hljs: { enable: false, lineNumber: false } },
        value: pageText.value,
        after: function () {
          pageText.hidden = true;
          var tb = document.querySelector('[data-rich-toolbar]');
          if (tb) tb.style.display = 'none';
        }
      });
      var pageForm = document.getElementById('pb-page-form');
      if (pageForm) pageForm.addEventListener('submit', function () { if (docEditor) pageText.value = docEditor.getValue(); });
    } catch (e) { docEditor = null; }
  })();

  var previewBtn = document.querySelector('[data-pb-preview]');
  if (previewBtn && pageText) {
    previewBtn.addEventListener('click', function () {
      var box = document.querySelector('[data-pb-preview-box]');
      var body = document.querySelector('[data-pb-preview-body]');
      if (!box || !body) return;
      box.hidden = false;
      body.innerHTML = '<p class="muted">Rendering…</p>';
      var fd = new FormData();
      fd.append('project', new URLSearchParams(location.search).get('project') || '');
      fd.append('action', 'rich-preview');
      fd.append('id', (document.querySelector('#pb-page-form input[name="id"]') || {}).value || '');
      fd.append('content', docEditor ? docEditor.getValue() : pageText.value);
      var csrfMeta = document.querySelector('meta[name="csrf-token"]');
      fetch('/field/proposal?format=json', { method: 'POST', body: fd, credentials: 'same-origin', headers: { Accept: 'application/json', 'X-CSRF-Token': csrfMeta ? csrfMeta.content : '' } })
        .then(function (r) { return r.json().catch(function () { return {}; }); })
        .then(function (b) {
          var html = b && b.result && b.result.html;
          body.innerHTML = html || '<p class="muted">Preview unavailable here — use "Preview as the customer" at the top for the full document.</p>';
        })
        .catch(function () { body.innerHTML = '<p class="muted">Preview unavailable here — use "Preview as the customer" at the top for the full document.</p>'; });
    });
  }
})();
