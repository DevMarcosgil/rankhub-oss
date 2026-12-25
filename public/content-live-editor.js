(function () {
  document.querySelectorAll('[data-content-live-editor]').forEach(function (form) {
    var body = form.querySelector('[data-editor-body]');
    var preview = document.getElementById(form.getAttribute('data-preview-target'));
    var status = document.getElementById(form.getAttribute('data-status-target'));
    var metrics = document.getElementById(form.getAttribute('data-metrics-target'));
    var manualButton = form.querySelector('[data-manual-save]');
    var titleField = form.querySelector('[name="' + (form.getAttribute('data-title-field') || 'seo_title') + '"]');
    var saveEnabled = form.getAttribute('data-autosave-enabled') === '1';
    var timer = null, revision = 0, dirty = false, saving = false, manualPending = false;
    if (!body) return;

    function appendInline(target, value) {
      var pattern = /\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
      var text = String(value || ''), at = 0, match;
      while ((match = pattern.exec(text))) {
        if (match.index > at) target.appendChild(document.createTextNode(text.slice(at, match.index)));
        var node;
        if (match[1] != null) { node = document.createElement('strong'); node.textContent = match[1]; }
        else if (match[2] != null) { node = document.createElement('em'); node.textContent = match[2]; }
        else {
          node = document.createElement('a'); node.textContent = match[3];
          try {
            var url = new URL(match[4], location.href);
            if (url.protocol === 'https:' || url.protocol === 'http:') { node.href = url.href; node.target = '_blank'; node.rel = 'noopener'; }
            else node = document.createTextNode(match[3]);
          } catch (_) { node = document.createTextNode(match[3]); }
        }
        target.appendChild(node); at = pattern.lastIndex;
      }
      if (at < text.length) target.appendChild(document.createTextNode(text.slice(at)));
    }

    function renderPreview() {
      if (!preview) return;
      var fragment = document.createDocumentFragment();
      var h1 = document.createElement('h1');
      h1.textContent = (titleField && titleField.value.trim()) || preview.getAttribute('data-title') || 'Draft';
      fragment.appendChild(h1);
      var list = null;
      String(body.value || '').split(/\r?\n/).forEach(function (line) {
        var value = line.trim();
        if (!value) { list = null; return; }
        var heading = /^(#{1,3})\s+(.+)$/.exec(value);
        var bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(value);
        if (heading) {
          list = null;
          var h = document.createElement('h' + heading[1].length);
          appendInline(h, heading[2]); fragment.appendChild(h);
        } else if (bullet) {
          if (!list) { list = document.createElement('ul'); fragment.appendChild(list); }
          var li = document.createElement('li'); appendInline(li, bullet[1]); list.appendChild(li);
        } else {
          list = null;
          var p = document.createElement('p'); appendInline(p, value); fragment.appendChild(p);
        }
      });
      preview.replaceChildren(fragment);
    }

    function updateMetrics() {
      if (!metrics) return;
      var text = String(body.value || ''), words = text.trim() ? text.trim().split(/\s+/).length : 0;
      var keywordField = form.querySelector('[name="keyword"]');
      var keyword = (keywordField && keywordField.value || preview && preview.getAttribute('data-keyword') || '').trim();
      var phraseCount = 0, density = 0;
      if (keyword && words) {
        var escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
        var phrase = new RegExp('\\b' + escaped + '\\b', 'gi');
        phraseCount = (text.match(phrase) || []).length;
        density = Math.round((phraseCount * keyword.split(/\s+/).length / words) * 1000) / 10;
      }
      var recommended = [];
      try { recommended = JSON.parse(preview && preview.getAttribute('data-terms') || '[]'); } catch (_) { recommended = []; }
      var lower = text.toLowerCase();
      var missing = recommended.filter(function (term) { return term && !lower.includes(String(term).toLowerCase()); });
      var summary = words + ' words';
      if (keyword) summary += ' · exact keyword ' + phraseCount + '× · density ' + density + '% (target 0.5–2%)';
      if (recommended.length) summary += ' · ' + missing.length + ' of ' + recommended.length + ' top-10 terms from the last Run missing: ' + missing.slice(0, 8).join(', ');
      else summary += ' · Run once to load top-10 term suggestions';
      metrics.textContent = summary;
    }

    function save() {
      timer = null;
      if (!dirty || saving || !saveEnabled) return;
      saving = true;
      var sentRevision = revision;
      if (status) status.textContent = 'Saving…';
      var data = new FormData(form);
      data.set(form.getAttribute('data-save-field') || 'action', form.getAttribute('data-save-value') || 'autosave');
      var runField = form.getAttribute('data-no-run-field');
      if (runField) data.set(runField, '0');
      fetch(form.getAttribute('data-save-url'), { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' }, body: data })
        .then(function (response) { if (!response.ok) throw new Error('Save request failed'); return response.json(); })
        .then(function (result) {
          if (result.state === 'error' || /not found|failed|save this draft once/i.test(String(result.flash || ''))) throw new Error('Save was not accepted');
          if (sentRevision === revision) { dirty = false; if (status) status.textContent = result.flash === 'No changes to save.' ? 'Saved' : 'Saved automatically'; }
        })
        .catch(function () { if (sentRevision === revision) { dirty = false; if (status) status.textContent = 'Auto-save failed. Your text is still here; use Save changes to retry.'; } })
        .finally(function () {
          saving = false;
          if (manualPending) { manualPending = false; form.requestSubmit(manualButton); }
          else if (dirty && !timer) timer = setTimeout(save, 700);
        });
    }

    function queueSave() {
      if (!saveEnabled) return;
      revision++; dirty = true;
      if (status) status.textContent = 'Unsaved changes';
      if (timer) clearTimeout(timer);
      timer = setTimeout(save, 900);
    }

    form.querySelectorAll('[data-editor-input]').forEach(function (field) {
      field.addEventListener('input', function () { renderPreview(); updateMetrics(); queueSave(); });
    });
    form.addEventListener('submit', function (event) {
      if (event.submitter !== manualButton) return;
      if (timer) { clearTimeout(timer); timer = null; }
      if (saving) { event.preventDefault(); manualPending = true; if (status) status.textContent = 'Finishing the current save…'; }
    });
    form.addEventListener('keydown', function (event) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); if (manualButton) form.requestSubmit(manualButton); }
    });
    form.querySelectorAll('[data-format]').forEach(function (button) {
      button.addEventListener('mousedown', function (event) { event.preventDefault(); });
      button.addEventListener('click', function () {
        var start = body.selectionStart, end = body.selectionEnd;
        var before = body.value.slice(0, start), selected = body.value.slice(start, end), after = body.value.slice(end);
        var kind = button.getAttribute('data-format'), left = '', right = '', replacement, cursor;
        if (kind === 'bold') { left = '**'; right = '**'; }
        else if (kind === 'italic') { left = '*'; right = '*'; }
        else if (kind === 'link') { left = '['; right = '](https://example.com)'; }
        if (kind === 'h2' || kind === 'list') {
          var prefix = kind === 'h2' ? '## ' : '- ';
          replacement = (selected || '').split('\n').map(function (line) { return prefix + line; }).join('\n');
          cursor = start + replacement.length;
        } else {
          replacement = left + selected + right;
          cursor = selected ? start + replacement.length : start + left.length;
        }
        body.value = before + replacement + after;
        body.focus(); body.setSelectionRange(cursor, cursor);
        renderPreview(); updateMetrics(); queueSave();
      });
    });
    renderPreview(); updateMetrics();
  });
})();
