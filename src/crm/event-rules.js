// Events rules (GHL parity W8.6, D-A5-103): pure, no database. Cleans what a person or an API call sends for one event, and
// reads the ticket lines. Tickets are free only: a price is never accepted until a payment key exists (paid tickets and
// refunds are not built). Times are entered as local date and time in the event's time zone and stored in UTC.
import { zonedToUtc } from '../sites/timer-rules.js';

export const EVENT_STATUSES = ['draft', 'published'];
export const MAX_TICKETS = 10;

const bad = (message) => { const e = new Error(message); e.crm = true; e.statusCode = 400; throw e; };
const text = (v, max, label, { required = false } = {}) => {
  const s = String(v ?? '').replace(/\r/g, '').trim();
  if (required && !s) bad(`${label} is required`);
  if (s.length > max) bad(`${label} is at most ${max} characters`);
  return s;
};
export const slugify = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);

const validZone = (tz) => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };

// "2026-12-05T18:30" (local, in the event's time zone) -> epoch milliseconds (UTC). Anything else is refused.
export function localToMs(value, tz, label) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) bad(`${label} is written like 2026-12-05T18:30 (local time)`);
  const [y, mo, d, hh, mm] = m.slice(1).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) bad(`${label} is not a real date and time`);
  return zonedToUtc(y, mo, d, hh, mm, tz);
}

// One ticket per line: "Name" or "Name | capacity". Free only: there is no price field.
export function parseTickets(input) {
  const lines = Array.isArray(input) ? input : String(input || '').split('\n');
  const out = [];
  for (const raw of lines) {
    const line = String(raw ?? '').trim();
    if (!line) continue;
    const [namePart, capPart] = line.split('|').map((x) => x.trim());
    const name = text(namePart, 120, 'Ticket name', { required: true });
    let capacity = null;
    if (capPart !== undefined && capPart !== '') {
      if (!/^\d{1,6}$/.test(capPart) || Number(capPart) < 1) bad(`Capacity for "${name}" is a whole number above 0`);
      capacity = Number(capPart);
    }
    out.push({ name, capacity });
  }
  if (out.length > MAX_TICKETS) bad(`At most ${MAX_TICKETS} ticket types`);
  return out.length ? out : [{ name: 'Free', capacity: null }];
}

export function cleanEvent(input = {}) {
  const title = text(input.title, 160, 'Title', { required: true });
  const slug = input.slug ? String(input.slug).trim().toLowerCase() : slugify(title);
  if (!/^[a-z0-9][a-z0-9-]{2,79}$/.test(slug)) bad('The web address (slug) is 3 to 80 letters, numbers and dashes');
  const time_zone = String(input.time_zone || 'UTC').trim() || 'UTC';
  if (!validZone(time_zone)) bad('Choose a time zone like America/New_York');
  const starts = localToMs(input.starts_at, time_zone, 'Start');
  const ends = input.ends_at ? localToMs(input.ends_at, time_zone, 'End') : null;
  if (ends !== null && ends <= starts) bad('The end must be after the start');
  let capacity = null;
  if (input.capacity !== undefined && input.capacity !== null && String(input.capacity).trim() !== '') {
    if (!/^\d{1,6}$/.test(String(input.capacity)) || Number(input.capacity) < 1) bad('Capacity is a whole number above 0, or empty for no limit');
    capacity = Number(input.capacity);
  }
  const status = EVENT_STATUSES.includes(input.status) ? input.status : 'draft';
  return {
    title, slug, time_zone, starts_at: new Date(starts), ends_at: ends === null ? null : new Date(ends), capacity, status,
    location: text(input.location, 255, 'Location'),
    description: text(input.description, 4000, 'Description'),
    speakers: text(input.speakers, 2000, 'Speakers'),
    notices: text(input.notices, 2000, 'Notices'),
    tickets: parseTickets(input.tickets),
  };
}

// Display helpers in the event's own time zone: a label for lists, and the local value a date and time field takes back.
export function labelOf(date, tz) {
  if (!date) return '';
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz || 'UTC', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(date)); } catch { return new Date(date).toISOString(); }
}
export function localInput(date, tz) {
  if (!date) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

// The moment-based state of an event for its page: before the start, running, or ended.
export function eventState(ev, nowMs) {
  const s = new Date(ev.starts_at).getTime();
  const e = ev.ends_at ? new Date(ev.ends_at).getTime() : s + 3600000;
  if (nowMs < s) return 'upcoming';
  if (nowMs < e) return 'live';
  return 'ended';
}

// A frame to paste on another site: it shows the event page, never a script. The base address is the app's own.
export function embedSnippet(baseUrl, token, title = 'Event') {
  const src = `${String(baseUrl).replace(/\/+$/, '')}/ev/${token}`;
  const label = String(title).replace(/[<>"&]/g, '');
  return `<iframe src="${src}" title="${label}" width="100%" height="720" style="border:0;max-width:100%" loading="lazy"></iframe>`;
}
