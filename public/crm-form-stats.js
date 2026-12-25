// W5.2 GHL-706: page events for the form's analytics. It sends a random per-page-load id and what happened (the page was opened, the visitor started,
// the visitor reached step N). It never reads or sends a name, an answer or an address, and the form works the same without it.
(function () {
  var form = document.getElementById('crm-form');
  var m = /^\/f\/([a-f0-9]{64})\/?$/.exec(location.pathname);
  if (!form || !m) return;
  var sid = '';
  try { var a = new Uint8Array(16); crypto.getRandomValues(a); for (var i = 0; i < a.length; i++) sid += ('0' + a[i].toString(16)).slice(-2); } catch (e) { sid = ''; }
  if (sid.length !== 32) { for (var j = 0; j < 32; j++) sid += Math.floor(Math.random() * 16).toString(16); }
  var url = '/f/' + m[1] + '/e';
  var sent = {};
  function send(kind, step) {
    var key = kind + ':' + (step || 0);
    if (sent[key]) return; sent[key] = true;
    try { fetch(url, { method: 'POST', keepalive: true, credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: sid, kind: kind, step: step || undefined }) }).catch(function () {}); } catch (e) {}
  }
  // the submit carries the page id so the time from opening to sending can be measured
  var hid = document.createElement('input'); hid.type = 'hidden'; hid.name = 'sid'; hid.value = sid; form.appendChild(hid);
  send('view');
  var started = function () { send('start'); form.removeEventListener('input', started); form.removeEventListener('change', started); };
  form.addEventListener('input', started); form.addEventListener('change', started);
  var steps = form.querySelectorAll('.form-step');
  if (steps.length > 1 && window.MutationObserver) {
    var watch = function () {
      steps.forEach(function (s) { if (!s.hidden && !s.disabled) { var n = Number(s.getAttribute('data-step')); if (n > 1) send('step', n); } });
    };
    var mo = new MutationObserver(watch);
    steps.forEach(function (s) { mo.observe(s, { attributes: true, attributeFilter: ['hidden'] }); });
  }
})();
