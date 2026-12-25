// 266 (GHL-108): shows or hides custom fields that depend on another field's value, and disables the hidden inputs so
// the browser does not require them. The server decides again on save (src/crm/field-rules.js); this is only the display.
(function () {
  function init(root) {
    var rows = Array.prototype.slice.call(root.querySelectorAll('.cf-row[data-cf-key]'));
    function rowOf(key) { return rows.filter(function (r) { return r.getAttribute('data-cf-key') === key; })[0]; }
    function valueOf(row) {
      var box = row.querySelector('input[type=checkbox]');
      if (box) return box.checked ? '1' : '0';
      var el = row.querySelector('select, textarea, input');
      return el ? el.value : '';
    }
    // W1.4: a row may carry data-cf-rules = {own, mode, folder, fmode}: several conditions joined by and / or, plus its folder's rule.
    function holds(list, mode, depth) {
      var judged = [];
      list.forEach(function (r) {
        var parent = rowOf(r.field);
        if (!parent) return;
        judged.push(depth <= 20 && visible(parent, depth + 1) && valueOf(parent) === String(r.value));
      });
      if (!judged.length) return true;
      return mode === 'or' ? judged.some(Boolean) : judged.every(Boolean);
    }
    function visible(row, depth) {
      var raw = row.getAttribute('data-cf-rules');
      if (raw) {
        var d; try { d = JSON.parse(raw); } catch (e) { d = null; }
        if (d) return (!d.own.length || holds(d.own, d.mode, depth)) && (!d.folder.length || holds(d.folder, d.fmode, depth));
      }
      var ctl = row.getAttribute('data-show-field');
      if (!ctl) return true;
      var parent = rowOf(ctl);
      if (!parent) return true;
      if (depth > 20 || !visible(parent, depth + 1)) return false;
      return valueOf(parent) === row.getAttribute('data-show-value');
    }
    function run() {
      rows.forEach(function (row) {
        var show = visible(row, 0);
        row.hidden = !show;
        Array.prototype.forEach.call(row.querySelectorAll('input, select, textarea'), function (el) { el.disabled = !show; });
      });
    }
    root.addEventListener('change', run);
    run();
  }
  Array.prototype.forEach.call(document.querySelectorAll('.cf-row[data-show-field], .cf-row[data-cf-rules]'), function (r) {
    if (!r.parentNode.__cfRules) { r.parentNode.__cfRules = true; init(r.parentNode); }
  });
})();
