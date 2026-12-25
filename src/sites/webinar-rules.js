// Webinar rules (GHL parity wave 2, lane 11): live sessions, weekly recurring, and evergreen daily slots. Pure: no database.
import * as R from './rules.js';
import { bad } from './rules.js';
import { nextRecurring, zonedToUtc } from './timer-rules.js';

export const WEBINAR_KINDS = ['live', 'evergreen'];
const validZone = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

export function cleanWebinar(input) {
  const kind = R.pick(input.kind, WEBINAR_KINDS, 'live', 'Webinar kind');
  const out = {
    title: R.text(input.title, { max: 160, min: 1, label: 'Title' }), kind, description: R.text(input.description, { max: 1000, label: 'Description', multiline: true }),
    video_url: R.mediaUrl(input.video_url, { label: 'Video address' }), replay_url: R.mediaUrl(input.replay_url, { label: 'Replay address' }),
    duration_min: R.int(input.duration_min, { min: 5, max: 600, def: 60, label: 'Length in minutes' }), status: R.pick(input.status, ['draft', 'active'], 'draft', 'Status'),
  };
  for (const k of ['video_url', 'replay_url']) if (out[k] && !R.parseVideo(out[k])) bad('A video must be a YouTube, Vimeo or .mp4/.webm https:// address');
  const tz = String(input.tz || '').trim();
  if (kind === 'live') {
    const sessions = String(input.sessions || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 50).map((x) => {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(x) || Number.isNaN(Date.parse(x))) bad(`"${x}" is not a date and time with a time zone, like 2026-11-05T19:00:00-05:00`);
      return new Date(x).toISOString();
    });
    const weekly = input.weekly_time ? { weekday: R.int(input.weekly_weekday, { min: 0, max: 6, def: 0, label: 'Day of the week' }), time: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(input.weekly_time)) ? String(input.weekly_time) : bad('Time is written like 18:00'), tz: validZone(tz) ? tz : bad('Choose a time zone like America/New_York') } : null;
    out.schedule = { sessions, ...(weekly ? { weekly } : {}) };
  } else {
    const slots = String(input.slots || '').split(/[,\s]+/).filter(Boolean).slice(0, 12);
    if (!slots.length) bad('List at least one start time, like 09:00, 13:00, 19:00');
    for (const s of slots) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) bad(`"${s}" is not a time like 19:00`);
    if (!validZone(tz)) bad('Choose a time zone like America/New_York');
    out.schedule = { slots: [...new Set(slots)].sort(), tz };
  }
  return out;
}

const fmt = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ms));
// Start times (ms) a person can register for, soonest first. A live session still running (within its length) still counts.
export function upcoming(w, nowMs, count = 8) {
  const s = w.schedule || {}; const len = Number(w.duration_min || 60) * 60000; const tz = s.weekly?.tz || s.tz || 'UTC';
  const out = new Set();
  if (w.kind === 'live') {
    for (const t of s.sessions || []) { const ms = Date.parse(t); if (ms + len > nowMs) out.add(ms); }
    if (s.weekly) { let from = nowMs; for (let i = 0; i < count; i++) { const n = nextRecurring(s.weekly, from); if (n == null) break; out.add(n); from = n + 1000; } }
  } else {
    const d0 = new Date(nowMs);
    for (let day = 0; day < 15 && out.size < count * 3; day++) {
      const base = new Date(Date.UTC(d0.getUTCFullYear(), d0.getUTCMonth(), d0.getUTCDate() + day));
      for (const slot of s.slots || []) {
        const [hh, mm] = slot.split(':').map(Number);
        for (const shift of [-1, 0, 1]) { // the zone's calendar day can differ from the UTC day
          const b = new Date(base.getTime() + shift * 86400000);
          const at = zonedToUtc(b.getUTCFullYear(), b.getUTCMonth() + 1, b.getUTCDate(), hh, mm, tz);
          if (at > nowMs) out.add(at);
        }
      }
    }
  }
  return [...out].sort((a, b) => a - b).slice(0, count).map((ms) => ({ at: new Date(ms).toISOString(), ms, label: fmt(ms, tz) }));
}
export function isValidSession(w, atMs, nowMs) {
  return upcoming(w, nowMs, 60).some((x) => x.ms === atMs);
}
// before: show a countdown. live: the session is running (evergreen plays from the start for each person). ended: replay if there is one.
export function stateOf(w, sessionMs, nowMs) {
  const len = Number(w.duration_min || 60) * 60000;
  if (nowMs < sessionMs) return 'before';
  if (nowMs < sessionMs + len) return 'live';
  return 'ended';
}
// Watch progress buckets from seconds watched per registration: reached 25, 50, 75 and 100 percent (90 counts as finished).
export function dropOff(secondsList, durationMin) {
  const total = Number(durationMin) * 60;
  const n = secondsList.length;
  const reached = (p) => secondsList.filter((s) => s >= total * p).length;
  return { attended: secondsList.filter((s) => s > 0).length, registered: n, p25: reached(0.25), p50: reached(0.5), p75: reached(0.75), finished: reached(0.9), avg_seconds: n ? Math.round(secondsList.reduce((a, b) => a + b, 0) / n) : 0 };
}

// D-A5-110: the webinar list groups Live (dated sessions), Recurring (a weekly rhythm) and On-demand (evergreen). Pure.
export const WEBINAR_TABS = ['live', 'recurring', 'on_demand'];
export function webinarTab(w) {
  if (w.kind !== 'live') return 'on_demand';
  return w.schedule?.weekly ? 'recurring' : 'live';
}
export function webinarTabCounts(list) {
  const c = { all: list.length, live: 0, recurring: 0, on_demand: 0 };
  for (const w of list) c[webinarTab(w)] += 1;
  return c;
}
// tab: a WEBINAR_TABS key or 'all' (anything else = all). status: 'active' or 'draft' or '' (anything else = any status).
export function filterWebinars(list, tab, status) {
  const t = WEBINAR_TABS.includes(tab) ? tab : 'all';
  const s = ['active', 'draft'].includes(status) ? status : '';
  return list.filter((w) => (t === 'all' || webinarTab(w) === t) && (!s || w.status === s));
}
