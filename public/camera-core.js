// Pure helpers for the Field camera. No DOM, no IndexedDB, so Node can load it for tests
// (test/camera.queue.test.js evaluates this file in a vm sandbox) and sw.js can importScripts() it.
(function (root) {
  'use strict';

  // Quality label -> longest edge in pixels. 0 means "no resize" (Ultra keeps the camera's native frame).
  var QUALITY = { normal: 1280, high: 1920, superfine: 2560, ultra: 0 };
  var QUALITY_LABELS = { normal: 'Normal', high: 'High', superfine: 'Super Fine', ultra: 'Ultra' };
  var STAGES = ['before', 'during', 'after', 'damage', 'materials', 'other'];
  var ASPECTS = { '4:3': 4 / 3, '16:9': 16 / 9 };
  var THUMB_EDGE = 400;
  var THUMB_MAX_BYTES = 150 * 1024;
  var MAX_VIDEO_MS = 5 * 60 * 1000;

  function qualityPixels(q) { return Object.prototype.hasOwnProperty.call(QUALITY, q) ? QUALITY[q] : QUALITY.high; }

  // Scale (w, h) so the longest edge is at most maxEdge. maxEdge 0/undefined = keep the size. Never upscales.
  function fitSize(w, h, maxEdge) {
    w = Math.round(w); h = Math.round(h);
    if (!maxEdge || Math.max(w, h) <= maxEdge) return { width: w, height: h };
    var s = maxEdge / Math.max(w, h);
    return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
  }

  // fix-photos-camera (2026-10-06): iOS Safari refuses to export a canvas larger than 16,777,216 px (4096 x 4096):
  // toBlob() hands back null. Ultra (no resize) and imported 48 MP iPhone photos (8064 x 6048) were over it.
  var MAX_CANVAS_PIXELS = 16777216;
  // fitSize() for a canvas: the quality's longest edge, then shrunk (aspect kept) until the area is under the iOS cap.
  function canvasSize(w, h, maxEdge) {
    var s = fitSize(w, h, maxEdge);
    if (s.width * s.height <= MAX_CANVAS_PIXELS) return s;
    var k = Math.sqrt(MAX_CANVAS_PIXELS / (s.width * s.height));
    var out = { width: Math.max(1, Math.floor(s.width * k)), height: Math.max(1, Math.floor(s.height * k)) };
    while (out.width * out.height > MAX_CANVAS_PIXELS) { out.width--; out.height = Math.max(1, Math.floor(out.width * s.height / s.width)); }
    return out;
  }
  // 'video/mp4;codecs=avc1' -> 'video/mp4' (the server matches the bare type).
  function baseMime(t) { return String(t || '').split(';')[0].trim().toLowerCase(); }

  // Queue items hold their files as Blobs or, since fix-photos-camera, as { buffer: ArrayBuffer, type }: Safari Private
  // Browsing refuses Blobs in IndexedDB and Blobs read back from IndexedDB on iOS can be unreadable. fileSize() and
  // asBlob() read either shape (the page and sw.js both send through buildFormData).
  function isStored(x) { return !!x && typeof x === 'object' && typeof x.type === 'string' && x.buffer && typeof x.buffer.byteLength === 'number' && typeof x.size !== 'number'; }
  function fileSize(x) { if (!x) return 0; if (isStored(x)) return x.buffer.byteLength; return typeof x.size === 'number' ? x.size : 0; }
  function asBlob(x) { return isStored(x) ? new root.Blob([x.buffer], { type: baseMime(x.type) }) : x; }
  var EXT_OF = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp' };

  // Largest centered crop of (w, h) with the given width/height ratio (landscape or portrait follows the source).
  function cropToAspect(w, h, ratio) {
    var landscape = w >= h;
    var r = landscape ? ratio : 1 / ratio;
    var cw = w; var ch = Math.round(w / r);
    if (ch > h) { ch = h; cw = Math.round(h * r); }
    return { sx: Math.round((w - cw) / 2), sy: Math.round((h - ch) / 2), sw: cw, sh: ch };
  }

  function toRad(d) { return d * Math.PI / 180; }
  function haversineKm(lat1, lng1, lat2, lng2) {
    var dLat = toRad(lat2 - lat1); var dLng = toRad(lng2 - lng1);
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 6371.0088 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function hasCoords(o) { return o && o.lat != null && o.lng != null && isFinite(Number(o.lat)) && isFinite(Number(o.lng)); }

  // Jobs with coordinates sort by distance from pos ({lat,lng}); jobs without coordinates follow, in their given order.
  // Returns new objects with distance_km (or null). Without pos the input order is kept.
  function sortJobsByDistance(jobs, pos) {
    var list = (jobs || []).map(function (j, i) {
      var d = hasCoords(pos) && hasCoords(j) ? haversineKm(Number(pos.lat), Number(pos.lng), Number(j.lat), Number(j.lng)) : null;
      var copy = {}; for (var k in j) if (Object.prototype.hasOwnProperty.call(j, k)) copy[k] = j[k];
      copy.distance_km = d; copy._i = i; return copy;
    });
    if (hasCoords(pos)) {
      list.sort(function (a, b) {
        if (a.distance_km == null && b.distance_km == null) return a._i - b._i;
        if (a.distance_km == null) return 1;
        if (b.distance_km == null) return -1;
        return a.distance_km - b.distance_km || a._i - b._i;
      });
    }
    list.forEach(function (j) { delete j._i; });
    return list;
  }

  // r11 photos (BQ-13) geofence auto-filing. jobs: [{ id, lat, lng, radius_m }] (radius_m missing = defaultRadius);
  // pos: { lat, lng, accuracy }. Returns { state, job, jobs }:
  //   'none'  no fix, or the fix is inside no job's circle
  //   'weak'  the fix is less precise than maxAccuracy metres: too vague to file by (nothing is picked)
  //   'one'   inside exactly one job's circle: job = that job (with distance_m)
  //   'many'  inside two or more circles (overlapping jobs): jobs = those jobs, nearest first; the camera asks
  function geofenceMatch(jobs, pos, opts) {
    opts = opts || {};
    var def = Number(opts.defaultRadius) > 0 ? Number(opts.defaultRadius) : 150;
    var maxAcc = Number(opts.maxAccuracy) > 0 ? Number(opts.maxAccuracy) : 100;
    if (!hasCoords(pos)) return { state: 'none', job: null, jobs: [] };
    if (pos.accuracy != null && isFinite(Number(pos.accuracy)) && Number(pos.accuracy) > maxAcc) return { state: 'weak', job: null, jobs: [] };
    var inside = [];
    (jobs || []).forEach(function (j) {
      if (!hasCoords(j)) return;
      var r = Number(j.radius_m) > 0 ? Number(j.radius_m) : def;
      var m = haversineKm(Number(pos.lat), Number(pos.lng), Number(j.lat), Number(j.lng)) * 1000;
      if (m <= r) { var c = {}; for (var k in j) if (Object.prototype.hasOwnProperty.call(j, k)) c[k] = j[k]; c.distance_m = Math.round(m); inside.push(c); }
    });
    inside.sort(function (a, b) { return a.distance_m - b.distance_m; });
    if (!inside.length) return { state: 'none', job: null, jobs: [] };
    if (inside.length === 1) return { state: 'one', job: inside[0], jobs: inside };
    return { state: 'many', job: null, jobs: inside };
  }

  function formatDistance(km) {
    if (km == null) return '';
    var mi = km * 0.621371;
    return mi < 0.1 ? 'here' : (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + ' mi';
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  // Text burned into the corner of a photo: local date-time, then GPS if known.
  function stampLines(date, pos) {
    var d = date instanceof Date ? date : new Date(date);
    var lines = [d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())];
    if (hasCoords(pos)) lines.push(Number(pos.lat).toFixed(5) + ', ' + Number(pos.lng).toFixed(5));
    return lines;
  }

  function uuid() {
    var c = root.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    if (c && c.getRandomValues) c.getRandomValues(b); else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  // A queue item is { client_uuid, original: Blob, thumb: Blob, meta: {...contract fields...} }.
  // Anything that cannot be matched to a server row later (no client_uuid) is rejected BEFORE it is sent:
  // the server is idempotent only on client_uuid, so a missing one would create duplicates on every retry.
  function validateItem(item) {
    if (!item || typeof item !== 'object') throw new Error('queue item is missing');
    if (typeof item.client_uuid !== 'string' || item.client_uuid.length < 8) throw new Error('queue item has no client_uuid');
    if (!fileSize(item.original)) throw new Error('queue item has no original file');
    if (!fileSize(item.thumb)) throw new Error('queue item has no thumb');
    var stage = item.meta && item.meta.stage;
    if (stage != null && STAGES.indexOf(stage) < 0) throw new Error('unknown stage ' + stage);
    return item;
  }

  // Contract: POST /api/v1/field/photos/upload multipart. Fields: client_uuid (required), job_id, stage, taken_at,
  // lat, lng, gps_accuracy_m, caption, caption_source, device; files original + thumb. Null/empty fields are omitted
  // (job_id omitted = "Needs job").
  var FIELDS = ['project', 'job_id', 'stage', 'taken_at', 'lat', 'lng', 'gps_accuracy_m', 'caption', 'caption_source', 'device', 'checklist_item_id', 'projection', 'pair_id', 'pair_role', 'distance_m'];
  function buildFormData(item, FormDataCtor) {
    validateItem(item);
    var FD = FormDataCtor || root.FormData;
    var fd = new FD();
    fd.append('client_uuid', item.client_uuid);
    var meta = item.meta || {};
    FIELDS.forEach(function (k) {
      var v = meta[k];
      if (v === null || v === undefined || v === '') return;
      fd.append(k, String(v));
    });
    // The original keeps what it is: Safari records MP4, Chrome WebM; codec parameters are dropped from the type.
    var original = asBlob(item.original); var type = baseMime(original.type);
    if (type !== original.type) original = new root.Blob([original], { type: type });
    var ext = EXT_OF[type] || (/^video\//.test(type) ? 'webm' : 'jpg');
    fd.append('original', original, item.client_uuid + '.' + ext);
    fd.append('thumb', asBlob(item.thumb), item.client_uuid + '-thumb.jpg');
    return fd;
  }

  // Retry delay in ms: 2s, 4s, 8s ... capped at 5 minutes.
  function backoffMs(attempts) { return Math.min(300000, 1000 * Math.pow(2, Math.max(1, attempts))); }

  // Outcome of an upload response: 'done' (remove from queue), 'retry' (network/5xx/429), 'failed' (other 4xx: keep, needs a person).
  function classifyStatus(status) {
    if (status >= 200 && status < 300) return 'done';
    if (status === 413) return 'too_large';
    if (status === 408 || status === 429 || status >= 500) return 'retry';
    return 'failed';
  }

  // The CSRF token lives in <meta name="csrf-token"> on every page (cookie is httpOnly, 24 h).
  function parseCsrfMeta(html) {
    var m = /<meta\s+name="csrf-token"\s+content="([^"]+)"/i.exec(String(html || ''));
    return m ? m[1] : '';
  }
  // Retry-After header (seconds or HTTP date) -> ms, or 0 when absent/unreadable.
  function retryAfterMs(value) {
    if (value == null || value === '') return 0;
    var n = Number(value);
    if (isFinite(n)) return Math.max(0, Math.min(3600, n)) * 1000;
    var t = Date.parse(value);
    return isFinite(t) ? Math.max(0, Math.min(3600000, t - Date.now())) : 0;
  }


  // ---- r13-photos: document scan (JN #44) ----
  // Pure pixel helpers for the Camera's Scan mode (no DOM: the page hands in ImageData-style RGBA arrays, so Node tests
  // run them too). detectDocQuad finds a bright page on a darker background: Otsu threshold on the grey image, the
  // largest 4-connected bright region, its four extreme corners (min/max of x+y and x-y). warpQuad flattens that
  // quadrilateral into a straight-on rectangle with an inverse perspective (homography) map, nearest-pixel sampling.
  function grayOf(rgba, w, h) {
    var n = w * h; var g = new Uint8Array(n);
    for (var i = 0, j = 0; i < n; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    return g;
  }
  function otsu(g) {
    var hist = new Array(256); var k; for (k = 0; k < 256; k++) hist[k] = 0;
    for (k = 0; k < g.length; k++) hist[g[k]]++;
    var total = g.length; var sum = 0; for (k = 0; k < 256; k++) sum += k * hist[k];
    var sumB = 0; var wB = 0; var best = 0; var t = 127;
    for (k = 0; k < 256; k++) {
      wB += hist[k]; if (!wB) continue;
      var wF = total - wB; if (!wF) break;
      sumB += k * hist[k];
      var mB = sumB / wB; var mF = (sum - sumB) / wF; var between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; t = k; }
    }
    return t;
  }
  function detectDocQuad(rgba, w, h) {
    if (!rgba || !w || !h || rgba.length < w * h * 4) return null;
    var g = grayOf(rgba, w, h); var t = otsu(g); var n = w * h;
    var seen = new Uint8Array(n); var stack = new Int32Array(n);
    var bestArea = 0; var best = null;
    for (var start = 0; start < n; start++) {
      if (seen[start] || g[start] <= t) continue;
      var top = 0; stack[top++] = start; seen[start] = 1;
      var area = 0; var c = { tl: null, tr: null, br: null, bl: null, s1: Infinity, s2: -Infinity, d1: -Infinity, d2: Infinity };
      while (top) {
        var p = stack[--top]; var x = p % w; var y = (p - x) / w; area++;
        var s = x + y; var d = x - y;
        if (s < c.s1) { c.s1 = s; c.tl = { x: x, y: y }; }
        if (s > c.s2) { c.s2 = s; c.br = { x: x, y: y }; }
        if (d > c.d1) { c.d1 = d; c.tr = { x: x, y: y }; }
        if (d < c.d2) { c.d2 = d; c.bl = { x: x, y: y }; }
        if (x > 0 && !seen[p - 1] && g[p - 1] > t) { seen[p - 1] = 1; stack[top++] = p - 1; }
        if (x < w - 1 && !seen[p + 1] && g[p + 1] > t) { seen[p + 1] = 1; stack[top++] = p + 1; }
        if (y > 0 && !seen[p - w] && g[p - w] > t) { seen[p - w] = 1; stack[top++] = p - w; }
        if (y < h - 1 && !seen[p + w] && g[p + w] > t) { seen[p + w] = 1; stack[top++] = p + w; }
      }
      if (area > bestArea) { bestArea = area; best = c; }
    }
    if (!best || bestArea < 0.08 * n || bestArea > 0.985 * n) return null; // no distinct page in the frame
    return { tl: best.tl, tr: best.tr, br: best.br, bl: best.bl, coverage: bestArea / n };
  }
  function scaleQuad(q, sx, sy) {
    function s(pt) { return { x: pt.x * sx, y: pt.y * sy }; }
    return { tl: s(q.tl), tr: s(q.tr), br: s(q.br), bl: s(q.bl) };
  }
  function dist(a, b) { return Math.sqrt((a.x - b.x) * (a.x - b.x) + (a.y - b.y) * (a.y - b.y)); }
  // Output size for a page: the longer of each pair of opposite edges, scaled so the long edge is at most maxEdge.
  function scanOutSize(q, maxEdge) {
    var w = Math.max(dist(q.tl, q.tr), dist(q.bl, q.br)); var hh = Math.max(dist(q.tl, q.bl), dist(q.tr, q.br));
    var f = fitSize(Math.max(1, w), Math.max(1, hh), maxEdge || 1700);
    return { width: Math.max(1, f.width), height: Math.max(1, f.height) };
  }
  // 3x3 matrix (row-major, h33 = 1) mapping the four src points onto the four dst points.
  function homography(src, dst) {
    var A = []; var i; var r; var c;
    for (i = 0; i < 4; i++) {
      var x = src[i].x; var y = src[i].y; var u = dst[i].x; var v = dst[i].y;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    for (c = 0; c < 8; c++) { // Gauss-Jordan with partial pivoting
      var piv = c; for (r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[piv][c])) piv = r;
      if (Math.abs(A[piv][c]) < 1e-12) return null;
      var tmp = A[c]; A[c] = A[piv]; A[piv] = tmp;
      for (r = 0; r < 8; r++) {
        if (r === c) continue;
        var f = A[r][c] / A[c][c];
        for (var k = c; k < 9; k++) A[r][k] -= f * A[c][k];
      }
    }
    var hm = []; for (i = 0; i < 8; i++) hm.push(A[i][8] / A[i][i]); hm.push(1);
    return hm;
  }
  function applyH(hm, x, y) { var d = hm[6] * x + hm[7] * y + hm[8]; return { x: (hm[0] * x + hm[1] * y + hm[2]) / d, y: (hm[3] * x + hm[4] * y + hm[5]) / d }; }
  // Flatten quad q of the w x h RGBA image into an outW x outH RGBA array (Uint8ClampedArray, ready for ImageData).
  function warpQuad(rgba, w, h, q, outW, outH) {
    var hm = homography([{ x: 0, y: 0 }, { x: outW - 1, y: 0 }, { x: outW - 1, y: outH - 1 }, { x: 0, y: outH - 1 }], [q.tl, q.tr, q.br, q.bl]);
    var out = new Uint8ClampedArray(outW * outH * 4);
    if (!hm) return out;
    for (var y = 0; y < outH; y++) {
      for (var x = 0; x < outW; x++) {
        var s = applyH(hm, x, y);
        var sx = Math.min(w - 1, Math.max(0, Math.round(s.x))); var sy = Math.min(h - 1, Math.max(0, Math.round(s.y)));
        var si = (sy * w + sx) * 4; var di = (y * outW + x) * 4;
        out[di] = rgba[si]; out[di + 1] = rgba[si + 1]; out[di + 2] = rgba[si + 2]; out[di + 3] = 255;
      }
    }
    return out;
  }
  var SCAN_MAX_PAGES = 10;
  var SCAN_MAX_EDGE = 1700;
  // ---- end r13-photos ----

  var api = {
    parseCsrfMeta: parseCsrfMeta, retryAfterMs: retryAfterMs,
    QUALITY: QUALITY, QUALITY_LABELS: QUALITY_LABELS, STAGES: STAGES, ASPECTS: ASPECTS, THUMB_EDGE: THUMB_EDGE, THUMB_MAX_BYTES: THUMB_MAX_BYTES, MAX_VIDEO_MS: MAX_VIDEO_MS,
    qualityPixels: qualityPixels, fitSize: fitSize, canvasSize: canvasSize, MAX_CANVAS_PIXELS: MAX_CANVAS_PIXELS, baseMime: baseMime, asBlob: asBlob, fileSize: fileSize, isStored: isStored, cropToAspect: cropToAspect, haversineKm: haversineKm, sortJobsByDistance: sortJobsByDistance, geofenceMatch: geofenceMatch,
    formatDistance: formatDistance, stampLines: stampLines, uuid: uuid, validateItem: validateItem, buildFormData: buildFormData, backoffMs: backoffMs, classifyStatus: classifyStatus,
  };
  // r13-photos: document scan helpers
  api.grayOf = grayOf; api.otsu = otsu; api.detectDocQuad = detectDocQuad; api.scaleQuad = scaleQuad; api.scanOutSize = scanOutSize;
  api.homography = homography; api.warpQuad = warpQuad; api.SCAN_MAX_PAGES = SCAN_MAX_PAGES; api.SCAN_MAX_EDGE = SCAN_MAX_EDGE;
  root.RankHubCameraCore = api;
})(typeof self !== 'undefined' ? self : globalThis);
