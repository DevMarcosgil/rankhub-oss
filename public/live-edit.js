/* Live Edit + Annotate panel (LIVE_EDIT, migration 941).
 * Injected only into owner/admin browser sessions by src/live-edit/install.js.
 * Live Edit: pick an element, drag sliders — the page changes instantly via a
 * preview <style>; Save persists a sanitized, versioned override server-side
 * and it is then served to every visitor at render. Annotate: draw a mark on
 * the page, pin it to the element under it, write the fix in your own words,
 * and send it — it lands as a work item agents pick up via harness/live-edit.
 */
(function () {
  'use strict';
  if (window.__rhLiveEdit) return;
  window.__rhLiveEdit = true;
  var CFG = window.RH_LIVE_EDIT || { pagePath: location.pathname, projectId: null };
  var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';

  function api(path, opts) {
    opts = opts || {};
    return fetch(path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: Object.assign({ 'content-type': 'application/json', 'x-csrf-token': csrf }, opts.headers || {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.message || ('Request failed (' + r.status + ')'));
        return j;
      });
    });
  }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    n.setAttribute('data-rh-le', '1');
    return n;
  }
  function cssIdent(s) { return /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(s) ? s : null; }
  function selectorFor(node) {
    if (!node || node.nodeType !== 1) return '';
    if (node.id && cssIdent(node.id)) return '#' + node.id;
    var parts = [];
    var cur = node;
    while (cur && cur.nodeType === 1 && parts.length < 4) {
      var part = cur.tagName.toLowerCase();
      if (cur.id && cssIdent(cur.id)) { parts.unshift('#' + cur.id); break; }
      var classes = [];
      if (typeof cur.className === 'string') {
        cur.className.split(/\s+/).forEach(function (c) {
          if (classes.length < 2 && cssIdent(c) && c.length < 40 && !/^rh-le/.test(c)) classes.push('.' + c);
        });
      }
      part += classes.join('');
      var parent = cur.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (s) { return s.tagName === cur.tagName; });
        if (same.length > 1) part += ':nth-of-type(' + (Array.prototype.indexOf.call(parent.children, cur) + 1) + ')';
      }
      parts.unshift(part);
      if (classes.length && parts.length >= 2) break;
      cur = parent;
      if (cur === document.body) { parts.unshift('body'); break; }
    }
    return parts.join(' > ');
  }

  // ---------- shell ----------
  var launcher = el('button', 'rh-le-launcher', 'Live Edit');
  launcher.type = 'button';
  document.body.appendChild(launcher);
  var drawer = null;

  var S = {
    mode: 'edit',
    picking: false, picked: null, selector: '',
    hovered: null, hoverOutline: '',
    overrides: [], annotations: [],
    drawType: 'circle', drawing: null, pendingMark: null, pendingSelector: '',
  };

  var PROPS = [
    { key: 'width', label: 'Width', min: 0, max: 1200, unit: 'px' },
    { key: 'height', label: 'Height', min: 0, max: 1200, unit: 'px' },
    { key: 'max-width', label: 'Max width', min: 0, max: 1200, unit: 'px' },
    { key: 'border-radius', label: 'Radius', min: 0, max: 200, unit: 'px' },
    { key: 'margin', label: 'Margin', min: 0, max: 200, unit: 'px' },
    { key: 'padding', label: 'Padding', min: 0, max: 200, unit: 'px' },
    { key: 'font-size', label: 'Font size', min: 8, max: 72, unit: 'px' },
  ];
  var values = {}; // prop -> css value string ('' = unset)

  var preview = document.createElement('style');
  preview.id = 'rh-le-preview';
  document.head.appendChild(preview);
  function currentDecls() {
    var out = [];
    PROPS.forEach(function (p) { if (values[p.key]) out.push(p.key + ':' + values[p.key]); });
    ['color', 'background-color'].forEach(function (k) { if (values[k]) out.push(k + ':' + values[k]); });
    var custom = drawer && drawer.querySelector('[data-custom]');
    if (custom && custom.value.trim()) out.push(custom.value.trim().replace(/;+\s*$/, ''));
    return out.join(';');
  }
  function applyPreview() {
    if (!S.selector) { preview.textContent = ''; return; }
    var d = currentDecls();
    preview.textContent = d ? S.selector + '{' + d + '}' : '';
  }

  function openDrawer() {
    if (drawer) { drawer.style.display = 'flex'; return; }
    drawer = el('div', 'rh-le-drawer');
    var head = el('div', 'rh-le-head');
    var title = el('div');
    title.appendChild(el('b', null, 'Live Edit'));
    title.appendChild(el('span', 'rh-le-sub', 'Owner only · ' + CFG.pagePath));
    var x = el('button', 'rh-le-x', '×');
    x.type = 'button';
    x.addEventListener('click', closeDrawer);
    head.appendChild(title); head.appendChild(x);
    var tabs = el('div', 'rh-le-tabs');
    var tEdit = el('button', 'rh-le-tab on', 'Live Edit'); tEdit.type = 'button';
    var tAnn = el('button', 'rh-le-tab', 'Annotate'); tAnn.type = 'button';
    tEdit.addEventListener('click', function () { setMode('edit', tEdit, tAnn); });
    tAnn.addEventListener('click', function () { setMode('annotate', tEdit, tAnn); });
    tabs.appendChild(tEdit); tabs.appendChild(tAnn);
    var body = el('div', 'rh-le-body');
    body.setAttribute('data-body', '1');
    drawer.appendChild(head); drawer.appendChild(tabs); drawer.appendChild(body);
    document.body.appendChild(drawer);
    renderEdit(body);
    loadOverrides(); loadAnnotations();
  }
  function closeDrawer() {
    stopPicking();
    if (drawer) drawer.style.display = 'none';
  }
  function setMode(mode, tEdit, tAnn) {
    S.mode = mode;
    tEdit.classList.toggle('on', mode === 'edit');
    tAnn.classList.toggle('on', mode === 'annotate');
    stopPicking();
    var body = drawer.querySelector('[data-body]');
    body.innerHTML = '';
    if (mode === 'edit') renderEdit(body); else renderAnnotate(body);
  }
  launcher.addEventListener('click', openDrawer);

  // ---------- picking ----------
  function onHover(e) {
    if (e.target.closest('[data-rh-le]')) return;
    if (S.hovered && S.hovered !== e.target) S.hovered.classList.remove('rh-le-hover');
    S.hovered = e.target;
    S.hovered.classList.add('rh-le-hover');
  }
  function onPick(e) {
    if (e.target.closest('[data-rh-le]')) return;
    e.preventDefault(); e.stopPropagation();
    selectElement(e.target);
    stopPicking();
  }
  function startPicking(btn) {
    S.picking = true;
    btn.classList.add('on'); btn.textContent = 'Click an element on the page…';
    document.addEventListener('mouseover', onHover, true);
    document.addEventListener('click', onPick, true);
  }
  function stopPicking() {
    if (!S.picking) return;
    S.picking = false;
    document.removeEventListener('mouseover', onHover, true);
    document.removeEventListener('click', onPick, true);
    if (S.hovered) { S.hovered.classList.remove('rh-le-hover'); S.hovered = null; }
    var btn = drawer && drawer.querySelector('[data-pick]');
    if (btn) { btn.classList.remove('on'); btn.textContent = 'Pick element'; }
  }
  function selectElement(node) {
    S.picked = node;
    S.selector = selectorFor(node);
    var cs = window.getComputedStyle(node);
    PROPS.forEach(function (p) {
      var px = parseFloat(cs.getPropertyValue(p.key));
      values[p.key] = Number.isFinite(px) && p.key !== 'width' && p.key !== 'height' ? String(Math.round(px)) + 'px' : '';
    });
    values.width = node.offsetWidth ? node.offsetWidth + 'px' : '';
    values.height = node.offsetHeight ? node.offsetHeight + 'px' : '';
    values.color = ''; values['background-color'] = '';
    var body = drawer.querySelector('[data-body]');
    body.innerHTML = '';
    renderEdit(body);
    applyPreview();
  }

  // ---------- Live Edit tab ----------
  function renderEdit(body) {
    var pickBtn = el('button', 'rh-le-btn', 'Pick element');
    pickBtn.type = 'button'; pickBtn.setAttribute('data-pick', '1');
    pickBtn.addEventListener('click', function () { S.picking ? stopPicking() : startPicking(pickBtn); });
    body.appendChild(pickBtn);
    body.appendChild(el('div', 'rh-le-sec', 'Selected'));
    body.appendChild(el('div', 'rh-le-sel', S.selector || 'Nothing picked yet — click Pick element, then click anything on the page.'));
    if (!S.selector) { renderOverrideList(body); return; }

    PROPS.forEach(function (p) {
      var row = el('div', 'rh-le-row');
      row.appendChild(el('label', null, p.label));
      var range = document.createElement('input');
      range.type = 'range'; range.min = p.min; range.max = p.max;
      range.value = parseFloat(values[p.key]) || p.min;
      range.setAttribute('data-rh-le', '1');
      var num = document.createElement('input');
      num.type = 'number'; num.value = parseFloat(values[p.key]) || '';
      num.placeholder = 'auto'; num.setAttribute('data-rh-le', '1');
      var sync = function (v) {
        values[p.key] = v === '' || v == null || isNaN(v) ? '' : String(Math.round(Number(v))) + p.unit;
        range.value = parseFloat(values[p.key]) || p.min;
        num.value = parseFloat(values[p.key]) || '';
        applyPreview();
      };
      range.addEventListener('input', function () { sync(range.value); });
      num.addEventListener('input', function () { sync(num.value === '' ? '' : Number(num.value)); });
      row.appendChild(range); row.appendChild(num);
      body.appendChild(row);
    });
    [['color', 'Text color'], ['background-color', 'Background']].forEach(function (pair) {
      var row = el('div', 'rh-le-row');
      row.appendChild(el('label', null, pair[1]));
      var color = document.createElement('input');
      color.type = 'color'; color.value = '#000000'; color.setAttribute('data-rh-le', '1');
      color.addEventListener('input', function () { values[pair[0]] = color.value; applyPreview(); });
      var clear = el('button', 'rh-le-btn small ghost', 'Clear');
      clear.type = 'button';
      clear.addEventListener('click', function () { values[pair[0]] = ''; applyPreview(); });
      row.appendChild(color); row.appendChild(clear);
      body.appendChild(row);
    });

    body.appendChild(el('div', 'rh-le-sec', 'Custom CSS (declarations)'));
    var custom = el('textarea');
    custom.rows = 3; custom.setAttribute('data-custom', '1');
    custom.placeholder = 'letter-spacing: 0.02em; text-transform: uppercase';
    custom.addEventListener('input', applyPreview);
    body.appendChild(custom);

    body.appendChild(el('div', 'rh-le-sec', 'Applies to'));
    var scope = el('div', 'rh-le-scope');
    [['page', 'This page'], ['site', 'Whole site'], ['selector', 'This element everywhere']].forEach(function (pair, i) {
      var lab = el('label');
      var radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'rh-le-scope'; radio.value = pair[0];
      if (i === 0) radio.checked = true;
      radio.setAttribute('data-rh-le', '1');
      lab.appendChild(radio); lab.appendChild(document.createTextNode(pair[1]));
      scope.appendChild(lab);
    });
    body.appendChild(scope);

    var save = el('button', 'rh-le-btn primary', 'Save to site');
    save.type = 'button';
    var msg = el('div');
    save.addEventListener('click', function () {
      var sc = (drawer.querySelector('input[name="rh-le-scope"]:checked') || {}).value || 'page';
      var css = currentDecls();
      if (!css) { msg.className = 'rh-le-err'; msg.textContent = 'Set at least one property first.'; return; }
      api('/api/live-edit/overrides', { method: 'POST', body: { scope: sc, page_path: CFG.pagePath, selector: S.selector, css: css } })
        .then(function () {
          msg.className = 'rh-le-ok'; msg.textContent = 'Saved — live for every visitor now, versioned with rollback below.';
          preview.textContent = '';
          loadOverrides();
        })
        .catch(function (e) { msg.className = 'rh-le-err'; msg.textContent = e.message; });
    });
    body.appendChild(save); body.appendChild(msg);
    renderOverrideList(body);
  }

  function renderOverrideList(body) {
    body.appendChild(el('div', 'rh-le-sec', 'Saved overrides'));
    var wrap = el('div'); wrap.setAttribute('data-overrides', '1');
    body.appendChild(wrap);
    paintOverrides();
  }
  function paintOverrides() {
    var wrap = drawer && drawer.querySelector('[data-overrides]');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (!S.overrides.length) { wrap.appendChild(el('p', 'rh-le-note', 'None yet.')); return; }
    S.overrides.forEach(function (o) {
      var card = el('div', 'rh-le-card');
      var head = el('div', 'rh-le-card-head');
      head.appendChild(el('span', 'rh-le-chip', o.scope + (o.active ? '' : ' · off')));
      head.appendChild(el('span', 'rh-le-note', 'v' + o.current_version));
      card.appendChild(head);
      card.appendChild(el('div', 'rh-le-sel', o.selector));
      card.appendChild(el('p', null, o.css_text));
      var actions = el('div', 'rh-le-actions');
      if (o.versions && o.versions.length > 1) {
        var sel = el('select');
        o.versions.forEach(function (v) {
          var opt = document.createElement('option');
          opt.value = v.version; opt.textContent = 'v' + v.version;
          sel.appendChild(opt);
        });
        sel.value = String(o.current_version);
        var rb = el('button', 'rh-le-btn small', 'Roll back');
        rb.type = 'button';
        rb.addEventListener('click', function () {
          api('/api/live-edit/overrides/' + o.id + '/rollback', { method: 'POST', body: { version: Number(sel.value) } })
            .then(loadOverrides).catch(function (e) { alert(e.message); });
        });
        actions.appendChild(sel); actions.appendChild(rb);
      }
      if (o.active) {
        var rm = el('button', 'rh-le-btn small ghost', 'Remove');
        rm.type = 'button';
        rm.addEventListener('click', function () {
          api('/api/live-edit/overrides/' + o.id + '/deactivate', { method: 'POST', body: {} })
            .then(function () { location.reload(); }).catch(function (e) { alert(e.message); });
        });
        actions.appendChild(rm);
      }
      card.appendChild(actions);
      wrap.appendChild(card);
    });
  }
  function loadOverrides() {
    api('/api/live-edit/overrides?path=' + encodeURIComponent(CFG.pagePath))
      .then(function (j) { S.overrides = j.overrides || []; paintOverrides(); })
      .catch(function () { /* panel still works without the list */ });
  }

  // ---------- Annotate tab ----------
  function captureScreenshot() {
    // Best-effort viewport capture: serialize the page into an SVG
    // foreignObject and rasterize it. Cross-origin images/fonts can taint
    // or block this — any failure simply means the annotation ships
    // without a screenshot; the mark, selector and words still carry it.
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (v) { if (!done) { done = true; resolve(v); } };
      setTimeout(function () { finish(null); }, 2500);
      try {
        var w = Math.min(window.innerWidth, 1100);
        var h = Math.round(window.innerHeight * (w / window.innerWidth));
        var clone = document.documentElement.cloneNode(true);
        clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
        clone.querySelectorAll('[data-rh-le], #rh-le-preview, script').forEach(function (n) { n.remove(); });
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + window.innerWidth + '" height="' + window.innerHeight + '">'
          + '<foreignObject width="100%" height="100%">' + new XMLSerializer().serializeToString(clone) + '</foreignObject></svg>';
        var img = new Image();
        img.onload = function () {
          try {
            var c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(img, 0, 0, w, h);
            finish(c.toDataURL('image/jpeg', 0.72));
          } catch (e) { finish(null); }
        };
        img.onerror = function () { finish(null); };
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      } catch (e) { finish(null); }
    });
  }

  function startDraw() {
    var overlay = el('div', 'rh-le-overlay');
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('data-rh-le', '1');
    overlay.appendChild(svg);
    document.body.appendChild(overlay);
    var start = null, shape = null;
    function pt(e) { return { x: e.clientX, y: e.clientY }; }
    function drawShape(a, b) {
      while (svg.firstChild) svg.removeChild(svg.firstChild);
      var node;
      if (S.drawType === 'circle') {
        node = document.createElementNS('http://www.w3.org/2000/svg', 'ellipse');
        node.setAttribute('cx', (a.x + b.x) / 2); node.setAttribute('cy', (a.y + b.y) / 2);
        node.setAttribute('rx', Math.abs(b.x - a.x) / 2); node.setAttribute('ry', Math.abs(b.y - a.y) / 2);
      } else if (S.drawType === 'arrow') {
        node = document.createElementNS('http://www.w3.org/2000/svg', 'line');
        node.setAttribute('x1', a.x); node.setAttribute('y1', a.y);
        node.setAttribute('x2', b.x); node.setAttribute('y2', b.y);
      } else {
        node = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        node.setAttribute('x', Math.min(a.x, b.x)); node.setAttribute('y', Math.min(a.y, b.y));
        node.setAttribute('width', Math.abs(b.x - a.x)); node.setAttribute('height', Math.abs(b.y - a.y));
      }
      node.setAttribute('fill', 'none');
      node.setAttribute('stroke', '#e5484d'); node.setAttribute('stroke-width', '3');
      svg.appendChild(node);
      return node;
    }
    overlay.addEventListener('pointerdown', function (e) { start = pt(e); shape = drawShape(start, start); });
    overlay.addEventListener('pointermove', function (e) { if (start) shape = drawShape(start, pt(e)); });
    overlay.addEventListener('pointerup', function (e) {
      var end = pt(e);
      var docW = document.documentElement.scrollWidth || window.innerWidth;
      var docH = document.documentElement.scrollHeight || window.innerHeight;
      var gx = (start.x + window.scrollX) / docW, gy = (start.y + window.scrollY) / docH;
      var mark = {
        type: S.drawType,
        x: gx, y: gy,
        w: Math.abs(end.x - start.x) / docW, h: Math.abs(end.y - start.y) / docH,
      };
      if (S.drawType === 'arrow') { mark.x2 = (end.x + window.scrollX) / docW; mark.y2 = (end.y + window.scrollY) / docH; mark.w = 0; mark.h = 0; }
      overlay.style.display = 'none';
      var target = document.elementFromPoint(start.x, start.y);
      overlay.remove();
      S.pendingMark = mark;
      S.pendingSelector = target && !target.closest('[data-rh-le]') ? selectorFor(target) : '';
      var body = drawer.querySelector('[data-body]');
      body.innerHTML = '';
      renderAnnotate(body);
    });
  }

  function renderAnnotate(body) {
    body.appendChild(el('div', 'rh-le-sec', 'Draw a mark'));
    var tools = el('div', 'rh-le-tools');
    [['circle', 'Circle'], ['box', 'Box'], ['arrow', 'Arrow']].forEach(function (pair) {
      var b = el('button', 'rh-le-btn' + (S.drawType === pair[0] ? ' on' : ''), pair[1]);
      b.type = 'button';
      b.addEventListener('click', function () { S.drawType = pair[0]; body.innerHTML = ''; renderAnnotate(body); });
      tools.appendChild(b);
    });
    var draw = el('button', 'rh-le-btn', 'Draw on page');
    draw.type = 'button';
    draw.addEventListener('click', startDraw);
    tools.appendChild(draw);
    body.appendChild(tools);

    if (S.pendingMark) {
      body.appendChild(el('div', 'rh-le-sec', 'Note on the mark'));
      body.appendChild(el('div', 'rh-le-sel', S.pendingSelector || '(no element under the mark)'));
      var note = el('textarea');
      note.rows = 3; note.setAttribute('data-note', '1');
      note.placeholder = 'Say the fix in your own words — e.g. "This image is way too big, make it logo size."';
      body.appendChild(note);
      var msg = el('div');
      var row = el('div', 'rh-le-actions');
      row.style.display = 'flex'; row.style.gap = '6px'; row.style.marginTop = '8px';
      [['Save draft', false], ['Send', true]].forEach(function (pair) {
        var b = el('button', 'rh-le-btn' + (pair[1] ? ' primary' : ''), pair[0]);
        b.type = 'button';
        b.style.flex = '1';
        b.addEventListener('click', function () {
          if (!note.value.trim()) { msg.className = 'rh-le-err'; msg.textContent = 'Write the fix first — your words are the work order.'; return; }
          captureScreenshot().then(function (shot) {
            return api('/api/live-edit/annotations', {
              method: 'POST',
              body: {
                page_path: CFG.pagePath, project_id: CFG.projectId, selector: S.pendingSelector || null,
                note: note.value.trim(), marks: [S.pendingMark], screenshot: shot, send: pair[1],
              },
            });
          }).then(function () {
            S.pendingMark = null; S.pendingSelector = '';
            body.innerHTML = ''; renderAnnotate(body); loadAnnotations();
          }).catch(function (e) { msg.className = 'rh-le-err'; msg.textContent = e.message; });
        });
        row.appendChild(b);
      });
      body.appendChild(row); body.appendChild(msg);
    }

    body.appendChild(el('div', 'rh-le-sec', 'Annotations'));
    var wrap = el('div'); wrap.setAttribute('data-annotations', '1');
    body.appendChild(wrap);
    paintAnnotations();
  }
  function paintAnnotations() {
    var wrap = drawer && drawer.querySelector('[data-annotations]');
    if (!wrap) return;
    wrap.innerHTML = '';
    if (!S.annotations.length) { wrap.appendChild(el('p', 'rh-le-note', 'None yet.')); return; }
    S.annotations.forEach(function (a) {
      var card = el('div', 'rh-le-card');
      var head = el('div', 'rh-le-card-head');
      head.appendChild(el('b', null, '#' + a.id));
      var chip = el('span', 'rh-le-chip ' + a.status, a.status.replace('_', ' '));
      head.appendChild(chip);
      card.appendChild(head);
      card.appendChild(el('p', null, a.note));
      if (a.selector) card.appendChild(el('div', 'rh-le-sel', a.selector));
      card.appendChild(el('p', 'rh-le-note', (a.page_path || '') + (a.has_screenshot ? ' · screenshot attached' : '')));
      if (a.resolution_note) card.appendChild(el('p', 'rh-le-note', 'Resolution: ' + a.resolution_note));
      if (a.status === 'draft') {
        var send = el('button', 'rh-le-btn small', 'Send');
        send.type = 'button';
        send.addEventListener('click', function () {
          api('/api/live-edit/annotations/' + a.id + '/status', { method: 'POST', body: { status: 'sent' } })
            .then(loadAnnotations).catch(function (e) { alert(e.message); });
        });
        card.appendChild(send);
      }
      wrap.appendChild(card);
    });
  }
  function loadAnnotations() {
    api('/api/live-edit/annotations')
      .then(function (j) { S.annotations = j.annotations || []; paintAnnotations(); })
      .catch(function () { /* list is best-effort */ });
  }
})();
