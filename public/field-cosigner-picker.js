// Proposal builder, co-signer card (Roofr RX-w8-01). Typing searches this project's contacts (2+ characters, debounced);
// picking one fills the name and email and sets the contact id. Editing the name or email by hand ends the link.
// Results are drawn with textContent only, never HTML from a contact name.
(function () {
  var root = document.querySelector('[data-cosigner]');
  if (!root) return;
  var input = root.querySelector('.cs-q'), list = root.querySelector('.jc-results');
  var idInput = root.querySelector('input[name=cosigner_contact_id]');
  var nameInput = root.querySelector('input[name=cosigner_name]'), emailInput = root.querySelector('input[name=cosigner_email]');
  if (!input || !list || !idInput) return;
  var timer = null, seq = 0;
  function clearList() { while (list.firstChild) list.removeChild(list.firstChild); list.hidden = true; }
  function fire(el) { el.dispatchEvent(new Event('input', { bubbles: true })); }
  function pick(c) {
    idInput.value = String(c.id);
    if (nameInput) nameInput.value = c.name || '';
    if (emailInput) emailInput.value = c.email || '';
    input.value = '';
    clearList();
    if (nameInput) fire(nameInput); // lets the auto-save notice the change
  }
  function render(items) {
    clearList();
    var li, b;
    if (!items.length) { li = document.createElement('li'); li.className = 'note'; li.textContent = 'No matching contact. Create one below.'; list.appendChild(li); list.hidden = false; return; }
    items.forEach(function (c) {
      li = document.createElement('li'); b = document.createElement('button');
      b.type = 'button'; b.className = 'link';
      b.textContent = [c.name, c.company, c.phone, c.email].filter(Boolean).join(' · ');
      b.addEventListener('click', function () { pick(c); });
      li.appendChild(b); list.appendChild(li);
    });
    list.hidden = false;
  }
  function run() {
    var q = String(input.value || '').trim().slice(0, 80);
    if (q.length < 2) { clearList(); return; }
    var mine = ++seq;
    fetch(root.getAttribute('data-search') + '&cosigner_search=' + encodeURIComponent(q), { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : { extra: { cosigner_matches: [] } }; })
      .then(function (j) { if (mine === seq) render((j.extra && j.extra.cosigner_matches) || []); })
      .catch(function () { if (mine === seq) render([]); });
  }
  input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(run, 250); });
  [nameInput, emailInput].forEach(function (el) { if (el) el.addEventListener('input', function (e) { if (e.isTrusted) idInput.value = ''; }); });
})();
