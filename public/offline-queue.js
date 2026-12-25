// RankHub Field offline queue (round 12, BQ-21). Job notes, status moves, task create/complete, checklist toggles and
// values, and time start/stop made while the phone is offline are kept in IndexedDB ('rankhub-offline') and sent when
// it is back online, each with its own idempotency key: the server (POST /field/offline/replay) runs the write once per
// key, so a replay that is sent twice never writes twice. A write the server refuses (no permission, a locked week, a
// required photo, a job this login may not see) is kept and shown with the server's own message until dismissed; it is
// never dropped silently. The camera queue ('rankhub-camera', public/camera.js + sw.js) is separate and unchanged.
// Plain script: the core (createQueue, memoryStore, classify) has no DOM, so it runs in a test sandbox too.
(function (root) {
  'use strict';
  var OFFLINE_ACTIONS = {
    job: ['add-note', 'toggle-item', 'set-value', 'note-item', 'add-task', 'complete-task', 'start-timer', 'stop-timer'],
    board: ['move'],
  };
  var ENDPOINT = '/field/offline/replay';
  var REFUSED = [400, 403, 404, 409, 410, 422, 423];

  function newKey() {
    var c = root.crypto;
    var raw = c && c.randomUUID ? c.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2));
    return ('off-' + raw).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  }
  function queueable(tool, action) { return !!(OFFLINE_ACTIONS[tool] && OFFLINE_ACTIONS[tool].indexOf(action) >= 0); }
  // 'done' (2xx) | 'refused' (the server said no; a person must see it) | 'retry' (network, 5xx, 401, 429, stale CSRF)
  function classify(status, body) {
    if (status >= 200 && status < 300) return 'done';
    if (status === 403 && body && body.error === 'csrf_invalid') return 'retry';
    if (REFUSED.indexOf(status) >= 0) return 'refused';
    return 'retry';
  }
  // fields: the form's name/value pairs (no _csrf). Returns the queued entry.
  function entryOf(tool, fields, now) {
    var f = {}; var k;
    for (k in fields) if (Object.prototype.hasOwnProperty.call(fields, k) && k !== '_csrf') f[k] = fields[k];
    var action = String(f.action || '');
    if (!queueable(tool, action)) throw new Error('This change cannot be saved offline');
    delete f.action;
    return { idem_key: newKey(), tool: tool, action: action, project: String(f.project || ''), job_id: String(f.job_id || f.job || ''), fields: f, queued_at: now || Date.now(), status: 'pending', attempts: 0, error: '' };
  }

  function memoryStore() {
    var rows = {};
    return {
      all: function () { return Promise.resolve(Object.keys(rows).map(function (k) { return JSON.parse(JSON.stringify(rows[k])); })); },
      put: function (e) { rows[e.idem_key] = JSON.parse(JSON.stringify(e)); return Promise.resolve(); },
      del: function (key) { delete rows[key]; return Promise.resolve(); },
    };
  }
  function idbStore() {
    function open() {
      return new Promise(function (resolve, reject) {
        var r = root.indexedDB.open('rankhub-offline', 1);
        r.onupgradeneeded = function () { r.result.createObjectStore('writes', { keyPath: 'idem_key' }); };
        r.onsuccess = function () { resolve(r.result); }; r.onerror = function () { reject(r.error); };
      });
    }
    function run(mode, fn) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction('writes', mode); var req = fn(t.objectStore('writes'));
          t.oncomplete = function () { resolve(req && req.result); }; t.onerror = t.onabort = function () { reject(t.error); };
        });
      });
    }
    return {
      all: function () { return run('readonly', function (s) { return s.getAll(); }).then(function (a) { return a || []; }); },
      put: function (e) { return run('readwrite', function (s) { return s.put(e); }); },
      del: function (key) { return run('readwrite', function (s) { return s.delete(key); }); },
    };
  }

  // opts: { store, fetch, csrf: () => Promise<string>|string, endpoint }
  function createQueue(opts) {
    var store = opts.store; var doFetch = opts.fetch; var endpoint = opts.endpoint || ENDPOINT;
    var running = null;
    function token() { return Promise.resolve(typeof opts.csrf === 'function' ? opts.csrf() : (opts.csrf || '')); }
    function sorted() { return store.all().then(function (a) { return a.sort(function (x, y) { return (x.queued_at || 0) - (y.queued_at || 0); }); }); }
    function send(e, tok) {
      var body = JSON.stringify({ idem_key: e.idem_key, tool: e.tool, action: e.action, project: e.project, fields: e.fields });
      var h = { 'Content-Type': 'application/json', Accept: 'application/json' }; if (tok) h['X-CSRF-Token'] = tok;
      return doFetch(endpoint + (e.project ? '?project=' + encodeURIComponent(e.project) : ''), { method: 'POST', headers: h, body: body, credentials: 'same-origin' })
        .then(function (res) { return res.json().catch(function () { return {}; }).then(function (b) { return { status: res.status, body: b }; }); });
    }
    // Sends pending entries oldest first; stops at the first network error / retryable status (the rest wait).
    function replayNow() {
      var out = { sent: 0, refused: [], left: 0, replayed: 0 };
      return Promise.all([sorted(), token()]).then(function (r) {
        var items = r[0].filter(function (e) { return e.status === 'pending'; }); var tok = r[1];
        return items.reduce(function (chain, e) {
          return chain.then(function (stop) {
            if (stop) { out.left++; return true; }
            return send(e, tok).then(function (res) {
              var o = classify(res.status, res.body);
              if (o === 'done') { out.sent++; if (res.body && res.body.replayed) out.replayed++; return store.del(e.idem_key).then(function () { return false; }); }
              e.attempts = (e.attempts || 0) + 1;
              if (o === 'refused') {
                e.status = 'refused'; e.error = (res.body && (res.body.message || res.body.error)) || ('HTTP ' + res.status);
                out.refused.push({ idem_key: e.idem_key, action: e.action, job_id: e.job_id, message: e.error });
                return store.put(e).then(function () { return false; });
              }
              e.error = 'HTTP ' + res.status; out.left++;
              return store.put(e).then(function () { return true; });
            }, function () { out.left++; return true; });
          });
        }, Promise.resolve(false));
      }).then(function () { return out; });
    }
    return {
      add: function (tool, fields) { var e = entryOf(tool, fields); return store.put(e).then(function () { return e; }); },
      list: sorted,
      pending: function (jobId) { return sorted().then(function (a) { return a.filter(function (e) { return e.status === 'pending' && (!jobId || String(e.job_id) === String(jobId)); }).length; }); },
      refused: function () { return sorted().then(function (a) { return a.filter(function (e) { return e.status === 'refused'; }); }); },
      dismiss: function (key) { return store.del(key); },
      // One replay at a time: an 'online' event and a Background Sync message arriving together share one run.
      replay: function () { if (running) return running; running = replayNow().then(function (o) { running = null; return o; }, function (err) { running = null; throw err; }); return running; },
    };
  }

  var api = { OFFLINE_ACTIONS: OFFLINE_ACTIONS, ENDPOINT: ENDPOINT, queueable: queueable, classify: classify, entryOf: entryOf, newKey: newKey, memoryStore: memoryStore, idbStore: idbStore, createQueue: createQueue };
  root.RankHubOffline = api;

  // ---------- page glue (job page and Job Board only) ----------
  var doc = root.document;
  if (!doc || !root.indexedDB || !root.fetch) return;
  var path = root.location.pathname;
  if (path !== '/field/job' && path !== '/field/board') return;
  var csrf = function () { var m = doc.querySelector('meta[name="csrf-token"]'); return m ? m.getAttribute('content') : ''; };
  var queue = createQueue({ store: idbStore(), fetch: root.fetch.bind(root), csrf: csrf });
  api.queue = queue;
  var jobId = new URLSearchParams(root.location.search).get('job') || '';
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

  function box() {
    var b = doc.getElementById('rh-offline');
    if (b) return b;
    b = doc.createElement('div'); b.id = 'rh-offline'; b.setAttribute('role', 'status'); b.className = 'panel'; b.hidden = true;
    b.style.cssText = 'position:sticky;top:0;z-index:5;max-width:100%;overflow-wrap:anywhere';
    var main = doc.querySelector('main') || doc.body; main.insertBefore(b, main.firstChild);
    return b;
  }
  function render(note) {
    return Promise.all([queue.pending(path === '/field/job' ? jobId : ''), queue.refused()]).then(function (r) {
      var n = r[0]; var refused = r[1]; var b = box(); var html = '';
      if (n) html += '<p><span class="chip chip-accent" id="rh-offline-badge">' + n + ' waiting to send</span> ' + (root.navigator.onLine ? 'Sending…' : 'You are offline. These are saved on this phone and go out when you are back online.') + '</p>';
      refused.forEach(function (e) { html += '<p class="flash">Not saved (' + esc(e.action) + '): ' + esc(e.error) + ' <button type="button" class="btn-ghost" data-rh-dismiss="' + esc(e.idem_key) + '">Dismiss</button></p>'; });
      if (note) html += '<p>' + esc(note) + '</p>';
      b.innerHTML = html; b.hidden = !html;
    });
  }
  function replay() {
    if (!root.navigator.onLine) return render();
    return queue.replay().then(function (o) {
      var note = o.sent ? o.sent + ' offline change' + (o.sent === 1 ? '' : 's') + ' sent. Reload to see ' + (o.sent === 1 ? 'it' : 'them') + '.' : '';
      return render(note);
    }).catch(function () { return render(); });
  }
  doc.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (root.navigator.onLine || !form || String(form.method).toLowerCase() !== 'post') return;
    var to = new URL(form.getAttribute('action') || root.location.href, root.location.href).pathname;
    var tool = to === '/field/job' ? 'job' : to === '/field/board' ? 'board' : '';
    var fields = {}; new FormData(form).forEach(function (v, k) { if (typeof v === 'string') fields[k] = v; });
    if (ev.submitter && ev.submitter.name) fields[ev.submitter.name] = ev.submitter.value;
    if (!tool || !queueable(tool, String(fields.action || ''))) return;
    ev.preventDefault();
    queue.add(tool, fields).then(function () {
      if (root.navigator.serviceWorker) root.navigator.serviceWorker.ready.then(function (reg) { if (reg.sync) reg.sync.register('rh-offline-replay').catch(function () {}); }).catch(function () {});
      return render('Saved on this phone. It will be sent when you are back online.');
    }).catch(function (err) { render('Could not save offline: ' + (err && err.message)); });
  }, true);
  doc.addEventListener('click', function (ev) {
    var k = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-rh-dismiss');
    if (k) queue.dismiss(k).then(function () { render(); });
  });
  root.addEventListener('online', replay);
  root.addEventListener('offline', function () { render(); });
  if (root.navigator.serviceWorker) root.navigator.serviceWorker.addEventListener('message', function (ev) { if (ev.data && ev.data.type === 'rh-offline-replay') replay(); });
  replay();
})(typeof self !== 'undefined' ? self : this);
