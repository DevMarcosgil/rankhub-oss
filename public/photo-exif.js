// Reads when and where a JPEG photo was taken from its EXIF block, in the browser, before the Photo Inbox re-encodes
// it (a canvas copy drops EXIF). Pure: no DOM, so Node tests load it in a vm sandbox (test/photo-inbox.pure.test.js).
// read(arrayBuffer) -> { taken_at: ISO string | null, lat, lng, gps_accuracy_m } or null when there is no EXIF.
// DateTimeOriginal has no zone unless OffsetTimeOriginal is set; without it the browser's own zone is used (the
// phone and the office are both in Kentucky). Only JPEG is read; HEIC and PNG return null and keep the file's date.
(function (root) {
  'use strict';
  var TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };

  function tiff(view, start, len) {
    if (start + 8 > view.byteLength) return null;
    var order = view.getUint16(start);
    var le = order === 0x4949; if (!le && order !== 0x4d4d) return null;
    var u16 = function (o) { return view.getUint16(start + o, le); };
    var u32 = function (o) { return view.getUint32(start + o, le); };
    if (u16(2) !== 42) return null;
    var end = Math.min(view.byteLength, start + len);
    function ifd(off) {
      var out = {};
      if (!off || start + off + 2 > end) return out;
      var n = u16(off);
      for (var i = 0; i < n && i < 400; i++) {
        var e = off + 2 + i * 12;
        if (start + e + 12 > end) break;
        var tag = u16(e); var type = u16(e + 2); var count = u32(e + 4);
        var size = (TYPE_SIZE[type] || 0) * count;
        if (!size || count > 65536) continue;
        var at = size <= 4 ? e + 8 : u32(e + 8);
        if (start + at + size > end) continue;
        out[tag] = { type: type, count: count, at: at };
      }
      return out;
    }
    function ascii(f) {
      if (!f || f.type !== 2) return null;
      var s = '';
      for (var i = 0; i < f.count; i++) { var c = view.getUint8(start + f.at + i); if (!c) break; s += String.fromCharCode(c); }
      return s.trim();
    }
    function rationals(f) {
      if (!f || (f.type !== 5 && f.type !== 10)) return null;
      var out = [];
      for (var i = 0; i < f.count; i++) {
        var a = f.type === 5 ? u32(f.at + i * 8) : view.getInt32(start + f.at + i * 8, le);
        var b = f.type === 5 ? u32(f.at + i * 8 + 4) : view.getInt32(start + f.at + i * 8 + 4, le);
        out.push(b ? a / b : 0);
      }
      return out;
    }
    function long(f) { return f && (f.type === 4 || f.type === 3) ? (f.type === 4 ? u32(f.at) : u16(f.at)) : 0; }
    var ifd0 = ifd(u32(4));
    var exif = ifd(long(ifd0[0x8769]));
    var gps = ifd(long(ifd0[0x8825]));
    return { ascii: ascii, rationals: rationals, ifd0: ifd0, exif: exif, gps: gps };
  }

  // 'YYYY:MM:DD HH:MM:SS' (+ optional '+HH:MM') -> ISO string, or null.
  function toIso(dt, offset) {
    var m = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(dt || ''));
    if (!m || m[1] === '0000') return null;
    var y = +m[1], mo = +m[2], d = +m[3], h = +m[4], mi = +m[5], s = +m[6];
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 60) return null;
    var o = /^([+-])(\d{2}):?(\d{2})$/.exec(String(offset || '').trim());
    var t;
    if (o) t = Date.UTC(y, mo - 1, d, h, mi, s) - (o[1] === '-' ? -1 : 1) * (+o[2] * 60 + +o[3]) * 60000;
    else t = new Date(y, mo - 1, d, h, mi, s).getTime();
    return isFinite(t) ? new Date(t).toISOString() : null;
  }

  function dms(parts, ref, neg) {
    if (!parts || parts.length < 3) return null;
    var v = parts[0] + parts[1] / 60 + parts[2] / 3600;
    if (!isFinite(v)) return null;
    return String(ref || '').toUpperCase() === neg ? -v : v;
  }

  function read(buffer) {
    var view;
    try { view = new DataView(buffer); } catch (e) { return null; }
    if (view.byteLength < 4 || view.getUint16(0) !== 0xffd8) return null;
    var off = 2;
    while (off + 4 <= view.byteLength) {
      if (view.getUint8(off) !== 0xff) return null;
      var marker = view.getUint8(off + 1);
      if (marker === 0xda || marker === 0xd9) return null; // image data: no EXIF before it
      var len = view.getUint16(off + 2);
      if (len < 2) return null;
      if (marker === 0xe1 && off + 10 <= view.byteLength && view.getUint32(off + 4) === 0x45786966 && view.getUint16(off + 8) === 0) {
        var t = tiff(view, off + 10, len - 8);
        if (!t) return null;
        var when = toIso(t.ascii(t.exif[0x9003]) || t.ascii(t.exif[0x9004]) || t.ascii(t.ifd0[0x0132]), t.ascii(t.exif[0x9011]) || t.ascii(t.exif[0x9010]));
        var lat = dms(t.rationals(t.gps[2]), t.ascii(t.gps[1]), 'S');
        var lng = dms(t.rationals(t.gps[4]), t.ascii(t.gps[3]), 'W');
        var ok = lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);
        var acc = t.rationals(t.gps[0x1f]);
        return { taken_at: when, lat: ok ? Math.round(lat * 1e6) / 1e6 : null, lng: ok ? Math.round(lng * 1e6) / 1e6 : null, gps_accuracy_m: ok && acc && isFinite(acc[0]) && acc[0] > 0 ? Math.round(acc[0]) : null };
      }
      off += 2 + len;
    }
    return null;
  }

  var api = { read: read, toIso: toIso };
  root.RankHubPhotoExif = api;
})(typeof self !== 'undefined' ? self : this);
