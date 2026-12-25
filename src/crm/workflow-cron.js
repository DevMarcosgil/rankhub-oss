// Cron expressions for the Scheduler trigger (GHL parity W4.1, D-A3-046). Pure: no database, no clock of its own.
//
// Five fields, minute hour day-of-month month day-of-week. Each field is a list of items; an item is `*`, a number, a range
// `a-b`, with an optional `/step` (`*/15`, `10-40/5`). Months and weekdays also take three-letter names (jan, mon). Day-of-week
// 0 and 7 are both Sunday. As in classic cron, when BOTH day-of-month and day-of-week are restricted a day matches if EITHER does.
//
// Bounds, so a stored expression can never hurt the server: the text is at most 80 characters, a field has at most 60 items,
// parsing is split / Number only (no backtracking pattern), the next fire is found by walking at most MAX_DAYS calendar days
// (each day is judged once, then its few matching times are tried in order), and the shortest gap between two fires on one
// day must be at least MIN_GAP_MINUTES, the same 15-minute floor the interval scheduler has.
import { wallOf, zonedWallToUtc, addDays } from './workflow-waits.js';

export const MAX_CRON_CHARS = 80;
export const MAX_ITEMS = 60;
export const MAX_DAYS = 1500; // a Feb 29 schedule needs up to four years
export const MIN_GAP_MINUTES = 15;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOWS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTHS, offset: 1 },
  { name: 'day of week', min: 0, max: 7, names: DOWS, offset: 0 },
];

function num(text, f) {
  const t = String(text).toLowerCase();
  if (f.names) { const i = f.names.indexOf(t.slice(0, 3)); if (t.length === 3 && i >= 0) return i + f.offset; }
  if (t.length < 1 || t.length > 2 || !/^\d+$/.test(t)) throw new Error(`Cron: "${String(text).slice(0, 12)}" is not a valid ${f.name}`);
  const n = Number(t);
  if (n < f.min || n > f.max) throw new Error(`Cron: ${f.name} must be ${f.min} to ${f.max}`);
  return n;
}
function parseField(text, f) {
  const out = new Set();
  const items = String(text).split(',');
  if (items.length > MAX_ITEMS) throw new Error(`Cron: too many items in the ${f.name} field`);
  for (const item of items) {
    if (!item) throw new Error(`Cron: empty item in the ${f.name} field`);
    const [rangePart, stepPart, extra] = item.split('/');
    if (extra !== undefined) throw new Error(`Cron: bad step in the ${f.name} field`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d{1,2}$/.test(stepPart) || Number(stepPart) < 1) throw new Error(`Cron: bad step in the ${f.name} field`);
      step = Number(stepPart);
    }
    let lo; let hi;
    if (rangePart === '*') { lo = f.min; hi = f.name === 'day of week' ? 6 : f.max; }
    else if (rangePart.includes('-')) {
      const [a, b, more] = rangePart.split('-');
      if (more !== undefined) throw new Error(`Cron: bad range in the ${f.name} field`);
      lo = num(a, f); hi = num(b, f);
      if (lo > hi) throw new Error(`Cron: the ${f.name} range runs backwards`);
    } else { lo = num(rangePart, f); hi = stepPart !== undefined ? (f.name === 'day of week' ? 6 : f.max) : lo; }
    for (let n = lo; n <= hi; n += step) out.add(f.name === 'day of week' && n === 7 ? 0 : n);
  }
  return out;
}
// Returns { minutes: [..], hours: [..], dom: Set, months: Set, dow: Set, domAny, dowAny } or throws a plain Error.
export function parseCron(expr) {
  const text = String(expr ?? '').trim().replace(/\s+/g, ' ');
  if (!text) throw new Error('Cron: enter an expression such as 0 9 * * 1-5');
  if (text.length > MAX_CRON_CHARS) throw new Error(`Cron: use at most ${MAX_CRON_CHARS} characters`);
  const parts = text.split(' ');
  if (parts.length !== 5) throw new Error('Cron: use five fields: minute hour day-of-month month day-of-week');
  const sets = parts.map((p, i) => parseField(p, FIELDS[i]));
  const minutes = [...sets[0]].sort((a, b) => a - b);
  const hours = [...sets[1]].sort((a, b) => a - b);
  // The shortest gap between two fires inside one day.
  const times = hours.flatMap((h) => minutes.map((m) => h * 60 + m));
  for (let i = 1; i < times.length; i++) if (times[i] - times[i - 1] < MIN_GAP_MINUTES) throw new Error(`Cron: fire at least ${MIN_GAP_MINUTES} minutes apart`);
  return { text, minutes, hours, times, dom: sets[2], months: sets[3], dow: sets[4], domAny: parts[2] === '*', dowAny: parts[4] === '*' };
}
function dayMatches(c, y, mo, d) {
  if (!c.months.has(mo)) return false;
  const dowOk = c.dow.has(new Date(Date.UTC(y, mo - 1, d)).getUTCDay());
  const domOk = c.dom.has(d);
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}
// The first fire strictly after `after` (ms), in the workspace zone `tz`. Throws when none exists within MAX_DAYS.
export function nextCron(expr, after, tz, parsed = null) {
  const c = parsed || parseCron(expr);
  const wall = wallOf(after, tz);
  const start = `${String(wall.y).padStart(4, '0')}-${String(wall.mo).padStart(2, '0')}-${String(wall.d).padStart(2, '0')}`;
  for (let i = 0; i <= MAX_DAYS; i++) {
    const date = addDays(start, i);
    const [y, mo, d] = date.split('-').map(Number);
    if (!dayMatches(c, y, mo, d)) continue;
    for (const t of c.times) {
      const at = zonedWallToUtc(y, mo, d, Math.floor(t / 60), t % 60, tz);
      if (at > after) return at;
    }
  }
  throw new Error('Cron: no matching time within four years');
}
// Weekend rule shared by every frequency: a fire that lands on Saturday or Sunday (workspace zone) moves to the next Monday at
// the same wall-clock time. Returns the instant.
export function skipWeekend(at, tz) {
  const w = wallOf(at, tz);
  const dow = new Date(Date.UTC(w.y, w.mo - 1, w.d)).getUTCDay();
  if (dow !== 0 && dow !== 6) return at;
  const ymd = `${String(w.y).padStart(4, '0')}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
  const [y, mo, d] = addDays(ymd, dow === 6 ? 2 : 1).split('-').map(Number);
  return zonedWallToUtc(y, mo, d, w.h, w.mi, tz);
}
// stop_on is a calendar day (YYYY-MM-DD, inclusive: a fire on that day still runs). True when `at` is past it.
export function pastStopOn(at, stopOn, tz) {
  if (!stopOn) return false;
  const w = wallOf(at, tz);
  const ymd = `${String(w.y).padStart(4, '0')}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
  return ymd > stopOn;
}
