// Appointment report (GHL parity lane 8, 2026-10-19): booked, confirmed, showed, no-show and cancelled appointments by
// calendar and by the person who goes, from this project's own crm_appointments rows. Pure aggregation (appointmentReport)
// is separate from the loader so it can be tested without a database. Nothing is estimated; no reschedule counts are
// shown because a move overwrites the time on the same row and keeps no history.
import { q } from '../db.js';

const n = (v) => Number(v || 0);
const pct1 = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
export const STATUS_KEYS = ['confirmed', 'showed', 'noshow', 'cancelled'];
const STATUS_LABEL = { confirmed: 'Confirmed', showed: 'Showed', noshow: 'No-show', cancelled: 'Cancelled' };
const blank = () => ({ booked: 0, confirmed: 0, showed: 0, noshow: 0, cancelled: 0 });
const bump = (o, status) => { o.booked++; if (STATUS_KEYS.includes(status)) o[status]++; };
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function weekdayOf(startMs, tz) {
  try { return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: tz || 'UTC' }).format(new Date(startMs)); }
  catch { return WEEKDAYS[new Date(startMs).getUTCDay()]; }
}
const showRateOf = (o) => pct1(o.showed, o.showed + o.noshow);

// rows: [{ id, calendarId, calendar, tz, userId, user, contact, title, status, source, start, created }]
export function appointmentReport(rows) {
  const total = blank();
  const cal = new Map(); const usr = new Map(); const day = new Map(); const src = new Map();
  for (const r of rows) {
    bump(total, r.status);
    if (!cal.has(r.calendarId)) cal.set(r.calendarId, { calendar: r.calendar, ...blank() });
    bump(cal.get(r.calendarId), r.status);
    const uk = r.userId == null ? 0 : r.userId;
    if (!usr.has(uk)) usr.set(uk, { user: r.user || 'Unassigned', ...blank() });
    bump(usr.get(uk), r.status);
    const wd = weekdayOf(r.start, r.tz); day.set(wd, (day.get(wd) || 0) + 1);
    const sk = r.source || 'manual'; src.set(sk, (src.get(sk) || 0) + 1);
  }
  const withRate = (o) => ({ ...o, showRate: o.showed + o.noshow ? `${showRateOf(o)}%` : '—' });
  const byBooked = (a, b) => b.booked - a.booked || String(a.calendar || a.user).localeCompare(String(b.calendar || b.user));
  return {
    total: { ...total, showRate: showRateOf(total), cancelRate: pct1(total.cancelled, total.booked) },
    outcomes: STATUS_KEYS.map((k) => ({ outcome: STATUS_LABEL[k], count: total[k], share: total.booked ? `${pct1(total[k], total.booked)}%` : '—' })),
    byCalendar: [...cal.values()].map(withRate).sort(byBooked),
    byUser: [...usr.values()].map(withRate).sort(byBooked),
    cancellations: [...cal.values()].filter((c) => c.cancelled > 0).map((c) => ({ calendar: c.calendar, cancelled: c.cancelled, booked: c.booked, cancelRate: `${pct1(c.cancelled, c.booked)}%` })).sort((a, b) => b.cancelled - a.cancelled || a.calendar.localeCompare(b.calendar)),
    days: WEEKDAYS.map((d) => ({ day: d, booked: day.get(d) || 0 })).filter((d) => d.booked > 0).sort((a, b) => b.booked - a.booked || WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day)),
    sources: [...src.entries()].map(([source, count]) => ({ source, count })).sort((a, b) => b.count - a.count || a.source.localeCompare(b.source)),
  };
}

export const BASES = ['start', 'added'];

// filters: { win: { from: Date, to: Date|null }, basis: 'start'|'added', calendarId, userId }. Every read is scoped by the
// workspace and project in `scope`; calendarId and userId only narrow it.
export async function loadAppointments(scope, { win, basis = 'start', calendarId = null, userId = null } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let where = '';
  const added = basis === 'added';
  where += added ? ' AND a.created_at>=?' : ' AND a.start_ms>=?'; args.push(added ? win.from : win.from.getTime());
  if (win.to) { where += added ? ' AND a.created_at<=?' : ' AND a.start_ms<=?'; args.push(added ? win.to : win.to.getTime()); }
  if (calendarId) { where += ' AND a.calendar_id=?'; args.push(Number(calendarId)); }
  if (userId) { where += ' AND COALESCE(a.assigned_user_id, c.owner_user_id)=?'; args.push(Number(userId)); }
  const rows = await q(`SELECT a.id, a.calendar_id, c.name AS calendar_name, c.timezone, a.status, a.source, a.start_ms, a.created_at, a.title, ct.name AS contact_name,
      COALESCE(a.assigned_user_id, c.owner_user_id) AS user_id, u.name AS user_name, u.email AS user_email
    FROM crm_appointments a JOIN crm_calendars c ON c.id=a.calendar_id AND c.workspace_id=a.workspace_id
    LEFT JOIN crm_contacts ct ON ct.id=a.contact_id AND ct.workspace_id=a.workspace_id
    LEFT JOIN users u ON u.id=COALESCE(a.assigned_user_id, c.owner_user_id)
    WHERE a.workspace_id=? AND a.project_id=?${where} ORDER BY a.start_ms DESC LIMIT 20000`, args);
  return rows.map((r) => ({ id: Number(r.id), calendarId: Number(r.calendar_id), calendar: r.calendar_name, tz: r.timezone, status: r.status, source: r.source, start: Number(r.start_ms), created: r.created_at ? new Date(r.created_at).getTime() : null, title: r.title || '', contact: r.contact_name || '', userId: r.user_id == null ? null : Number(r.user_id), user: r.user_id == null ? 'Unassigned' : String(r.user_name || r.user_email || `User ${r.user_id}`) }));
}

// Calendars and people to pick from in the filters (this project only).
export async function filterOptions(scope) {
  const calendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 200', [scope.workspaceId, scope.projectId]);
  const users = await q('SELECT DISTINCT u.id, u.name, u.email FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=? WHERE u.workspace_id=? OR m.user_id IS NOT NULL ORDER BY u.name LIMIT 200', [scope.workspaceId, scope.workspaceId]);
  return { calendars: calendars.map((c) => ({ id: Number(c.id), name: c.name })), users: users.map((u) => ({ id: Number(u.id), name: String(u.name || u.email) })) };
}
