// Push notifications panel on /account (src/routes/push.js). Registers the Field service worker (/static/sw.js, scope
// /field/, which also carries the push handler in /static/push-sw.js), subscribes this browser with the server's
// VAPID public key, and posts the subscription with the page's CSRF token. No third-party code.
(function () {
  // fix-static-cachebust: register the worker with this deploy's ?v= (the same one this script was loaded with).
  var ASSET_V = (function () { try { return new URL(document.currentScript.src).searchParams.get('v') || ''; } catch (e) { return ''; } })();
  var panel = document.querySelector('[data-push-panel]');
  if (!panel) return;
  var status = panel.querySelector('[data-push-status]');
  var btnOn = panel.querySelector('[data-push-enable]');
  var btnOff = panel.querySelector('[data-push-disable]');
  var btnTest = panel.querySelector('[data-push-test]');
  var meta = document.querySelector('meta[name="csrf-token"]');
  var csrf = meta ? meta.getAttribute('content') : '';
  function say(t) { if (status) status.textContent = t; }
  function show(el, on) { if (el) el.hidden = !on; }
  function api(method, url, body) {
    var h = { Accept: 'application/json' };
    if (body) h['Content-Type'] = 'application/json';
    if (method !== 'GET') h['X-CSRF-Token'] = csrf;
    return fetch(url, { method: method, headers: h, credentials: 'same-origin', body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || j.message || ('HTTP ' + r.status)); return j; }); });
  }
  function keyBytes(b64) {
    var pad = '='.repeat((4 - (b64.length % 4)) % 4);
    var raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function sameKey(sub, bytes) {
    var k = sub && sub.options && sub.options.applicationServerKey;
    if (!k) return true; // older browsers do not expose it; keep the subscription
    var a = new Uint8Array(k);
    if (a.length !== bytes.length) return false;
    for (var i = 0; i < a.length; i++) if (a[i] !== bytes[i]) return false;
    return true;
  }
  function label() {
    var ua = navigator.userAgent || '';
    var os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Device';
    var br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    return os + ' ' + br;
  }
  // The worker serves /field/; this page is outside that scope, so wait for the registration's own worker to activate
  // (navigator.serviceWorker.ready only resolves for pages the worker controls).
  function registration() {
    return navigator.serviceWorker.register('/static/sw.js' + (ASSET_V ? '?v=' + encodeURIComponent(ASSET_V) : ''), { scope: '/field/' }).then(function (reg) {
      if (reg.active) return reg;
      return new Promise(function (resolve) {
        var w = reg.installing || reg.waiting;
        if (!w) return resolve(reg);
        w.addEventListener('statechange', function () { if (w.state === 'activated') resolve(reg); });
      });
    });
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    say('This browser cannot receive push notifications. On iPhone, add RankHub to your Home Screen and open it from there.');
    return;
  }
  var regP = registration();
  var keyP = api('GET', '/account/push/key').then(function (j) { return j.publicKey; });
  function refresh() {
    return Promise.all([regP, keyP]).then(function (v) {
      var reg = v[0], key = keyBytes(v[1]);
      return reg.pushManager.getSubscription().then(function (sub) {
        if (sub && !sameKey(sub, key)) return sub.unsubscribe().then(function () { return null; });
        return sub;
      });
    }).then(function (sub) {
      if (Notification.permission === 'denied') { say('Notifications are blocked for this site in your browser settings.'); show(btnOn, false); show(btnOff, false); return; }
      if (sub) {
        // Keep the server copy current (and owned by whoever is signed in on this browser now).
        return api('POST', '/account/push/subscribe', { subscription: sub.toJSON(), label: label() }).then(function () {
          say('Push is on for this device.'); show(btnOn, false); show(btnOff, true); show(btnTest, true);
        });
      }
      say('Push is off for this device.'); show(btnOn, true); show(btnOff, false);
    }).catch(function (e) { say('Push could not start here: ' + e.message); show(btnOn, true); });
  }
  if (btnOn) btnOn.addEventListener('click', function () {
    btnOn.disabled = true;
    Notification.requestPermission().then(function (p) {
      if (p !== 'granted') throw new Error('permission was not granted');
      return Promise.all([regP, keyP]);
    }).then(function (v) {
      return v[0].pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(v[1]) });
    }).then(function (sub) {
      return api('POST', '/account/push/subscribe', { subscription: sub.toJSON(), label: label() });
    }).then(function () { location.hash = 'push'; location.reload(); })
      .catch(function (e) { say('Could not enable push: ' + e.message); btnOn.disabled = false; });
  });
  if (btnOff) btnOff.addEventListener('click', function () {
    btnOff.disabled = true;
    regP.then(function (reg) { return reg.pushManager.getSubscription(); }).then(function (sub) {
      if (!sub) return null;
      var endpoint = sub.endpoint;
      return sub.unsubscribe().then(function () { return api('POST', '/account/push/unsubscribe', { endpoint: endpoint }); });
    }).then(function () { location.hash = 'push'; location.reload(); })
      .catch(function (e) { say('Could not turn push off: ' + e.message); btnOff.disabled = false; });
  });
  if (btnTest) btnTest.addEventListener('click', function () {
    btnTest.disabled = true;
    api('POST', '/account/push/test', {}).then(function (r) {
      say(r.devices ? ('Test sent to ' + r.sent + ' of ' + r.devices + ' device' + (r.devices === 1 ? '' : 's') + (r.removed ? ('; ' + r.removed + ' expired device removed') : '') + '.') : 'No device gets push yet.');
    }).catch(function (e) { say('Test failed: ' + e.message); }).then(function () { btnTest.disabled = false; });
  });
  refresh();
})();
