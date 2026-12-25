// W1.4 pages: the import file picker (puts the file's text in the box) and the tick-all box over the custom field list.
// The server checks everything again.
(function () {
  var pick = document.querySelector('[data-imp-file]');
  if (pick) {
    pick.addEventListener('change', function () {
      var f = pick.files && pick.files[0];
      if (!f) return;
      if (f.size > 1500000) { window.alert('That file is over 1.5 MB. Split it and import the parts.'); pick.value = ''; return; }
      var r = new FileReader();
      r.onload = function () {
        var box = document.querySelector('[data-imp-text]'); var name = document.querySelector('[data-imp-filename]');
        if (box) box.value = String(r.result || '');
        if (name) name.value = f.name;
      };
      r.readAsText(f);
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll('input[data-tick-all^="["]'), function (all) {
    all.addEventListener('change', function () {
      Array.prototype.forEach.call(document.querySelectorAll(all.getAttribute('data-tick-all')), function (box) { box.checked = all.checked; });
    });
  });
})();
