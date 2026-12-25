// Conversations inbox, W2.1: bulk selection, keyboard shortcuts, jump to the first unread message, attachments (pick, paste, size check),
// inline reply, the full-view composer, and snippet insert. The server checks everything again; this only carries clicks.
// j and k change the thread in this same document (the URL updates first, then the pane is swapped) so a following
// key is not lost while a full page load would still be parsing. The current thread is read from the URL, in-flight
// fetches are aborted, and only same-origin text/html responses are swapped in.
(function () {
  'use strict';
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var typing = function (t) { return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable); };

  function itemLinks() { return $$('.inbox-items li > a'); }
  function cid(a) { try { return new URL(a.href, location.href).searchParams.get('c'); } catch (e) { return null; } }
  function here() { try { return new URL(location.href).searchParams.get('c'); } catch (e) { return null; } }
  function sameOrigin(href) {
    try { return new URL(href, location.href).origin === location.origin; }
    catch (e) { return false; }
  }
  function isHtmlResponse(r) {
    var t = String((r && r.headers && r.headers.get('content-type')) || '').toLowerCase();
    return t.indexOf('text/html') !== -1;
  }

  var navAbort = null;
  function abortNav() {
    if (!navAbort) return;
    try { navAbort.abort(); } catch (e) {}
    navAbort = null;
  }
  function markActive(dest) {
    var want = null;
    try { want = new URL(dest, location.href).searchParams.get('c'); } catch (e) {}
    itemLinks().forEach(function (a) {
      if (cid(a) === want) a.parentNode.classList.add('active');
      else a.parentNode.classList.remove('active');
    });
  }
  function swapMain(html, dest) {
    var main = $('main.content');
    if (!main) { window.location.href = dest; return; }
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var next = doc.querySelector('main.content');
    if (!next) { window.location.href = dest; return; }
    main.replaceWith(document.importNode(next, true));
    if (doc.title) document.title = doc.title;
    afterSwap();
  }
  function fetchPane(dest) {
    abortNav();
    var main = $('main.content');
    if (!main || !window.fetch || !window.DOMParser) { window.location.href = dest; return; }
    if (window.AbortController) navAbort = new AbortController();
    var signal = navAbort && navAbort.signal;
    fetch(dest, { credentials: 'same-origin', headers: { Accept: 'text/html' }, signal: signal }).then(function (r) {
      if (!r.ok || !isHtmlResponse(r)) throw new Error('nav');
      return r.text();
    }).then(function (html) {
      if (signal && signal.aborted) return;
      swapMain(html, dest);
    }).catch(function (e) {
      if ((e && e.name === 'AbortError') || (signal && signal.aborted)) return;
      window.location.href = dest;
    });
  }
  function go(href) {
    if (!href) return;
    var dest;
    try { dest = new URL(href, location.href).href; } catch (e) { return; }
    if (!sameOrigin(dest)) return;
    if (dest === location.href) return;
    if (window.history && history.pushState) {
      history.pushState({ inbox: 1 }, '', dest);
      markActive(dest);
    } else { window.location.href = dest; return; }
    fetchPane(dest);
  }

  function move(key) {
    var list = itemLinks();
    if (!list.length) return;
    var at = here();
    var cur = at ? list.findIndex(function (a) { return cid(a) === at; }) : -1;
    if (cur < 0) cur = list.findIndex(function (a) { return a.parentNode.classList.contains('active'); });
    var next = list[Math.max(0, Math.min(list.length - 1, cur + (key === 'j' ? 1 : -1)))];
    if (next) go(next.href);
  }

  document.addEventListener('keydown', function (e) {
    var form = $('form.composer');
    if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) { if (e.key === 'Escape' && form && form.classList.contains('composer-full')) form.classList.remove('composer-full'); return; }
    if (e.key === 'j' || e.key === 'k') move(e.key);
    else if (e.key === 'r') { var t = form && form.elements.body; if (t) { e.preventDefault(); t.focus(); } }
    else if (e.key === 'u') { var u = $('form[data-shortcut=unread] button'); if (u) u.click(); }
    else if (e.key === 'e') { var c = $('form[data-shortcut=close] button'); if (c) c.click(); }
    else if (e.key === 's') { var st = $('form[data-shortcut=star] button'); if (st) st.click(); }
    else if (e.key === '/') { var q = $('input[name=search]'); if (q) { e.preventDefault(); var d = q.closest('details'); if (d) d.open = true; q.focus(); } }
    else if (e.key === '?') { var help = $('#shortcut-help'); if (help) help.classList.toggle('on'); }
  });

  window.addEventListener('popstate', function () {
    if (location.pathname !== '/crm/conversations') return;
    var dest = location.href;
    if (!sameOrigin(dest)) return;
    markActive(dest);
    fetchPane(dest);
  });

  document.addEventListener('change', function (e) {
    var bar = $('#inbox-bulk'); if (!bar) return;
    var boxes = function () { return $$('input.inbox-check-box'); };
    if (e.target.matches('input.inbox-check-box') || e.target.id === 'inbox-check-all') {
      if (e.target.id === 'inbox-check-all') boxes().forEach(function (b) { b.checked = e.target.checked; });
      var n = boxes().filter(function (b) { return b.checked; }).length;
      bar.hidden = n === 0;
      var c = $('#inbox-bulk-count'); if (c) c.textContent = n + ' selected';
      var all = $('#inbox-check-all'); if (all) all.checked = n > 0 && n === boxes().length;
    }
  });
  document.addEventListener('submit', function (e) {
    var bar = $('#inbox-bulk');
    var form = bar && $('form', bar);
    if (!form || e.target !== form) return;
    var ids = $$('input.inbox-check-box').filter(function (b) { return b.checked; }).map(function (b) { return b.value; });
    if (!ids.length) { e.preventDefault(); return; }
    form.elements.ids.value = ids.join(',');
    if (form.elements.op.value === 'delete' && !window.confirm('Delete ' + ids.length + ' conversation(s)? An owner or admin can restore them from the Deleted list.')) e.preventDefault();
  });
  document.addEventListener('click', function (e) {
    var composer = $('form.composer');
    var full = e.target.closest('[data-composer-full]');
    if (full && composer) { composer.classList.toggle('composer-full'); full.textContent = composer.classList.contains('composer-full') ? 'Exit full view' : 'Full view'; return; }
    var rep = e.target.closest('[data-reply-to]');
    if (rep && composer) {
      var subj = composer.elements.subject; if (subj && rep.getAttribute('data-subject')) subj.value = /^re:/i.test(rep.getAttribute('data-subject')) ? rep.getAttribute('data-subject') : 'Re: ' + rep.getAttribute('data-subject');
      var body = composer.elements.body; if (body) { body.focus(); body.scrollIntoView({ block: 'center' }); }
    }
  });

  function afterSwap() {
    var bar = $('#inbox-bulk');
    if (bar) {
      var n = $$('input.inbox-check-box').filter(function (b) { return b.checked; }).length;
      bar.hidden = n === 0;
      var c = $('#inbox-bulk-count'); if (c) c.textContent = n + ' selected';
    }
    var div = $('#new-divider');
    if (div && div.scrollIntoView) div.scrollIntoView({ block: 'center' });
    else { var th = $('ol.thread'); if (th && th.lastElementChild) th.lastElementChild.scrollIntoView({ block: 'end' }); }
    var composer = $('form.composer');
    var fileInput = composer && $('input[type=file][name=attachments]', composer);
    var note = composer && $('.composer-files', composer);
    function showFiles() {
      if (!fileInput || !note) return;
      var limit = Number(fileInput.getAttribute('data-file-bytes')) || 0, total = Number(fileInput.getAttribute('data-total-bytes')) || 0, max = Number(fileInput.getAttribute('data-max-files')) || 99;
      var list = Array.prototype.slice.call(fileInput.files), sum = 0, bad = '';
      note.textContent = '';
      list.forEach(function (f) { sum += f.size; if (limit && f.size > limit && !bad) bad = f.name + ' is over the limit for this channel (' + Math.round(limit / 104857.6) / 10 + ' MB each).'; });
      if (!bad && list.length > max) bad = 'This channel takes up to ' + max + ' attachments.';
      if (!bad && total && sum > total) bad = 'Together the files are over ' + Math.round(total / 104857.6) / 10 + ' MB.';
      var s = document.createElement('span'); s.textContent = list.map(function (f) { return f.name; }).join(', ');
      note.appendChild(s);
      if (bad) { var b = document.createElement('div'); b.className = 'bad'; b.textContent = bad; note.appendChild(b); }
      var send = $('button[value=draft], button[value=reply]', composer); if (send) send.disabled = !!bad;
    }
    if (fileInput) {
      fileInput.addEventListener('change', showFiles);
      var ta = $('textarea[name=body]', composer);
      if (ta) ta.addEventListener('paste', function (e) {
        var pasteItems = (e.clipboardData && e.clipboardData.files) || [];
        if (!pasteItems.length || typeof DataTransfer === 'undefined') return;
        var dt = new DataTransfer();
        Array.prototype.forEach.call(fileInput.files, function (f) { dt.items.add(f); });
        Array.prototype.forEach.call(pasteItems, function (f) { dt.items.add(f.name ? f : new File([f], 'pasted-' + Date.now() + '.png', { type: f.type })); });
        fileInput.files = dt.files; showFiles(); e.preventDefault();
      });
    }
    if (composer) {
      var snip = $('select[data-snippet]', composer);
      if (snip) snip.addEventListener('change', function () {
        var o = snip.options[snip.selectedIndex]; if (!o || !o.value) return;
        composer.elements.body.value = o.getAttribute('data-body') || '';
        if (composer.elements.subject && o.getAttribute('data-subject')) composer.elements.subject.value = o.getAttribute('data-subject');
        if (composer.elements.snippet_id) composer.elements.snippet_id.value = o.value;
      });
    }
    var tt = $('ul.team-thread'); if (tt) tt.scrollTop = tt.scrollHeight;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', afterSwap);
  else afterSwap();
})();
