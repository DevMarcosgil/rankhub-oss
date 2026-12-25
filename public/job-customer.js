// Job page customer picker. Results are text only (textContent), never HTML from the contact name.
(function () {
  // The "Change" button beside the customer name opens the picker panel and focuses search.
  var opener = document.querySelector('[data-jc-open]');
  if (opener) opener.addEventListener('click', function () {
    var panel = document.getElementById('job-customer-edit');
    if (panel) { panel.open = true; panel.scrollIntoView({ block: 'nearest' }); }
    var q = document.querySelector('[data-job-customer] .jc-q');
    if (q) q.focus();
  });
  var root = document.querySelector('[data-job-customer]');
  if (!root) return;
  var input = root.querySelector('.jc-q');
  var list = root.querySelector('.jc-results');
  var idInput = root.querySelector('input[name=contact_id]');
  var nameInput = root.querySelector('input[name=customer_name]');
  var phoneInput = root.querySelector('input[name=customer_phone]');
  var emailInput = root.querySelector('input[name=customer_email]');
  if (!input || !list || !idInput) return;
  var timer = null;
  var seq = 0;
  function clearList() {
    while (list.firstChild) list.removeChild(list.firstChild);
    list.hidden = true;
  }
  function pick(c) {
    idInput.value = String(c.id);
    input.value = c.name || '';
    if (nameInput) nameInput.value = '';
    if (phoneInput) phoneInput.value = '';
    if (emailInput) emailInput.value = '';
    clearList();
  }
  function render(items) {
    clearList();
    if (!items.length) {
      var none = document.createElement('li');
      none.className = 'note';
      none.textContent = 'No matching customer. Add a new one below.';
      list.appendChild(none);
      list.hidden = false;
      return;
    }
    items.forEach(function (c) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'link';
      b.textContent = [c.name, c.company, c.phone, c.email].filter(Boolean).join(' · ');
      b.addEventListener('click', function () { pick(c); });
      li.appendChild(b);
      list.appendChild(li);
    });
    list.hidden = false;
  }
  function run() {
    var mine = ++seq;
    var url = root.getAttribute('data-search') + '&q=' + encodeURIComponent(String(input.value || '').slice(0, 80));
    fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : { extra: { customers: [] } }; })
      .then(function (j) { if (mine === seq) render((j.extra && j.extra.customers) || []); })
      .catch(function () { if (mine === seq) render([]); });
  }
  input.addEventListener('input', function () {
    idInput.value = '';
    clearTimeout(timer);
    timer = setTimeout(run, 200);
  });
  input.addEventListener('focus', function () { run(); });
  if (nameInput) nameInput.addEventListener('input', function () { if (String(nameInput.value || '').trim()) idInput.value = ''; });
})();
