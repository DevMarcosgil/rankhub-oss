// Office v1 client: the Docs editor (vendored Vditor — public/vendor/vditor/VENDOR.md; copied and
// audited, never a CDN or a package dependency) for the Office document pages in BOTH shells
// (Classic /office/document and ROS /ros/office/document share this file and the same mount ids).
// The editor replaces the raw textarea when it loads; the textarea stays as the fallback if the
// script fails, and the editor's markdown is synced back into it on submit, so the save path is a
// plain form POST either way. Also wires the print button on the document view pages.
(function () {
  var text = document.getElementById('office-doc-text');
  var mount = document.getElementById('office-doc-editor');
  if (mount && text && window.Vditor) {
    try {
      var max = Number(mount.getAttribute('data-max')) || 8000;
      var editor = new Vditor('office-doc-editor', {
        cdn: '/static/vendor/vditor',
        mode: 'wysiwyg',
        lang: (document.documentElement.lang || 'en').indexOf('es') === 0 ? 'es_ES' : 'en_US',
        height: 460,
        cache: { enable: false },
        upload: false,
        counter: { enable: true, max: max, type: 'text' },
        toolbar: ['headings', 'bold', 'italic', 'strike', 'line', 'quote', 'list', 'ordered-list', 'check', 'link', 'table', 'undo', 'redo', 'edit-mode', 'preview', 'fullscreen'],
        preview: { markdown: { toc: false, mark: false, footnotes: false, autoSpace: false, fixTermTypo: false }, mathBlockPreview: false, mathInlinePreview: false, hljs: { enable: false, lineNumber: false } },
        value: text.value,
        after: function () { text.hidden = true; }
      });
      var form = document.getElementById('office-doc-form');
      if (form) form.addEventListener('submit', function () { text.value = editor.getValue(); });
    } catch (e) { /* the raw textarea stays visible and editable */ }
  }
  document.querySelectorAll('[data-office-print]').forEach(function (b) {
    b.addEventListener('click', function () { window.print(); });
  });
})();
