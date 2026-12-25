// W5.1 GHL-698: drag a question to a new place in the builder. The page sends the new order of question keys to the same /crm/forms action the
// API uses (reorder-questions); the server checks that every question is named once and that no condition now points at a later question.
(function () {
  var list = document.querySelector('ol[data-w51-reorder]');
  var form = document.getElementById('w51-reorder-form');
  if (!list || !form) return;
  var dragging = null;
  list.addEventListener('dragstart', function (e) { var li = e.target.closest('li[data-w51-key]'); if (!li) return; dragging = li; li.classList.add('dragging'); try { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', li.getAttribute('data-w51-key')); } catch (x) {} });
  list.addEventListener('dragend', function () { if (dragging) dragging.classList.remove('dragging'); list.querySelectorAll('.drop-target').forEach(function (n) { n.classList.remove('drop-target'); }); dragging = null; });
  list.addEventListener('dragover', function (e) { if (!dragging) return; e.preventDefault(); var li = e.target.closest('li[data-w51-key]'); list.querySelectorAll('.drop-target').forEach(function (n) { n.classList.remove('drop-target'); }); if (li && li !== dragging) li.classList.add('drop-target'); });
  list.addEventListener('drop', function (e) {
    if (!dragging) return; e.preventDefault();
    var over = e.target.closest('li[data-w51-key]'); if (!over || over === dragging) return;
    var rect = over.getBoundingClientRect(); var after = e.clientY > rect.top + rect.height / 2;
    list.insertBefore(dragging, after ? over.nextSibling : over);
    var keys = Array.prototype.map.call(list.querySelectorAll('li[data-w51-key]'), function (n) { return n.getAttribute('data-w51-key'); });
    form.elements.order.value = keys.join(',');
    form.submit();
  });
})();
