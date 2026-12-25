// src/field/calendar-views.js — lane E (Roofr walk 2026-10-30, rows RX-w1-46, 50, 51): the Daily hour grid, the mini
// month picker, the multi-person team filter with a colour mode, and the event title format. Pure: no database, no
// network. src/field/gcal-sync.js is untouched (its title stays as it is for Google).

const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// ---------- Daily view (RX-w1-46) ----------
// events for one day -> { all_day: [...], slots: [{ hour, label, events }] } between hours.start and hours.end (end exclusive).
// A timed event lands in the hour it starts; one that starts outside the visible hours goes to `outside` so nothing hides.
export function dayGrid(events = [], date, { start = 7, end = 19 } = {}) {
  const mine = events.filter(e => String(e.date || '').slice(0, 10) === date);
  const out = { date, all_day: [], slots: [], outside: [] };
  for (let h = start; h < end; h++) out.slots.push({ hour: h, label: `${((h + 11) % 12) + 1} ${h < 12 ? 'AM' : 'PM'}`, events: [] });
  for (const e of mine) {
    if (e.all_day || !e.time) { out.all_day.push(e); continue; }
    const h = Number(String(e.time).slice(0, 2));
    const slot = out.slots.find(s => s.hour === h);
    (slot ? slot.events : out.outside).push(e);
  }
  for (const s of out.slots) s.events.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  return out;
}
export const prevDay = d => addDays(d, -1);
export const nextDay = d => addDays(d, 1);

// ---------- mini month picker (RX-w1-46) ----------
// -> weeks (Sunday first) of { date, in_month, today, busy, selected }; `busyDays` is a Set or array of ISO days.
export function miniMonth(ym, { today = '', selected = '', busyDays = [] } = {}) {
  const busy = new Set(busyDays);
  const first = `${ym}-01`;
  let d = addDays(first, -new Date(`${first}T12:00:00Z`).getUTCDay());
  const weeks = [];
  do {
    const w = [];
    for (let i = 0; i < 7; i++) { w.push({ date: d, day: Number(d.slice(8)), in_month: d.slice(0, 7) === ym, today: d === today, busy: busy.has(d), selected: d === selected }); d = addDays(d, 1); }
    weeks.push(w);
  } while (d.slice(0, 7) === ym);
  return { month: ym, weeks };
}

// ---------- team picker (RX-w1-50) ----------
export const peopleOf = v => [...new Set([].concat(v || []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(s => /^\d+$/.test(s)))].slice(0, 100);
// No people picked = everyone. Events with no person stay visible only when nobody is picked.
export function filterByPeople(events = [], ids = []) {
  const set = new Set(peopleOf(ids));
  return set.size ? events.filter(e => e.user_id != null && set.has(String(e.user_id))) : events;
}
export const COLOR_MODES = Object.freeze({ people: 'People', types: 'Event kinds', location: 'Job location' });
export const colorModeOf = v => (Object.hasOwn(COLOR_MODES, v) ? v : 'people');
const KIND_COLOR = { appointment: 'c1', task: 'c2', milestone: 'c3', dispatch: 'c4', visit: 'c5', google: 'c6' };
export function colorKeyFor(ev, mode = 'people') {
  if (colorModeOf(mode) === 'types') return KIND_COLOR[ev.kind] || 'c6';
  return ev.color_key || null;
}

// ---------- title format (RX-w1-51) ----------
export const TITLE_MODES = Object.freeze({ default: 'Event title', address: 'Job address in the title', customer: 'Customer name in the title' });
export const titleModeOf = v => (Object.hasOwn(TITLE_MODES, v) ? v : 'default');
// ev may carry `address` and `customer` (looked up from the job by the page); a missing value keeps the event's own title.
export function eventTitle(ev, mode = 'default') {
  const m = titleModeOf(mode);
  const pick = m === 'address' ? String(ev.address || '').trim() : m === 'customer' ? String(ev.customer || '').trim() : '';
  if (!pick) return ev.title;
  return ev.kind === 'appointment' || ev.job_id != null ? `${pick}${ev.title && ev.title !== pick ? ` · ${ev.title}` : ''}` : ev.title;
}

// ---------- saved choices (RX-w1-50, 51: kept per user) ----------
export function serializeCalendarState(s = {}) {
  return JSON.stringify({ title: titleModeOf(s.title), color: colorModeOf(s.color), people: peopleOf(s.people) });
}
export function deserializeCalendarState(text) {
  let raw = null; try { raw = typeof text === 'string' ? JSON.parse(text) : text; } catch { raw = null; }
  raw = raw && typeof raw === 'object' ? raw : {};
  return { title: titleModeOf(raw.title), color: colorModeOf(raw.color), people: peopleOf(raw.people) };
}
