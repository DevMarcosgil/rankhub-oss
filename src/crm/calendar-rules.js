// Pure scheduling rules for the Calendars app (GHL parity lane 4): no database, no clock, no imports, so each rule is
// unit-tested without a server. Used by src/crm/calendar.js.
//   - zone helpers: wall-clock <-> UTC instants, DST-safe (a skipped wall time moves forward, a repeated one takes the first)
//   - recurrence: daily / weekly / monthly series that keep the same wall-clock time in the calendar's zone
//   - team picking: which members are free, and which free member a round-robin booking goes to
//   - custom booking questions: parse, render back to text, and validate answers

const fmtCache = new Map();
export function zonedParts(ms, tz) {
  if (!fmtCache.has(tz)) {
    if (fmtCache.size >= 128) fmtCache.delete(fmtCache.keys().next().value);
    fmtCache.set(tz, new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }));
  }
  const p = Object.fromEntries(fmtCache.get(tz).formatToParts(ms).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
}

export const addDays = (date, n) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// Same day-of-month n months on; a short month clamps (Jan 31 + 1 month = Feb 28 or 29), and the anchor day is kept
// for later months (Jan 31, Feb 28, Mar 31).
export function addMonths(date, n, anchorDay = Number(date.slice(8, 10))) {
  const y = Number(date.slice(0, 4)); const m = Number(date.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12); const mm = ((m % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${String(yy).padStart(4, '0')}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(anchorDay, last)).padStart(2, '0')}`;
}

// The UTC instant of `minute` (minutes from midnight) on `date` in `tz`.
// A wall time that happens twice (clocks go back) takes the first; one that is skipped (clocks go forward) moves to the
// first real instant after the gap, and `shifted` says so. Offsets are whole quarter-hours, so a 15-minute scan finds it.
export function wallToInstant(date, minute, tz) {
  const guess = Date.parse(`${date}T00:00:00Z`) + minute * 60000;
  let best = null;
  for (let off = -14 * 60; off <= 14 * 60; off += 15) {
    const ms = guess - off * 60000; const p = zonedParts(ms, tz);
    if (p.date === date && p.minute === minute && (best === null || ms < best)) best = ms;
  }
  if (best !== null) return { ms: best, shifted: false };
  for (let ms = guess - 15 * 3600000; ms <= guess + 15 * 3600000; ms += 60000) {
    const p = zonedParts(ms, tz);
    if (p.date > date || (p.date === date && p.minute >= minute)) return { ms, shifted: true };
  }
  return null;
}

export const FREQS = ['daily', 'weekly', 'monthly'];
export const MAX_OCCURRENCES = 52;
// The start instants of a series. The first is exactly `startMs`; each later one keeps that start's wall-clock time in
// `tz` (so a 9:00 appointment stays 9:00 across a daylight saving change). Returns [{ ms, date, shifted }].
export function expandRecurrence({ startMs, tz, freq, interval = 1, count }) {
  if (!FREQS.includes(freq)) throw new RangeError('Choose daily, weekly or monthly');
  if (!Number.isInteger(interval) || interval < 1 || interval > 12) throw new RangeError('Repeat every 1 to 12');
  if (!Number.isInteger(count) || count < 2 || count > MAX_OCCURRENCES) throw new RangeError(`Use 2 to ${MAX_OCCURRENCES} occurrences`);
  const first = zonedParts(startMs, tz);
  const out = [{ ms: startMs, date: first.date, shifted: false }];
  for (let k = 1; k < count; k++) {
    const date = freq === 'daily' ? addDays(first.date, k * interval)
      : freq === 'weekly' ? addDays(first.date, k * interval * 7)
        : addMonths(first.date, k * interval, Number(first.date.slice(8, 10)));
    const w = wallToInstant(date, first.minute, tz);
    out.push({ ms: w.ms, date, shifted: w.shifted });
  }
  return out;
}

// ---------- teams ----------
export function overlaps(ranges, from, to) {
  return !!ranges && ranges.some((r) => r.s < to && r.e > from);
}
// members: [{ user_id, open }] where open(startMs) says the member's own hours allow it; busy: Map user_id -> [{ s, e }].
export function freeMembers(members, busy, from, to, startMs) {
  return members.filter((m) => (m.open ? m.open(startMs) : true) && !overlaps(busy.get(m.user_id), from, to));
}
// stats: Map user_id -> { n: bookings on this calendar, last: id of the most recent one }.
//   least_recent  the member who has gone longest without a booking (never booked first), then fewest bookings
//   equal         the member with the fewest bookings, then the one who has gone longest without
// The last tie-break is the lowest user id, so the pick is deterministic.
export function chooseMember(candidates, stats, mode = 'least_recent') {
  if (!candidates.length) return null;
  const st = (id) => stats.get(id) || { n: 0, last: 0 };
  const key = mode === 'equal' ? (id) => [st(id).n, st(id).last, id] : (id) => [st(id).last, st(id).n, id];
  return [...candidates].sort((a, b) => { const ka = key(a); const kb = key(b); return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2]; })[0];
}

// ---------- custom booking questions ----------
export const MAX_QUESTIONS = 10;
// Accepts an array of { label, required, options } or text, one question per line:
//   Label            a text answer          Label*           required
//   Label*: a, b, c  pick one of a, b, c
export function parseQuestions(input) {
  let list;
  if (Array.isArray(input)) list = input;
  else if (typeof input === 'string' && input.trim().startsWith('[')) list = JSON.parse(input);
  else list = String(input ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((line) => {
    const [head, ...rest] = line.split(':'); const label = head.replace(/\*\s*$/, '').trim();
    return { label, required: /\*\s*$/.test(head.trim()), options: rest.join(':').split(',').map((o) => o.trim()).filter(Boolean) };
  });
  if (!Array.isArray(list)) throw new RangeError('Questions must be a list');
  if (list.length > MAX_QUESTIONS) throw new RangeError(`Use up to ${MAX_QUESTIONS} questions`);
  const seen = new Set();
  return list.map((raw, i) => {
    const label = String(raw?.label ?? '').trim();
    if (!label || label.length > 120) throw new RangeError('Each question needs a label of up to 120 characters');
    if (seen.has(label.toLowerCase())) throw new RangeError(`Question "${label}" appears twice`);
    seen.add(label.toLowerCase());
    const options = Array.isArray(raw.options) ? raw.options.map((o) => String(o).trim()).filter(Boolean) : [];
    if (options.length > 12 || options.some((o) => o.length > 60)) throw new RangeError('A question takes up to 12 choices of up to 60 characters');
    return { id: `q${i + 1}`, label, type: options.length ? 'select' : 'text', required: !!raw.required, options };
  });
}
export function questionsToText(questions) {
  return (questions || []).map((q) => `${q.label}${q.required ? '*' : ''}${q.options?.length ? `: ${q.options.join(', ')}` : ''}`).join('\n');
}
// answers: { q1: 'text', ... } (or { "<label>": ... }). Returns [{ id, label, value }] for the answered questions.
// With `enforce`, a required question left empty throws; a choice outside the list always throws.
export function checkAnswers(questions, answers, { enforce = false } = {}) {
  const given = answers && typeof answers === 'object' ? answers : {};
  const out = [];
  for (const q of questions || []) {
    const raw = given[q.id] ?? given[q.label];
    const value = raw == null ? '' : String(raw).trim();
    if (!value) { if (enforce && q.required) throw new RangeError(`Please answer: ${q.label}`); continue; }
    if (value.length > 500) throw new RangeError(`Your answer to "${q.label}" is too long`);
    if (q.options?.length && !q.options.includes(value)) throw new RangeError(`Choose one of the listed answers for "${q.label}"`);
    out.push({ id: q.id, label: q.label, value });
  }
  return out;
}
