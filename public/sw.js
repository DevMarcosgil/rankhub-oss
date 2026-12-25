// RankHub Field service worker.
// - Shell: app.css, the shared workspace skin, skin-field.css, field-workspace.css, app.js, camera-core.js, camera.js are cached (cache-first, one cache per deploy).
// - /field/camera HTML is network-first with a matching project, job and checklist link as fallback, so the camera opens offline after one visit;
//   it is also fetched once at install, so the camera opens offline even before the first visit.
// - API calls are never touched by fetch handling.
// - Background Sync (tag rh-camera-flush) uploads the IndexedDB queue itself, even with no page open, using the same
//   FormData builder as the page (camera-core.js) and the CSRF token stored on each queued item. Items are deleted on 2xx.
// fix-static-cachebust (2026-10-06): the pages register /static/sw.js?v=<deploy version> (src/assets.js), so every deploy
// is a new worker with its own cache name, imports and precaches ?v= URLs (which no HTTP cache or CDN has seen), and
// fetches them with cache: 'reload'. Before this, the v3 worker's install re-cached the day-old camera.js straight out
// of the browser's HTTP cache (max-age=86400), so bumping the cache name did not help.
var V = (function () { try { return new URL(self.location.href).searchParams.get('v') || ''; } catch (e) { return ''; } })();
function vurl(u) { return V ? u + '?v=' + encodeURIComponent(V) : u; }
importScripts(vurl('/static/camera-core.js'));
importScripts(vurl('/static/push-sw.js')); // push notifications: 'push' + 'notificationclick' only; the camera code below is unchanged
var CACHE = 'rh-field-shell-v4' + (V ? '-' + V : '');
var PAGE_KEY = '/field/camera';
var SHELL = ['/static/app.css', '/static/workspace.css', '/static/skin-field.css', '/static/field-workspace.css', '/static/app.js', '/static/mobile.js', '/static/sw-register.js', '/static/camera-core.js', '/static/camera.js', '/static/field-walkthrough.js', '/static/favicon.svg', '/static/manifest.webmanifest'];
var SHELL_URLS = SHELL.map(vurl);

function reload(u, init) { var o = { cache: 'reload', credentials: 'same-origin' }; for (var k in (init || {})) o[k] = init[k]; return fetch(new Request(u, o)); }
// A cached page contains its job picker and optional checklist target. Only replay it for that camera link.
function cameraKey(url) {
  if (url.origin !== location.origin || url.pathname !== PAGE_KEY) return null;
  var params = new URLSearchParams();
  for (var name of url.searchParams.keys()) {
    if (name === 'walkthrough' && url.searchParams.get(name) === '1') continue;
    if (['project', 'job_id', 'checklist_item_id'].indexOf(name) < 0) return null;
  }
  for (var field of ['project', 'job_id', 'checklist_item_id']) {
    if (!url.searchParams.has(field)) continue;
    var values = url.searchParams.getAll(field);
    if (values.length !== 1 || !/^\d{1,18}$/.test(values[0])) return null;
    params.set(field, values[0]);
  }
  var query = params.toString();
  return PAGE_KEY + (query ? '?' + query : '');
}
function offlineCameraUnavailable(hasSavedCamera) {
  var link = hasSavedCamera ? '<p><a href="/field/camera">Open the saved camera and choose a job</a></p>' : '';
  var html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Camera offline</title><main><h1>Camera offline</h1><p>Open this job’s camera once while online to save this link on your phone.</p>' + link + '</main></html>';
  return new Response(html, { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
async function rememberCamera(cache, key, res) {
  if (res.ok && !res.redirected && (res.headers.get('Content-Type') || '').includes('text/html')) {
    await cache.put(key, res.clone());
  } else if (res.redirected || res.type === 'opaqueredirect' || res.status === 401 || res.status === 403 || res.status === 404) {
    await cache.delete(key);
  }
}
self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    var shell = SHELL_URLS.map(function (u) { return reload(u).then(function (res) { if (res && res.ok) return c.put(u, res); }).catch(function () {}); });
    // The camera page itself; a sign-in redirect (signed out) is not the camera, so it is not stored.
    var page = reload(PAGE_KEY, { headers: { Accept: 'text/html' } }).then(function (res) { if (res && res.ok && !res.redirected) return c.put(PAGE_KEY, res); }).catch(function () {});
    return Promise.all(shell.concat([page]));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    var keys = await caches.keys();
    await Promise.all(keys.filter(function (k) { return k.startsWith('rh-field-shell-') && k !== CACHE; }).map(function (k) { return caches.delete(k); }));
    // The first visit can finish before this worker controls the page. Warm those open camera links too.
    var windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    var current = new Set(windows.map(function (client) { return cameraKey(new URL(client.url)); }));
    var cache = await caches.open(CACHE);
    await Promise.all(Array.from(current).filter(function (key) { return key && key !== PAGE_KEY; }).map(async function (key) {
      try { await rememberCamera(cache, key, await reload(key, { headers: { Accept: 'text/html' } })); } catch {}
    }));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', function (e) {
  var req = e.request; var url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;       // uploads and cross-origin pass through
  if (url.pathname.indexOf('/api/') === 0) return;                           // API calls are never cached
  if (url.pathname === PAGE_KEY && req.mode === 'navigate') {
    var key = cameraKey(url);
    if (!key) return;
    e.respondWith((async function () {
      var res;
      try { res = await fetch(req); }
      catch {
        var saved = await caches.match(key, { cacheName: CACHE });
        return saved || offlineCameraUnavailable(key !== PAGE_KEY && await caches.match(PAGE_KEY, { cacheName: CACHE }));
      }
      try { await rememberCamera(await caches.open(CACHE), key, res); } catch {}
      return res;
    })());
    return;
  }
  if (SHELL.indexOf(url.pathname) < 0) return;                               // other pages stay network-only
  // Only this deploy's versioned shell URLs are answered from the cache; any other version (or none) goes to the network.
  if (SHELL_URLS.indexOf(url.pathname + url.search) < 0) return;
  e.respondWith(caches.open(CACHE).then(function (c) {
    return c.match(req).then(function (hit) {
      return hit || fetch(req).then(function (res) { if (res && res.ok) c.put(req, res.clone()); return res; });
    });
  }));
});

function idb() {
  return new Promise(function (resolve, reject) {
    var r = indexedDB.open('rankhub-camera', 1);
    r.onupgradeneeded = function () { r.result.createObjectStore('photos', { keyPath: 'client_uuid' }); };
    r.onsuccess = function () { resolve(r.result); }; r.onerror = function () { reject(r.error); };
  });
}
function idbDo(db, mode, fn) {
  return new Promise(function (resolve, reject) {
    var t = db.transaction('photos', mode); var req = fn(t.objectStore('photos'));
    t.oncomplete = function () { resolve(req && req.result); }; t.onerror = t.onabort = function () { reject(t.error); };
  });
}
// Uploads pending items oldest first; stops at the first network error or 5xx and throws so Background Sync retries the tag.
function freshCsrf() {
  return fetch('/field/camera', { credentials: 'same-origin', headers: { Accept: 'text/html' } })
    .then(function (r) { return r.text(); }).then(function (h) { return self.RankHubCameraCore.parseCsrfMeta(h); }).catch(function () { return ''; });
}
function flushQueue() {
  var Core = self.RankHubCameraCore;
  // One fresh token per replay (falls back to each item's stored one when offline-cached pages carry none).
  return freshCsrf().then(function (token) { return flushWith(Core, token); });
}
function flushWith(Core, freshToken) {
  return idb().then(function (db) {
    return idbDo(db, 'readonly', function (s) { return s.getAll(); }).then(function (items) {
      items = (items || []).filter(function (i) { return i.status !== 'failed' && i.status !== 'too_large'; }).sort(function (a, b) { return (a.queued_at || 0) - (b.queued_at || 0); });
      return items.reduce(function (chain, item) {
        return chain.then(function (stop) {
          if (stop) return stop;
          var fd; try { fd = Core.buildFormData(item, FormData); } catch (err) { return false; }
          var token = freshToken || item.csrf;
          function send(tok) {
            var f = Core.buildFormData(item, FormData); var h = {}; if (tok) h['X-CSRF-Token'] = tok;
            return fetch('/api/v1/field/photos/upload', { method: 'POST', body: f, headers: h, credentials: 'same-origin' });
          }
          return send(token).then(function (res) {
            if (res.status !== 403) return res;
            return res.clone().json().catch(function () { return {}; }).then(function (b) {
              if (!b || b.error !== 'csrf_invalid') return res;
              return freshCsrf().then(function (t) { return t ? send(t) : res; });
            });
          }).then(function (res) {
            var o = Core.classifyStatus(res.status);
            if (o === 'done') return idbDo(db, 'readwrite', function (s) { return s.delete(item.client_uuid); }).then(function () { return false; });
            item.attempts = (item.attempts || 0) + 1; item.error = 'HTTP ' + res.status;
            item.status = o === 'retry' ? 'pending' : o; // failed / too_large wait for a person
            return idbDo(db, 'readwrite', function (s) { return s.put(item); }).then(function () { return o === 'retry'; });
          });
        });
      }, Promise.resolve(false)).then(function (stopped) { if (stopped) throw new Error('retry later'); });
    });
  });
}
self.addEventListener('sync', function (e) {
  if (e.tag !== 'rh-camera-flush') return;
  e.waitUntil(flushQueue().then(function () {
    return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) { list.forEach(function (c) { c.postMessage({ type: 'rh-camera-flush' }); }); });
  }));
});
// r12-jobs BQ-21: the replay hook for the offline write queue (public/offline-queue.js). The page owns the queue and its
// CSRF token, so Background Sync only wakes the open Field pages to send it; nothing above is changed.
self.addEventListener('sync', function (e) {
  if (e.tag !== 'rh-offline-replay') return;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) { list.forEach(function (c) { c.postMessage({ type: 'rh-offline-replay' }); }); }));
});
