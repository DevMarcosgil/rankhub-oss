// Countdown timer rules (GHL parity wave 2, lane 11, GHL-741/743). Pure: no database. Three kinds:
//   fixed      one deadline, an ISO date-time with a zone ("2026-12-31T23:59:00-05:00")
//   recurring  the next weekly slot ({ weekday: 0-6 (Sunday = 0), time: "HH:MM", tz: "America/New_York" })
//   evergreen  N minutes after this visitor (or this contact) first saw it ({ minutes })
import crypto from 'node:crypto';
import { bad, href, text, int, pick } from './rules.js';

export const TIMER_KINDS = ['fixed', 'recurring', 'evergreen'];

function validZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
// Wall-clock fields of an instant in a zone, as numbers.
function partsIn(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = Number(p.value);
  return o;
}
const offsetAt = (ms, tz) => { const p = partsIn(ms, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; };
// The instant at which the wall clock in `tz` reads y-m-d hh:mm.
export function zonedToUtc(y, m, d, hh, mm, tz) {
  const guess = Date.UTC(y, m - 1, d, hh, mm, 0);
  let utc = guess - offsetAt(guess, tz);
  utc = guess - offsetAt(utc, tz);
  return utc;
}
export function nextRecurring(cfg, nowMs) {
  const p = partsIn(nowMs, cfg.tz);
  const [hh, mm] = cfg.time.split(':').map(Number);
  for (let i = 0; i <= 8; i++) {
    const day = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
    if (day.getUTCDay() !== cfg.weekday) continue;
    const at = zonedToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm, cfg.tz);
    if (at > nowMs) return at;
  }
  return null;
}

export function cleanTimer(input) {
  const kind = pick(input.kind, TIMER_KINDS, 'fixed', 'Timer kind');
  const name = text(input.name, { max: 120, min: 1, label: 'Timer name' });
  let config;
  if (kind === 'fixed') {
    const at = String(input.at || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:\d{2})$/.test(at) || Number.isNaN(Date.parse(at))) bad('Use a date and time with a time zone, like 2026-12-31T23:59:00-05:00');
    config = { at: new Date(at).toISOString() };
  } else if (kind === 'recurring') {
    const tz = String(input.tz || '').trim();
    if (!validZone(tz)) bad('Choose a time zone like America/New_York');
    const time = String(input.time || '').trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) bad('Time is written like 18:00');
    config = { weekday: int(input.weekday, { min: 0, max: 6, def: 0, label: 'Day of the week' }), time, tz };
  } else {
    config = { minutes: int(input.minutes, { min: 1, max: 43200, def: 60, label: 'Minutes' }) };
  }
  return { name, kind, config, expiry_redirect: href(input.expiry_redirect, { label: 'Redirect when it ends' }) };
}

// The deadline in ms for a fixed or recurring timer, or for an evergreen one given when this person started.
export function deadlineOf(kind, config, { nowMs, startedMs = null }) {
  if (kind === 'fixed') return Date.parse(config.at);
  if (kind === 'recurring') return nextRecurring(config, nowMs);
  if (kind === 'evergreen') return startedMs == null ? null : startedMs + config.minutes * 60000;
  return null;
}

// A signed key that ties an evergreen timer to one contact in an email link, without putting the contact id in plain view.
export const timerContactKey = (secret, timerToken, contactId) => `${contactId}.${crypto.createHmac('sha256', secret).update(`timer:${timerToken}:${contactId}`).digest('hex').slice(0, 20)}`;
export function contactFromTimerKey(secret, timerToken, k) {
  const m = /^(\d{1,15})\.([a-f0-9]{20})$/.exec(String(k || ''));
  if (!m) return null;
  const want = timerContactKey(secret, timerToken, Number(m[1])).split('.')[1];
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2])) ? Number(m[1]) : null;
}
