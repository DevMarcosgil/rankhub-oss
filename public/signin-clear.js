// Loaded by the sign-in page (views/public/login.ejs), which is where sign-out lands.
// 1. Always removes cached /field/camera HTML from every Field shell cache and clears sessionStorage (rh_unlocked, push flags).
// 2. On explicit sign-out / fresh /login (no ?expired=1 and no ?next=...), wipes sensitive customer/job drafts and offline queues
//    from localStorage plus rankhub-offline (IndexedDB), while keeping the camera photo store (rankhub-camera) untouched.
(function (root) {
  'use strict';
  var SENSITIVE_KEY = /^(ros_offline_photo_queue_v1$|ros_draft_v1:|va_offline_outbox_v1$|rankhub_sketch_pro_backup_|rankhub\.(walkthrough|measure-image|pixel\.v1)|rh\.photo-inbox\.|rh_guest_name$)/;

  function isSessionExpiryRedirect(search) {
    var s = String(search || '');
    return /(?:^\?|&)(?:expired|next)=/.test(s);
  }

  function clearClientState() {
    var jobs = [];
    var keepDrafts = false;
    try {
      keepDrafts = isSessionExpiryRedirect(root.location && root.location.search);
    } catch (_) { keepDrafts = false; }

    try {
      if (root.sessionStorage) root.sessionStorage.clear();
    } catch (_) { /* storage blocked */ }

    if (!keepDrafts) {
      try {
        var ls = root.localStorage;
        if (ls) {
          var remove = [];
          for (var i = 0; i < ls.length; i++) {
            var k = ls.key(i);
            if (k && SENSITIVE_KEY.test(k)) remove.push(k);
          }
          for (var j = 0; j < remove.length; j++) ls.removeItem(remove[j]);
        }
      } catch (_) { /* storage blocked */ }

      try {
        if (root.indexedDB && typeof root.indexedDB.deleteDatabase === 'function') {
          root.indexedDB.deleteDatabase('rankhub-offline');
        }
      } catch (_) { /* indexedDB unavailable */ }
    }

    try {
      if (root.caches && typeof root.caches.keys === 'function') {
        jobs.push(root.caches.keys().then(function (keys) {
          return Promise.all(keys.filter(function (k) { return k.indexOf('rh-field-shell') === 0; }).map(function (k) {
            return root.caches.open(k).then(async function (cache) {
              var requests = await cache.keys();
              return Promise.all(requests.filter(function (req) { return new URL(req.url).pathname === '/field/camera'; })
                .map(function (req) { return cache.delete(req); }));
            });
          }));
        }).catch(function () {}));
      }
    } catch (_) { /* caches blocked */ }

    return Promise.all(jobs);
  }

  var done = clearClientState();
  root.RankHubSignInClear = { clearClientState: clearClientState, isSessionExpiryRedirect: isSessionExpiryRedirect, done: done };
})(typeof globalThis !== 'undefined' ? globalThis : window);
