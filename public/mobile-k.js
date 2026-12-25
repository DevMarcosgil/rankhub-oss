// Lane K: the notification checker on /crm/mobile/notifications. Reads this phone's own state, asks the server for the plain
// advice (same page, ?format=json&browser=...), and shows it with textContent. The test button posts to the existing
// /account/push/test (this person's own devices only). No third-party code.
(function () {
  var root = document.querySelector('[data-notify-check]');
  if (!root) return;
  var list = root.querySelector('[data-notify-list]');
  var status = root.querySelector('[data-notify-status]');
  var csrf = (document.querySelector('meta[name="csrf-token"]') || {}).content || '';
  var ua = navigator.userAgent || '';
  var facts = {
    permission: window.Notification ? Notification.permission : 'unsupported',
    online: navigator.onLine !== false,
    serviceWorker: 'serviceWorker' in navigator,
    pushManager: 'PushManager' in window,
    standalone: !!(window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true,
    ios: /iPhone|iPad|iPod/.test(ua),
    native: /\bRankHubApp\//.test(ua)
  };
  function draw(checks) {
    list.textContent = '';
    checks.forEach(function (c) {
      var row = document.createElement('div'); row.className = 'row';
      var t = document.createElement('span'); t.textContent = c.title;
      var s = document.createElement('span'); s.className = c.ok ? 'ok' : 'bad'; s.textContent = c.ok ? 'OK' : 'Fix';
      row.appendChild(t); row.appendChild(s); list.appendChild(row);
      if (!c.ok) { var p = document.createElement('p'); p.textContent = c.advice; list.appendChild(p); }
    });
  }
  var url = location.pathname + location.search.replace(/[?&]format=[^&]*/g, '') ;
  fetch(url + (url.indexOf('?') < 0 ? '?' : '&') + 'format=json&browser=' + encodeURIComponent(JSON.stringify(facts)), { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    .then(function (r) { return r.json(); }).then(function (j) { if (j && j.checks) draw(j.checks); }).catch(function () { status.textContent = 'Could not run the check. Reload and try again.'; });
  var btn = root.querySelector('[data-notify-test]');
  if (btn) btn.addEventListener('click', function () {
    status.textContent = 'Sending...';
    fetch('/account/push/test', { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json', 'X-CSRF-Token': csrf } })
      .then(function (r) { return r.json(); })
      .then(function (j) { status.textContent = !j.devices ? 'No device is saved for you yet.' : j.sent ? 'Sent. Look for it on this phone now.' : 'It did not go through. Follow the Fix steps above.'; })
      .catch(function () { status.textContent = 'The test did not send. Check your connection.'; });
  });
}());
