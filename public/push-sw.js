// Push notifications for the RankHub service worker (imported by /static/sw.js). Shows the short title/body the
// server sent (src/crm/push.js) and opens its link on tap. Touches nothing else: the camera shell, cache and
// Background Sync code in sw.js are unchanged.
(function () {
  function safePath(u) { return typeof u === 'string' && u.charAt(0) === '/' && u.charAt(1) !== '/' && u.indexOf('\\') < 0 ? u : '/crm/notifications'; }
  self.addEventListener('push', function (e) {
    var d = {};
    try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: e.data ? e.data.text() : '' }; }
    var title = String(d.title || 'RankHub').slice(0, 120);
    var opts = { body: String(d.body || '').slice(0, 240), data: { url: safePath(d.url) }, icon: '/static/favicon.svg', badge: '/static/favicon.svg' };
    if (d.tag) { opts.tag = String(d.tag).slice(0, 64); opts.renotify = false; }
    e.waitUntil(self.registration.showNotification(title, opts));
  });
  self.addEventListener('notificationclick', function (e) {
    e.notification.close();
    var url = safePath(e.notification.data && e.notification.data.url);
    var target = new URL(url, self.location.origin).href;
    e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) if (list[i].url === target && 'focus' in list[i]) return list[i].focus();
      return self.clients.openWindow ? self.clients.openWindow(url) : null;
    }));
  });
})();
