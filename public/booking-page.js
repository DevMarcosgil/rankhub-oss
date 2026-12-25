// W3.1 public booking page. (1) Keeps what a visitor typed in the details block while they move between days (the day links reload the page), so
// "form first" pages do not lose it. Kept in this tab's sessionStorage only, never sent anywhere, dropped once the booking is made.
// (2) Inside an embedding iframe, tells the parent page its own height (a number, nothing else) so the frame can fit.
(function () {
  var root = document.querySelector('[data-bk]');
  if (!root) return;
  var token = root.getAttribute('data-bk') || 'x';
  var key = 'rhbk:' + token;
  var store = null;
  try { store = window.sessionStorage; } catch (e) { store = null; }
  var fields = root.querySelectorAll('[data-keep]');
  var saved = {};
  if (store) { try { saved = JSON.parse(store.getItem(key) || '{}') || {}; } catch (e) { saved = {}; } }
  fields.forEach(function (el) {
    var name = el.getAttribute('name');
    if (!name) return;
    if (el.type === 'checkbox') { if (saved[name] === '1' && !el.checked) el.checked = true; }
    else if (!el.value && typeof saved[name] === 'string') el.value = saved[name];
    el.addEventListener('input', save);
    el.addEventListener('change', save);
  });
  function save() {
    if (!store) return;
    var out = {};
    fields.forEach(function (el) { var n = el.getAttribute('name'); if (n) out[n] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : el.value; });
    try { store.setItem(key, JSON.stringify(out)); } catch (e) { /* storage full or blocked: the page still works */ }
  }
  var receipt = root.getAttribute('data-receipt') === '1';
  if (receipt && store) { try { store.removeItem(key); } catch (e) { /* ignore */ } }
  if (window.parent && window.parent !== window) {
    var send = function () { try { window.parent.postMessage({ rhBookingHeight: Math.ceil(document.documentElement.scrollHeight) }, '*'); } catch (e) { /* ignore */ } };
    window.addEventListener('load', send);
    if (window.ResizeObserver) new ResizeObserver(send).observe(document.documentElement);
  }
})();
