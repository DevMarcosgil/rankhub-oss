// Flows Code node sandbox prelude, part 2 of 4: the DateTime subset
// (Luxon-shaped). NOT imported by the host — its source text is installed
// INSIDE the sandbox's vm context by code-node-runner.js. Zones ride on
// Intl, an ECMAScript intrinsic present in a fresh vm realm. The default
// zone is UTC: the child process runs with an empty environment, so there
// is no host local zone to leak (a documented divergence from Luxon's
// system-local default). __nowMs is provided by the context setup.
var __dtfCache = {};
function __dtf(zone) {
  if (!__dtfCache[zone]) {
    __dtfCache[zone] = new Intl.DateTimeFormat('en-US', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    });
  }
  return __dtfCache[zone];
}
function __wallParts(ms, zone) {
  var parts = __dtf(zone).formatToParts(new Date(ms));
  var o = {};
  for (var i = 0; i < parts.length; i++) {
    if (parts[i].type !== 'literal') o[parts[i].type] = Number(parts[i].value);
  }
  if (o.hour === 24) o.hour = 0;
  o.millisecond = ((ms % 1000) + 1000) % 1000;
  return o;
}
function __zoneOffsetMs(ms, zone) {
  if (zone === 'UTC') return 0;
  var p = __wallParts(ms, zone);
  var asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUTC - Math.floor(ms / 1000) * 1000;
}
function __wallToMs(w, zone) {
  var guess = Date.UTC(w.year, w.month - 1, w.day, w.hour || 0, w.minute || 0, w.second || 0, w.millisecond || 0);
  if (zone === 'UTC') return guess;
  var off1 = __zoneOffsetMs(guess, zone);
  var ms = guess - off1;
  var off2 = __zoneOffsetMs(ms, zone);
  if (off2 !== off1) ms = guess - off2;
  return ms;
}
function __daysInMonth(y, m) {
  return [31, ((y % 4 === 0 && y % 100 !== 0) || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
}
function __pad(n, l) { var s = String(n); while (s.length < (l || 2)) s = '0' + s; return s; }
function __offsetString(ms, zone) {
  if (zone === 'UTC') return 'Z';
  var off = __zoneOffsetMs(ms, zone);
  var sign = off < 0 ? '-' : '+';
  var abs = Math.abs(off);
  return sign + __pad(Math.floor(abs / 3600000)) + ':' + __pad(Math.floor((abs % 3600000) / 60000));
}
var __FMT_TOKENS = ['SSS', 'yyyy', 'yy', 'MM', 'M', 'dd', 'd', 'HH', 'H', 'hh', 'h', 'mm', 'm', 'ss', 's', 'a', 'ZZ', 'Z'];
function __tokenizeFormat(fmt) {
  var out = [];
  var i = 0;
  var s = String(fmt);
  while (i < s.length) {
    if (s.charAt(i) === "'") {
      var end = s.indexOf("'", i + 1);
      if (end < 0) end = s.length;
      out.push({ literal: s.slice(i + 1, end) });
      i = end + 1;
      continue;
    }
    var matched = null;
    for (var t = 0; t < __FMT_TOKENS.length; t++) {
      if (s.substr(i, __FMT_TOKENS[t].length) === __FMT_TOKENS[t]) { matched = __FMT_TOKENS[t]; break; }
    }
    if (matched) { out.push({ token: matched }); i += matched.length; }
    else { out.push({ literal: s.charAt(i) }); i += 1; }
  }
  return out;
}
function __escapeRe(s) {
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if ('.*+?^()|[]{}-'.indexOf(c) >= 0 || c === '$' || c === '\\') out += '\\' + c;
    else out += c;
  }
  return out;
}
function __parseWithFormat(str, fmt) {
  var toks = __tokenizeFormat(fmt);
  var re = '^';
  var fields = [];
  for (var i = 0; i < toks.length; i++) {
    var tk = toks[i];
    if (tk.literal !== undefined) { re += __escapeRe(tk.literal); continue; }
    fields.push(tk.token);
    switch (tk.token) {
      case 'yyyy': re += '(\\d{4})'; break;
      case 'SSS': re += '(\\d{3})'; break;
      case 'a': re += '(AM|PM)'; break;
      case 'Z': case 'ZZ': re += '([+-]\\d{2}:?\\d{2}|Z)'; break;
      default: re += '(\\d{1,2})';
    }
  }
  re += '$';
  var m = new RegExp(re).exec(String(str));
  if (!m) return null;
  var w = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
  var pm = false;
  var hasHh = false;
  var offsetMs = null;
  for (var j = 0; j < fields.length; j++) {
    var v = m[j + 1];
    switch (fields[j]) {
      case 'yyyy': w.year = Number(v); break;
      case 'yy': w.year = 2000 + Number(v); break;
      case 'MM': case 'M': w.month = Number(v); break;
      case 'dd': case 'd': w.day = Number(v); break;
      case 'HH': case 'H': w.hour = Number(v); break;
      case 'hh': case 'h': w.hour = Number(v); hasHh = true; break;
      case 'mm': case 'm': w.minute = Number(v); break;
      case 'ss': case 's': w.second = Number(v); break;
      case 'SSS': w.millisecond = Number(v); break;
      case 'a': pm = v === 'PM'; break;
      case 'Z': case 'ZZ':
        if (v === 'Z') offsetMs = 0;
        else {
          var sign = v.charAt(0) === '-' ? -1 : 1;
          var digits = v.slice(1).replace(':', '');
          offsetMs = sign * (Number(digits.slice(0, 2)) * 3600000 + Number(digits.slice(2, 4)) * 60000);
        }
        break;
    }
  }
  if (hasHh && pm && w.hour < 12) w.hour += 12;
  if (hasHh && !pm && w.hour === 12) w.hour = 0;
  return { wall: w, offsetMs: offsetMs };
}
function __formatWithFormat(dt, fmt) {
  var p = __wallParts(dt.__ms, dt.__zone);
  var toks = __tokenizeFormat(fmt);
  var out = '';
  for (var i = 0; i < toks.length; i++) {
    var tk = toks[i];
    if (tk.literal !== undefined) { out += tk.literal; continue; }
    switch (tk.token) {
      case 'yyyy': out += __pad(p.year, 4); break;
      case 'yy': out += __pad(p.year % 100); break;
      case 'MM': out += __pad(p.month); break;
      case 'M': out += String(p.month); break;
      case 'dd': out += __pad(p.day); break;
      case 'd': out += String(p.day); break;
      case 'HH': out += __pad(p.hour); break;
      case 'H': out += String(p.hour); break;
      case 'hh': out += __pad(p.hour % 12 === 0 ? 12 : p.hour % 12); break;
      case 'h': out += String(p.hour % 12 === 0 ? 12 : p.hour % 12); break;
      case 'mm': out += __pad(p.minute); break;
      case 'm': out += String(p.minute); break;
      case 'ss': out += __pad(p.second); break;
      case 's': out += String(p.second); break;
      case 'SSS': out += __pad(p.millisecond, 3); break;
      case 'a': out += p.hour < 12 ? 'AM' : 'PM'; break;
      case 'Z': case 'ZZ': out += __offsetString(dt.__ms, dt.__zone); break;
    }
  }
  return out;
}
function __durSplit(dur) {
  if (typeof dur === 'number') return { cal: {}, ms: dur };
  var d = dur || {};
  var cal = {};
  var ms = 0;
  if (d.years) cal.years = d.years;
  if (d.months) cal.months = d.months;
  if (d.quarters) cal.months = (cal.months || 0) + d.quarters * 3;
  if (d.weeks) cal.days = (cal.days || 0) + d.weeks * 7;
  if (d.days) cal.days = (cal.days || 0) + d.days;
  ms += (d.hours || 0) * 3600000 + (d.minutes || 0) * 60000 + (d.seconds || 0) * 1000 + (d.milliseconds || 0);
  return { cal: cal, ms: ms };
}
function __applyDur(dt, dur, sign) {
  var split = __durSplit(dur);
  var ms = dt.__ms;
  if (split.cal.years || split.cal.months || split.cal.days) {
    var p = __wallParts(ms, dt.__zone);
    var totalMonths = (p.year * 12 + (p.month - 1)) + sign * ((split.cal.years || 0) * 12 + (split.cal.months || 0));
    var ny = Math.floor(totalMonths / 12);
    var nm = (totalMonths % 12) + 1;
    var nd = Math.min(p.day, __daysInMonth(ny, nm));
    var dayMs = __wallToMs({ year: ny, month: nm, day: nd, hour: p.hour, minute: p.minute, second: p.second, millisecond: p.millisecond }, dt.__zone);
    if (split.cal.days) {
      var p2 = __wallParts(dayMs, dt.__zone);
      dayMs = __wallToMs({ year: p2.year, month: p2.month, day: p2.day + sign * split.cal.days, hour: p2.hour, minute: p2.minute, second: p2.second, millisecond: p2.millisecond }, dt.__zone);
    }
    ms = dayMs;
  }
  return new DateTime(ms + sign * split.ms, dt.__zone);
}
function DateTime(ms, zone) {
  this.__ms = typeof ms === 'number' ? ms : NaN;
  this.__zone = zone || 'UTC';
}
['year', 'month', 'day', 'hour', 'minute', 'second', 'millisecond'].forEach(function (prop) {
  Object.defineProperty(DateTime.prototype, prop, {
    get: function () { return __wallParts(this.__ms, this.__zone)[prop]; }
  });
});
Object.defineProperty(DateTime.prototype, 'weekday', {
  get: function () {
    var p = __wallParts(this.__ms, this.__zone);
    var dow = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
    return ((dow + 6) % 7) + 1;
  }
});
Object.defineProperty(DateTime.prototype, 'isValid', { get: function () { return Number.isFinite(this.__ms); } });
Object.defineProperty(DateTime.prototype, 'zoneName', { get: function () { return this.__zone; } });
DateTime.now = function () { return new DateTime(__nowMs, 'UTC'); };
DateTime.local = function () { return new DateTime(__nowMs, 'UTC'); };
DateTime.utc = function () { return new DateTime(__nowMs, 'UTC'); };
DateTime.fromMillis = function (ms, opts) { return new DateTime(Number(ms), (opts && opts.zone) || 'UTC'); };
DateTime.fromSeconds = function (s, opts) { return new DateTime(Number(s) * 1000, (opts && opts.zone) || 'UTC'); };
DateTime.fromJSDate = function (date, opts) { return new DateTime(date.getTime(), (opts && opts.zone) || 'UTC'); };
DateTime.fromObject = function (obj, opts) {
  var zone = (opts && opts.zone) || 'UTC';
  var o = obj || {};
  var w = {
    year: o.year != null ? o.year : 1970,
    month: o.month != null ? o.month : 1,
    day: o.day != null ? o.day : 1,
    hour: o.hour || 0, minute: o.minute || 0, second: o.second || 0, millisecond: o.millisecond || 0
  };
  return new DateTime(__wallToMs(w, zone), zone);
};
DateTime.fromISO = function (str, opts) {
  var zone = (opts && opts.zone) || 'UTC';
  var s = String(str).trim();
  var m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (!m) return new DateTime(NaN, zone);
  var w = {
    year: Number(m[1]), month: Number(m[2]), day: Number(m[3]),
    hour: Number(m[4] || 0), minute: Number(m[5] || 0), second: Number(m[6] || 0),
    millisecond: Number((m[7] || '0').padEnd(3, '0'))
  };
  if (m[8]) {
    var base = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.millisecond);
    if (m[8] === 'Z') return new DateTime(base, zone);
    var sign = m[8].charAt(0) === '-' ? -1 : 1;
    var digits = m[8].slice(1).replace(':', '');
    var off = sign * (Number(digits.slice(0, 2)) * 3600000 + Number(digits.slice(2, 4)) * 60000);
    return new DateTime(base - off, zone);
  }
  return new DateTime(__wallToMs(w, zone), zone);
};
DateTime.fromFormat = function (str, fmt, opts) {
  var zone = (opts && opts.zone) || 'UTC';
  var parsed = __parseWithFormat(str, fmt);
  if (!parsed) return new DateTime(NaN, zone);
  if (parsed.offsetMs != null) {
    var w = parsed.wall;
    return new DateTime(Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second, w.millisecond) - parsed.offsetMs, zone);
  }
  return new DateTime(__wallToMs(parsed.wall, zone), zone);
};
DateTime.prototype.plus = function (dur) { return __applyDur(this, dur, 1); };
DateTime.prototype.minus = function (dur) { return __applyDur(this, dur, -1); };
DateTime.prototype.set = function (obj) {
  var p = __wallParts(this.__ms, this.__zone);
  var w = {
    year: obj.year != null ? obj.year : p.year,
    month: obj.month != null ? obj.month : p.month,
    day: obj.day != null ? obj.day : p.day,
    hour: obj.hour != null ? obj.hour : p.hour,
    minute: obj.minute != null ? obj.minute : p.minute,
    second: obj.second != null ? obj.second : p.second,
    millisecond: obj.millisecond != null ? obj.millisecond : p.millisecond
  };
  w.day = Math.min(w.day, __daysInMonth(w.year, w.month));
  return new DateTime(__wallToMs(w, this.__zone), this.__zone);
};
DateTime.prototype.startOf = function (unit) {
  var p = __wallParts(this.__ms, this.__zone);
  var w = { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second, millisecond: p.millisecond };
  if (unit === 'year') { w.month = 1; w.day = 1; w.hour = 0; w.minute = 0; w.second = 0; w.millisecond = 0; }
  else if (unit === 'month') { w.day = 1; w.hour = 0; w.minute = 0; w.second = 0; w.millisecond = 0; }
  else if (unit === 'week' || unit === 'weeks') {
    var back = this.weekday - 1;
    return new DateTime(__wallToMs({ year: w.year, month: w.month, day: w.day - back, hour: 0, minute: 0, second: 0, millisecond: 0 }, this.__zone), this.__zone);
  }
  else if (unit === 'day') { w.hour = 0; w.minute = 0; w.second = 0; w.millisecond = 0; }
  else if (unit === 'hour') { w.minute = 0; w.second = 0; w.millisecond = 0; }
  else if (unit === 'minute') { w.second = 0; w.millisecond = 0; }
  else if (unit === 'second') { w.millisecond = 0; }
  return new DateTime(__wallToMs(w, this.__zone), this.__zone);
};
DateTime.prototype.endOf = function (unit) {
  var next = this.startOf(unit).plus(
    unit === 'year' ? { years: 1 } :
    unit === 'month' ? { months: 1 } :
    (unit === 'week' || unit === 'weeks') ? { days: 7 } :
    unit === 'day' ? { days: 1 } :
    unit === 'hour' ? { hours: 1 } :
    unit === 'minute' ? { minutes: 1 } : { seconds: 1 }
  );
  return new DateTime(next.__ms - 1, this.__zone);
};
DateTime.prototype.toISO = function () {
  if (!this.isValid) return null;
  var p = __wallParts(this.__ms, this.__zone);
  return __pad(p.year, 4) + '-' + __pad(p.month) + '-' + __pad(p.day) + 'T' + __pad(p.hour) + ':' + __pad(p.minute) + ':' + __pad(p.second) + '.' + __pad(p.millisecond, 3) + __offsetString(this.__ms, this.__zone);
};
DateTime.prototype.toISODate = function () {
  if (!this.isValid) return null;
  var p = __wallParts(this.__ms, this.__zone);
  return __pad(p.year, 4) + '-' + __pad(p.month) + '-' + __pad(p.day);
};
DateTime.prototype.toMillis = function () { return this.__ms; };
DateTime.prototype.toSeconds = function () { return this.__ms / 1000; };
DateTime.prototype.toUnixInteger = function () { return Math.floor(this.__ms / 1000); };
DateTime.prototype.toJSDate = function () { return new Date(this.__ms); };
DateTime.prototype.toFormat = function (fmt) { return this.isValid ? __formatWithFormat(this, fmt) : null; };
DateTime.prototype.toObject = function () {
  var p = __wallParts(this.__ms, this.__zone);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second, millisecond: p.millisecond };
};
DateTime.prototype.valueOf = function () { return this.__ms; };
DateTime.prototype.toJSON = function () { return this.toISO(); };
DateTime.prototype.equals = function (other) { return !!other && other.__ms === this.__ms; };
