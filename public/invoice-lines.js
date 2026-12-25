// public/invoice-lines.js — Roofr re-audit row RF-11 (lane D, 2026-10-30): the invoice item grid on the Payments
// editor (views/tools/crm-payments-roofr-d.ejs). Plain script: RankHubInvoiceLines holds the pure helpers
// (test/crm.invoice-lines.pure.test.js runs them in a vm); with a document present it wires the grid: live line
// totals, Add row, catalog search that adds a filled row, Delete selected with a confirm in our own words, and the
// memo/footer character counters. Results are built with textContent only, never innerHTML. Every form still posts
// without this script; it only saves typing.
(function (root) {
  'use strict';
  function roundDiv(n, d) { return (n * 2n + d) / (2n * d); } // half up on non-negative BigInt
  function cents(text) {
    var s = String(text == null ? '' : text).replace(/[$,\s]/g, '');
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    var p = s.split('.'); var frac = (p[1] || '') + '00';
    return BigInt(p[0]) * 100n + BigInt(frac.slice(0, 2));
  }
  function centi(text) { // quantity in hundredths
    var s = String(text == null ? '' : text).trim();
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    var p = s.split('.'); var frac = (p[1] || '') + '00';
    var c = BigInt(p[0]) * 100n + BigInt(frac.slice(0, 2));
    return c > 0n ? c : null;
  }
  function bp(text) {
    var s = String(text == null ? '' : text).trim().replace(/%$/, '');
    if (s === '') return 0n;
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
    return BigInt(Math.round(Number(s) * 100));
  }
  // The same rule as src/crm/invoice-lines.js lineSubtotal: integers in, cents out (as a Number for display), null when a cell is not a number.
  function subtotalCents(row, profitType) {
    var c = cents(row.cost); var q = centi(row.qty); var b = bp(row.profit);
    if (c == null || q == null || b == null) return null;
    if (profitType === 'markup') return Number(roundDiv(c * q * (10000n + b), 100n * 10000n));
    if (b >= 10000n) return null;
    return Number(roundDiv(c * q * 10000n, 100n * (10000n - b)));
  }
  function legacyCents(row) { // a line with no cost: unit price x qty
    var p = cents(row.price); var q = centi(row.qty);
    if (p == null || q == null) return null;
    return Number(roundDiv(p * q, 100n));
  }
  function money(c) { return '$' + (Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function dollars(c) { return c == null ? '' : (Number(c) / 100).toFixed(2); }
  function confirmText(n) { return n === 1 ? 'Remove the selected item from this invoice? It cannot be brought back.' : 'Remove the ' + n + ' selected items from this invoice? They cannot be brought back.'; }
  function searchUrl(base, q) { var u = String(base); return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'q=' + encodeURIComponent(String(q || '').slice(0, 60)); }
  function pickValues(item) {
    var it = item || {};
    return { name: String(it.name || '').slice(0, 500), cost: dollars(it.cost_cents), profit: it.source === 'crm' ? '0' : '', catalog: it.ref != null ? String(it.ref) : '', source: it.source === 'field' || it.source === 'crm' ? it.source : '' };
  }
  function itemLabel(item) {
    var price = item.cost_cents == null ? 'no cost yet' : (item.source === 'crm' ? 'list price ' : 'cost ') + money(item.cost_cents) + '/' + (item.unit || 'each');
    return (item.source === 'crm' ? 'CRM product' : 'Field catalog') + ' · ' + price + (item.note ? ' · ' + item.note : '');
  }
  function counterText(len, max) { return len.toLocaleString('en-US') + ' / ' + max.toLocaleString('en-US'); }
  root.RankHubInvoiceLines = { subtotalCents: subtotalCents, legacyCents: legacyCents, cents: cents, centi: centi, bp: bp, confirmText: confirmText, pickValues: pickValues, itemLabel: itemLabel, searchUrl: searchUrl, counterText: counterText, money: money };
  if (!root.document) return;
  var doc = root.document;

  function renumber(grid) {
    var rows = grid.querySelectorAll('tr.il-row');
    for (var i = 0; i < rows.length; i++) {
      rows[i].setAttribute('data-row', String(i));
      var inputs = rows[i].querySelectorAll('input');
      for (var j = 0; j < inputs.length; j++) {
        var m = /^(line_[a-z]+_)\d*$/.exec(inputs[j].name || '');
        if (m) inputs[j].name = m[1] + i;
      }
    }
  }
  function refresh(row, profitType) {
    var get = function (cls) { var el = row.querySelector('.' + cls); return el ? el.value : ''; };
    var cell = row.querySelector('.il-total');
    if (!cell) return;
    var costText = get('il-cost');
    var c = costText.trim() === '' ? legacyCents({ price: get('il-price'), qty: get('il-qty') }) : subtotalCents({ cost: costText, qty: get('il-qty'), profit: get('il-profit') }, profitType);
    cell.textContent = c == null ? '—' : money(c);
    cell.setAttribute('data-cents', c == null ? '' : String(c));
  }
  function addRow(grid, values) {
    var tpl = grid.querySelector('template.il-template');
    var body = grid.querySelector('tbody.il-rows');
    if (!tpl || !body) return null;
    var empty = body.querySelector('tr.il-empty');
    if (empty) empty.parentNode.removeChild(empty);
    var frag = doc.importNode(tpl.content, true);
    var row = frag.querySelector('tr.il-row');
    body.appendChild(frag);
    if (values) {
      var set = function (cls, v) { var el = row.querySelector('.' + cls); if (el) el.value = v; };
      set('il-name', values.name); set('il-cost', values.cost); set('il-profit', values.profit); set('il-catalog', values.catalog); set('il-source', values.source);
    }
    renumber(grid);
    refresh(row, grid.getAttribute('data-profit'));
    var name = row.querySelector('.il-name');
    if (name && !values) name.focus();
    return row;
  }
  function wireGrid(grid) {
    var profitType = grid.getAttribute('data-profit') || 'margin';
    grid.addEventListener('input', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('tr.il-row') : null;
      if (row) refresh(row, profitType);
    });
    var add = grid.querySelector('.il-add');
    if (add) add.addEventListener('click', function () { addRow(grid, null); });
    var all = grid.querySelector('.il-all');
    if (all) all.addEventListener('change', function () {
      var picks = grid.querySelectorAll('.il-pick');
      for (var i = 0; i < picks.length; i++) picks[i].checked = all.checked;
    });
    var remove = grid.querySelector('.il-remove');
    if (remove) remove.addEventListener('click', function () {
      var rows = grid.querySelectorAll('tr.il-row'); var chosen = [];
      for (var i = 0; i < rows.length; i++) { var p = rows[i].querySelector('.il-pick'); if (p && p.checked) chosen.push(rows[i]); }
      if (!chosen.length) { root.alert('Tick the items to remove first.'); return; }
      if (!root.confirm(confirmText(chosen.length))) return;
      for (var k = 0; k < chosen.length; k++) {
        var del = chosen[k].querySelector('.il-del'); var id = chosen[k].querySelector('input[name^="line_id_"]');
        if (id && id.value) { if (del) del.value = '1'; chosen[k].style.display = 'none'; var name = chosen[k].querySelector('.il-name'); if (name) name.required = false; }
        else chosen[k].parentNode.removeChild(chosen[k]);
      }
      renumber(grid);
      grid.submit();
    });
    var rows = grid.querySelectorAll('tr.il-row');
    for (var r = 0; r < rows.length; r++) refresh(rows[r], profitType);
  }
  function wireSearch(box) {
    var grid = doc.getElementById(box.getAttribute('data-grid') || '');
    var input = box.querySelector('.il-q'); var list = box.querySelector('.il-results');
    if (!grid || !input || !list) return;
    var timer = null; var seq = 0;
    function render(items) {
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!items.length) { var li = doc.createElement('li'); li.className = 'muted'; li.textContent = 'No catalog item matches.'; list.appendChild(li); return; }
      items.forEach(function (item) {
        var li = doc.createElement('li'); var b = doc.createElement('button'); b.type = 'button'; b.className = 'link';
        b.textContent = item.name; b.addEventListener('click', function () { addRow(grid, pickValues(item)); input.value = ''; while (list.firstChild) list.removeChild(list.firstChild); });
        var s = doc.createElement('small'); s.className = 'muted'; s.textContent = ' ' + itemLabel(item);
        li.appendChild(b); li.appendChild(s); list.appendChild(li);
      });
    }
    function run() {
      var q = input.value.trim(); var mine = ++seq;
      if (!q) { while (list.firstChild) list.removeChild(list.firstChild); return; }
      root.fetch(searchUrl(box.getAttribute('data-search'), q), { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : { items: [] }; })
        .then(function (j) { if (mine === seq) render((j && j.items) || []); })
        .catch(function () { if (mine === seq) render([]); });
    }
    input.addEventListener('input', function () { if (timer) root.clearTimeout(timer); timer = root.setTimeout(run, 180); });
  }
  function wireCounters() {
    var areas = doc.querySelectorAll('textarea.il-text');
    for (var i = 0; i < areas.length; i++) (function (ta) {
      var label = ta.closest ? ta.closest('label') : null; var out = label ? label.querySelector('.il-count') : null;
      if (!out) return;
      var max = Number(ta.getAttribute('maxlength')) || 2000;
      var upd = function () { out.textContent = counterText(ta.value.length, max); };
      ta.addEventListener('input', upd); upd();
    })(areas[i]);
  }
  function init() {
    var grids = doc.querySelectorAll('form.il-grid, form[id^="invoice-grid-"]');
    for (var i = 0; i < grids.length; i++) wireGrid(grids[i]);
    var boxes = doc.querySelectorAll('.il-search');
    for (var j = 0; j < boxes.length; j++) wireSearch(boxes[j]);
    wireCounters();
  }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init); else init();
})(typeof self !== 'undefined' ? self : this);
