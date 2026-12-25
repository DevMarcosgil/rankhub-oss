// W3.2 calendar views, availability and permissions, the database side (migration 360): date-specific hours, reusable availability schedules with
// bulk edit, calendar groups, per-calendar access, each person's own view, time zone, columns and saved appointment lists, and the price of one
// appointment. Every query is scoped by workspace and project. Rules live in calendar-w32-rules.js.
// Who may do what is decided here by an explicit isAdmin flag the tool passes from the session (owner or admin); a person given "manage" on one
// calendar may change that calendar's hours, blocks and team, and nothing else.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from './store.js';
import * as cal from './calendar.js';
import * as W32 from './calendar-w32-rules.js';
import * as W31 from './calendar-w31-rules.js';
import { config } from '../config.js';

const reader = { all: q, get: one, run: q };
const parseJson = (v, fallback) => { try { const x = typeof v === 'string' ? JSON.parse(v || 'null') : v; return x ?? fallback; } catch { return fallback; } };
const ph = (list) => list.map(() => '?').join(',');
const mustUser = async (db, scope, id, label = 'Team member') => {
  const u = await db.get('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [idOf(id, label), scope.workspaceId]);
  if (!u) fail(400, `${label} must belong to this workspace`);
  return Number(u.id);
};

// ---------- who may see or manage a calendar (D-A2-032) ----------
export async function accessRows(db, workspaceId, calendarIds) {
  const map = new Map(calendarIds.map((id) => [Number(id), []]));
  if (!calendarIds.length) return map;
  const rows = await db.all(`SELECT calendar_id, user_id, can_view, can_manage, assigned_only FROM crm_calendar_access WHERE workspace_id=? AND calendar_id IN (${ph(calendarIds)})`, [workspaceId, ...calendarIds]);
  for (const r of rows) map.get(Number(r.calendar_id))?.push({ user_id: Number(r.user_id), can_view: Number(r.can_view), can_manage: Number(r.can_manage), assigned_only: Number(r.assigned_only) });
  return map;
}
export async function levelsFor(scope, calendarIds, isAdmin, db = reader) {
  const rows = await accessRows(db, scope.workspaceId, calendarIds.map(Number));
  return new Map([...rows].map(([id, list]) => [id, W32.accessLevel(list, scope.userId, !!isAdmin)]));
}
export async function levelOf(scope, calendarId, isAdmin, db = reader) { return (await levelsFor(scope, [Number(calendarId)], isAdmin, db)).get(Number(calendarId)); }
// Throws 404 for a calendar the person may not see (it does not exist for them) and 403 when they see it but may not change it.
export async function assertManage(db, scope, calendarId, isAdmin) {
  const l = await levelOf(scope, calendarId, isAdmin, db);
  if (!l.view) fail(404, 'Calendar not found');
  if (!l.manage) fail(403, 'Only an owner, an admin or someone given manage rights on this calendar can change it.');
}
export async function assertCalendarView(scope, calendarId, isAdmin) {
  const l = await levelOf(scope, calendarId, isAdmin);
  if (!l.view) fail(404, 'Calendar not found');
  return l;
}
// A person limited to their own appointments gets a 404 for anyone else's, the same as an appointment that does not exist.
export async function appointmentAccess(scope, appointmentId, isAdmin) {
  const a = await one('SELECT id, calendar_id, assigned_user_id FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(appointmentId, 'Appointment'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Appointment not found');
  const l = await levelOf(scope, a.calendar_id, isAdmin);
  const att = await one('SELECT 1 AS x FROM crm_appointment_attendees WHERE appointment_id=? AND user_id=? AND workspace_id=?', [a.id, scope.userId ?? 0, scope.workspaceId]);
  if (!W32.mayReadAppointment(l, scope.userId, { ...a, attendee_ids: att ? [Number(scope.userId)] : [] })) fail(404, 'Appointment not found');
  return a;
}
export async function visibleCalendars(scope, calendars, isAdmin) {
  const levels = await levelsFor(scope, calendars.map((c) => c.id), isAdmin);
  return calendars.filter((c) => levels.get(Number(c.id))?.view).map((c) => ({ ...c, access: levels.get(Number(c.id)) }));
}
// Appointments an assigned-only person may not read are dropped; the attendee list comes from the team table.
export async function filterAppointments(scope, appointments, levels) {
  const needAttendees = appointments.some((a) => levels.get(Number(a.calendar_id))?.assignedOnly);
  const att = new Map();
  if (needAttendees && appointments.length) {
    for (const r of await q(`SELECT appointment_id, user_id FROM crm_appointment_attendees WHERE workspace_id=? AND user_id=? AND appointment_id IN (${ph(appointments)})`, [scope.workspaceId, scope.userId, ...appointments.map((a) => a.id)])) att.set(Number(r.appointment_id), [Number(r.user_id)]);
  }
  return appointments.filter((a) => { const l = levels.get(Number(a.calendar_id)); return !!l && W32.mayReadAppointment(l, scope.userId, { ...a, attendee_ids: att.get(Number(a.id)) || [] }); });
}
// Lane B D-A2-032 (CRM_CALENDAR_ACCESS_ALL): the same per-calendar rights on the other places an appointment shows (the contact record,
// the conversation side card, the appointment report) and on publishing a workflow that books on a calendar. Off: nothing is filtered.
export const accessAllOn = () => config.crm?.calendarAccessAll === true;
export const adminRole = (scope) => ['owner', 'admin'].includes(scope?.role);
// Of these appointment ids (this project's), the ones this person may read.
export async function readableIds(scope, ids, isAdmin) {
  const list = [...new Set(ids.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))];
  if (isAdmin || !list.length) return new Set(list);
  const rows = await q(`SELECT id, calendar_id, assigned_user_id FROM crm_appointments WHERE workspace_id=? AND project_id=? AND id IN (${ph(list)})`, [scope.workspaceId, scope.projectId, ...list]);
  const levels = await levelsFor(scope, [...new Set(rows.map((r) => Number(r.calendar_id)))], false);
  return new Set((await filterAppointments(scope, rows, levels)).map((r) => Number(r.id)));
}
// rows: anything with an appointment id under idKey. With the flag off, or for an owner or admin, the rows come back as they are.
export async function keepReadable(scope, rows, { isAdmin = adminRole(scope), idKey = 'id' } = {}) {
  if (!accessAllOn() || isAdmin || !rows.length) return rows;
  const ok = await readableIds(scope, rows.map((r) => r[idKey]), false);
  return rows.filter((r) => ok.has(Number(r[idKey])));
}
// A workflow that books on a calendar (or makes a booking link to it) may be published only by someone who sees that calendar fully:
// not hidden from them, and not limited to their own appointments. Returns the problem text, or null.
export async function workflowCalendarProblem(db, scope, calendarId, isAdmin) {
  if (!accessAllOn() || isAdmin) return null;
  const l = await levelOf(scope, calendarId, false, db);
  if (!l.view) return 'you have no access to that calendar';
  if (l.assignedOnly) return 'you see only your own appointments on that calendar, so you cannot publish a workflow that books on it';
  return null;
}
export async function listAccess(scope, calendarId) {
  const c = await cal.ownedCalendarRow(reader, scope, calendarId);
  const rows = await q('SELECT a.user_id, a.can_view, a.can_manage, a.assigned_only, u.email FROM crm_calendar_access a JOIN users u ON u.id=a.user_id AND u.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.calendar_id=? ORDER BY u.email', [scope.workspaceId, scope.projectId, c.id]);
  return rows.map((r) => ({ user_id: Number(r.user_id), email: r.email, can_view: !!Number(r.can_view), can_manage: !!Number(r.can_manage), assigned_only: !!Number(r.assigned_only) }));
}
export async function setAccess(scope, input) {
  const a = W32.cleanAccess(input);
  return tx(async (db) => {
    const c = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    const userId = await mustUser(db, scope, input.user_id);
    if (!a.can_view) { await db.run('DELETE FROM crm_calendar_access WHERE calendar_id=? AND user_id=? AND workspace_id=?', [c.id, userId, scope.workspaceId]); await activity(db, scope, 'calendar.access', c.id, `${c.name}: user ${userId} no access`); return { calendar_id: Number(c.id), user_id: userId, ...a }; }
    await db.run('INSERT INTO crm_calendar_access (workspace_id, project_id, calendar_id, user_id, can_view, can_manage, assigned_only, updated_by) VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE can_view=VALUES(can_view), can_manage=VALUES(can_manage), assigned_only=VALUES(assigned_only), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)',
      [scope.workspaceId, scope.projectId, c.id, userId, a.can_view, a.can_manage, a.assigned_only, scope.userId ?? null]);
    await activity(db, scope, 'calendar.access', c.id, `${c.name}: user ${userId} ${a.can_manage ? 'manage' : a.assigned_only ? 'own appointments' : 'view'}`);
    return { calendar_id: Number(c.id), user_id: userId, ...a };
  });
}
// Removing every row puts the calendar back to "everyone sees it, owners and admins manage it".
export async function clearAccess(scope, input) {
  return tx(async (db) => {
    const c = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    const r = await db.run('DELETE FROM crm_calendar_access WHERE calendar_id=? AND workspace_id=? AND project_id=?', [c.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'calendar.access_cleared', c.id, c.name);
    return { calendar_id: Number(c.id), removed: Number(r.affectedRows) };
  });
}

// ---------- date-specific hours (D-A2-021) ----------
const presentHours = (r) => ({ id: Number(r.id), calendar_id: Number(r.calendar_id), start_date: r.start_date, end_date: r.end_date, mode: r.mode, windows: parseJson(r.windows, []), closed: !parseJson(r.windows, []).length, note: r.note });
export async function listDateHours(scope, calendarId, { includePast = false } = {}) {
  const c = await cal.ownedCalendarRow(reader, scope, calendarId);
  const today = new Date().toISOString().slice(0, 10);
  const rows = await q(`SELECT * FROM crm_calendar_date_hours WHERE workspace_id=? AND project_id=? AND calendar_id=?${includePast ? '' : ' AND end_date>=?'} ORDER BY start_date, id LIMIT 300`, includePast ? [scope.workspaceId, scope.projectId, c.id] : [scope.workspaceId, scope.projectId, c.id, today]);
  return rows.map(presentHours);
}
export async function saveDateHours(scope, input, { isAdmin = false } = {}) {
  const v = W32.cleanDateHours(input);
  return tx(async (db) => {
    const existing = input.date_hours_id ? await db.get('SELECT * FROM crm_calendar_date_hours WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.date_hours_id, 'Hours'), scope.workspaceId, scope.projectId]) : null;
    if (input.date_hours_id && !existing) fail(404, 'Hours not found');
    const c = await cal.ownedCalendarRow(db, scope, existing ? existing.calendar_id : input.calendar_id, true);
    await assertManage(db, scope, c.id, isAdmin);
    let id;
    if (existing) {
      await db.run('UPDATE crm_calendar_date_hours SET start_date=?, end_date=?, mode=?, windows=?, note=? WHERE id=? AND workspace_id=?', [v.start_date, v.end_date, v.mode, JSON.stringify(v.windows), v.note, existing.id, scope.workspaceId]);
      id = Number(existing.id);
    } else {
      if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_calendar_date_hours WHERE workspace_id=? AND calendar_id=?', [scope.workspaceId, c.id])).n) >= 300) fail(409, 'Use up to 300 date-specific hours on one calendar');
      id = (await db.run('INSERT INTO crm_calendar_date_hours (workspace_id, project_id, calendar_id, start_date, end_date, mode, windows, note, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, v.start_date, v.end_date, v.mode, JSON.stringify(v.windows), v.note, scope.userId ?? null])).insertId;
    }
    // Appointments already on those days stay; the answer says how many so the owner can move them.
    const from = Date.parse(`${v.start_date}T00:00:00Z`) - 14 * 3600000; const to = Date.parse(`${v.end_date}T00:00:00Z`) + 38 * 3600000;
    const booked = await db.all("SELECT start_ms FROM crm_appointments WHERE workspace_id=? AND calendar_id=? AND status<>'cancelled' AND start_ms>=? AND start_ms<?", [scope.workspaceId, c.id, from, to]);
    const inRange = booked.filter((r) => { const day = cal.localDate(Number(r.start_ms), c.timezone); return day >= v.start_date && day <= v.end_date; }).length;
    await activity(db, scope, 'calendar.date_hours', id, `${c.name}: ${v.start_date}${v.end_date !== v.start_date ? ` to ${v.end_date}` : ''} ${v.windows.length ? v.windows.map((w) => `${W32.hhmm(w.start)}-${W32.hhmm(w.end)}`).join(', ') : 'closed'}`);
    return { id, calendar_id: Number(c.id), ...v, booked_in_range: inRange };
  });
}
export async function deleteDateHours(scope, input, { isAdmin = false } = {}) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_calendar_date_hours WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.date_hours_id, 'Hours'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Hours not found');
    await assertManage(db, scope, r.calendar_id, isAdmin);
    await db.run('DELETE FROM crm_calendar_date_hours WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    await activity(db, scope, 'calendar.date_hours_removed', r.id, `${r.start_date} to ${r.end_date}`);
    return { removed: true };
  });
}

// ---------- availability schedules (D-A2-022) ----------
const presentSchedule = (r, calendars = [], members = []) => ({ id: Number(r.id), name: r.name, user_id: r.user_id != null ? Number(r.user_id) : null, user_email: r.user_email ?? null, availability: parseJson(r.windows, []), calendars, members });
export async function listSchedules(scope) {
  const rows = await q('SELECT s.*, u.email AS user_email FROM crm_availability_schedules s LEFT JOIN users u ON u.id=s.user_id AND u.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.name', [scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const cals = await q(`SELECT id, name, schedule_id FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND schedule_id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
  const mems = await q(`SELECT m.calendar_id, m.user_id, m.schedule_id FROM crm_calendar_members m WHERE m.workspace_id=? AND m.project_id=? AND m.schedule_id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
  return rows.map((r) => presentSchedule(r, cals.filter((c) => Number(c.schedule_id) === Number(r.id)).map((c) => ({ id: Number(c.id), name: c.name })), mems.filter((m) => Number(m.schedule_id) === Number(r.id)).map((m) => ({ calendar_id: Number(m.calendar_id), user_id: Number(m.user_id) }))));
}
// What a schedule's hours go to: every calendar and team member attached to it, in the same transaction.
async function pushSchedule(db, scope, scheduleId, windows) {
  const json = JSON.stringify(windows);
  const a = await db.run('UPDATE crm_calendars SET availability=? WHERE workspace_id=? AND project_id=? AND schedule_id=? AND deleted_at IS NULL', [json, scope.workspaceId, scope.projectId, scheduleId]);
  const b = await db.run('UPDATE crm_calendar_members SET availability=? WHERE workspace_id=? AND project_id=? AND schedule_id=?', [json, scope.workspaceId, scope.projectId, scheduleId]);
  return { calendars: Number(a.affectedRows), members: Number(b.affectedRows) };
}
export async function saveSchedule(scope, input) {
  const hasHours = input.availability !== undefined || Object.keys(input).some((k) => /^day_\d_start$/.test(k));
  const windows = hasHours ? cal.weekFrom(input) : null;
  return tx(async (db) => {
    const existing = input.schedule_id ? await db.get('SELECT * FROM crm_availability_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]) : null;
    if (input.schedule_id && !existing) fail(404, 'Schedule not found');
    if (!existing && !hasHours) fail(400, 'Add the opening hours for this schedule');
    const name = existing && input.name === undefined ? existing.name : W32.cleanScheduleName(input.name);
    const userId = input.user_id === undefined ? (existing?.user_id ?? null) : (input.user_id === '' || input.user_id === null ? null : await mustUser(db, scope, input.user_id));
    const hours = windows ?? parseJson(existing.windows, []);
    try {
      if (!existing) {
        if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_availability_schedules WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 200) fail(409, 'Use up to 200 schedules');
        const r = await db.run('INSERT INTO crm_availability_schedules (workspace_id, project_id, name, user_id, windows) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, userId, JSON.stringify(hours)]);
        await activity(db, scope, 'schedule.created', r.insertId, name);
        return { id: r.insertId, calendars: 0, members: 0 };
      }
      await db.run('UPDATE crm_availability_schedules SET name=?, user_id=?, windows=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [name, userId, JSON.stringify(hours), existing.id, scope.workspaceId]);
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'A schedule with that name already exists'); throw e; }
    const pushed = hasHours ? await pushSchedule(db, scope, existing.id, hours) : { calendars: 0, members: 0 };
    await activity(db, scope, 'schedule.updated', existing.id, `${name}: ${pushed.calendars} calendars, ${pushed.members} people`);
    return { id: Number(existing.id), ...pushed };
  });
}
export async function deleteSchedule(scope, input) {
  return tx(async (db) => {
    const s = await db.get('SELECT * FROM crm_availability_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Schedule not found');
    // The hours stay on every calendar and person that used it; they just stop following the schedule.
    await db.run('UPDATE crm_calendars SET schedule_id=NULL WHERE workspace_id=? AND schedule_id=?', [scope.workspaceId, s.id]);
    await db.run('UPDATE crm_calendar_members SET schedule_id=NULL WHERE workspace_id=? AND schedule_id=?', [scope.workspaceId, s.id]);
    await db.run('DELETE FROM crm_availability_schedules WHERE id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    await activity(db, scope, 'schedule.deleted', s.id, s.name);
    return { removed: true };
  });
}
// calendar_ids: calendars that take the schedule's hours. member_user_ids + calendar_id: team members of that calendar that take them.
export async function attachSchedule(scope, input) {
  const calIds = W32.idsOf(input.calendar_ids ?? input.calendar_id, 'Calendar', 100);
  const memberIds = W32.idsOf(input.member_user_ids, 'Team member', 100);
  if (!calIds.length) fail(400, 'Choose at least one calendar');
  return tx(async (db) => {
    const s = await db.get('SELECT * FROM crm_availability_schedules WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Schedule not found');
    const found = await db.all(`SELECT id FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (${ph(calIds)}) FOR UPDATE`, [scope.workspaceId, scope.projectId, ...calIds]);
    if (found.length !== calIds.length) fail(404, 'Calendar not found');
    if (memberIds.length) {
      if (calIds.length !== 1) fail(400, 'Attach team members one calendar at a time');
      const r = await db.run(`UPDATE crm_calendar_members SET availability=?, schedule_id=? WHERE workspace_id=? AND project_id=? AND calendar_id=? AND user_id IN (${ph(memberIds)})`, [s.windows, s.id, scope.workspaceId, scope.projectId, calIds[0], ...memberIds]);
      if (Number(r.affectedRows) !== memberIds.length) fail(404, 'Team member not found on that calendar');
      await activity(db, scope, 'schedule.attached', s.id, `${s.name}: ${memberIds.length} people`);
      return { schedule_id: Number(s.id), calendars: 0, members: memberIds.length };
    }
    await db.run(`UPDATE crm_calendars SET availability=?, schedule_id=? WHERE workspace_id=? AND project_id=? AND id IN (${ph(calIds)})`, [s.windows, s.id, scope.workspaceId, scope.projectId, ...calIds]);
    await activity(db, scope, 'schedule.attached', s.id, `${s.name}: ${calIds.length} calendars`);
    return { schedule_id: Number(s.id), calendars: calIds.length, members: 0 };
  });
}
export async function detachSchedule(scope, input) {
  return tx(async (db) => {
    const c = await cal.ownedCalendarRow(db, scope, input.calendar_id, true);
    if (input.user_id) {
      const r = await db.run('UPDATE crm_calendar_members SET schedule_id=NULL WHERE calendar_id=? AND user_id=? AND workspace_id=?', [c.id, idOf(input.user_id, 'Team member'), scope.workspaceId]);
      if (!Number(r.affectedRows)) fail(404, 'Team member not found on that calendar');
    } else await db.run('UPDATE crm_calendars SET schedule_id=NULL WHERE id=? AND workspace_id=?', [c.id, scope.workspaceId]);
    await activity(db, scope, 'schedule.detached', c.id, c.name);
    return { detached: true };
  });
}
// Bulk edit: the same days and hours on many schedules at once (by schedule or by the person they belong to); every calendar and person on them follows.
export async function bulkEditSchedules(scope, input) {
  const scheduleIds = W32.idsOf(input.schedule_ids, 'Schedule', 200); const userIds = W32.idsOf(input.user_ids, 'Team member', 200);
  if (!scheduleIds.length && !userIds.length) fail(400, 'Choose at least one schedule or team member');
  return tx(async (db) => {
    const where = []; const args = [scope.workspaceId, scope.projectId];
    if (scheduleIds.length) { where.push(`id IN (${ph(scheduleIds)})`); args.push(...scheduleIds); }
    if (userIds.length) { where.push(`user_id IN (${ph(userIds)})`); args.push(...userIds); }
    const rows = await db.all(`SELECT * FROM crm_availability_schedules WHERE workspace_id=? AND project_id=? AND (${where.join(' OR ')}) FOR UPDATE`, args);
    if (!rows.length) fail(404, 'No schedule matches');
    if (scheduleIds.length && !userIds.length && rows.length !== scheduleIds.length) fail(404, 'Schedule not found');
    let calendars = 0; let members = 0;
    for (const s of rows) {
      const next = W32.bulkEditWeek(parseJson(s.windows, []), input);
      cal.weekFrom({ availability: next }); // the result must still be valid hours
      await db.run('UPDATE crm_availability_schedules SET windows=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [JSON.stringify(next), s.id, scope.workspaceId]);
      const p = await pushSchedule(db, scope, s.id, next); calendars += p.calendars; members += p.members;
    }
    await activity(db, scope, 'schedule.bulk_edit', rows.length, `${rows.length} schedules, ${calendars} calendars, ${members} people`);
    return { schedules: rows.length, calendars, members };
  });
}

// ---------- calendar groups (F-057) ----------
export async function listGroups(scope) {
  const rows = await q('SELECT * FROM crm_calendar_groups WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId]);
  if (!rows.length) return [];
  const mem = await q(`SELECT g.group_id, c.id, c.name, c.active, c.owner_user_id, g.position FROM crm_calendar_group_members g JOIN crm_calendars c ON c.id=g.calendar_id AND c.workspace_id=g.workspace_id WHERE g.workspace_id=? AND g.project_id=? AND c.deleted_at IS NULL AND g.group_id IN (${ph(rows)}) ORDER BY g.position, c.name`, [scope.workspaceId, scope.projectId, ...rows.map((r) => r.id)]);
  const key = await cal.bookingKeyOf(reader, scope.workspaceId);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, slug: r.slug, description: r.description, active: !!Number(r.active), path: key ? `/book/${key}/${r.slug}` : null, calendars: mem.filter((m) => Number(m.group_id) === Number(r.id)).map((m) => ({ id: Number(m.id), name: m.name, active: !!Number(m.active) })) }));
}
async function setMembers(db, scope, groupId, ids) {
  if (ids === null) return;
  if (ids.length) {
    const found = await db.all(`SELECT id FROM crm_calendars WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (found.length !== ids.length) fail(404, 'Calendar not found');
  }
  await db.run('DELETE FROM crm_calendar_group_members WHERE group_id=? AND workspace_id=?', [groupId, scope.workspaceId]);
  for (let i = 0; i < ids.length; i++) await db.run('INSERT INTO crm_calendar_group_members (group_id, calendar_id, workspace_id, project_id, position) VALUES (?,?,?,?,?)', [groupId, ids[i], scope.workspaceId, scope.projectId, i]);
}
export async function saveGroup(scope, input) {
  return tx(async (db) => {
    const existing = input.group_id ? await db.get('SELECT * FROM crm_calendar_groups WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.group_id, 'Group'), scope.workspaceId, scope.projectId]) : null;
    if (input.group_id && !existing) fail(404, 'Group not found');
    const v = W32.cleanGroup(input, existing);
    if (await db.get('SELECT id FROM crm_calendars WHERE workspace_id=? AND slug=?', [scope.workspaceId, v.slug])) fail(409, 'That booking address is already used by a calendar');
    await cal.bookingKeyOf(db, scope.workspaceId, { create: true });
    let id;
    try {
      if (existing) {
        await db.run('UPDATE crm_calendar_groups SET name=?, slug=?, description=?, active=? WHERE id=? AND workspace_id=?', [v.name, v.slug, v.description, v.active ? 1 : 0, existing.id, scope.workspaceId]);
        id = Number(existing.id);
      } else {
        if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_calendar_groups WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 50) fail(409, 'Use up to 50 calendar groups');
        id = (await db.run('INSERT INTO crm_calendar_groups (workspace_id, project_id, name, slug, description, active) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, v.name, v.slug, v.description, v.active ? 1 : 0])).insertId;
      }
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That booking address is already used by another group'); throw e; }
    await setMembers(db, scope, id, v.calendar_ids);
    await activity(db, scope, existing ? 'calendar_group.updated' : 'calendar_group.created', id, v.name);
    return { id, slug: v.slug };
  });
}
// Activate or deactivate the group page and every calendar in it together.
export async function setGroupActive(scope, input) {
  const on = W31.flag(Array.isArray(input.active) ? input.active[input.active.length - 1] : input.active) === 1;
  return tx(async (db) => {
    const g = await db.get('SELECT * FROM crm_calendar_groups WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.group_id, 'Group'), scope.workspaceId, scope.projectId]);
    if (!g) fail(404, 'Group not found');
    await db.run('UPDATE crm_calendar_groups SET active=? WHERE id=? AND workspace_id=?', [on ? 1 : 0, g.id, scope.workspaceId]);
    const r = await db.run('UPDATE crm_calendars SET active=? WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (SELECT calendar_id FROM crm_calendar_group_members WHERE group_id=? AND workspace_id=?)', [on ? 1 : 0, scope.workspaceId, scope.projectId, g.id, scope.workspaceId]);
    await activity(db, scope, on ? 'calendar_group.activated' : 'calendar_group.deactivated', g.id, `${g.name}: ${r.affectedRows} calendars`);
    return { id: Number(g.id), active: on, calendars: Number(r.affectedRows) };
  });
}
export async function deleteGroup(scope, input) {
  return tx(async (db) => {
    const g = await db.get('SELECT * FROM crm_calendar_groups WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.group_id, 'Group'), scope.workspaceId, scope.projectId]);
    if (!g) fail(404, 'Group not found');
    await db.run('DELETE FROM crm_calendar_group_members WHERE group_id=? AND workspace_id=?', [g.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_calendar_groups WHERE id=? AND workspace_id=?', [g.id, scope.workspaceId]);
    await activity(db, scope, 'calendar_group.deleted', g.id, g.name);
    return { removed: true };
  });
}
// The public page of a group: the workspace key picks the workspace, the slug the group. Only live calendars of an active group.
export async function publicGroup(key, slug) {
  if (!W31.KEY_RE.test(String(key)) || !W31.SLUG_RE.test(String(slug))) return null;
  const g = await one('SELECT g.* FROM crm_calendar_groups g JOIN crm_booking_keys k ON k.workspace_id=g.workspace_id WHERE k.public_key=? AND g.slug=? AND g.active=1', [key, slug]);
  if (!g) return null;
  const rows = await q('SELECT c.id, c.token, c.name, c.slug, c.description, c.duration_minutes, c.owner_user_id, c.embed_origins, c.widget_color, u.name AS owner_name, u.email AS owner_email FROM crm_calendar_group_members m JOIN crm_calendars c ON c.id=m.calendar_id AND c.workspace_id=m.workspace_id LEFT JOIN users u ON u.id=c.owner_user_id AND u.workspace_id=c.workspace_id WHERE m.group_id=? AND m.workspace_id=? AND c.active=1 AND c.deleted_at IS NULL ORDER BY m.position, c.name', [g.id, g.workspace_id]);
  return { id: Number(g.id), name: g.name, slug: g.slug, description: g.description, calendars: rows.map((c) => ({ id: Number(c.id), name: c.name, description: c.description, duration_minutes: Number(c.duration_minutes), staff: c.owner_user_id ? (String(c.owner_name || '').trim() || String(c.owner_email || '').split('@')[0]) : '', href: c.slug ? `/book/${key}/${c.slug}` : `/b/${c.token}`, embed_origins: c.embed_origins, widget_color: c.widget_color })) };
}

// ---------- my view, my time zone, my columns, saved lists (F-056, D-A2-091, D-A2-103) ----------
export async function getPrefs(scope, db = reader) {
  const r = await db.get('SELECT * FROM crm_calendar_prefs WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]);
  const view = W32.cleanViewPrefs({ ...parseJson(r?.view_filters, {}), mode: r?.view_mode || 'week' });
  return { display_tz: r?.display_tz || '', view, list_columns: r?.list_columns ? W32.cleanColumns(r.list_columns) : W32.DEFAULT_COLUMNS };
}
export async function savePrefs(scope, input) {
  if (!scope.userId) fail(403, 'Sign in to save your own view');
  const cur = await getPrefs(scope);
  const tz = input.display_tz === undefined ? cur.display_tz : W32.cleanDisplayTz(input.display_tz);
  const view = W32.cleanViewPrefs(input, cur.view);
  const cols = input.list_columns === undefined ? cur.list_columns : W32.cleanColumns(input.list_columns);
  if (view.calendar_ids.length) {
    const found = await q(`SELECT id FROM crm_calendars WHERE workspace_id=? AND project_id=? AND id IN (${ph(view.calendar_ids)})`, [scope.workspaceId, scope.projectId, ...view.calendar_ids]);
    if (found.length !== view.calendar_ids.length) fail(404, 'Calendar not found');
  }
  const { mode, ...filters } = view;
  await q('INSERT INTO crm_calendar_prefs (workspace_id, project_id, user_id, display_tz, view_mode, view_filters, list_columns) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE display_tz=VALUES(display_tz), view_mode=VALUES(view_mode), view_filters=VALUES(view_filters), list_columns=VALUES(list_columns), updated_at=CURRENT_TIMESTAMP(3)',
    [scope.workspaceId, scope.projectId, scope.userId, tz, mode, JSON.stringify(filters), cols.join(',')]);
  return { display_tz: tz, view, list_columns: cols };
}
const presentList = (r, userId) => ({ id: Number(r.id), name: r.name, filters: parseJson(r.filters, {}), columns: r.columns ? r.columns.split(',') : W32.DEFAULT_COLUMNS, sort_key: r.sort_key, sort_dir: r.sort_dir, shared: !!Number(r.shared), mine: Number(r.user_id) === Number(userId) });
export async function listSavedLists(scope) {
  const rows = await q('SELECT * FROM crm_appointment_lists WHERE workspace_id=? AND project_id=? AND (user_id=? OR shared=1) ORDER BY name', [scope.workspaceId, scope.projectId, scope.userId]);
  return rows.map((r) => presentList(r, scope.userId));
}
export async function readSavedList(scope, id) {
  const r = await one('SELECT * FROM crm_appointment_lists WHERE id=? AND workspace_id=? AND project_id=? AND (user_id=? OR shared=1)', [idOf(id, 'List'), scope.workspaceId, scope.projectId, scope.userId]);
  if (!r) fail(404, 'List not found');
  return presentList(r, scope.userId);
}
export async function saveList(scope, input, { isAdmin = false } = {}) {
  const name = W32.cleanListName(input.name);
  const filters = W32.cleanListFilters(input);
  const columns = W32.cleanColumns(input.columns, W32.DEFAULT_COLUMNS);
  const sort = W32.cleanSort(input.sort_key, input.sort_dir);
  const shared = W31.flag(Array.isArray(input.shared) ? input.shared[input.shared.length - 1] : input.shared);
  if (filters.calendar_id && !await one('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [filters.calendar_id, scope.workspaceId, scope.projectId])) fail(404, 'Calendar not found');
  return tx(async (db) => {
    const existing = input.list_id ? await db.get('SELECT * FROM crm_appointment_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'List'), scope.workspaceId, scope.projectId]) : null;
    if (input.list_id && !existing) fail(404, 'List not found');
    if (existing && Number(existing.user_id) !== Number(scope.userId) && !isAdmin) fail(403, 'Only the person who made this list, or an owner or admin, can change it.');
    if (existing) {
      await db.run('UPDATE crm_appointment_lists SET name=?, filters=?, columns=?, sort_key=?, sort_dir=?, shared=? WHERE id=? AND workspace_id=?', [name, JSON.stringify(filters), columns.join(','), sort.sort_key, sort.sort_dir, shared, existing.id, scope.workspaceId]);
      return { id: Number(existing.id) };
    }
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_appointment_lists WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId])).n) >= 50) fail(409, 'Use up to 50 saved lists');
    const r = await db.run('INSERT INTO crm_appointment_lists (workspace_id, project_id, user_id, name, filters, columns, sort_key, sort_dir, shared) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, name, JSON.stringify(filters), columns.join(','), sort.sort_key, sort.sort_dir, shared]);
    return { id: r.insertId };
  });
}
export async function deleteList(scope, input, { isAdmin = false } = {}) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_appointment_lists WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.list_id, 'List'), scope.workspaceId, scope.projectId]);
    if (!r || (Number(r.user_id) !== Number(scope.userId) && !Number(r.shared) && !isAdmin)) fail(404, 'List not found');
    if (Number(r.user_id) !== Number(scope.userId) && !isAdmin) fail(403, 'Only the person who made this list, or an owner or admin, can remove it.');
    await db.run('DELETE FROM crm_appointment_lists WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    return { removed: true };
  });
}

// The appointments of a list or page: the database filters on calendar, status and dates; the rest (person, text, price, source) narrow the rows, then sort.
export async function appointmentList(scope, filters, { sort_key = 'when', sort_dir = 'asc' } = {}) {
  const f = filters;
  const from = f.from || new Date().toISOString().slice(0, 10);
  const to = f.to || W32.addDay(from, 30);
  const rows = await cal.listAppointments(scope, { calendar_id: f.calendar_id, from, to, status: f.status });
  const withAddr = await extraColumns(scope, rows);
  return W32.sortAppointments(W32.applyListFilters(withAddr, f), sort_key, sort_dir);
}
async function extraColumns(scope, rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const more = await q(`SELECT id, booker_address, price_custom, list_price_cents FROM crm_appointments WHERE workspace_id=? AND project_id=? AND id IN (${ph(ids)})`, [scope.workspaceId, scope.projectId, ...ids]);
  const m = new Map(more.map((r) => [Number(r.id), r]));
  return rows.map((a) => { const x = m.get(Number(a.id)); return x ? { ...a, booker_address: x.booker_address || '', price_custom: !!Number(x.price_custom), list_price_cents: x.list_price_cents != null ? Number(x.list_price_cents) : null } : a; });
}

// ---------- the price of one appointment (D-A2-104) ----------
// The gate lives here and denies by default: no level means no access.
export async function setAppointmentPrice(scope, input, { isAdmin = false } = {}) {
  const v = W32.cleanCustomPrice(input);
  return tx(async (db) => {
    const a = await db.get('SELECT * FROM crm_appointments WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.appointment_id, 'Appointment'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Appointment not found');
    const l = await levelOf(scope, a.calendar_id, isAdmin, db);
    const att = await db.get('SELECT 1 AS x FROM crm_appointment_attendees WHERE appointment_id=? AND user_id=? AND workspace_id=?', [a.id, scope.userId ?? 0, scope.workspaceId]);
    if (!l || !W32.mayReadAppointment(l, scope.userId, { ...a, attendee_ids: att ? [Number(scope.userId)] : [] })) fail(404, 'Appointment not found');
    // A calendar with no access list keeps the old rule (anyone who may update appointments). Once people are listed, view-only people
    // may change the price only on their own appointment.
    const listed = ((await accessRows(db, scope.workspaceId, [Number(a.calendar_id)])).get(Number(a.calendar_id)) || []).length > 0;
    if (listed && !l.manage && Number(a.assigned_user_id) !== Number(scope.userId)) fail(403, 'Only someone who can manage this calendar, or the person the appointment is assigned to, can change its price.');
    if (v.reset) {
      if (!Number(a.price_custom)) return { id: Number(a.id), price_cents: a.price_cents != null ? Number(a.price_cents) : null, price_custom: false, list_price_cents: null };
      await db.run('UPDATE crm_appointments SET price_cents=list_price_cents, price_custom=0, list_price_cents=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [a.id, scope.workspaceId]);
      await activity(db, scope, 'appointment.price_reset', a.id, a.title);
    } else {
      await db.run('UPDATE crm_appointments SET list_price_cents=IF(price_custom=1, list_price_cents, price_cents), price_cents=?, price_custom=1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [v.cents, a.id, scope.workspaceId]);
      await activity(db, scope, 'appointment.price_set', a.id, `${a.title}: ${(v.cents / 100).toFixed(2)}`);
    }
    const out = await db.get('SELECT id, price_cents, price_custom, list_price_cents FROM crm_appointments WHERE id=? AND workspace_id=?', [a.id, scope.workspaceId]);
    return { id: Number(out.id), price_cents: out.price_cents != null ? Number(out.price_cents) : null, price_custom: !!Number(out.price_custom), list_price_cents: out.list_price_cents != null ? Number(out.list_price_cents) : null };
  });
}
