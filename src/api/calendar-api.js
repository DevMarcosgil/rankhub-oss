// Lane B GHL-072: REST for CRM calendars and availability schedules. Each route calls the same functions the Calendars pages call
// (src/crm/calendar.js, src/crm/calendar-w32.js), scoped to the caller's workspace and the project sent. Every route answers 404 while
// CRM_CALENDAR_SCHEDULE_API is off, so with the flag off the API is what it was. The schedules list is admin only (it shows owners' emails and calendars hidden from a caller). Per-calendar access applies: a calendar the caller
// may not see does not exist for them. Saving or attaching a schedule is an owner or admin session action, as on the page; an API key
// never holds admin (security.js can()), so a key gets 403 on the two POSTs.
// Mounted from src/api/v1.js:
//   GET  /api/v1/calendars?project=            calendars you may see, with your access and the schedule each follows
//   GET  /api/v1/calendars/schedules?project=  availability schedules
//   GET  /api/v1/calendars/:id/slots?project=&date=&days=&service_id=&duration=   open times (read only)
//   POST /api/v1/calendars/schedules           { project, schedule_id?, name, availability, user_id? }
//   POST /api/v1/calendars/:id/schedule        { project, schedule_id | null }
import { one } from '../db.js';
import { can } from '../security.js';
import * as cal from '../crm/calendar.js';
import * as w32 from '../crm/calendar-w32.js';
import { calendarToolsEnabled } from './calendar-spec.js';

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });
const MAX_DAYS = 14;
const addDay = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export function calendarApiRoutes(app, { sendError }) {
  const scopeFor = async (req, projectId) => {
    const p = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId) || 0, req.auth.workspace.id]);
    return p ? { workspaceId: req.auth.workspace.id, projectId: Number(p.id), userId: req.auth.user?.id ?? null, role: req.auth.user?.role } : null;
  };
  const route = (handler, { admin = false } = {}) => async (req, reply) => {
    if (!calendarToolsEnabled()) return off(reply);
    const scope = await scopeFor(req, req.method === 'GET' ? req.query.project : body(req).project);
    if (!scope) return sendError(reply, 404, 'unknown_project', 'Send "project": <id> of a project in this workspace.');
    const isAdmin = can(req.auth, 'admin');
    if (admin && !isAdmin) return sendError(reply, 403, 'permission_denied', 'Only an owner or admin signed in can change availability schedules. An API key cannot.');
    try { return await handler(req, scope, isAdmin); } catch (e) {
      if (!e.crm) throw e;
      return sendError(reply, e.statusCode || 400, 'calendar_refused', e.message);
    }
  };

  app.get('/api/v1/calendars', route(async (req, scope, isAdmin) => {
    const seen = await w32.visibleCalendars(scope, await cal.listCalendars(scope), isAdmin);
    return { project: scope.projectId, calendars: seen.map((c) => ({ id: c.id, name: c.name, type: c.calendar_type, timezone: c.timezone, active: !!c.active, duration_minutes: c.duration_minutes, schedule_id: c.schedule_id != null ? Number(c.schedule_id) : null, access: c.access })) };
  }));
  app.get('/api/v1/calendars/schedules', route(async (req, scope) => ({ project: scope.projectId, schedules: await w32.listSchedules(scope) }), { admin: true })); // owner or admin session only, as the page: it lists owners' emails and every calendar, including ones hidden from the caller
  app.get('/api/v1/calendars/:id/slots', route(async (req, scope, isAdmin) => {
    await w32.assertCalendarView(scope, req.params.id, isAdmin);
    const c = await cal.readCalendar(scope, req.params.id);
    if (!c.active) return { project: scope.projectId, calendar_id: c.id, timezone: c.timezone, active: false, days: [] };
    const first = req.query.date ? cal.validDate(String(req.query.date)) : cal.localDate(Date.now(), c.timezone);
    const n = Math.min(Math.max(Number(req.query.days) || 7, 1), MAX_DAYS);
    const want = { ...(req.query.service_id ? { service_id: Number(req.query.service_id) } : {}), ...(req.query.duration ? { duration_minutes: Number(req.query.duration) } : {}) };
    const days = [];
    for (let i = 0; i < n; i++) {
      const date = addDay(first, i);
      const a = await cal.availability(c, date, 0, want);
      days.push({ date, times: a.items.map(({ start_at, end_at, label, seats_left }) => ({ start_at, end_at, label, ...(seats_left != null ? { seats_left } : {}) })), ...(a.full ? { full: true } : {}), ...(a.needs_service ? { needs_service: true } : {}) });
    }
    return { project: scope.projectId, calendar_id: c.id, timezone: c.timezone, active: true, days };
  }));
  app.post('/api/v1/calendars/schedules', route(async (req, scope) => {
    const { project, ...input } = body(req);
    return w32.saveSchedule(scope, input);
  }, { admin: true }));
  app.post('/api/v1/calendars/:id/schedule', route(async (req, scope) => {
    const b = body(req);
    if (b.schedule_id === null || b.schedule_id === '' || b.schedule_id === undefined) return w32.detachSchedule(scope, { calendar_id: req.params.id });
    return w32.attachSchedule(scope, { schedule_id: b.schedule_id, calendar_ids: [req.params.id] });
  }, { admin: true }));
}
