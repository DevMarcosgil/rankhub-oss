// GHL parity lane B (D-A2-136): the rules of a visit's arrival window and visit statuses, with no database. A visit is a job's
// calendar appointment. The arrival window is the span from the visit's start in which the crew arrives ("Arrives between 8:00 AM
// and 10:00 AM"); 0 shows none. Visit statuses are the team's own list (Scheduled, On the way, ...); a status marked "alert" tells
// the assigned person and the managers in the app when a visit moves to it, and one marked "tell" messages the job's customer
// (Batch R2, behind CRM_VISIT_CUSTOMER_TELL; the send itself lives in visits.js and passes the usual messaging gates).
const bad = (message) => { const e = new Error(message); e.crm = true; e.statusCode = 400; throw e; };

export const WINDOW_CHOICES = [0, 30, 60, 90, 120, 180, 240];
export const MAX_STATUSES = 12;
export const DEFAULT_STATUSES = [
  { key: 'scheduled', label: 'Scheduled', notify: false, tell: false },
  { key: 'on_the_way', label: 'On the way', notify: true, tell: false },
  { key: 'arrived', label: 'Arrived', notify: false, tell: false },
  { key: 'done', label: 'Done', notify: true, tell: false },
];
export const DEFAULTS = { arrival_window_minutes: 0, statuses: DEFAULT_STATUSES };

export function cleanWindow(v) {
  const n = v === '' || v == null ? 0 : Number(v);
  if (!WINDOW_CHOICES.includes(n)) bad(`Choose an arrival window of ${WINDOW_CHOICES.filter(Boolean).join(', ')} minutes, or none`);
  return n;
}
export const keyOf = (label) => String(label).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
// One status per line: "Label", "Label | alert", "Label | tell" or "Label | alert | tell". The key comes from the label, so renaming a status keeps visits that have it only
// when the key stays the same; a visit whose status is no longer listed shows its stored key until it is set again.
export function cleanStatuses(v) {
  const rows = Array.isArray(v) ? v.map((s) => (typeof s === 'string' ? s : `${s.label}${s.notify ? ' | alert' : ''}${s.tell ? ' | tell' : ''}`)) : String(v ?? '').split(/\r?\n/);
  const out = [];
  for (const raw of rows) {
    const [labelPart, ...flags] = String(raw).split('|');
    const label = labelPart.replace(/\s+/g, ' ').trim();
    if (!label) continue;
    if (label.length > 40) bad('Each visit status is limited to 40 characters');
    const key = keyOf(label);
    if (!key) bad(`"${label}" needs a letter or a number`);
    if (out.some((s) => s.key === key)) bad(`"${label}" is listed twice`);
    const f = flags.map((x) => x.trim().toLowerCase()).filter(Boolean);
    if (f.some((x) => x !== 'alert' && x !== 'tell')) bad('After a status, "| alert" and "| tell" are the only options');
    out.push({ key, label, notify: f.includes('alert'), tell: f.includes('tell') });
  }
  if (!out.length) bad('Keep at least one visit status');
  if (out.length > MAX_STATUSES) bad(`Use up to ${MAX_STATUSES} visit statuses`);
  return out;
}
export const statusesText = (list) => list.map((s) => `${s.label}${s.notify ? ' | alert' : ''}${s.tell ? ' | tell' : ''}`).join('\n');
const clock = (ms, tz) => new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
// "Arrives between 8:00 AM and 10:00 AM", in the calendar's time zone; '' when the window is 0.
export function arrivalText(startMs, minutes, tz) {
  const m = Number(minutes) || 0;
  if (!m || !Number.isFinite(Number(startMs))) return '';
  return `Arrives between ${clock(Number(startMs), tz)} and ${clock(Number(startMs) + m * 60000, tz)}`;
}
export const labelFor = (statuses, key) => (key ? (statuses.find((s) => s.key === key)?.label || key) : '');
export const parseStatuses = (v) => { try { const x = typeof v === 'string' ? JSON.parse(v || 'null') : v; return Array.isArray(x) && x.length ? x.map((s) => ({ key: String(s.key), label: String(s.label), notify: !!s.notify, tell: !!s.tell })) : DEFAULT_STATUSES; } catch { return DEFAULT_STATUSES; } };
