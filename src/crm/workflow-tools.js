// Pure helpers for the workflow engine (GHL parity wave 2, lane 9). No database, no clock of their own, no network:
// every function takes what it needs, so test/crm.workflow-tools.pure.test.js runs them directly.
//
//   variables        a step can name its output; later steps read it as {{var.name}} or {{trigger.path}}
//   formatters       Text, Number, Date/Time, Math and Array formatter steps (GHL-558, 560, 561, 562, 563)
//   split            Split (A/B) picks a path by percentage (GHL-553)
//   drip             Drip Mode releases a batch per interval (GHL-559)
//   time window      communication steps wait for the next open day and hour (GHL-405)
//   schedule         the Scheduler trigger's next fire time (GHL-436)
//   find / replace   text swap across every step of a definition (GHL-396)
import { wallOf, zonedWallToUtc, addDays, shiftDate } from './workflow-waits.js';
import { parseCron, nextCron, skipWeekend, pastStopOn } from './workflow-cron.js'; // W4.1 D-A3-046

// ---------- variables ----------
export const VAR_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_VARS = 40;
const MAX_VAR_CHARS = 4000;

export function pathGet(obj, path) {
  let cur = obj;
  for (const k of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}
export function show(v) {
  if (v == null) return '';
  if (typeof v === 'object') { try { return JSON.stringify(v).slice(0, MAX_VAR_CHARS); } catch { return ''; } }
  return String(v).slice(0, MAX_VAR_CHARS);
}
// {{var.name}} reads a step output, {{trigger.a.b}} reads the event that started the run. Unknown names become empty.
export function applyVars(text, ctx = {}, wrap = null) { // wrap(value): W1.5 seals the value so a later merge pass cannot read it as a token
  const t = String(text ?? '');
  if (!t.includes('{{')) return t;
  return t.replace(/\{\{\s*(var|trigger)\.([A-Za-z0-9_.]{1,80})\s*\}\}/gi, (m, root, path) => {
    const base = root.toLowerCase() === 'var' ? ctx.vars : ctx;
    const v = show(pathGet(base || {}, path));
    return wrap ? wrap(v) : v;
  });
}
// Merges new outputs into the run context's vars, capped so a loop cannot grow a row without limit.
export function mergeVars(ctx, out) {
  const vars = { ...(ctx?.vars || {}) };
  for (const [k, v] of Object.entries(out || {})) {
    if (!VAR_NAME.test(k)) continue;
    vars[k] = typeof v === 'string' ? v.slice(0, MAX_VAR_CHARS) : v;
  }
  const keys = Object.keys(vars);
  if (keys.length > MAX_VARS) for (const k of keys.slice(0, keys.length - MAX_VARS)) delete vars[k];
  return { ...(ctx || {}), vars };
}

// ---------- dates ----------
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n, w = 2) => String(n).padStart(w, '0');
// 'now', an ISO date or date-time, MM/DD/YYYY, or epoch milliseconds -> an instant (ms) or null. A date with no clock is
// read at 00:00 in `tz`.
export function parseDate(v, tz = 'America/New_York', now = Date.now()) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^(now|today)$/i.test(s)) return now;
  if (/^\d{12,14}$/.test(s)) return Number(s);
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) return validYmd(+m[1], +m[2], +m[3]) ? zonedWallToUtc(+m[1], +m[2], +m[3], 0, 0, tz) : null;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) return validYmd(+m[3], +m[1], +m[2]) ? zonedWallToUtc(+m[3], +m[1], +m[2], 0, 0, tz) : null;
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(s);
  if (m) return validYmd(+m[1], +m[2], +m[3]) ? zonedWallToUtc(+m[1], +m[2], +m[3], +m[4], +m[5], tz) : null;
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})$/.test(s)) { const t = Date.parse(s); return Number.isFinite(t) ? t : null; }
  return null;
}
function validYmd(y, mo, d) {
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}
export function formatDate(ms, fmt, tz = 'America/New_York') {
  const w = wallOf(ms, tz);
  const dow = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  const h12 = w.h % 12 === 0 ? 12 : w.h % 12;
  const map = { YYYY: pad(w.y, 4), YY: pad(w.y % 100), MMMM: MONTHS[w.mo - 1], MMM: MONTHS[w.mo - 1].slice(0, 3), MM: pad(w.mo), M: String(w.mo),
    DD: pad(w.d), D: String(w.d), dddd: DAYS[dow], ddd: DAYS[dow].slice(0, 3), HH: pad(w.h), H: String(w.h), hh: pad(h12), h: String(h12), mm: pad(w.mi), ss: pad(w.s), A: w.h < 12 ? 'AM' : 'PM', a: w.h < 12 ? 'am' : 'pm' };
  return String(fmt || 'YYYY-MM-DD').replace(/YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a/g, (t) => map[t]);
}
export { shiftDate };

// ---------- formatter steps ----------
export const TEXT_OPS = ['uppercase', 'lowercase', 'titlecase', 'capitalize', 'trim', 'remove_spaces', 'replace', 'replace_all', 'split', 'extract_email', 'extract_number', 'length', 'slice', 'url_encode', 'prefix', 'suffix'];
export const NUMBER_OPS = ['to_number', 'round', 'fixed', 'thousands', 'currency', 'phone_e164', 'phone_national', 'random'];
export const DATE_OPS = ['format', 'add', 'subtract', 'diff_days', 'diff_hours', 'diff_minutes', 'compare', 'weekday', 'start_of_day'];
export const MATH_OPS = ['add', 'subtract', 'multiply', 'divide', 'modulo', 'power', 'min', 'max', 'percent_of', 'add_days', 'add_hours'];
export const ARRAY_OPS = ['count', 'join', 'first', 'last', 'nth', 'unique', 'sort', 'sort_desc', 'reverse', 'sum', 'min', 'max', 'average', 'slice', 'filter_contains', 'filter_equals', 'exclude_equals', 'pluck', 'find', 'includes'];

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s\-'(])([a-z])/g, (m, a, b) => a + b.toUpperCase());
export function textFormat(input, cfg = {}) {
  const s = String(input ?? '');
  const a = String(cfg.a ?? ''); const b = String(cfg.b ?? '');
  switch (cfg.op) {
    case 'uppercase': return s.toUpperCase();
    case 'lowercase': return s.toLowerCase();
    case 'titlecase': return titleCase(s);
    case 'capitalize': return s.charAt(0).toUpperCase() + s.slice(1);
    case 'trim': return s.trim();
    case 'remove_spaces': return s.replace(/\s+/g, '');
    case 'replace': return a ? s.replace(a, b) : s;
    case 'replace_all': return a ? s.split(a).join(b) : s;
    case 'split': { const parts = s.split(a || ','); const i = b === '' ? 0 : Number(b); return Number.isInteger(i) ? (parts[i < 0 ? parts.length + i : i] ?? '').trim() : parts.map((x) => x.trim()); }
    case 'extract_email': return (/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(s) || [''])[0].toLowerCase();
    case 'extract_number': return (/-?\d+(?:[.,]\d+)*/.exec(s.replace(/,(?=\d{3})/g, '')) || [''])[0];
    case 'length': return s.length;
    case 'slice': { const from = Number.isInteger(Number(a)) && a !== '' ? Number(a) : 0; const to = b === '' ? undefined : Number(b); return s.slice(from, Number.isInteger(to) ? to : undefined); }
    case 'url_encode': return encodeURIComponent(s);
    case 'prefix': return a + s;
    case 'suffix': return s + a;
    default: throw new Error('Choose what to do with the text');
  }
}
const num = (v) => {
  const s = String(v ?? '').trim().replace(/[$,\s]/g, '');
  if (s === '' || !/^-?\d*\.?\d+(e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
};
export { num as toNumber };
export function numberFormat(input, cfg = {}, rand = Math.random) {
  const places = cfg.places === undefined || cfg.places === '' ? 2 : Math.min(10, Math.max(0, Math.trunc(Number(cfg.places)) || 0));
  if (cfg.op === 'random') {
    const lo = num(cfg.min) ?? 0; const hi = num(cfg.max) ?? 100;
    if (hi < lo) throw new Error('Maximum is below minimum');
    return Math.floor(rand() * (Math.floor(hi) - Math.ceil(lo) + 1)) + Math.ceil(lo);
  }
  if (cfg.op === 'phone_e164' || cfg.op === 'phone_national') {
    const d = String(input ?? '').replace(/\D/g, '');
    const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
    if (ten.length !== 10 || ten[0] === '0' || ten[0] === '1') return '';
    return cfg.op === 'phone_e164' ? `+1${ten}` : `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
  }
  const n = num(input);
  if (n == null) return '';
  switch (cfg.op) {
    case 'to_number': return n;
    case 'round': return Math.round(n);
    case 'fixed': return n.toFixed(places);
    case 'thousands': return n.toLocaleString('en-US', { minimumFractionDigits: places, maximumFractionDigits: places });
    case 'currency': return new Intl.NumberFormat('en-US', { style: 'currency', currency: /^[A-Z]{3}$/.test(cfg.currency || '') ? cfg.currency : 'USD' }).format(n);
    default: throw new Error('Choose what to do with the number');
  }
}
export function mathOp(cfg = {}, tz = 'America/New_York') {
  if (cfg.op === 'add_days' || cfg.op === 'add_hours') {
    const t = parseDate(cfg.a, tz); const n = num(cfg.b);
    if (t == null || n == null) return '';
    return formatDate(shiftDate(t, n, cfg.op === 'add_days' ? 'days' : 'hours', tz), cfg.op === 'add_days' ? 'YYYY-MM-DD' : 'YYYY-MM-DD HH:mm', tz);
  }
  const a = num(cfg.a); const b = num(cfg.b);
  if (a == null || b == null) return '';
  let r;
  switch (cfg.op) {
    case 'add': r = a + b; break;
    case 'subtract': r = a - b; break;
    case 'multiply': r = a * b; break;
    case 'divide': if (b === 0) throw new Error('Cannot divide by zero'); r = a / b; break;
    case 'modulo': if (b === 0) throw new Error('Cannot divide by zero'); r = a % b; break;
    case 'power': if (Math.abs(b) > 100) throw new Error('Exponent is limited to 100'); r = a ** b; break;
    case 'min': r = Math.min(a, b); break;
    case 'max': r = Math.max(a, b); break;
    case 'percent_of': r = (a / 100) * b; break;
    default: throw new Error('Choose an operation');
  }
  if (!Number.isFinite(r)) throw new Error('The result is not a number');
  const places = cfg.places === undefined || cfg.places === '' ? null : Math.min(10, Math.max(0, Math.trunc(Number(cfg.places)) || 0));
  return places == null ? Math.round(r * 1e9) / 1e9 : Number(r.toFixed(places));
}
export function dateFormat(input, cfg = {}, tz = 'America/New_York', now = Date.now()) {
  const t = parseDate(input, tz, now);
  if (t == null) return '';
  const fmt = cfg.format || 'YYYY-MM-DD';
  switch (cfg.op) {
    case 'format': return formatDate(t, fmt, tz);
    case 'weekday': return formatDate(t, 'dddd', tz);
    case 'start_of_day': return formatDate(parseDate(formatDate(t, 'YYYY-MM-DD', tz), tz), fmt, tz);
    case 'add': case 'subtract': {
      const n = num(cfg.amount); const unit = ['minutes', 'hours', 'days', 'weeks', 'months', 'years'].includes(cfg.unit) ? cfg.unit : 'days';
      if (n == null) throw new Error('Amount must be a number');
      const r = shiftDate(t, cfg.op === 'add' ? n : -n, unit, tz);
      if (r == null) throw new Error('The date could not be shifted');
      return formatDate(r, fmt, tz);
    }
    case 'diff_days': case 'diff_hours': case 'diff_minutes': {
      const o = parseDate(cfg.other, tz, now);
      if (o == null) return '';
      const div = cfg.op === 'diff_days' ? 86400000 : cfg.op === 'diff_hours' ? 3600000 : 60000;
      return Math.trunc((o - t) / div);
    }
    case 'compare': { const o = parseDate(cfg.other, tz, now); if (o == null) return ''; return t < o ? 'before' : t > o ? 'after' : 'same'; }
    default: throw new Error('Choose what to do with the date');
  }
}
export function toArray(v) {
  if (Array.isArray(v)) return v;
  const s = String(v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[')) { try { const a = JSON.parse(s); if (Array.isArray(a)) return a; } catch { /* fall through to a plain list */ } }
  return s.split(',').map((x) => x.trim()).filter((x) => x !== '');
}
export function arrayFormat(input, cfg = {}) {
  const arr = toArray(input);
  if (arr.length > 5000) throw new Error('A list is limited to 5,000 items');
  const a = String(cfg.a ?? ''); const b = String(cfg.b ?? '');
  const key = (x) => (x && typeof x === 'object' ? show(pathGet(x, a)) : String(x));
  const nums = () => arr.map((x) => num(x)).filter((x) => x != null);
  switch (cfg.op) {
    case 'count': return arr.length;
    case 'join': return arr.map((x) => show(x)).join(a === '' ? ', ' : a);
    case 'first': return arr[0] ?? '';
    case 'last': return arr[arr.length - 1] ?? '';
    case 'nth': { const i = Number(a); return Number.isInteger(i) ? (arr[i < 0 ? arr.length + i : i] ?? '') : ''; }
    case 'unique': return [...new Map(arr.map((x) => [show(x), x])).values()];
    case 'sort': case 'sort_desc': { const out = [...arr].sort((x, y) => { const nx = num(x); const ny = num(y); return nx != null && ny != null ? nx - ny : show(x).localeCompare(show(y)); }); return cfg.op === 'sort' ? out : out.reverse(); }
    case 'reverse': return [...arr].reverse();
    case 'sum': return nums().reduce((s, x) => s + x, 0);
    case 'min': { const n = nums(); return n.length ? Math.min(...n) : ''; }
    case 'max': { const n = nums(); return n.length ? Math.max(...n) : ''; }
    case 'average': { const n = nums(); return n.length ? Math.round((n.reduce((s, x) => s + x, 0) / n.length) * 1e9) / 1e9 : ''; }
    case 'slice': { const from = a === '' ? 0 : Number(a); const to = b === '' ? undefined : Number(b); return Number.isInteger(from) ? arr.slice(from, Number.isInteger(to) ? to : undefined) : arr; }
    case 'filter_contains': return arr.filter((x) => show(typeof x === 'object' ? x : x).toLowerCase().includes(b.toLowerCase()));
    case 'filter_equals': return arr.filter((x) => (b !== '' && a !== '' && x && typeof x === 'object' ? key(x) === b : show(x) === (b || a)));
    case 'exclude_equals': return arr.filter((x) => (b !== '' && a !== '' && x && typeof x === 'object' ? key(x) !== b : show(x) !== (b || a)));
    case 'pluck': return arr.map((x) => (x && typeof x === 'object' ? pathGet(x, a) : undefined)).filter((x) => x !== undefined);
    case 'find': return arr.find((x) => (x && typeof x === 'object' ? key(x) === b : show(x) === (b || a))) ?? '';
    case 'includes': return arr.some((x) => show(x) === (b || a)) ? 'yes' : 'no';
    default: throw new Error('Choose what to do with the list');
  }
}

// ---------- Split (A/B) ----------
// A stable draw for one run at one step: replays and retries take the same path. percent = share going to A (0-100).
export function splitDraw(runId, stepId) {
  let h = 2166136261;
  for (const ch of `${runId}:${stepId}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h % 10000 / 100; // 0.00 to 99.99
}
export const splitPath = (percent, runId, stepId) => (splitDraw(runId, stepId) < Number(percent) ? 'a' : 'b');

// ---------- Drip Mode ----------
// state: { windowStart (ms) | null, released }, batch >= 1, intervalMs >= 60000. Returns { release: true, state } or
// { release: false, until (ms) }.
export function dripDecide(state, batch, intervalMs, now) {
  const start = state?.windowStart ?? null;
  if (start == null || now >= start + intervalMs) return { release: true, state: { windowStart: now, released: 1 } };
  if ((state.released || 0) < batch) return { release: true, state: { windowStart: start, released: (state.released || 0) + 1 } };
  return { release: false, until: start + intervalMs };
}

// ---------- time window ----------
export const WINDOW_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;
// Normalizes { days: ['mon', ...] | [1..], start: 'HH:MM', end: 'HH:MM' } or returns null when empty. Throws a plain message.
export function normalizeWindow(w) {
  if (w == null || w === '' || (typeof w === 'object' && !Object.keys(w).length)) return null;
  if (typeof w !== 'object' || Array.isArray(w)) throw new Error('Time window is invalid');
  const raw = Array.isArray(w.days) ? w.days : String(w.days ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const days = [...new Set(raw.map((d) => (typeof d === 'number' || /^\d$/.test(String(d)) ? Number(d) : WINDOW_DAYS.indexOf(String(d).toLowerCase().slice(0, 3)))))];
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new Error('Choose at least one day for the time window');
  const start = String(w.start ?? '09:00'); const end = String(w.end ?? '17:00');
  if (!HM.test(start) || !HM.test(end)) throw new Error('Time window hours are HH:MM');
  if (start >= end) throw new Error('The time window must end after it starts');
  return { days: days.sort((a, b) => a - b), start, end };
}
// null when `now` is inside the window, else the instant (ms) it next opens.
export function nextWindowOpen(win, now, tz) {
  const w = normalizeWindow(win);
  if (!w) return null;
  const wall = wallOf(now, tz);
  const ymd = `${pad(wall.y, 4)}-${pad(wall.mo)}-${pad(wall.d)}`;
  const hm = `${pad(wall.h)}:${pad(wall.mi)}`;
  const dow = new Date(Date.UTC(wall.y, wall.mo - 1, wall.d)).getUTCDay();
  if (w.days.includes(dow) && hm >= w.start && hm < w.end) return null;
  for (let i = 0; i <= 8; i++) {
    const date = addDays(ymd, i);
    const d = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (!w.days.includes(d)) continue;
    if (i === 0 && hm >= w.start) continue; // today's window already closed
    const [y, mo, dd] = date.split('-').map(Number);
    const [h, mi] = w.start.split(':').map(Number);
    return zonedWallToUtc(y, mo, dd, h, mi, tz);
  }
  return null;
}

// ---------- Scheduler trigger ----------
export const SCHEDULE_FREQUENCIES = ['interval', 'daily', 'weekly', 'monthly', 'cron'];
export const MIN_INTERVAL_MINUTES = 15;
// filters: { frequency, every (minutes, for interval), at_time HH:MM, weekday sun..sat | 0-6, day_of_month 1-28 }
// W4.1 D-A3-046: any frequency also takes skip_weekends (1), stop_on (a day, YYYY-MM-DD, last day it may fire) and stop_after (a count).
// frequency "cron" takes the five-field expression in `cron` (src/crm/workflow-cron.js).
function scheduleLimits(f) {
  const out = {};
  if (['1', 'true', 'yes', 'on', true, 1].includes(f.skip_weekends)) out.skip_weekends = '1';
  if (f.stop_on != null && f.stop_on !== '') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(f.stop_on));
    if (!m || !validYmd(+m[1], +m[2], +m[3])) throw new Error('Scheduler: stop on is a date, YYYY-MM-DD');
    out.stop_on = String(f.stop_on);
  }
  if (f.stop_after != null && f.stop_after !== '') {
    const n = Number(f.stop_after);
    if (!Number.isInteger(n) || n < 1 || n > 100000) throw new Error('Scheduler: stop after is a whole number of runs, 1 to 100000');
    out.stop_after = String(n);
  }
  return out;
}
export function normalizeSchedule(f = {}) {
  const out = normalizeScheduleCore(f);
  return { ...out, ...scheduleLimits(f) };
}
function normalizeScheduleCore(f = {}) {
  const frequency = String(f.frequency || '').toLowerCase();
  if (!SCHEDULE_FREQUENCIES.includes(frequency)) throw new Error('Scheduler: choose how often it runs (interval, daily, weekly, monthly or a cron expression)');
  const out = { frequency };
  if (frequency === 'cron') { out.cron = parseCron(f.cron).text; return out; }
  if (frequency === 'interval') {
    const n = Number(f.every);
    if (!Number.isInteger(n) || n < MIN_INTERVAL_MINUTES || n > 10080) throw new Error(`Scheduler: repeat every ${MIN_INTERVAL_MINUTES} to 10080 minutes`);
    out.every = String(n);
    return out;
  }
  const at = String(f.at_time || '09:00');
  if (!HM.test(at)) throw new Error('Scheduler: time of day is HH:MM');
  out.at_time = at;
  if (frequency === 'weekly') {
    const raw = String(f.weekday ?? 'mon').toLowerCase();
    const d = /^\d$/.test(raw) ? Number(raw) : WINDOW_DAYS.indexOf(raw.slice(0, 3));
    if (!(d >= 0 && d <= 6)) throw new Error('Scheduler: choose a weekday');
    out.weekday = String(d);
  }
  if (frequency === 'monthly') {
    const n = Number(f.day_of_month ?? 1);
    if (!Number.isInteger(n) || n < 1 || n > 28) throw new Error('Scheduler: day of the month is 1 to 28');
    out.day_of_month = String(n);
  }
  return out;
}
// The first fire strictly after `after` (ms). `tz` is the workspace zone.
// Returns null when the schedule has ended (its stop-on day has passed); the stop_after count is the caller's (it counts fires).
export function nextFire(filters, after, tz) {
  const f = normalizeSchedule(filters);
  let at = rawNextFire(f, after, tz);
  if (f.skip_weekends) at = skipWeekend(at, tz);
  return pastStopOn(at, f.stop_on, tz) ? null : at;
}
function rawNextFire(f, after, tz) {
  if (f.frequency === 'cron') return nextCron(f.cron, after, tz);
  if (f.frequency === 'interval') return after + Number(f.every) * 60000;
  const [h, mi] = f.at_time.split(':').map(Number);
  const wall = wallOf(after, tz);
  const startYmd = `${pad(wall.y, 4)}-${pad(wall.mo)}-${pad(wall.d)}`;
  for (let i = 0; i <= 400; i++) {
    const date = addDays(startYmd, i);
    const [y, mo, d] = date.split('-').map(Number);
    if (f.frequency === 'weekly' && new Date(Date.UTC(y, mo - 1, d)).getUTCDay() !== Number(f.weekday)) continue;
    if (f.frequency === 'monthly' && d !== Number(f.day_of_month)) continue;
    const t = zonedWallToUtc(y, mo, d, h, mi, tz);
    if (t > after) return t;
  }
  throw new Error('Scheduler: no next time found');
}

// ---------- find and replace across a definition ----------
export const FIND_MAX = 200;
function swap(text, find, replace, caseSensitive) {
  if (typeof text !== 'string' || !text) return { text, n: 0 };
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? find : find.toLowerCase();
  let n = 0; let out = ''; let i = 0;
  for (;;) {
    const at = hay.indexOf(needle, i);
    if (at < 0) break;
    out += text.slice(i, at) + replace; i = at + needle.length; n++;
  }
  return { text: n ? out + text.slice(i) : text, n };
}
// Returns { definition, matches: [{ step_id, field, count }], total }. Trigger filters and step settings and names are
// searched; ids, types and structure are never touched. dry=true leaves the definition as it was.
export function findReplace(def, find, replace, { caseSensitive = false, stepIds = null, dry = false } = {}) {
  const f = String(find ?? '');
  if (f.length < 1 || f.length > 200) throw new Error('Find needs 1 to 200 characters');
  const r = String(replace ?? '');
  if (r.length > 500) throw new Error('Replace is limited to 500 characters');
  const next = structuredClone(def);
  const matches = []; let total = 0;
  const scan = (obj, key, where) => {
    const { text, n } = swap(obj[key], f, r, caseSensitive);
    if (!n) return;
    matches.push({ step_id: where, field: key, count: n }); total += n;
    if (!dry) obj[key] = text.slice(0, 4000);
  };
  const ids = stepIds ? new Set(stepIds.map(String)) : null;
  if (!ids) for (const k of Object.keys(next.trigger?.filters || {})) scan(next.trigger.filters, k, 'trigger');
  for (const s of next.steps || []) {
    if (ids && !ids.has(s.id)) continue;
    for (const k of Object.keys(s.config || {})) {
      if (['then', 'else', 'target', 'timeout_to'].includes(k) || /^r[1-5]_then$/.test(k)) continue; // step pointers are structure
      scan(s.config, k, s.id);
    }
    if (s.name) scan(s, 'name', s.id);
    if (matches.length > FIND_MAX) throw new Error(`More than ${FIND_MAX} matches: narrow the search`);
  }
  return { definition: dry ? def : next, matches, total };
}

// ---------- Goal Event (the marker step and its filter) ----------
export const GOAL_EVENTS = ['contact_tag', 'form_submitted', 'survey_submitted', 'appointment_booked', 'appointment_status', 'payment_received', 'invoice', 'estimates', 'customer_replied', 'opportunity_status_changed', 'pipeline_stage_changed', 'trigger_link_clicked', 'inbound_webhook'];
export function parseGoalFilter(text) {
  const m = /^\s*([a-z_]{1,30})\s*=\s*(.{1,80}?)\s*$/.exec(String(text || ''));
  return m ? { key: m[1], value: m[2] } : null;
}
export function goalMatches(cfg, payload) {
  const f = parseGoalFilter(cfg.filter);
  if (!f) return !String(cfg.filter || '').trim();
  return String(payload?.[f.key] ?? '').toLowerCase() === f.value.toLowerCase();
}

// ---------- row values for Google Sheets ----------
// "a | b | c" or a JSON list -> ['a', 'b', 'c'] (at most 50 cells, 500 characters each).
export function toArrayPipe(text) {
  const s = String(text ?? '').trim();
  if (s.startsWith('[')) { try { const a = JSON.parse(s); if (Array.isArray(a)) return a.slice(0, 50).map((x) => show(x).slice(0, 500)); } catch { /* a plain row */ } }
  return s.split('|').slice(0, 50).map((x) => x.trim().slice(0, 500));
}
