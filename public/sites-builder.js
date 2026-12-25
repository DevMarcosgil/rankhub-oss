/* Page builder for native sites (lane 11). Builds its forms from the element schema the server sends, edits one JSON
   document (sections > columns > elements), and writes it into a hidden field on save. The server cleans and checks
   everything again; nothing here is trusted. No framework, no network calls. */
(function () {
  'use strict';
  var schema = JSON.parse(document.getElementById('sb-schema').textContent);
  var state = JSON.parse(document.getElementById('sb-content').textContent);
  var isAdmin = document.getElementById('sb-root').getAttribute('data-admin') === '1';
  var root = document.getElementById('sb-root');
  var form = document.getElementById('sb-form');
  var out = document.getElementById('sb-content-field');
  var els = schema.elements, refs = schema.refs || {};

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function rid() { var a = new Uint8Array(4); (window.crypto || window.msCrypto).getRandomValues(a); return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join(''); }
  function get(path) { return path.split('.').reduce(function (o, k) { return o == null ? o : o[k]; }, state); }
  function set(path, v) { var ks = path.split('.'), last = ks.pop(), o = ks.reduce(function (o, k) { return o[k]; }, state); o[last] = v; }
  function arr(path) { var a = get(path); return Array.isArray(a) ? a : []; }

  // Lines fields are edited as text, one per line.
  function toText(def, v) { return def.type === 'lines' && Array.isArray(v) ? v.join('\n') : v; }
  (function normalise() {
    function fix(e) { var d = els[e.type]; if (!d) return; d.fields.forEach(function (f) { if (f.type === 'lines') e[f.key] = toText(f, e[f.key]); if (f.type === 'list') (e[f.key] || []).forEach(function (row) { f.item.forEach(function (g) { if (g.type === 'lines') row[g.key] = toText(g, row[g.key]); }); }); if (f.type === 'ref' && f.ref === 'products' && Array.isArray(e[f.key])) e[f.key] = e[f.key].join(','); }); }
    function fixAll(e) { fix(e); if (e.type === 'row') (e.columns || []).forEach(function (c) { (c.elements || []).forEach(fixAll); }); }
    function walk(secs) { (secs || []).forEach(function (s) { s.columns.forEach(function (c) { c.elements.forEach(fixAll); }); }); }
    walk(state.sections); if (state.popup) walk(state.popup.sections);
    state.seo = state.seo || {}; state.seo.meta_tags = state.seo.meta_tags || [];
    state.popup = state.popup || { enabled: false, trigger: 'delay', delay_s: 5, once: true, sections: [] };
  })();

  function input(def, path, val) {
    var id = 'f' + Math.random().toString(36).slice(2, 8), label = def.label || def.key;
    var h = '<label for="' + id + '">' + esc(label) + (def.required ? ' *' : '') + '</label>';
    var attr = ' id="' + id + '" data-path="' + esc(path) + '" data-type="' + def.type + '"';
    if (def.type === 'bool') return '<label class="sb-check"><input type="checkbox"' + attr + (val ? ' checked' : '') + '> ' + esc(label) + '</label>';
    if (def.type === 'area' || def.type === 'lines') return h + '<textarea rows="' + (def.type === 'area' ? 5 : 4) + '"' + attr + '>' + esc(val) + '</textarea>';
    if (def.type === 'select') return h + '<select' + attr + '>' + def.options.map(function (o) { return '<option value="' + esc(o) + '"' + (String(o) === String(val == null ? def.def : val) ? ' selected' : '') + '>' + esc(o) + '</option>'; }).join('') + '</select>';
    if (def.type === 'int') return h + '<input type="number"' + attr + ' min="' + (def.min == null ? '' : def.min) + '" max="' + (def.max == null ? '' : def.max) + '" value="' + esc(val == null ? (def.def == null ? '' : def.def) : val) + '">';
    if (def.type === 'ref') {
      var list = refs[def.ref] || [];
      if (def.ref === 'products') return h + '<input' + attr + ' value="' + esc(val) + '" placeholder="product numbers, comma separated">' + (list.length ? '<small>' + list.map(function (o) { return esc(o.value + ' = ' + o.label); }).join('; ') + '</small>' : '');
      return h + '<select' + attr + '><option value="">Choose...</option>' + list.map(function (o) { return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(val) ? ' selected' : '') + '>' + esc(o.label) + '</option>'; }).join('') + '</select>' + (list.length ? '' : '<small>None available yet in this project.</small>');
    }
    if (def.type === 'list') {
      var rows = arr(path), rh = '<fieldset class="sb-list"><legend>' + esc(label) + '</legend>';
      rows.forEach(function (row, i) {
        rh += '<div class="sb-row">' + def.item.map(function (g) { return input(g, path + '.' + i + '.' + g.key, row[g.key]); }).join('') + '<button type="button" class="link" data-act="del-row" data-path="' + esc(path) + '" data-i="' + i + '">remove</button></div>';
      });
      if (rows.length < def.max) rh += '<button type="button" class="btn-ghost" data-act="add-row" data-path="' + esc(path) + '">+ Add</button>';
      return rh + '</fieldset>';
    }
    return h + '<input' + attr + ' value="' + esc(val) + '" maxlength="' + (def.max || 1000) + '">';
  }
  function blank(def) {
    if (def.type === 'bool') return false; if (def.type === 'list') return []; if (def.type === 'select') return def.def != null ? def.def : def.options[0];
    if (def.type === 'int') return def.def == null ? 0 : def.def; return def.def != null ? def.def : '';
  }
  function newElement(type) {
    var e = { id: rid(), type: type }; els[type].fields.forEach(function (f) { e[f.key] = blank(f); });
    if (type === 'row') e.columns = [{ span: 6, elements: [] }, { span: 6, elements: [] }];
    return e;
  }
  function newSection() { return { id: rid(), pad: 'medium', width: 'normal', width_px: 0, min_height: 0, align_y: 'top', stack_mobile: true, bg: '', text_color: '', bg_image: '', anchor: '', columns: [{ span: 12, elements: [] }] }; }

  var SEC_FIELDS = [
    { key: 'anchor', label: 'Anchor name (link to it with #name)', type: 'text', max: 60 }, { key: 'bg', label: 'Background color (#rrggbb)', type: 'text', max: 7 }, { key: 'text_color', label: 'Text color (#rrggbb)', type: 'text', max: 7 },
    { key: 'bg_image', label: 'Background image (https://)', type: 'text', max: 500 }, { key: 'pad', label: 'Padding', type: 'select', options: ['none', 'small', 'medium', 'large'] }, { key: 'width', label: 'Width', type: 'select', options: ['narrow', 'normal', 'wide', 'full'] },
    { key: 'width_px', label: 'Custom width in pixels (0 = use Width)', type: 'int', min: 0, max: 1600 }, { key: 'min_height', label: 'Minimum height in pixels', type: 'int', min: 0, max: 1200 }, { key: 'align_y', label: 'Vertical align', type: 'select', options: ['top', 'center', 'bottom'] },
    { key: 'stack_mobile', label: 'Stack columns on phones', type: 'bool' }, { key: 'hide_mobile', label: 'Hide on phones', type: 'bool' }, { key: 'hide_desktop', label: 'Hide on computers', type: 'bool' },
    { key: 'bg_video', label: 'Background video (https://, .mp4 or .webm, plays muted on a loop)', type: 'text', max: 500 }, { key: 'bg_video_opacity', label: 'Color laid over the video, in percent', type: 'int', min: 0, max: 100, def: 40 },
  ].concat(schema.common || []);

  function addSelect(cp, nested) {
    var keys = Object.keys(els).filter(function (k) { return !(nested && (k === 'row' || k === 'saved')); });
    return '<div class="sb-add"><select data-addsel="' + cp + '">' + keys.map(function (k) { return '<option value="' + k + '">' + esc(els[k].label) + '</option>'; }).join('') + '</select> <button type="button" class="btn-ghost" data-act="el-add" data-p="' + cp + '">+ Add element</button></div>';
  }
  function elementHtml(e, p, nested) {
    var d = els[e.type]; if (!d) return '';
    var common = [{ key: 'hide_mobile', label: 'Hide on phones', type: 'bool' }, { key: 'hide_desktop', label: 'Hide on computers', type: 'bool' }].concat(schema.common || []);
    var inner = '';
    if (e.type === 'row') {
      inner = '<div class="sb-nested">' + (e.columns || []).map(function (c, ci) {
        var cp = p + '.columns.' + ci;
        return '<div class="sb-col sb-ncol" data-cp="' + cp + '" data-nested="1"><div class="sb-col-head">Inner column ' + (ci + 1) + ' <label>width <input type="number" min="1" max="12" data-path="' + cp + '.span" data-type="int" value="' + esc(c.span) + '"></label>' + (e.columns.length > 1 ? ' <button type="button" class="link" data-act="col-del" data-p="' + cp + '">remove</button>' : '') + '</div>' +
          (c.elements || []).map(function (x, xi) { return elementHtml(x, cp + '.elements.' + xi, true); }).join('') + addSelect(cp, true) + '</div>';
      }).join('') + ((e.columns || []).length < 4 ? '<button type="button" class="btn-ghost" data-act="col-add" data-p="' + p + '">+ Add inner column</button>' : '') + '</div>';
    }
    return '<details class="sb-el" data-ep="' + p + '"' + (e.type === 'row' ? ' open' : '') + '><summary><strong>' + esc(d.label) + '</strong> <span class="note">' + esc(String(e.text || e.label || e.question || e.alt || '').slice(0, 50)) + '</span>' +
      ' <span class="sb-ctl"><button type="button" class="link" data-act="el-up" data-p="' + p + '">up</button> <button type="button" class="link" data-act="el-down" data-p="' + p + '">down</button> <button type="button" class="link" data-act="el-del" data-p="' + p + '">delete</button></span></summary>' +
      d.fields.concat(common).map(function (f) { return input(f, p + '.' + f.key, e[f.key]); }).join('') + inner + '</details>';
  }
  function sectionHtml(s, base, i, n) {
    var p = base + '.' + i;
    var h = '<div class="sb-sec" data-sp="' + p + '"><div class="sb-sec-head" draggable="true" data-sech="' + p + '"><strong>Section ' + (i + 1) + '</strong> <span class="note">drag to move</span> <span class="sb-ctl">' +
      '<button type="button" class="link" data-act="sec-up" data-p="' + p + '">up</button> <button type="button" class="link" data-act="sec-down" data-p="' + p + '">down</button> <button type="button" class="link" data-act="sec-dup" data-p="' + p + '">copy</button> <button type="button" class="link" data-act="sec-del" data-p="' + p + '">delete</button></span></div>' +
      '<details><summary>Section settings</summary><div class="sb-grid">' + SEC_FIELDS.map(function (f) { return input(f, p + '.' + f.key, s[f.key]); }).join('') + '</div></details><div class="sb-cols">';
    s.columns.forEach(function (c, ci) {
      var cp = p + '.columns.' + ci;
      h += '<div class="sb-col" data-cp="' + cp + '"><div class="sb-col-head">Column ' + (ci + 1) + ' <label>width <input type="number" min="1" max="12" data-path="' + cp + '.span" data-type="int" value="' + esc(c.span) + '"></label> <label>max px <input type="number" min="0" max="1600" data-path="' + cp + '.max_width" data-type="int" value="' + esc(c.max_width || 0) + '"></label>' + (s.columns.length > 1 ? ' <button type="button" class="link" data-act="col-del" data-p="' + cp + '">remove</button>' : '') + '</div>';
      c.elements.forEach(function (e, ei) { h += elementHtml(e, cp + '.elements.' + ei); });
      h += addSelect(cp, false) + '</div>';
    });
    h += '</div>' + (s.columns.length < 4 ? '<button type="button" class="btn-ghost" data-act="col-add" data-p="' + p + '">+ Add column</button>' : '') + '</div>';
    return h;
  }
  function render() {
    var h = '<h3>Page content</h3>';
    state.sections.forEach(function (s, i) { h += sectionHtml(s, 'sections', i, state.sections.length); });
    h += '<button type="button" class="btn" data-act="sec-add" data-p="sections">+ Add section</button>';
    h += '<div class="sb-zone" data-newsec="sections" style="border:2px dashed #8886;padding:12px;margin:8px 0;text-align:center">Drop an element here to start a new section for it. The section and column are made for you.</div>';
    h += '<div class="sb-palette"><strong>Drag an element onto the page:</strong> ' + Object.keys(els).map(function (k) { return '<span class="chip" draggable="true" data-new-type="' + k + '" style="cursor:grab;margin:2px;display:inline-block">' + esc(els[k].label) + '</span>'; }).join('') + '</div>';
    h += '<details class="sb-panel"><summary><strong>Popup on entry</strong></summary><div class="sb-grid">' +
      input({ key: 'enabled', label: 'Show a popup', type: 'bool' }, 'popup.enabled', state.popup.enabled) +
      input({ key: 'trigger', label: 'When', type: 'select', options: ['load', 'delay', 'exit'] }, 'popup.trigger', state.popup.trigger) +
      input({ key: 'delay_s', label: 'Seconds to wait (when = delay)', type: 'int', min: 0, max: 120 }, 'popup.delay_s', state.popup.delay_s) +
      input({ key: 'once', label: 'Only once per visitor', type: 'bool' }, 'popup.once', state.popup.once) + '</div>';
    state.popup.sections.forEach(function (s, i) { h += sectionHtml(s, 'popup.sections', i, state.popup.sections.length); });
    if (state.popup.sections.length < 3) h += '<button type="button" class="btn-ghost" data-act="sec-add" data-p="popup.sections">+ Add popup section</button>';
    h += '</details>';
    h += '<details class="sb-panel"><summary><strong>Search and sharing (SEO)</strong></summary><div class="sb-grid">' +
      input({ key: 'title', label: 'Search title', type: 'text', max: 120 }, 'seo.title', state.seo.title) +
      input({ key: 'description', label: 'Search description', type: 'text', max: 320 }, 'seo.description', state.seo.description) +
      input({ key: 'canonical', label: 'Canonical address (https://)', type: 'text', max: 500 }, 'seo.canonical', state.seo.canonical) +
      input({ key: 'og_image', label: 'Share image (https://)', type: 'text', max: 500 }, 'seo.og_image', state.seo.og_image) +
      input({ key: 'schema', label: 'Schema markup for this page (JSON-LD, an object with an @type)', type: 'area', max: 8000 }, 'seo.schema', state.seo.schema) +
      input({ key: 'noindex', label: 'Ask search engines not to list this page', type: 'bool' }, 'seo.noindex', state.seo.noindex) + '</div>';
    h += '<fieldset class="sb-list"><legend>Custom meta tags</legend>';
    state.seo.meta_tags.forEach(function (m, i) { h += '<div class="sb-row">' + input({ key: 'name', label: 'Name', type: 'text', max: 40 }, 'seo.meta_tags.' + i + '.name', m.name) + input({ key: 'content', label: 'Content', type: 'text', max: 300 }, 'seo.meta_tags.' + i + '.content', m.content) + '<button type="button" class="link" data-act="del-row" data-path="seo.meta_tags" data-i="' + i + '">remove</button></div>'; });
    if (state.seo.meta_tags.length < 12) h += '<button type="button" class="btn-ghost" data-act="add-row" data-path="seo.meta_tags">+ Add meta tag</button>';
    h += '</fieldset></details>';
    h += '<details class="sb-panel"><summary><strong>Custom code</strong></summary>' + input({ key: 'css', label: 'Custom CSS for this page', type: 'area', max: 20000 }, 'css', state.css) +
      (isAdmin ? '<p class="note">Tracking code runs on the live page. Only paste code from a service you trust.</p>' + input({ key: 'head_code', label: 'Tracking code for the top of this page', type: 'area', max: 20000 }, 'head_code', state.head_code) : '<p class="note">Only an owner or admin can add tracking code.</p>') + '</details>';
    root.innerHTML = h;
    outline();
  }
  function outline() {
    var lv = [];
    function walk(secs) { (secs || []).forEach(function (s) { s.columns.forEach(function (c) { c.elements.forEach(function (e) { if (e.type === 'heading') lv.push(Number(e.level) || 2); }); }); }); }
    walk(state.sections);
    var msgs = [], h1 = lv.filter(function (x) { return x === 1; }).length;
    if (!h1) msgs.push('No H1 heading.'); if (h1 > 1) msgs.push(h1 + ' H1 headings: use one.');
    for (var i = 1; i < lv.length; i++) if (lv[i] > lv[i - 1] + 1) { msgs.push('H' + lv[i - 1] + ' is followed by H' + lv[i] + '.'); break; }
    var box = document.getElementById('sb-outline'); if (box) box.textContent = msgs.length ? 'Heading check: ' + msgs.join(' ') : 'Heading check: looks good.';
  }

  function move(list, i, d) { var j = i + d; if (j < 0 || j >= list.length) return; var t = list[i]; list[i] = list[j]; list[j] = t; }
  function parent(p) { var ks = p.split('.'); var idx = Number(ks.pop()); return { list: get(ks.join('.')), idx: idx }; }
  root.addEventListener('click', function (ev) {
    var b = ev.target.closest('[data-act]'); if (!b) return;
    var a = b.getAttribute('data-act'), p = b.getAttribute('data-p'), done = true;
    if (a === 'sec-add') get(p).push(newSection());
    else if (a === 'sec-del') { var s = parent(p); if (confirm('Delete this section?')) s.list.splice(s.idx, 1); }
    else if (a === 'sec-up' || a === 'sec-down') { var q = parent(p); move(q.list, q.idx, a === 'sec-up' ? -1 : 1); }
    else if (a === 'sec-dup') { var d = parent(p); var cp = JSON.parse(JSON.stringify(d.list[d.idx])); cp.id = rid(); (function renew(cols) { cols.forEach(function (c) { c.elements.forEach(function (e) { e.id = rid(); if (e.type === 'row') renew(e.columns || []); }); }); })(cp.columns); d.list.splice(d.idx + 1, 0, cp); }
    else if (a === 'col-add') { var tgt = get(p); (tgt.columns = tgt.columns || []).push({ span: 6, elements: [] }); }
    else if (a === 'col-del') { var c = parent(p); c.list.splice(c.idx, 1); }
    else if (a === 'el-add') { var sel = root.querySelector('[data-addsel="' + p + '"]'); get(p).elements.push(newElement(sel.value)); }
    else if (a === 'el-del') { var e = parent(p); e.list.splice(e.idx, 1); }
    else if (a === 'el-up' || a === 'el-down') { var m = parent(p); move(m.list, m.idx, a === 'el-up' ? -1 : 1); }
    else if (a === 'add-row') { var path = b.getAttribute('data-path'); var list = get(path); if (!Array.isArray(list)) { set(path, []); list = get(path); } list.push(rowFor(path)); }
    else if (a === 'del-row') get(b.getAttribute('data-path')).splice(Number(b.getAttribute('data-i')), 1);
    else done = false;
    if (done) { ev.preventDefault(); render(); }
  });
  function rowFor(path) {
    if (path === 'seo.meta_tags') return { name: '', content: '' };
    var m = /elements\.(\d+)\.(\w+)$/.exec(path); var el = get(path.replace(/\.\w+$/, '')); var f = els[el.type].fields.filter(function (x) { return x.key === m[2]; })[0];
    var r = {}; f.item.forEach(function (g) { r[g.key] = blank(g); }); return r;
  }
  root.addEventListener('input', function (ev) {
    var t = ev.target, path = t.getAttribute && t.getAttribute('data-path'); if (!path) return;
    var type = t.getAttribute('data-type');
    set(path, type === 'bool' ? t.checked : type === 'int' ? (t.value === '' ? '' : Number(t.value)) : t.value);
    if (/\.level$/.test(path) || /\.text$/.test(path)) outline();
  });
  root.addEventListener('change', function (ev) { var t = ev.target; if (t.getAttribute && t.getAttribute('data-type') === 'bool' && /^popup\.enabled$/.test(t.getAttribute('data-path'))) { /* nothing to redraw */ } });

  // Drag and drop: move an element between columns (also the columns inside a nested row), move a section, or drop a new element from the palette.
  // Dropping on the zone under the last section builds a section and a column around it. Every move works on `state`, then the page is redrawn;
  // the up and down buttons stay for keyboard use.
  var drag = null;
  // An element can be dragged only by its title bar, so text inside its fields can still be selected with the mouse.
  function armDrag(ev, on) { var sm = ev.target.closest && ev.target.closest('summary'); var det = sm && sm.parentNode; if (det && det.hasAttribute('data-ep') && !(ev.target.closest('button'))) det.draggable = on; }
  root.addEventListener('mousedown', function (ev) { armDrag(ev, true); });
  root.addEventListener('touchstart', function (ev) { armDrag(ev, true); }, { passive: true });
  root.addEventListener('mouseup', function (ev) { armDrag(ev, false); });
  function clearDrop() { Array.prototype.forEach.call(root.querySelectorAll('.sb-drop'), function (n) { n.classList.remove('sb-drop'); }); }
  function pathParts(p) { var ks = p.split('.'); var idx = Number(ks.pop()); return { listPath: ks.join('.'), idx: idx }; }
  root.addEventListener('dragstart', function (ev) {
    var t = ev.target;
    if (!t || !t.hasAttribute) return;
    if (t.hasAttribute('data-ep')) drag = { kind: 'el', path: t.getAttribute('data-ep') };
    else if (t.hasAttribute('data-sech')) drag = { kind: 'sec', path: t.getAttribute('data-sech') };
    else if (t.hasAttribute('data-new-type')) drag = { kind: 'new', type: t.getAttribute('data-new-type') };
    else return;
    ev.stopPropagation();
    try { ev.dataTransfer.setData('text/plain', drag.kind); ev.dataTransfer.effectAllowed = 'move'; } catch (e) { /* some browsers need data to start a drag */ }
    t.classList.add('sb-dragging');
  });
  root.addEventListener('dragend', function () { drag = null; clearDrop(); Array.prototype.forEach.call(root.querySelectorAll('[data-ep]'), function (n) { n.draggable = false; }); Array.prototype.forEach.call(root.querySelectorAll('.sb-dragging'), function (n) { n.classList.remove('sb-dragging'); }); });
  function targetOf(ev) {
    if (!drag) return null;
    if (drag.kind === 'sec') { var s = ev.target.closest && ev.target.closest('[data-sp]'); return s ? { node: s, kind: 'sec', path: s.getAttribute('data-sp') } : null; }
    var z = ev.target.closest && ev.target.closest('[data-newsec]'); if (z) return { node: z, kind: 'newsec' };
    var col = ev.target.closest && ev.target.closest('[data-cp]'); if (!col) return null;
    var el = ev.target.closest && ev.target.closest('[data-ep]');
    while (el && el.parentNode !== col) el = el.parentNode && el.parentNode.closest ? el.parentNode.closest('[data-ep]') : null;
    var t = { node: col, kind: 'col', cp: col.getAttribute('data-cp'), nested: col.hasAttribute('data-nested') };
    if (el) { t.before = el; t.ep = el.getAttribute('data-ep'); t.y = ev.clientY; }
    return t;
  }
  root.addEventListener('dragover', function (ev) { var t = targetOf(ev); if (!t) return; ev.preventDefault(); clearDrop(); t.node.classList.add('sb-drop'); });
  root.addEventListener('drop', function (ev) {
    var t = targetOf(ev); if (!t || !drag) return;
    ev.preventDefault(); ev.stopPropagation();
    var d = drag; drag = null; clearDrop();
    if (d.kind === 'sec') {
      if (t.kind !== 'sec' || t.path === d.path) return;
      var a = pathParts(d.path), b = pathParts(t.path), srcList = get(a.listPath), dstList = get(b.listPath);
      var item = srcList[a.idx], dstIdx = b.idx;
      srcList.splice(a.idx, 1); if (srcList === dstList && a.idx < dstIdx) dstIdx -= 1;
      dstList.splice(dstIdx, 0, item); render(); return;
    }
    var moving, srcInfo = null;
    if (d.kind === 'new') moving = newElement(d.type);
    else { srcInfo = pathParts(d.path); moving = get(srcInfo.listPath)[srcInfo.idx]; }
    if (!moving) return;
    var nested = t.kind === 'col' && t.nested;
    if (nested && (moving.type === 'row' || moving.type === 'saved')) { window.alert('Nested columns cannot hold another row of columns or a saved section.'); return; }
    if (srcInfo && t.kind === 'col' && (t.cp + '.').indexOf(d.path + '.') === 0) return; // not into itself
    var destList, destIdx;
    if (t.kind === 'newsec') { var sec = newSection(); state.sections.push(sec); destList = sec.columns[0].elements; destIdx = 0; }
    else {
      destList = get(t.cp).elements; destIdx = destList.length;
      if (t.before) { var bp = pathParts(t.ep); var r = t.before.getBoundingClientRect(); destIdx = bp.idx + (t.y > r.top + r.height / 2 ? 1 : 0); }
    }
    if (srcInfo) { var from = get(srcInfo.listPath); from.splice(srcInfo.idx, 1); if (from === destList && srcInfo.idx < destIdx) destIdx -= 1; }
    destList.splice(destIdx, 0, moving); render();
  });

  form.addEventListener('submit', function () { out.value = JSON.stringify(state); });
  window.__sbSnapshot = function () { return JSON.stringify(state); }; // read by public/sites-w53.js for the timed auto-save
  var frame = document.getElementById('sb-preview'), refresh = document.getElementById('sb-refresh');
  if (refresh && frame) refresh.addEventListener('click', function () { frame.src = frame.getAttribute('data-src') + '&t=' + Date.now(); });
  if (frame) frame.src = frame.getAttribute('data-src');
  render();
})();
