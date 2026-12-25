// Field camera: capture -> canvas -> IndexedDB queue -> upload. Plain script, no build. Needs camera-core.js first.
(function () {
  'use strict';
  // Only interface labels change. Metadata, file names and captions stay untouched.
  var cameraSpanish = document.documentElement && document.documentElement.lang === 'es';
  function words(en, es) { return cameraSpanish ? es : en; }
  var Core = window.RankHubCameraCore;
  if (!Core) return;

  var DB_NAME = 'rankhub-camera'; var STORE = 'photos';
  var UPLOAD_URL = '/api/v1/field/photos/upload';
  var SYNC_TAG = 'rh-camera-flush';

  // ---------- settings (localStorage, rh.camera.*) ----------
  var DEFAULTS = { quality: 'high', aspect: '4:3', stamp: false, edit: false, open: true, save: false, job: '', stage: 'other', mode: 'photo' };
  function lsGet(k) { try { return window.localStorage.getItem('rh.camera.' + k); } catch (e) { return null; } }
  function lsSet(k, v) { try { window.localStorage.setItem('rh.camera.' + k, String(v)); } catch (e) { /* private mode */ } }
  var settings = {};
  Object.keys(DEFAULTS).forEach(function (k) {
    var raw = lsGet(k); var d = DEFAULTS[k];
    settings[k] = raw == null ? d : (typeof d === 'boolean' ? raw === 'true' : raw);
  });
  if (!(settings.quality in Core.QUALITY)) settings.quality = DEFAULTS.quality;
  // JN-140: the project's saved upload-quality prefs (window.RH_IMAGE_QUALITY from /field/settings)
  // set the default until the person picks a quality on this device.
  if (lsGet('quality') == null && window.RH_IMAGE_QUALITY && window.RH_IMAGE_QUALITY.max_dimension_px) {
    var px = Number(window.RH_IMAGE_QUALITY.max_dimension_px);
    settings.quality = px >= 4096 ? 'ultra' : px >= 2560 ? 'superfine' : px >= 1920 ? 'high' : 'normal';
  }
  if (!(settings.aspect in Core.ASPECTS)) settings.aspect = DEFAULTS.aspect;
  if (Core.STAGES.indexOf(settings.stage) < 0) settings.stage = DEFAULTS.stage;
  function setSetting(k, v) { settings[k] = v; lsSet(k, v); }

  // ---------- IndexedDB queue ----------
  var dbPromise = null;
  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      var req = window.indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE, { keyPath: 'client_uuid' }); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }
  function tx(mode, fn) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, mode); var store = t.objectStore(STORE); var out = fn(store);
        t.oncomplete = function () { resolve(out && out.result !== undefined ? out.result : undefined); };
        t.onerror = function () { reject(t.error); }; t.onabort = function () { reject(t.error); };
      });
    });
  }
  // fix-photos-camera (2026-10-06): when IndexedDB will not take an item (Safari Private Browsing refuses Blobs, a full
  // or blocked store), the item waits here, on this page, instead of being lost; it uploads like any other.
  var memQueue = [];
  function inMem(id) { for (var i = 0; i < memQueue.length; i++) if (memQueue[i].client_uuid === id) return i; return -1; }
  function idbPut(item) { return tx('readwrite', function (s) { return s.put(item); }); }
  function queuePut(item) {
    Core.validateItem(item);
    var at = inMem(item.client_uuid);
    if (at >= 0) { memQueue[at] = item; return Promise.resolve(); }
    return idbPut(item);
  }
  function queueDelete(id) { var at = inMem(id); if (at >= 0) { memQueue.splice(at, 1); return Promise.resolve(); } return tx('readwrite', function (s) { return s.delete(id); }); }
  function queueAll() {
    return tx('readonly', function (s) { return s.getAll(); }).then(function (r) { return r || []; }, function () { return []; })
      .then(function (r) { return r.concat(memQueue); });
  }
  // A Blob as { buffer, type } (what goes into IndexedDB; see camera-core.js asBlob).
  function blobBuffer(b) {
    if (b.arrayBuffer) return b.arrayBuffer();
    return new Promise(function (resolve, reject) { var r = new FileReader(); r.onload = function () { resolve(r.result); }; r.onerror = function () { reject(r.error); }; r.readAsArrayBuffer(b); });
  }
  function toStored(x) { return Core.isStored(x) ? Promise.resolve(x) : blobBuffer(x).then(function (buf) { return { buffer: buf, type: Core.baseMime(x.type) }; }); }

  // ---------- upload worker ----------
  var flushing = false; var dirty = false; var retryTimer = null; var listeners = [];
  function csrf() { var m = document.querySelector('meta[name="csrf-token"]'); return m ? m.content : ''; }
  function changed() { listeners.forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } }); }
  // fix-photos-camera: every failure reads as words. A null/undefined rejection (IndexedDB aborts carry none) says so.
  function describe(err) {
    if (err == null) return 'the browser gave no reason';
    if (typeof err === 'string') return err;
    var s = (err.name && err.name !== 'Error' ? err.name + ': ' : '') + (err.message || String(err));
    return s && s !== '[object Object]' ? s : 'the browser gave no reason';
  }
  var errorSinks = [];
  function reportError(what, err) { var text = what + ': ' + describe(err); errorSinks.forEach(function (fn) { try { fn(text); } catch (e) { /* ignore */ } }); return text; }
  // "HTTP 403 origin_invalid: ..." from a refused upload.
  function responseError(res) {
    return res.clone().json().catch(function () { return {}; }).then(function (b) {
      var code = b && b.error ? ' ' + b.error : ''; var msg = b && b.message ? ': ' + String(b.message).slice(0, 160) : '';
      return 'HTTP ' + res.status + code + msg;
    });
  }

  // A fresh token from the camera page's meta tag (there is no token endpoint).
  function freshCsrf() {
    return window.fetch('/field/camera', { credentials: 'same-origin', headers: { Accept: 'text/html' } })
      .then(function (r) { return r.text(); }).then(function (html) { return Core.parseCsrfMeta(html); }).catch(function () { return ''; });
  }
  function post(item, token) {
    var fd = Core.buildFormData(item, window.FormData);
    var headers = {}; if (token) headers['X-CSRF-Token'] = token;
    return window.fetch(uploadUrl(item && item.meta), { method: 'POST', body: fd, headers: headers, credentials: 'same-origin' });
  }
  // repair-11: the project (and job) travel in the query too, so the server can refuse a wrong project or a forbidden
  // role before the photo bytes are streamed. The form fields stay as they were.
  function uploadUrl(meta) {
    var qs = [];
    if (meta && meta.project != null && meta.project !== '') qs.push('project=' + encodeURIComponent(meta.project));
    if (meta && meta.job_id != null && meta.job_id !== '') qs.push('job_id=' + encodeURIComponent(meta.job_id));
    return qs.length ? UPLOAD_URL + '?' + qs.join('&') : UPLOAD_URL;
  }
  // On 403 csrf_invalid: refresh the token once and retry once instead of failing the item.
  function uploadOne(item) {
    return post(item, csrf()).then(function (res) {
      if (res.status !== 403) return res;
      return res.clone().json().catch(function () { return {}; }).then(function (b) {
        if (!b || b.error !== 'csrf_invalid') return res;
        return freshCsrf().then(function (t) { return t ? post(item, t) : res; });
      });
    });
  }

  // Sends every pending item, oldest first. Network errors and 5xx keep the item and schedule a backoff retry;
  // other 4xx mark it 'failed' (Retry All resets it). Resolves with { sent, left }.
  function flush(opts) {
    if (flushing) { dirty = true; return Promise.resolve({ sent: 0, left: -1, busy: true }); }
    flushing = true; var sent = 0; var needRetry = false; var retryAttempts = 1; var retryAfter = 0;
    return queueAll().then(function (items) {
      items = items.filter(function (i) { return opts && opts.all ? true : i.status !== 'failed' && i.status !== 'too_large'; }).sort(function (a, b) { return (a.queued_at || 0) - (b.queued_at || 0); });
      return items.reduce(function (chain, item) {
        return chain.then(function () {
          if (needRetry) return null;
          item.status = 'uploading'; changed();
          return uploadOne(item).then(function (res) {
            var outcome = Core.classifyStatus(res.status);
            if (outcome === 'done') { sent++; return queueDelete(item.client_uuid); }
            return responseError(res).then(function (detail) {
              item.attempts = (item.attempts || 0) + 1; item.error = detail;
              item.status = outcome === 'retry' ? 'pending' : outcome === 'too_large' ? 'too_large' : 'failed';
              if (outcome === 'too_large') item.error = 'File is too large for the server. Record a shorter clip or lower the quality.';
              if (outcome === 'retry') { needRetry = true; retryAttempts = item.attempts; retryAfter = Math.max(retryAfter, Core.retryAfterMs(res.headers.get('Retry-After'))); }
              else reportError(words('Upload failed', 'No se pudo subir el archivo'), item.error); // a person must act (Retry All); retries stay quiet
              return queuePut(item);
            });
          }, function (err) {
            item.attempts = (item.attempts || 0) + 1; item.error = describe(err); item.status = 'pending';
            needRetry = true; retryAttempts = item.attempts;
            return queuePut(item).catch(function () {});
          }).then(changed);
        });
      }, Promise.resolve());
    }).then(function () { return queueAll(); }).then(function (rest) {
      flushing = false; changed();
      if (dirty) { dirty = false; setTimeout(function () { flush().catch(function () {}); }, 0); }
      if (needRetry) {
        clearTimeout(retryTimer);
        retryTimer = setTimeout(function () { flush(); }, Math.max(retryAfter, Core.backoffMs(retryAttempts)));
      }
      return { sent: sent, left: rest.length };
    }, function (err) { flushing = false; dirty = false; throw err; });
  }

  function retryAll() {
    return queueAll().then(function (items) {
      return Promise.all(items.map(function (i) { i.status = 'pending'; i.error = ''; return queuePut(i); }));
    }).then(function () { return flush({ all: true }); });
  }

  function registerSync() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(function (reg) { if (reg.sync) return reg.sync.register(SYNC_TAG); }).catch(function () {});
  }

  // The files go into the queue as { buffer, type } (never Blobs: see camera-core.js). If IndexedDB still refuses the
  // item, it waits in memQueue and uploads from this page; the result says which ({ stored: 'device' | 'page' }).
  function enqueue(item) {
    item.status = 'pending'; item.attempts = 0; item.queued_at = Date.now(); item.csrf = csrf(); // the service worker has no page to read the token from
    return Promise.all([toStored(item.original), toStored(item.thumb)]).then(function (files) {
      item.original = files[0]; item.thumb = files[1];
      Core.validateItem(item);
      return idbPut(item).then(function () { return 'device'; }, function () { memQueue.push(item); return 'page'; });
    }).then(function (where) {
      item.stored = where; changed(); if (where === 'device') registerSync();
      flush().catch(function () {});
      return item;
    });
  }

  // ---------- image pipeline ----------
  // fix-photos-camera: null or an empty Blob (iOS hands back either when a canvas is over its limits or out of memory)
  // is a failure with the size in the message, never a broken photo further down.
  function canvasBlob(canvas, type, quality) {
    return new Promise(function (resolve, reject) {
      try {
        canvas.toBlob(function (b) { b && b.size ? resolve(b) : reject(new Error('the browser could not save a ' + canvas.width + ' x ' + canvas.height + ' picture')); }, type, quality);
      } catch (e) { reject(e); }
    });
  }
  function makeCanvas(w, h) {
    var c = document.createElement('canvas'); c.width = w; c.height = h;
    if (!c.getContext('2d')) throw new Error('the browser could not make a ' + w + ' x ' + h + ' drawing surface');
    return c;
  }
  // iOS keeps a canvas's memory until it is collected, and caps the total: shrink it to nothing once it is encoded.
  function release(c) { if (c) { c.width = 0; c.height = 0; } }

  function drawStamp(ctx, w, h, when, pos) {
    var lines = Core.stampLines(when, pos);
    var size = Math.max(14, Math.round(Math.min(w, h) * 0.028));
    var cs = getComputedStyle(document.documentElement);
    var fg = cs.getPropertyValue('--on-dark').trim() || 'white'; var bg = cs.getPropertyValue('--rail').trim() || 'black';
    ctx.font = '600 ' + size + 'px ' + (cs.getPropertyValue('--font').trim() || 'sans-serif');
    ctx.textBaseline = 'bottom';
    var pad = Math.round(size * 0.5); var lineH = Math.round(size * 1.25);
    var boxW = 0; lines.forEach(function (l) { boxW = Math.max(boxW, ctx.measureText(l).width); });
    var boxH = lines.length * lineH + pad;
    ctx.globalAlpha = 0.6; ctx.fillStyle = bg; ctx.fillRect(0, h - boxH - pad, boxW + pad * 2, boxH + pad); ctx.globalAlpha = 1;
    ctx.fillStyle = fg;
    lines.forEach(function (l, i) { ctx.fillText(l, pad, h - pad - (lines.length - 1 - i) * lineH - Math.round(pad * 0.4)); });
  }

  // source: <video> or ImageBitmap/<img>. Returns { original, thumb, width, height }.
  function renderImage(source, sw0, sh0, opts) {
    var crop = opts.aspect ? Core.cropToAspect(sw0, sh0, Core.ASPECTS[opts.aspect]) : { sx: 0, sy: 0, sw: sw0, sh: sh0 };
    if (!crop.sw || !crop.sh) return Promise.reject(new Error('the camera has not sent a picture yet (0 x 0 frame)'));
    var size = Core.canvasSize(crop.sw, crop.sh, Core.qualityPixels(opts.quality)); // under iOS's 16.7 MP canvas cap
    var canvas;
    try {
      canvas = makeCanvas(size.width, size.height); var ctx = canvas.getContext('2d');
      ctx.drawImage(source, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, size.width, size.height);
      if (opts.stamp) drawStamp(ctx, size.width, size.height, opts.when, opts.pos);
    } catch (e) { release(canvas); return Promise.reject(e); }
    var q = opts.quality === 'ultra' ? 0.95 : 0.88;
    return canvasBlob(canvas, 'image/jpeg', q).then(function (original) {
      return makeThumb(canvas).then(function (thumb) { return { original: original, thumb: thumb, width: size.width, height: size.height }; });
    }).then(function (r) { release(canvas); return r; }, function (e) { release(canvas); throw e; });
  }
  // 400 px longest edge, JPEG, stepped down until it is at most 150 KB.
  function makeThumb(canvas) {
    var s = Core.fitSize(canvas.width, canvas.height, Core.THUMB_EDGE); var t = makeCanvas(s.width, s.height);
    t.getContext('2d').drawImage(canvas, 0, 0, s.width, s.height);
    var qs = [0.8, 0.65, 0.5, 0.35];
    return qs.reduce(function (p, q) {
      return p.then(function (blob) { return blob && blob.size <= Core.THUMB_MAX_BYTES ? blob : canvasBlob(t, 'image/jpeg', q); });
    }, Promise.resolve(null)).then(function (blob) {
      if (blob.size <= Core.THUMB_MAX_BYTES) return blob;
      var s2 = Core.fitSize(canvas.width, canvas.height, 320); var t2 = makeCanvas(s2.width, s2.height);
      t2.getContext('2d').drawImage(canvas, 0, 0, s2.width, s2.height);
      return canvasBlob(t2, 'image/jpeg', 0.5).then(function (b) { release(t2); return b; });
    }).then(function (b) { release(t); return b; }, function (e) { release(t); throw e; });
  }

  // A picked file -> { original, thumb, width, height } drawn at `quality` (JPEG, under the iOS canvas cap). The file is
  // decoded by createImageBitmap, else by an <img> (older Safari). Rejects when this browser cannot read it at all
  // (e.g. HEIC outside Safari); the caller may then send the file as it is.
  function decodeFile(f) {
    var viaImg = function () {
      return readDataUrl(f).then(function (url) {
        return new Promise(function (resolve, reject) { var im = new Image(); im.onload = function () { resolve(im); }; im.onerror = function () { reject(new Error('this browser cannot read ' + (f.type || 'this file type'))); }; im.src = url; });
      });
    };
    if (!window.createImageBitmap) return viaImg();
    return window.createImageBitmap(f).catch(viaImg);
  }
  function renderFile(f, opts) {
    return decodeFile(f).then(function (src) {
      var w = src.naturalWidth || src.width; var h = src.naturalHeight || src.height;
      return renderImage(src, w, h, opts).then(function (r) { if (src.close) src.close(); return r; }, function (e) { if (src.close) src.close(); throw e; });
    });
  }
  function readDataUrl(blob) {
    return new Promise(function (resolve, reject) { var r = new FileReader(); r.onload = function () { resolve(String(r.result)); }; r.onerror = function () { reject(r.error || new Error('could not read the file')); }; r.readAsDataURL(blob); });
  }
  // A file this browser cannot draw (HEIC outside Safari): sent as it is, the server keeps it and makes the thumb.
  function sendAsIs(f, meta) {
    var fd = new FormData();
    fd.append('client_uuid', Core.uuid());
    ['project', 'job_id', 'stage', 'taken_at', 'caption', 'caption_source', 'device'].forEach(function (k) { if (meta[k] != null && meta[k] !== '') fd.append(k, String(meta[k])); });
    // Browsers other than Safari send a .heic with no type (or octet-stream); the server matches the declared type and
    // then checks the bytes, so name it from the extension.
    var type = Core.baseMime(f.type); var ext = (/\.([a-z0-9]{2,5})$/i.exec(f.name || '') || [])[1];
    var byExt = { heic: 'image/heic', heif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[String(ext || '').toLowerCase()];
    var body = (!type || type === 'application/octet-stream') && byExt ? new Blob([f], { type: byExt }) : f;
    fd.append('original', body, f.name || 'photo');
    var send = function (tok) { return window.fetch(uploadUrl(meta), { method: 'POST', body: fd, headers: tok ? { 'X-CSRF-Token': tok } : {}, credentials: 'same-origin' }); };
    return send(csrf()).then(function (res) {
      if (res.ok) return res;
      return responseError(res).then(function (d) { throw new Error(d); });
    });
  }

  // ---------- position ----------
  var position = null; var watchId = null;
  function startGps(onChange) {
    if (!navigator.geolocation || watchId != null) return;
    try {
      watchId = navigator.geolocation.watchPosition(function (p) {
        position = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }; onChange && onChange();
      }, function () { /* denied or unavailable: capture continues without GPS */ }, { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 });
    } catch (e) { /* ignore */ }
  }

  var cameraMetadata;
  // ---------- page wiring ----------
  function init() {
    var root = document.querySelector('[data-cam-root]');
    if (!root) return;
    var $ = function (s) { return root.querySelector('[data-cam="' + s + '"]'); };
    var $$ = function (s) { return Array.prototype.slice.call(root.querySelectorAll('[data-cam="' + s + '"]')); };
    var video = $('video'); var stream = null; var track = null;
    var jobs = []; try { jobs = JSON.parse(document.getElementById('rh-camera-jobs').textContent || '[]'); } catch (e) { jobs = []; }
    var recorder = null; var chunks = []; var recTimer = null; var recStart = 0; var recThumb = null; var recTick = null;
    var captionSource = ''; var pending = null;
    var listening = null;
    var finishCaption = null;
    var captionTimer;
    function settleCaption() {
      clearTimeout(captionTimer);
      if (finishCaption) finishCaption();
      finishCaption = null;
    }
    function cancelSpeech() {
      var previous = listening;
      settleCaption();
      listening = null;
      $('quick-caption').setAttribute('aria-pressed', 'false');
      if (previous) { try { previous.abort(); } catch {} }
    }
    window.addEventListener('pagehide', cancelSpeech);
    var checklistItem = root.getAttribute('data-checklist-item') || '';
    function syncForItem() { $('for-item').hidden = !checklistItem; }
    $('for-item-clear').addEventListener('click', function () { checklistItem = ''; syncForItem(); });
    syncForItem();

    function toast(msg) { var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(function () { t.hidden = true; }, 2500); }
    // fix-photos-camera: a failure stays on screen, in words, until dismissed (a toast is gone in 2.5 s).
    function showError(text) { var box = $('error'); if (!box) { toast(text); return; } $('error-text').textContent = text; box.hidden = false; }
    errorSinks.push(showError);
    if ($('error-dismiss')) $('error-dismiss').addEventListener('click', function () { $('error').hidden = true; $('error-text').textContent = ''; });

    function syncFrame() {
      var ratio = settings.aspect === '16:9' ? 16 / 9 : 4 / 3;
      var portrait = video.videoHeight > video.videoWidth;
      root.style.setProperty('--cam-frame-ratio', portrait ? 1 / ratio : ratio);
    }
    video.addEventListener('resize', syncFrame);
    // settings controls
    function syncSettingsUi() {
      $$('quality').forEach(function (b) { b.setAttribute('aria-pressed', String(b.value === settings.quality)); });
      $$('aspect').forEach(function (b) { b.setAttribute('aria-pressed', String(b.value === settings.aspect)); });
      $$('stage').forEach(function (b) { b.setAttribute('aria-pressed', String(b.value === settings.stage)); });
      $$('mode').forEach(function (b) { b.setAttribute('aria-pressed', String(b.value === settings.mode)); });
      ['stamp', 'edit', 'open', 'save'].forEach(function (k) { var el = $('opt-' + k); if (el) el.checked = !!settings[k]; });
      syncFrame();
      root.setAttribute('data-aspect', settings.aspect); root.setAttribute('data-mode', settings.mode);
      $('shutter').setAttribute('aria-label', settings.mode === 'video' ? (recorder ? words('Stop recording', 'Detener grabación') : words('Record video', 'Grabar video')) : settings.mode === 'scan' ? words('Scan page', 'Escanear página') : words('Take photo', 'Tomar foto'));
      if (typeof renderScan === 'function') renderScan(); // r13-photos: the scan panel follows the mode
    }
    $$('quality').forEach(function (b) { b.addEventListener('click', function () { setSetting('quality', b.value); syncSettingsUi(); }); });
    $$('aspect').forEach(function (b) { b.addEventListener('click', function () { setSetting('aspect', b.value); syncSettingsUi(); }); });
    $$('stage').forEach(function (b) { b.addEventListener('click', function () { setSetting('stage', b.value); syncSettingsUi(); }); });
    $$('mode').forEach(function (b) { b.addEventListener('click', function () { if (recorder) return; setSetting('mode', b.value); syncSettingsUi(); }); });
    ['stamp', 'edit', 'open', 'save'].forEach(function (k) { $('opt-' + k).addEventListener('change', function (e) { setSetting(k, e.target.checked); }); });
    $('settings-toggle').addEventListener('click', function () { var s = $('settings'); s.hidden = !s.hidden; this.setAttribute('aria-expanded', String(!s.hidden)); });

    // job picker
    var picker = $('job');
    picker.addEventListener('change', cancelSpeech);
    function renderJobs() {
      var sorted = Core.sortJobsByDistance(jobs, position);
      var cur = picker.value || settings.job;
      picker.innerHTML = '';
      var none = document.createElement('option'); none.value = ''; none.textContent = words('Needs job', 'Sin trabajo asignado'); picker.appendChild(none);
      sorted.forEach(function (j) {
        var o = document.createElement('option'); o.value = String(j.id);
        var d = Core.formatDistance(j.distance_km);
        o.textContent = (j.job_code || ('#' + j.id)) + (j.customer_name ? ' · ' + j.customer_name : '') + (j.address ? ' · ' + j.address : '') + (d ? ' · ' + d : '');
        picker.appendChild(o);
      });
      picker.value = cur; if (picker.value !== cur) picker.value = '';
      picker.dispatchEvent(new Event('camera-job-selected'));
    }
    var pre = root.getAttribute('data-preselect-job');
    if (pre) { setSetting('job', pre); picker.value = pre; }
    // r11 photos (BQ-13): a pick made on this page (or a job named in the link) is never overridden by auto-filing.
    var manualPick = !!pre;
    picker.addEventListener('change', function () { manualPick = true; hideGeo(); setSetting('job', picker.value); });
    renderJobs();

    // ---------- geofence auto-filing (BQ-13) ----------
    // Inside one job's circle (job lat/lng + its radius, default 150 m): that job is picked and a toast says so.
    // Inside two overlapping circles: the camera asks which one. Weak fixes (accuracy over 100 m) file nothing.
    var geoCfg = { defaultRadius: Number(root.getAttribute('data-geofence-m')) || 150, maxAccuracy: Number(root.getAttribute('data-geofence-accuracy')) || 100 };
    var geoAsked = ''; var geoFiled = '';
    function hideGeo() { var g = $('geo'); if (g) g.hidden = true; }
    function pickJob(id, why) {
      picker.value = String(id); if (picker.value !== String(id)) return;
      setSetting('job', picker.value);
      picker.dispatchEvent(new Event('camera-job-selected'));
      var j = jobs.filter(function (x) { return String(x.id) === String(id); })[0];
      $('gps').textContent = words('GPS on · at ', 'GPS activado · en ') + (j ? (j.job_code || ('#' + j.id)) : 'job');
      if (why) toast(why);
    }
    function askGeo(list) {
      var g = $('geo'); var box = $('geo-choices'); if (!g || !box) return;
      box.innerHTML = '';
      list.forEach(function (j) {
        var b = document.createElement('button'); b.type = 'button'; b.className = 'chip cam-chip';
        b.textContent = (j.job_code || ('#' + j.id)) + (j.customer_name ? ' · ' + j.customer_name : '') + ' · ' + j.distance_m + ' m';
        b.addEventListener('click', function () { manualPick = true; hideGeo(); pickJob(j.id, 'Filing to ' + (j.job_code || ('#' + j.id))); });
        box.appendChild(b);
      });
      g.hidden = false;
    }
    function geofence() {
      if (manualPick || checklistItem) return;
      var m = Core.geofenceMatch(jobs, position, geoCfg);
      if (m.state === 'one') {
        hideGeo();
        if (geoFiled !== String(m.job.id) || picker.value !== String(m.job.id)) { geoFiled = String(m.job.id); pickJob(m.job.id, words('At ', 'En ') + (m.job.job_code || ('#' + m.job.id)) + words(': photos file to this job', ' · Las fotos se guardarán en este trabajo')); }
      } else if (m.state === 'many') {
        var key = m.jobs.map(function (j) { return j.id; }).join(',');
        if (geoAsked !== key) { geoAsked = key; askGeo(m.jobs); }
      }
    }
    $('geo-dismiss') && $('geo-dismiss').addEventListener('click', function () { manualPick = true; hideGeo(); });
    startGps(function () { renderJobs(); $('gps').textContent = words('GPS on', 'GPS activado'); geofence(); });

    // flash / torch
    var torchOn = false;
    function setupTorch() {
      var caps = track && track.getCapabilities ? track.getCapabilities() : {};
      $('torch').hidden = !(caps && caps.torch);
    }
    $('torch').addEventListener('click', function () {
      if (!track) return; torchOn = !torchOn;
      track.applyConstraints({ advanced: [{ torch: torchOn }] }).then(function () { $('torch').setAttribute('aria-pressed', String(torchOn)); }).catch(function () { toast(words('Flash not available', 'Flash no disponible')); });
    });

    // A manual start lasts for this visit. Returning to the app must respect that choice.
    var cameraWanted = settings.open;
    var cameraRequest = 0;
    function startCamera() {
      cameraWanted = true;
      var request = ++cameraRequest;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { $('status').textContent = words('This browser cannot open the camera. Use Upload existing.', 'Este navegador no admite la cámara. Usa «Subir archivos».'); return Promise.resolve(); }
      stopCamera(); torchOn = false; $('torch').setAttribute('aria-pressed', 'false');
      var ar = Core.ASPECTS[settings.aspect];
      var wide = (settings.quality === 'superfine' || settings.quality === 'ultra') ? 4096 : 1920;
      var c = { video: { facingMode: { ideal: 'environment' }, width: { ideal: wide }, height: { ideal: Math.round(wide / ar) } }, audio: false };
      return navigator.mediaDevices.getUserMedia(c).then(function (s) {
        if (request !== cameraRequest || document.hidden) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
        stream = s; track = s.getVideoTracks()[0]; video.srcObject = s; video.setAttribute('playsinline', ''); video.muted = true;
        $('start').hidden = true; $('status').textContent = '';
        setupTorch(); return video.play().catch(function () {});
      }).catch(function (err) {
        if (request !== cameraRequest) return;
        cameraWanted = false;
        $('start').hidden = false; $('status').textContent = err && err.name === 'NotAllowedError' ? words('Camera permission is blocked. Allow it in the browser settings, or use Upload existing.', 'El acceso a la cámara está bloqueado. Habilítalo en la configuración del navegador o usa «Subir archivos».') : words('Could not open the camera. Use Upload existing.', 'No se pudo abrir la cámara. Usa «Subir archivos».');
        reportError(words('Could not open the camera', 'No se pudo abrir la cámara'), err);
      });
    }
    function stopCamera() { if (stream) stream.getTracks().forEach(function (t) { t.stop(); }); stream = null; track = null; }
    $('start').addEventListener('click', startCamera);
    function pauseCamera() {
      ++cameraRequest;
      if (!recorder) stopCamera();
    }
    function resumeCamera() {
      if (document.hidden) return;
      if (cameraWanted && !stream) startCamera();
      // Phones can regain connectivity while the page is suspended and miss the online event.
      if (navigator.onLine) flush().catch(function () {});
    }
    document.addEventListener('visibilitychange', function () { if (document.hidden) pauseCamera(); else resumeCamera(); });
    window.addEventListener('pagehide', pauseCamera);
    window.addEventListener('pageshow', function (event) { if (event.persisted) resumeCamera(); });

    // review (Edit after capture)
    function captionFields() {
      var cap = $('caption').value.trim();
      return cap ? { caption: cap, caption_source: captionSource === 'voice' ? 'voice' : 'typed' } : {};
    }
    var pendingDistance = null; // LiDAR (2026-11-29): a depth median measured in the app rides the next still capture only
    function currentMeta(extra) {
      var m = { project: root.getAttribute('data-project') || null, job_id: picker.value || null, stage: settings.stage, taken_at: new Date().toISOString(), device: (navigator.userAgent || '').slice(0, 120) };
      if (position) { m.lat = position.lat; m.lng = position.lng; m.gps_accuracy_m = position.accuracy; }
      if (checklistItem) m.checklist_item_id = checklistItem;
      Object.assign(m, captionFields());
      if (pendingDistance != null) { m.distance_m = pendingDistance; pendingDistance = null; } // consumed by this capture; import flows below delete it again, like GPS
      for (var k in (extra || {})) m[k] = extra[k];
      return m;
    }
    cameraMetadata = currentMeta;
    function finishItem(item, previousCaption) {
      if (picker.value === String(item.meta.job_id || '') && $('caption').value.trim() === (previousCaption ?? item.meta.caption ?? '')) {
        $('caption').value = ''; captionSource = '';
      }
      if (settings.save) saveToDevice(item.original, item.client_uuid);
      return enqueue(item).then(function (it) { toast(it.stored === 'page' ? words('Uploading (this browser would not keep a copy offline)', 'Subiendo el archivo. El navegador no pudo guardar una copia sin conexión.') : words('Saved to queue', 'Guardado en la cola')); }, function (e) { reportError(words('Could not save the photo', 'No se pudo guardar la foto'), e); });
    }
    // fix-photos-camera: the review used to show URL.createObjectURL(thumb). On Marcos's iPhone that blob: URL did not
    // load (only the alt text showed). The preview is now the image's bytes as a data: URL (no blob: URL, no fetch);
    // if the thumb will not decode it tries the full photo, then says so in words. Keep still saves the photo.
    var reviewToken = 0;
    function freeReviewUrl() { reviewToken++; var im = $('review-img'); im.onload = im.onerror = null; im.removeAttribute('src'); var m = $('review-msg'); if (m) m.hidden = true; }
    function showPreview(item) {
      var im = $('review-img'); var token = ++reviewToken; var msg = $('review-msg');
      if (msg) msg.hidden = true;
      var sources = [item.thumb]; if (item.original && /^image\//.test(item.original.type || '') && item.original.size <= 12 * 1024 * 1024) sources.push(item.original);
      var fail = function (why) {
        if (token !== reviewToken) return;
        if (msg) { msg.textContent = words('The preview could not be shown (', 'No se pudo mostrar la vista previa (') + describe(why) + words('). Keep still saves the photo.', '). Pulsa «Conservar» para guardar la foto.'); msg.hidden = false; }
        reportError(words('Photo preview failed', 'No se pudo mostrar la vista previa'), why);
      };
      var next = function (i, lastErr) {
        if (token !== reviewToken) return;
        if (i >= sources.length) return fail(lastErr);
        readDataUrl(sources[i]).then(function (url) {
          if (token !== reviewToken) return;
          im.onload = function () { im.onload = im.onerror = null; };
          im.onerror = function () { im.onload = im.onerror = null; next(i + 1, new Error('the picture would not decode')); };
          im.src = url;
        }, function (err) { next(i + 1, err); });
      };
      next(0, null);
    }
    function review(item) {
      if (!settings.edit) return finishItem(item);
      pending = item; showPreview(item);
      $('review-caption').value = item.meta.caption || ''; $('review').hidden = false; return null;
    }
    $('review-keep').addEventListener('click', function () {
      if (!pending) return; var item = pending; pending = null; $('review').hidden = true; freeReviewUrl();
      var previousCaption = item.meta.caption || '';
      var cap = $('review-caption').value.trim();
      if (cap !== previousCaption) {
        if (cap) { item.meta.caption = cap; item.meta.caption_source = 'typed'; }
        else { delete item.meta.caption; delete item.meta.caption_source; }
      }
      finishItem(item, previousCaption);
    });
    $('review-discard').addEventListener('click', function () { pending = null; $('review').hidden = true; freeReviewUrl(); });
    function saveToDevice(blob, name) {
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name + (/^video\/mp4/.test(blob.type) ? '.mp4' : /^video\//.test(blob.type) ? '.webm' : '.jpg');
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    }

    // photo capture
    // The first frames can arrive after the stream: wait up to 1.5 s for a decoded frame (readyState 2+); with a frame
    // size but no readyState after that, try anyway; with no frame size at all, give up and say so.
    function frameReady() {
      return new Promise(function (resolve) {
        var t0 = Date.now();
        (function check() {
          var sized = !!(video.videoWidth && video.videoHeight);
          if (sized && video.readyState >= 2) return resolve(true);
          if (Date.now() - t0 > 1500) return resolve(sized);
          setTimeout(check, 100);
        })();
      });
    }
    function takePhoto() {
      if (!stream) { reportError(words('Could not take the photo', 'No se pudo tomar la foto'), words('the camera is not open. Tap Open camera, or use Upload existing.', 'abre la cámara o usa «Subir archivos».')); return; }
      if (finishCaption) return;
      var meta = currentMeta();
      // Freeze the frame at the shutter. Only saving it waits for the speech engine's last words.
      var captionReady = listening ? new Promise(function (resolve) {
        finishCaption = function () { resolve(picker.value === String(meta.job_id || '') ? captionFields() : {}); };
        captionTimer = setTimeout(cancelSpeech, 2500);
        try { listening.stop(); } catch { cancelSpeech(); }
      }) : null;
      frameReady().then(function (ready) {
        if (!ready) { reportError(words('Could not take the photo', 'No se pudo tomar la foto'), 'the camera has not sent a picture yet (' + video.videoWidth + ' x ' + video.videoHeight + '). Wait a second and try again.'); return; }
        snap(meta, captionReady);
      });
    }
    function snap(meta, captionReady) {
      root.classList.add('flash'); setTimeout(function () { root.classList.remove('flash'); }, 120);
      var when = new Date(meta.taken_at);
      var opts = { aspect: settings.aspect, quality: settings.quality, stamp: settings.stamp, when: when, pos: position };
      var big = (settings.quality === 'superfine' || settings.quality === 'ultra') && window.ImageCapture && track;
      var shot = big ? new ImageCapture(track).takePhoto().then(createImageBitmap).then(function (bmp) { return renderImage(bmp, bmp.width, bmp.height, opts); }).catch(function () { return renderImage(video, video.videoWidth, video.videoHeight, opts); })
        : renderImage(video, video.videoWidth, video.videoHeight, opts);
      Promise.all([shot, captionReady]).then(function (results) {
        var image = results[0];
        Object.assign(meta, results[1], { width: image.width, height: image.height });
        review({ client_uuid: Core.uuid(), original: image.original, thumb: image.thumb, meta: meta });
      }).catch(function (e) { reportError(words('Could not take the photo', 'No se pudo tomar la foto'), e); });
    }

    // ---- r13-photos: Scan mode (JN #44) ----
    // Each shutter press grabs a frame, finds the page edges on a small copy (Core.detectDocQuad), flattens the page at
    // full size (Core.warpQuad) and keeps it here. "Save PDF" sends the pages (JPEG) to POST /field/camera
    // action=scan-pdf, which files one PDF on the job's Documents tab. Pages stay in memory only (never queued offline).
    var scanPages = [];
    var scanMax = Number(root.getAttribute('data-scan-max')) || Core.SCAN_MAX_PAGES;
    function renderScan() {
      var box = $('scan'); if (!box || !scanPages) return;
      box.hidden = settings.mode !== 'scan';
      var list = $('scan-pages'); list.innerHTML = '';
      scanPages.forEach(function (pg, i) { var li = document.createElement('li'); var img = document.createElement('img'); img.src = pg.url; img.alt = words('Page ', 'Página ') + (i + 1); img.style.cssText = 'width:56px;height:72px;object-fit:cover;border-radius:4px'; li.appendChild(img); list.appendChild(li); });
      $('scan-count').textContent = scanPages.length;
      $('scan-finish').disabled = !scanPages.length || root.getAttribute('data-scan-file') !== '1';
    }
    function scanPage() {
      if (!video.videoWidth) { toast(words('Camera is not ready', 'La cámara todavía no está lista')); return; }
      if (scanPages.length >= scanMax) { toast(words('A scan holds ', 'El máximo por escaneo es de ') + scanMax + words(' pages. Save this one first.', ' páginas. Guarda este escaneo primero.')); return; }
      var full = Core.fitSize(video.videoWidth, video.videoHeight, 2000);
      var c = makeCanvas(full.width, full.height); var cx = c.getContext('2d'); cx.drawImage(video, 0, 0, full.width, full.height);
      var small = Core.fitSize(full.width, full.height, 320);
      var sc = makeCanvas(small.width, small.height); var sx = sc.getContext('2d'); sx.drawImage(c, 0, 0, small.width, small.height);
      var quad = Core.detectDocQuad(sx.getImageData(0, 0, small.width, small.height).data, small.width, small.height);
      var out;
      if (quad) {
        var q = Core.scaleQuad(quad, full.width / small.width, full.height / small.height);
        var size = Core.scanOutSize(q, Core.SCAN_MAX_EDGE);
        var px = Core.warpQuad(cx.getImageData(0, 0, full.width, full.height).data, full.width, full.height, q, size.width, size.height);
        out = makeCanvas(size.width, size.height); out.getContext('2d').putImageData(new ImageData(px, size.width, size.height), 0, 0);
      } else { out = c; toast(words('Page edges not found: kept the whole frame', 'No se detectaron bordes. Se conservó la imagen completa.')); }
      canvasBlob(out, 'image/jpeg', 0.85).then(function (blob) { scanPages.push({ blob: blob, url: URL.createObjectURL(blob) }); renderScan(); if (quad) toast(words('Page ', 'Página ') + scanPages.length + words(' added', ' agregada')); }, function () { toast(words('Could not keep that page', 'No se pudo guardar la página')); });
    }
    function clearScan() { scanPages.forEach(function (pg) { URL.revokeObjectURL(pg.url); }); scanPages = []; renderScan(); }
    if ($('scan')) {
      $('scan-undo').addEventListener('click', function () { var pg = scanPages.pop(); if (pg) URL.revokeObjectURL(pg.url); renderScan(); });
      $('scan-clear').addEventListener('click', clearScan);
      $('scan-finish').addEventListener('click', function () {
        if (!scanPages.length) return;
        var fd = new FormData();
        fd.append('project', root.getAttribute('data-project') || ''); fd.append('action', 'scan-pdf');
        fd.append('job_id', picker.value || ''); fd.append('title', $('scan-title').value || '');
        scanPages.forEach(function (pg, i) { fd.append('pages', pg.blob, 'page-' + (i + 1) + '.jpg'); });
        var btn = $('scan-finish'); btn.disabled = true; toast(words('Saving the scan...', 'Guardando el escaneo…'));
        window.fetch('/field/camera?format=json', { method: 'POST', body: fd, credentials: 'same-origin', headers: { 'X-CSRF-Token': csrf(), Accept: 'application/json' } })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (b) { return { ok: r.ok, b: b }; }); })
          .then(function (res) { if (res.ok && res.b && res.b.result) { toast((!cameraSpanish && res.b.flash) || words('Scan saved', 'Escaneo guardado')); clearScan(); } else { toast(cameraSpanish ? 'No se guardó el escaneo. Comprueba el trabajo y vuelve a intentarlo.' : 'Not saved: ' + ((res.b && (res.b.error || res.b.message)) || 'try again')); renderScan(); } },
            function () { toast(words('Not saved: no connection. The pages are still here.', 'No se guardó el archivo porque no hay conexión. Las páginas siguen aquí.')); renderScan(); });
      });
    }
    // ---- end r13-photos ----

    // video capture
    function pickMime() {
      var list = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
      for (var i = 0; i < list.length; i++) { if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(list[i])) return list[i]; }
      return '';
    }
    var starting = false;
    function startRecording() {
      if (starting) return; starting = true;
      if (!window.MediaRecorder || !stream) { starting = false; reportError(words('Could not record video', 'No se pudo grabar el video'), words('video recording is not supported in this browser', 'este navegador no admite la grabación de video')); return; }
      navigator.mediaDevices.getUserMedia({ audio: true }).then(function (a) { return a; }, function () { return null; }).then(function (audio) {
        var s = new MediaStream(stream.getVideoTracks().concat(audio ? audio.getAudioTracks() : []));
        var mime = pickMime(); chunks = [];
        recorder = new MediaRecorder(s, mime ? { mimeType: mime, videoBitsPerSecond: 1500000 } : { videoBitsPerSecond: 1500000 });
        recorder.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
        recorder.onstop = function () {
          clearTimeout(recTimer); clearInterval(recTick); if (audio) audio.getTracks().forEach(function (t) { t.stop(); });
          var recType = Core.baseMime((recorder && recorder.mimeType) || (chunks[0] && chunks[0].type) || '') || 'video/webm'; // Safari records MP4
          var blob = new Blob(chunks, { type: recType }); var took = new Date(recStart); recorder = null; root.classList.remove('recording'); syncSettingsUi();
          $('timer').hidden = true;
          var item = { client_uuid: Core.uuid(), original: blob, thumb: recThumb, meta: currentMeta({ taken_at: took.toISOString() }) };
          item.meta.kind = 'video'; review(item);
        };
        // First frame as the thumb.
        // Stop stays unavailable until the thumb exists, so a quick stop cannot produce a video without one.
        renderImage(video, video.videoWidth, video.videoHeight, { aspect: settings.aspect, quality: 'normal', stamp: false }).then(function (r) { recThumb = r.thumb; }).then(function () {
        recStart = Date.now(); recorder.start(1000); starting = false; root.classList.add('recording'); syncSettingsUi();
        $('timer').hidden = false; recTick = setInterval(function () { var s2 = Math.floor((Date.now() - recStart) / 1000); $('timer').textContent = Math.floor(s2 / 60) + ':' + (s2 % 60 < 10 ? '0' : '') + (s2 % 60); }, 500);
        recTimer = setTimeout(function () { if (recorder && recorder.state !== 'inactive') recorder.stop(); }, Core.MAX_VIDEO_MS);
        }, function (err) { recorder = null; starting = false; reportError(words('Could not start recording', 'No se pudo iniciar la grabación'), err); });
      });
    }
    $('shutter').addEventListener('click', function () {
      if (settings.mode === 'video') { if (starting) return; if (recorder) recorder.stop(); else startRecording(); return; }
      if (settings.mode === 'scan') { scanPage(); return; }
      takePhoto();
    });

    // Upload existing
    $('file').addEventListener('change', function (e) {
      var files = Array.prototype.slice.call(e.target.files || []); e.target.value = '';
      var added = 0;
      files.reduce(function (p, f) { return p.then(function () { return importFile(f).then(function (ok) { if (ok) added++; }); }); }, Promise.resolve())
        .then(function () { toast(added === files.length ? added + words(' added to the queue', ' en la cola') : added + words(' of ', ' de ') + files.length + words(' added', ' agregada')); });
    });
    function importFile(f) {
      var when = new Date(f.lastModified || Date.now());
      var isVideo = /^video\//.test(f.type);
      var meta = function () { var m = currentMeta({ taken_at: when.toISOString() }); delete m.lat; delete m.lng; delete m.gps_accuracy_m; delete m.distance_m; return m; }; // device GPS says nothing about where an old file was shot
      var prep = isVideo ? videoThumb(f).then(function (thumb) { return { original: f, thumb: thumb }; })
        : renderFile(f, { aspect: null, quality: settings.quality, stamp: settings.stamp, when: when, pos: null });
      return prep.then(function (r) {
        var item = { client_uuid: Core.uuid(), original: r.original, thumb: r.thumb, meta: meta() };
        if (isVideo) item.meta.kind = 'video';
        return enqueue(item).then(function () { return true; });
      }, function (err) {
        if (isVideo || !/^image\//.test(f.type || 'image/')) throw err;
        return sendAsIs(f, meta()).then(function () { changed(); return true; }); // e.g. HEIC this browser cannot draw: the server keeps it
      }).catch(function (err) { reportError(words('Could not add ', 'No se pudo agregar ') + (f.name || words('a file', 'un archivo')), err); return false; });
    }
    function videoThumb(file) {
      return new Promise(function (resolve, reject) {
        var v = document.createElement('video'); v.muted = true; v.preload = 'auto'; var url = URL.createObjectURL(file);
        v.onloadeddata = function () { v.currentTime = 0; };
        v.onseeked = function () { renderImage(v, v.videoWidth, v.videoHeight, { aspect: null, quality: 'normal', stamp: false }).then(function (r) { URL.revokeObjectURL(url); resolve(r.thumb); }, reject); };
        v.onerror = function () { URL.revokeObjectURL(url); reject(new Error('unreadable video')); }; v.src = url;
      });
    }

    // ---- CompanyCam completion part 2 (2026-11-29): the iOS app's native capture modes ----
    // In the app, the RankHubCamera plugin records TRUE dual video (front and
    // rear at once, AVFoundation MultiCam) and imports 360 photos from the library. The clips and the
    // photo enter the same offline queue as everything else, carrying pair_id/pair_role/projection in
    // their meta (public/camera-core.js buildFormData forwards them to the ingest). On the plain web
    // none of this renders: the server still detects 360 uploads itself, and two clips can be paired
    // after the fact on the photo page. A device that cannot do MultiCam gets ONE rear clip and the
    // page says so — a pair is never faked.
    var NativeCam = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.RankHubCamera;
    if (NativeCam && window.Capacitor.convertFileSrc) {
      var modeBtns = $$('mode'); var modeBar = modeBtns.length ? modeBtns[0].parentNode : null;
      function nativeButton(label, fn) {
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'chip cam-chip'; b.textContent = label;
        b.addEventListener('click', function () { fn().catch(function (e) { reportError(label + ' failed', e); }); });
        if (modeBar) modeBar.appendChild(b);
        return b;
      }
      function fetchNativeFile(path, name, type) {
        return window.fetch(window.Capacitor.convertFileSrc(path)).then(function (r) { return r.blob(); })
          .then(function (blob) { return new File([blob], name, { type: type || blob.type || 'application/octet-stream' }); });
      }
      function queueVideoFile(f, extra) {
        return videoThumb(f).then(function (thumb) {
          var m = currentMeta({ taken_at: new Date(f.lastModified || Date.now()).toISOString() });
          delete m.lat; delete m.lng; delete m.gps_accuracy_m; delete m.distance_m;
          m.kind = 'video'; Object.assign(m, extra || {});
          return enqueue({ client_uuid: Core.uuid(), original: f, thumb: thumb, meta: m });
        });
      }
      nativeButton(words('Dual video', 'Video dual'), function () {
        return NativeCam.recordDualVideo({}).then(function (res) {
          if (!res || res.cancelled) { toast(words('Dual video cancelled', 'Grabación dual cancelada')); return null; }
          if (res.dual && res.frontPath && res.rearPath) {
            var pairId = Core.uuid();
            return Promise.all([
              fetchNativeFile(res.frontPath, 'dual-front.mov', 'video/quicktime'),
              fetchNativeFile(res.rearPath, 'dual-rear.mov', 'video/quicktime')
            ]).then(function (files) {
              return queueVideoFile(files[0], { pair_id: pairId, pair_role: 'front' })
                .then(function () { return queueVideoFile(files[1], { pair_id: pairId, pair_role: 'rear' }); });
            }).then(function () { toast(words('Dual video saved to the queue (front + rear)', 'Video dual guardado en la cola (frontal y posterior)')); });
          }
          if (res.rearPath) {
            return fetchNativeFile(res.rearPath, 'video.mov', 'video/quicktime').then(function (f) {
              return queueVideoFile(f, null);
            }).then(function () { toast(words('This device cannot record front and rear together — saved the rear video only. Pair two clips on the photo page instead.', 'Este dispositivo solo pudo grabar con la cámara posterior. Puedes combinar dos videos en la página de fotos.')); });
          }
          toast(words('Recording produced no file', 'La grabación no generó un archivo'));
          return null;
        });
      });
      // LiDAR (2026-11-29): measure the distance to the subject with the scanner; the median rides
      // the next still photo as distance_m (migration 521). No LiDAR hardware: the plugin says so
      // and nothing is attached — never an estimated number.
      var lidarBtn = nativeButton('LiDAR', function () {
        return NativeCam.captureDepth({}).then(function (res) {
          if (!res || !res.supported) { toast(words('No LiDAR scanner on this device', 'Este dispositivo no tiene sensor LiDAR')); return; }
          if (res.median_m == null) { toast(words('No depth reading — face the subject and try again', 'No se pudo medir la profundidad. Apunta al objeto e inténtalo de nuevo.')); return; }
          pendingDistance = Math.round(Number(res.median_m) * 100) / 100;
          lidarBtn.textContent = 'LiDAR ' + pendingDistance.toFixed(1) + ' m';
          toast(words('Distance ', 'Distancia ') + pendingDistance.toFixed(1) + words(' m — it rides the next photo', ' m · Se guardará con la próxima foto'));
        });
      });
      lidarBtn.title = words('Measure distance to the subject (LiDAR)', 'Medir la distancia al objeto con LiDAR');
      nativeButton(words('360 photo', 'Foto de 360°'), function () {
        return NativeCam.pick360({}).then(function (res) {
          if (!res || res.cancelled) { toast(words('360 import cancelled', 'Importación de 360° cancelada')); return null; }
          return fetchNativeFile(res.path, res.name || 'pano.jpg', 'image/jpeg').then(function (f) {
            // The original bytes go up untouched (a re-encode would strip the GPano XMP the server
            // detects); only the thumb is rendered here. The plugin's projection hint rides along.
            return renderFile(f, { aspect: null, quality: 'normal', stamp: false }).then(function (r) {
              var m = currentMeta({ taken_at: new Date(f.lastModified || Date.now()).toISOString() });
              delete m.lat; delete m.lng; delete m.gps_accuracy_m; delete m.distance_m;
              if (res.projection) m.projection = res.projection;
              return enqueue({ client_uuid: Core.uuid(), original: f, thumb: r.thumb, meta: m });
            });
          }).then(function () { toast(words('360 photo saved to the queue', 'Foto de 360° guardada en la cola')); });
        });
      });
    }

    // Quick Caption
    var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    var speechLang = cameraSpanish ? 'es-US' : document.documentElement.lang || 'en-US';
    if (speechLang === 'en') speechLang = 'en-US';
    if (Rec && typeof Rec.available === 'function' && typeof Rec.install === 'function') {
      $('offline-voice-setup').hidden = false;
      $('offline-voice-install').addEventListener('click', async function () {
        var msg = $('offline-voice-status');
        var options = { langs: [speechLang], processLocally: true };
        this.disabled = true;
        try {
          var state = await Rec.available(options);
          if (state === 'available') { msg.textContent = words('Offline dictation is ready.', 'El dictado sin conexión está listo.'); return; }
          if (state === 'unavailable') { msg.textContent = words('Offline speech is unavailable for this language.', 'El dictado sin conexión no está disponible en este idioma.'); return; }
          if (!navigator.onLine) { msg.textContent = words('Reconnect to download the speech language pack.', 'Conéctate para descargar el paquete de idioma de voz.'); return; }
          msg.textContent = words('Preparing the speech language pack…', 'Preparando el paquete de idioma de voz…');
          msg.textContent = await Rec.install(options) ? words('Offline dictation is ready.', 'El dictado sin conexión está listo.') : words('Download did not finish. Try again.', 'La descarga no terminó. Inténtalo de nuevo.');
        } catch { msg.textContent = words('Could not prepare offline dictation on this device.', 'No se pudo preparar el dictado sin conexión en este dispositivo.'); }
        finally { this.disabled = false; }
      });
    }
    $('quick-caption').addEventListener('click', function () {
      var cap = $('caption');
      if (!Rec) { cap.focus(); toast(words('Voice is not available here. Type the caption.', 'El dictado no está disponible. Escribe la descripción.')); return; }
      if (listening) { listening.stop(); return; }
      var r = new Rec();
      var captionJob = picker.value;
      r.lang = speechLang;
      r.interimResults = false;
      r.maxAlternatives = 1;
      if (!navigator.onLine && 'processLocally' in r) r.processLocally = true;
      var btn = $('quick-caption');
      function finished() {
        if (listening !== r) return;
        listening = null;
        btn.setAttribute('aria-pressed', 'false');
        settleCaption();
      }
      r.onresult = function (ev) {
        if (listening !== r || picker.value !== captionJob) return;
        cap.value = (cap.value + ' ' + ev.results[0][0].transcript).trim().slice(0, cap.maxLength);
        captionSource = 'voice';
      };
      r.onerror = function () {
        if (listening !== r) return;
        toast(navigator.onLine ? words('Dictation is unavailable. Type the caption.', 'El dictado no está disponible. Escribe la descripción.') : words('Offline dictation is unavailable. Type or use your keyboard microphone.', 'El dictado sin conexión no está disponible. Escribe o usa el micrófono del teclado.'));
        finished();
      };
      r.onend = finished;
      listening = r;
      btn.setAttribute('aria-pressed', 'true');
      try { r.start(); } catch (e) { r.onerror(); }
    });
    $('caption').addEventListener('input', function () { captionSource = 'typed'; });

    // queue panel
    function renderQueue() {
      queueAll().then(function (items) {
        var n = items.length; $('queue-count').textContent = n;
        $('queue-toggle').classList.toggle('has-items', n > 0);
        $('queue-retry').hidden = n === 0;
        var ul = $('queue-list'); ul.innerHTML = '';
        items.sort(function (a, b) { return (a.queued_at || 0) - (b.queued_at || 0); }).forEach(function (i) {
          var li = document.createElement('li'); li.className = 'cam-q-' + (i.status || 'pending');
          var stage = i.meta && i.meta.stage || 'other';
          var labels = {before:'Antes',during:'Durante',after:'Después',damage:'Daños',materials:'Materiales',other:'Otra'};
          var label = (i.meta && i.meta.kind === 'video' ? 'Video' : words('Photo','Foto')) + ' · ' + words(stage,labels[stage] || labels.other);
          li.textContent = label + ' — ' + (i.status === 'uploading' ? words('uploading','subiendo') : i.status === 'too_large' ? words('too large: ', 'demasiado grande · ') + i.error : i.status === 'failed' ? words('failed (','error (') + (i.error || '') + ')' : (i.attempts ? words('waiting, retry ','en espera, intento ') + i.attempts : words('waiting','en espera')));
          ul.appendChild(li);
        });
        if (!n) { var e = document.createElement('li'); e.textContent = words('Nothing waiting. Everything is uploaded.', 'No hay archivos pendientes. Se subieron todos.'); ul.appendChild(e); }
      }).catch(function () {});
    }
    listeners.push(renderQueue);
    $('queue-toggle').addEventListener('click', function () { var q = $('queue'); q.hidden = !q.hidden; this.setAttribute('aria-expanded', String(!q.hidden)); renderQueue(); });
    $('queue-retry').addEventListener('click', function () { retryAll().then(function (r) { toast(r.left ? r.left + words(' still waiting', ' pendientes') : words('All uploaded', 'Se subieron todos los archivos')); }, function () { toast(words('Retry failed', 'No se pudo reintentar')); }); });

    syncSettingsUi(); renderQueue();
    if (settings.open) startCamera(); else $('start').hidden = false;
    flush().catch(function () {});
  }

  // ---------- job Photos tab: Add photos (fix-photos-camera, 2026-10-06) ----------
  // <form data-photo-add data-project data-job> with <input type=file multiple accept="image/*"> and a stage select.
  // Each picked photo is drawn at High (1920 px, JPEG, thumb made here) and sent to the same upload as the Camera,
  // one at a time; a file this browser cannot draw (HEIC outside Safari) is sent as it is. Then the tab reloads.
  function initPhotoAdd(form) {
    var input = form.querySelector('input[type=file]'); var status = form.querySelector('[data-photo-add-status]');
    var say = function (t) { if (status) status.textContent = t; };
    input.addEventListener('change', function () {
      var files = Array.prototype.slice.call(input.files || []); input.value = '';
      if (!files.length) return;
      var stageSel = form.querySelector('select[name=stage]');
      var base = { project: form.getAttribute('data-project') || null, job_id: form.getAttribute('data-job') || null, stage: stageSel ? stageSel.value : 'other', device: (navigator.userAgent || '').slice(0, 120) };
      var done = 0; var failed = []; input.disabled = true;
      files.reduce(function (p, f, i) {
        return p.then(function () {
          say('Uploading ' + (i + 1) + words(' of ', ' de ') + files.length + '...');
          var meta = {}; for (var k in base) meta[k] = base[k];
          meta.taken_at = new Date(f.lastModified || Date.now()).toISOString();
          return renderFile(f, { aspect: null, quality: 'high', stamp: false }).then(function (r) {
            meta.width = r.width; meta.height = r.height;
            var item = { client_uuid: Core.uuid(), original: r.original, thumb: r.thumb, meta: meta };
            return uploadOne(item).then(function (res) { if (res.ok) return res; return responseError(res).then(function (d) { throw new Error(d); }); });
          }, function () { return sendAsIs(f, meta); }).then(function () { done++; }, function (err) { failed.push((f.name || 'photo') + ': ' + describe(err)); });
        });
      }, Promise.resolve()).then(function () {
        input.disabled = false;
        say(done + words(' of ', ' de ') + files.length + ' uploaded' + (failed.length ? '. Not uploaded: ' + failed.join('; ') : '.'));
        if (done && !failed.length) setTimeout(function () { window.location.reload(); }, 400);
      });
    });
  }
  function initPhotoAdds() { Array.prototype.forEach.call(document.querySelectorAll('[data-photo-add]'), initPhotoAdd); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initPhotoAdds); else initPhotoAdds();

  window.addEventListener('online', function () { flush({ all: false }).catch(function () {}); });
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', function (e) { if (e.data && e.data.type === 'rh-camera-flush') flush().catch(function () {}); });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();

  window.RankHubCamera = {
    captureMetadata: function () { return cameraMetadata ? cameraMetadata() : null; },
    core: Core, settings: settings, enqueue: enqueue, flush: flush, retryAll: retryAll, queueAll: queueAll, queuePut: queuePut, queueDelete: queueDelete,
    uploadOne: uploadOne, renderImage: renderImage, makeThumb: makeThumb, onChange: function (fn) { listeners.push(fn); },
  };
})();
