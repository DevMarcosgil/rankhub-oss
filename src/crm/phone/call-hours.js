// GoHighLevel parity W9.1 D-A2-016: inbound calls routed by working hours. Pure rules first: which local time is it at the number,
// and is that time inside the set hours or on a listed holiday. Used by calls.js inboundVoice only when CRM_CALL_HOURS=1 (default off).
// FAILS OPEN: any error here returns "open", so the call takes the normal route and is never dropped.
export const AFTER_ACTIONS = ['voicemail', 'message'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Local wall-clock parts of `now` in the zone: { iso (1 Mon..7 Sun), date 'YYYY-MM-DD', minutes since midnight }.
export function localParts(now, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const v = (t) => parts.find((p) => p.type === t)?.value || '';
  const iso = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[v('weekday')];
  return { iso, date: `${v('year')}-${v('month')}-${v('day')}`, minutes: Number(v('hour')) * 60 + Number(v('minute')) };
}
const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
// A real calendar date. Date.parse rolls 2026-02-30 over to March, so the parts are checked instead.
const realDate = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, day));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
};

// schedule: { enabled, tz, open, close ('HH:MM'), days ('1,2,3,4,5'), holidays ('YYYY-MM-DD,...') }. A close earlier than the open
// means the hours run past midnight; the day the window starts on decides. Returns { open: boolean, reason }.
export function isOpen(schedule, now = new Date()) {
  try {
    if (!schedule || !Number(schedule.enabled)) return { open: true, reason: 'hours off' };
    const t = localParts(now, schedule.tz);
    if (!t.iso) return { open: true, reason: 'could not read the time' };
    // A row that does not parse (bad HH:MM, no valid day) reads as open, so a bad saved schedule never drops a call.
    const days = String(schedule.days || '').split(',').map(Number);
    if (!HHMM.test(String(schedule.open)) || !HHMM.test(String(schedule.close))) return { open: true, reason: 'bad hours; failed open' };
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return { open: true, reason: 'bad days; failed open' };
    const holidays = String(schedule.holidays || '').split(',').filter(Boolean);
    if (holidays.includes(t.date)) return { open: false, reason: 'holiday' };
    const o = toMin(schedule.open), c = toMin(schedule.close);
    if (o === c) return { open: true, reason: 'open all day' };
    let inside;
    if (o < c) inside = t.minutes >= o && t.minutes < c && days.includes(t.iso);
    else inside = (t.minutes >= o && days.includes(t.iso)) || (t.minutes < c && days.includes(t.iso === 1 ? 7 : t.iso - 1));
    return { open: inside, reason: inside ? 'inside hours' : 'outside hours' };
  } catch {
    return { open: true, reason: 'error; failed open' };
  }
}

// Validation for the owner's form. Returns { value } or { error }.
export function cleanSchedule(input = {}) {
  const enabled = ['1', 1, true, 'true', 'on', 'yes'].includes(input.enabled) ? 1 : 0;
  const tz = String(input.tz || '').trim();
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { return { error: 'Pick a valid time zone, for example America/New_York.' }; }
  const open = String(input.open || '').trim(), close = String(input.close || '').trim();
  if (!HHMM.test(open) || !HHMM.test(close)) return { error: 'Hours are written as HH:MM (24-hour), for example 09:00 and 17:30.' };
  const days = [...new Set((Array.isArray(input.days) ? input.days : String(input.days ?? '').split(',')).map((d) => Number(String(d).trim())).filter((d) => d >= 1 && d <= 7))].sort();
  if (enabled && !days.length) return { error: 'Pick at least one open day.' };
  const holidays = [...new Set((Array.isArray(input.holidays) ? input.holidays : String(input.holidays ?? '').split(/[,\s]+/)).map((d) => String(d).trim()).filter(Boolean))];
  if (holidays.length > 60) return { error: 'Up to 60 holiday dates.' };
  if (holidays.some((d) => !DATE.test(d) || !realDate(d))) return { error: 'Holiday dates are written YYYY-MM-DD.' };
  const after = String(input.after_action || 'voicemail');
  if (!AFTER_ACTIONS.includes(after)) return { error: `After-hours action is one of ${AFTER_ACTIONS.join(', ')}.` };
  const message = String(input.after_message || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 300);
  if (after === 'message' && enabled && !message) return { error: 'Write the message a caller hears after hours.' };
  return { value: { enabled, tz, open, close, days: days.join(','), holidays: holidays.join(','), after_action: after, after_message: message } };
}
