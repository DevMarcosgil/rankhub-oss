// Roofr L3 (RX-w3-14): the New proposal job picker. Typing searches the server (debounced 300 ms, 2+ characters, up to 20
// jobs of this project) so a large account finds any job; with fewer characters the loaded list is filtered in the page.
// "New job" opens a small inline form that posts to the same page (action create-job) and then opens the new job.
(function () {
  'use strict';
  var input = document.getElementById('job-filter'), select = document.getElementById('job-pick'), note = document.getElementById('job-pick-note');
  if (!input || !select) return;
  var box = document.getElementById('job-new-box'), btn = document.getElementById('job-new-btn');
  var pid = (box && box.dataset.project) || new URLSearchParams(location.search).get('project') || '';
  var original = Array.prototype.slice.call(select.options).map(function (o) { return { value: o.value, text: o.textContent, selected: o.selected }; });
  var csrf = function () { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; };
  var timer = null, seq = 0;

  function fill(items) {
    select.innerHTML = '';
    items.forEach(function (it) { var o = document.createElement('option'); o.value = it.value; o.textContent = it.text; if (it.selected) o.selected = true; select.appendChild(o); });
  }
  function say(t) { if (note) note.textContent = t; }
  function localFilter(q) {
    fill(original);
    Array.prototype.forEach.call(select.options, function (o) { if (o.value) o.hidden = !!q && o.textContent.toLowerCase().indexOf(q) < 0; });
    say('');
  }
  function search(q) {
    var mine = ++seq;
    var url = '/field/proposals?format=json&project=' + encodeURIComponent(pid) + '&job_search=' + encodeURIComponent(q);
    fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (mine !== seq) return; // a newer search is in flight
        if (!res.ok) { say((res.d && (res.d.message || res.d.error)) || 'Search failed.'); return; }
        var rows = (res.d.extra && res.d.extra.job_matches) || [];
        var items = [{ value: '', text: rows.length ? 'Pick a job (' + rows.length + ' found)' : 'No job matches', selected: true }];
        rows.forEach(function (j) { items.push({ value: String(j.id), text: [j.job_code, j.customer_name, j.address, j.status].filter(Boolean).join(' · ') }); });
        fill(items);
        say(rows.length ? rows.length + (rows.length === 20 ? '+ jobs match. Type more to narrow.' : ' job(s) match.') : 'No job matches. Use New job to add one.');
      })
      .catch(function () { if (mine === seq) say('Search failed: no connection.'); });
  }
  input.addEventListener('input', function () {
    clearTimeout(timer);
    var q = input.value.trim();
    if (q.length < 2) { seq++; localFilter(q.toLowerCase()); return; }
    timer = setTimeout(function () { search(q); }, 300);
  });

  if (!box || !btn) return;
  var msg = document.getElementById('job-new-msg'), name = document.getElementById('job-new-name');
  function toggle(open) { box.hidden = !open; btn.setAttribute('aria-expanded', open ? 'true' : 'false'); if (open) { if (!name.value && input.value.trim()) name.value = input.value.trim(); name.focus(); } }
  btn.addEventListener('click', function () { toggle(box.hidden); });
  document.getElementById('job-new-cancel').addEventListener('click', function () { toggle(false); });
  var saving = false;
  document.getElementById('job-new-save').addEventListener('click', function () {
    if (saving) return;
    if (!name.value.trim()) { msg.textContent = 'Enter the customer name.'; name.focus(); return; }
    saving = true; msg.textContent = 'Creating...';
    var body = new URLSearchParams({ action: 'create-job', project: pid, _csrf: csrf(), customer_name: name.value.trim(),
      customer_phone: document.getElementById('job-new-phone').value.trim(), customer_email: document.getElementById('job-new-email').value.trim(), address: document.getElementById('job-new-address').value.trim() });
    fetch('/field/proposals?format=json&project=' + encodeURIComponent(pid), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'X-CSRF-Token': csrf() }, body: body })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        saving = false;
        if (!res.ok || !res.d.result) { msg.textContent = (res.d && (res.d.error || res.d.message)) || 'The job was not created.'; return; }
        location.href = '/field/proposals?project=' + encodeURIComponent(pid) + '&job=' + encodeURIComponent(res.d.result.id) + '#new-proposal';
      })
      .catch(function () { saving = false; msg.textContent = 'Not created: no connection.'; });
  });
})();
