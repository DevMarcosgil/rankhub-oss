// public/line-picker.js — Field quick wins (2026-10-07, A): the searchable line-item picker on the estimate and invoice
// editor (views/tools/crm-payments.ejs). Plain script: RankHubLinePicker holds the pure helpers (test/crm.line-picker.test.js
// runs them in a vm); with a document present it wires every .line-picker on the page. Results are built with
// textContent only, never innerHTML, so an item name is always text.
(function (root) {
  'use strict';
  var SOURCE_LABELS = { product: 'My product', pricelist: 'Price list', template: 'Template line', catalog: 'Catalog', spec: 'Spec sheet' };
  function dollars(cents) { return cents == null ? '' : (Number(cents) / 100).toFixed(2); }
  function fillValues(item) {
    var it = item || {};
    return {
      product_id: it.product_id != null ? String(it.product_id) : '', description: String(it.name || '').slice(0, 500), unit: String(it.unit || 'each'),
      unit_price: dollars(it.price_cents), price_required: it.price_cents == null, taxable: it.taxable !== 0,
    };
  }
  function searchUrl(base, q, cat) {
    var u = String(base);
    u += (u.indexOf('?') >= 0 ? '&' : '?') + 'q=' + encodeURIComponent(String(q || '').slice(0, 60));
    if (cat) u += '&cat=' + encodeURIComponent(cat);
    return u;
  }
  function labelOf(item) {
    var price = item.price_cents == null ? 'no price yet' : '$' + dollars(item.price_cents) + '/' + item.unit;
    return (SOURCE_LABELS[item.source] || item.source) + ' · ' + price;
  }
  root.RankHubLinePicker = { fillValues: fillValues, searchUrl: searchUrl, labelOf: labelOf, SOURCE_LABELS: SOURCE_LABELS };
  if (!root.document) return;
  var doc = root.document;

  function wire(box) {
    var form = doc.getElementById(box.getAttribute('data-form'));
    var input = box.querySelector('.lp-q'); var list = box.querySelector('.lp-results');
    if (!form || !input || !list) return;
    var cat = ''; var timer = null; var seq = 0;
    function clearFieldPick() { if (form.elements.field_catalog_id) form.elements.field_catalog_id.value = ''; }
    if (form.elements.product_id) form.elements.product_id.addEventListener('change', clearFieldPick);
    if (form.elements.price_id) form.elements.price_id.addEventListener('change', clearFieldPick);
    function pick(it) {
      var v = fillValues(it); var el = form.elements;
      if (el.product_id) el.product_id.value = v.product_id;
      if (el.price_id) el.price_id.value = '';
      if (el.field_catalog_id) el.field_catalog_id.value = it.source === 'catalog' ? String(it.ref) : '';
      if (el.description) el.description.value = v.description;
      if (el.unit && Array.prototype.some.call(el.unit.options, function (o) { return o.value === v.unit; })) el.unit.value = v.unit;
      if (el.unit_price) { el.unit_price.value = v.unit_price; el.unit_price.required = v.price_required; el.unit_price.placeholder = v.price_required ? 'type your price' : 'product price if empty'; }
      if (el.taxable) el.taxable.checked = v.taxable;
      if (el.save_product) el.save_product.checked = false;
      var next = v.price_required ? el.unit_price : el.quantity;
      if (next && next.focus) next.focus();
    }
    function render(items) {
      while (list.firstChild) list.removeChild(list.firstChild);
      if (!items.length) {
        var none = doc.createElement('li'); none.className = 'note';
        none.textContent = 'Nothing found. Type the line yourself below, and tick "Save to my products" to keep it.';
        list.appendChild(none); return;
      }
      items.forEach(function (it) {
        var li = doc.createElement('li'); var b = doc.createElement('button'); var name = doc.createElement('strong'); var meta = doc.createElement('span');
        b.type = 'button'; b.className = 'link lp-item';
        name.textContent = it.name; meta.className = 'note'; meta.textContent = ' ' + labelOf(it);
        b.appendChild(name); b.appendChild(meta);
        b.addEventListener('click', function () { pick(it); });
        li.appendChild(b); list.appendChild(li);
      });
    }
    function run() {
      var mine = ++seq;
      root.fetch(searchUrl(box.getAttribute('data-search'), input.value, cat), { credentials: 'same-origin', headers: { accept: 'application/json' } })
        .then(function (r) { return r.ok ? r.json() : { items: [] }; })
        .then(function (j) { if (mine === seq) render(j.items || []); })
        .catch(function () { if (mine === seq) render([]); });
    }
    input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(run, 200); });
    Array.prototype.forEach.call(box.querySelectorAll('.lp-chip'), function (chip) {
      chip.addEventListener('click', function () {
        cat = chip.getAttribute('data-cat') || '';
        Array.prototype.forEach.call(box.querySelectorAll('.lp-chip'), function (c) { c.setAttribute('aria-pressed', c === chip ? 'true' : 'false'); });
        run();
      });
    });
    run();
  }
  function init() { Array.prototype.forEach.call(doc.querySelectorAll('.line-picker'), wire); }
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', init); else init();
})(typeof self !== 'undefined' ? self : this);
