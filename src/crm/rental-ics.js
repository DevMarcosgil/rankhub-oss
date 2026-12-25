// Lane B D-A2-098: read another platform's calendar export (.ics, RFC 5545) into blocked nights for a rental listing. No database and
// no network: the text is what staff pasted or picked from their own computer; nothing is fetched from another site. Only VEVENTs
// are read; a cancelled event, an event with no readable start, and anything else in the file are skipped and counted.
// An all-day event's end date is the check-out day (exclusive), so it blocks the nights from its start up to the night before it ends.
const bad = (message) => { const e = new Error(message); e.crm = true; e.statusCode = 400; throw e; };

export const MAX_TEXT = 1_000_000;
export const MAX_EVENTS = 1000;

const unfold = (text) => String(text).replace(/\r\n?/g, '\n').replace(/\n[ \t]/g, '');
const unescape = (v) => v.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1');
function prop(line) {
  const colon = line.indexOf(':');
  if (colon < 0) return null;
  const head = line.slice(0, colon); const value = line.slice(colon + 1);
  return { name: head.split(';')[0].trim().toUpperCase(), value };
}
// 20261201 or 20261201T150000Z -> 2026-12-01 (the calendar date as written; a real date or null).
export function dateOf(v) {
  const m = /^(\d{4})(\d{2})(\d{2})(T\d{4,6}Z?)?$/.exec(String(v || '').trim());
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(`${iso}T12:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso ? null : iso;
}
const addDay = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export function parseIcs(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) bad('Paste the calendar file (.ics) text, or choose the file');
  if (raw.length > MAX_TEXT) bad('That calendar file is over 1 MB. Export a shorter date range.');
  const lines = unfold(raw).split('\n');
  if (!lines.some((l) => l.trim().toUpperCase() === 'BEGIN:VCALENDAR')) bad('That is not a calendar file (.ics): it has no BEGIN:VCALENDAR line');
  const events = []; let skipped = 0; let cur = null;
  for (const line of lines) {
    const t = line.trim();
    if (/^BEGIN:VEVENT$/i.test(t)) { cur = {}; continue; }
    if (/^END:VEVENT$/i.test(t)) {
      if (cur) {
        const start = dateOf(cur.DTSTART); const endRaw = dateOf(cur.DTEND);
        if (!start || String(cur.STATUS || '').trim().toUpperCase() === 'CANCELLED') skipped++;
        else {
          const end = endRaw && endRaw > start ? endRaw : addDay(start, 1);
          const summary = unescape(String(cur.SUMMARY || '')).replace(/\s+/g, ' ').trim().slice(0, 160);
          const uid = String(cur.UID || '').trim().slice(0, 255) || `nouid:${start}:${end}:${summary}`.slice(0, 255);
          events.push({ uid, start, end, summary });
          if (events.length > MAX_EVENTS) bad(`That file has more than ${MAX_EVENTS} events. Export a shorter date range.`);
        }
      }
      cur = null; continue;
    }
    if (!cur) continue;
    const p = prop(line);
    if (p && ['DTSTART', 'DTEND', 'SUMMARY', 'UID', 'STATUS'].includes(p.name) && cur[p.name] === undefined) cur[p.name] = p.value;
  }
  // The same UID twice (a recurring event's exceptions): the last one wins.
  const byUid = new Map(); for (const e of events) byUid.set(e.uid, e);
  return { events: [...byUid.values()].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0)), skipped };
}
// The blocked-dates row for an event: first night to last night, both included (crm_rental_blocks covers start_date..end_date).
export const blockSpan = (ev) => ({ start_date: ev.start, end_date: addDay(ev.end, -1) });
