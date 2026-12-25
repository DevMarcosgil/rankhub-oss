// Flows Code node sandbox prelude, part 1 of 4: logging/console, pure-JS
// UTF-8/base64/hex codecs, the Buffer subset, URLSearchParams and URL.
// This file is NOT imported by the host — its source text is read by
// code-node-runner.js and installed INSIDE the sandbox's vm context, where
// every binding below is a context-realm value. It must stay free of any
// host reference (no require/process/module) and of template literals.
// The context provides __items and __nowMs before this runs (part 4 uses
// them); part 1 must not depend on them.
var __logs = [];
function __logPush(args) {
  try {
    if (__logs.length < 50) {
      var s = Array.prototype.map.call(args, function (a) {
        try { return typeof a === 'string' ? a : JSON.stringify(a); } catch (e) { return String(a); }
      }).join(' ');
      __logs.push(s.slice(0, 1000));
    }
  } catch (e) {}
}
var console = {
  log: function () { __logPush(arguments); },
  warn: function () { __logPush(arguments); },
  error: function () { __logPush(arguments); },
  info: function () { __logPush(arguments); },
  debug: function () { __logPush(arguments); }
};

// ---- pure-JS UTF-8 / base64 / hex (the realm has no TextEncoder/Buffer) ----
function __utf8Encode(str) {
  var bytes = [];
  var s = String(str);
  for (var i = 0; i < s.length; i++) {
    var c = s.charCodeAt(i);
    if (c < 0x80) { bytes.push(c); }
    else if (c < 0x800) { bytes.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F)); }
    else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xDC00 && s.charCodeAt(i + 1) <= 0xDFFF) {
      var cp = 0x10000 + ((c - 0xD800) * 0x400) + (s.charCodeAt(i + 1) - 0xDC00);
      bytes.push(0xF0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3F), 0x80 | ((cp >> 6) & 0x3F), 0x80 | (cp & 0x3F));
      i++;
    } else if (c >= 0xDC00 && c <= 0xDFFF) { bytes.push(0xEF, 0xBF, 0xBD); }
    else { bytes.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F)); }
  }
  return bytes;
}
function __utf8Decode(bytes) {
  var out = '';
  var i = 0;
  while (i < bytes.length) {
    var b = bytes[i];
    if (b < 0x80) { out += String.fromCharCode(b); i += 1; }
    else if (b >= 0xC2 && b < 0xE0 && i + 1 < bytes.length) { out += String.fromCharCode(((b & 0x1F) << 6) | (bytes[i + 1] & 0x3F)); i += 2; }
    else if (b >= 0xE0 && b < 0xF0 && i + 2 < bytes.length) { out += String.fromCharCode(((b & 0x0F) << 12) | ((bytes[i + 1] & 0x3F) << 6) | (bytes[i + 2] & 0x3F)); i += 3; }
    else if (b >= 0xF0 && i + 3 < bytes.length) {
      var cp = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3F) << 12) | ((bytes[i + 2] & 0x3F) << 6) | (bytes[i + 3] & 0x3F);
      cp -= 0x10000;
      out += String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
      i += 4;
    } else { out += String.fromCharCode(0xFFFD); i += 1; }
  }
  return out;
}
var __B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function __b64Encode(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i];
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += __B64.charAt(b0 >> 2) + __B64.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? __B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? __B64.charAt(b2 & 63) : '=';
  }
  return out;
}
function __b64Decode(str) {
  var s = String(str).replace(/[^A-Za-z0-9+/=]/g, '');
  var bytes = [];
  for (var i = 0; i < s.length; i += 4) {
    var e1 = __B64.indexOf(s.charAt(i));
    var e2 = __B64.indexOf(s.charAt(i + 1));
    var e3 = s.charAt(i + 2) === '=' ? -1 : __B64.indexOf(s.charAt(i + 2));
    var e4 = s.charAt(i + 3) === '=' ? -1 : __B64.indexOf(s.charAt(i + 3));
    if (e1 < 0 || e2 < 0) break;
    bytes.push(((e1 << 2) | (e2 >> 4)) & 0xFF);
    if (e3 >= 0) bytes.push((((e2 & 15) << 4) | (e3 >> 2)) & 0xFF);
    if (e4 >= 0) bytes.push((((e3 & 3) << 6) | e4) & 0xFF);
  }
  return bytes;
}
function __hexEncode(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
  return out;
}
function __hexDecode(str) {
  var s = String(str);
  var bytes = [];
  for (var i = 0; i + 1 < s.length; i += 2) bytes.push(parseInt(s.slice(i, i + 2), 16) & 0xFF);
  return bytes;
}
function __normEnc(enc) {
  var e = String(enc || 'utf8').toLowerCase();
  return e === 'utf-8' ? 'utf8' : e;
}
function __strToBytes(str, enc) {
  var e = __normEnc(enc);
  if (e === 'base64') return __b64Decode(str);
  if (e === 'hex') return __hexDecode(str);
  return __utf8Encode(str);
}
function __bytesToStr(bytes, enc) {
  var e = __normEnc(enc);
  if (e === 'base64') return __b64Encode(bytes);
  if (e === 'hex') return __hexEncode(bytes);
  return __utf8Decode(bytes);
}

// ---- Buffer subset (pure-JS shim; the realm has no host Buffer) ----
function BufferShim(bytes) { this.__bytes = bytes; this.length = bytes.length; }
BufferShim.from = function (data, encoding) {
  if (typeof data === 'string') return new BufferShim(__strToBytes(data, encoding));
  if (data instanceof BufferShim) return new BufferShim(data.__bytes.slice());
  if (Array.isArray(data)) return new BufferShim(data.map(function (b) { return Number(b) & 0xFF; }));
  if (data && typeof data.length === 'number') {
    var arr = [];
    for (var i = 0; i < data.length; i++) arr.push(Number(data[i]) & 0xFF);
    return new BufferShim(arr);
  }
  throw new TypeError('Buffer.from: unsupported argument in the sandbox Buffer shim');
};
BufferShim.alloc = function (size, fill) {
  var n = Math.max(0, Number(size) || 0);
  var bytes = [];
  for (var i = 0; i < n; i++) bytes.push(0);
  if (fill !== undefined && fill !== 0) {
    var fb = __strToBytes(String(fill), 'utf8');
    if (fb.length) for (var j = 0; j < n; j++) bytes[j] = fb[j % fb.length];
  }
  return new BufferShim(bytes);
};
BufferShim.byteLength = function (str) { return __utf8Encode(String(str)).length; };
BufferShim.isBuffer = function (x) { return x instanceof BufferShim; };
BufferShim.concat = function (list) {
  var out = [];
  for (var i = 0; i < list.length; i++) out = out.concat(list[i].__bytes);
  return new BufferShim(out);
};
BufferShim.prototype.toString = function (encoding) { return __bytesToStr(this.__bytes, encoding); };
BufferShim.prototype.toJSON = function () { return { type: 'Buffer', data: this.__bytes.slice() }; };
BufferShim.prototype.slice = function (a, b) { return new BufferShim(this.__bytes.slice(a, b)); };
BufferShim.prototype.readUInt16BE = function (off) { return ((this.__bytes[off] << 8) | this.__bytes[off + 1]) >>> 0; };
BufferShim.prototype.readUInt32BE = function (off) { return (((this.__bytes[off] << 24) | (this.__bytes[off + 1] << 16) | (this.__bytes[off + 2] << 8) | this.__bytes[off + 3]) >>> 0); };
var Buffer = BufferShim;

// ---- URLSearchParams + URL subset ----
function __qsDecode(s) {
  try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
}
function __qsEncode(s) {
  return encodeURIComponent(String(s)).replace(/[!'()~]/g, function (c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  }).replace(/%20/g, '+');
}
function URLSearchParams(init) {
  this.__pairs = [];
  if (init == null) return;
  if (typeof init === 'string') {
    var q = init.charAt(0) === '?' ? init.slice(1) : init;
    if (!q) return;
    var parts = q.split('&');
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      var eq = parts[i].indexOf('=');
      if (eq >= 0) this.__pairs.push([__qsDecode(parts[i].slice(0, eq)), __qsDecode(parts[i].slice(eq + 1))]);
      else this.__pairs.push([__qsDecode(parts[i]), '']);
    }
  } else if (Array.isArray(init)) {
    for (var j = 0; j < init.length; j++) this.__pairs.push([String(init[j][0]), String(init[j][1])]);
  } else if (typeof init === 'object') {
    for (var k in init) {
      if (Object.prototype.hasOwnProperty.call(init, k)) this.__pairs.push([String(k), String(init[k])]);
    }
  }
}
URLSearchParams.prototype.append = function (n, v) { this.__pairs.push([String(n), String(v)]); };
URLSearchParams.prototype.set = function (n, v) {
  var name = String(n);
  var out = [];
  var found = false;
  for (var i = 0; i < this.__pairs.length; i++) {
    if (this.__pairs[i][0] === name) {
      if (!found) { out.push([name, String(v)]); found = true; }
    } else out.push(this.__pairs[i]);
  }
  if (!found) out.push([name, String(v)]);
  this.__pairs = out;
};
URLSearchParams.prototype.get = function (n) {
  for (var i = 0; i < this.__pairs.length; i++) if (this.__pairs[i][0] === String(n)) return this.__pairs[i][1];
  return null;
};
URLSearchParams.prototype.getAll = function (n) {
  var out = [];
  for (var i = 0; i < this.__pairs.length; i++) if (this.__pairs[i][0] === String(n)) out.push(this.__pairs[i][1]);
  return out;
};
URLSearchParams.prototype.has = function (n) { return this.get(n) !== null; };
URLSearchParams.prototype.delete = function (n) {
  var name = String(n);
  this.__pairs = this.__pairs.filter(function (p) { return p[0] !== name; });
};
URLSearchParams.prototype.toString = function () {
  return this.__pairs.map(function (p) { return __qsEncode(p[0]) + '=' + __qsEncode(p[1]); }).join('&');
};
URLSearchParams.prototype.entries = function () { return this.__pairs.map(function (p) { return [p[0], p[1]]; })[Symbol.iterator](); };
URLSearchParams.prototype.keys = function () { return this.__pairs.map(function (p) { return p[0]; })[Symbol.iterator](); };
URLSearchParams.prototype.values = function () { return this.__pairs.map(function (p) { return p[1]; })[Symbol.iterator](); };
URLSearchParams.prototype.forEach = function (fn) {
  var self = this;
  this.__pairs.forEach(function (p) { fn(p[1], p[0], self); });
};
URLSearchParams.prototype[Symbol.iterator] = function () { return this.entries(); };

function URL(url) {
  var m = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/([^\/?#:]+)(:(\d+))?([^?#]*)(\?([^#]*))?(#(.*))?$/.exec(String(url));
  if (!m) throw new TypeError('Invalid URL: ' + url);
  this.protocol = (m[1] || 'https:').toLowerCase();
  this.hostname = m[2];
  this.port = m[4] || '';
  this.host = this.port ? this.hostname + ':' + this.port : this.hostname;
  this.pathname = m[5] || '/';
  this.search = m[6] || '';
  this.hash = m[8] || '';
  this.origin = this.protocol + '//' + this.host;
  this.searchParams = new URLSearchParams(m[7] || '');
  this.href = this.toString();
}
URL.prototype.toString = function () {
  return this.protocol + '//' + this.host + this.pathname + this.search + this.hash;
};
URL.prototype.toJSON = function () { return this.toString(); };
