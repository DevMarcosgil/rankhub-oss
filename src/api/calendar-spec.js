// Lane B GHL-072: the calendars and availability schedules REST and MCP surface, as plain data (no database). src/api/calendar-api.js
// runs it; the MCP tools are listed from here by src/api/mcp-tools.js. Behind CRM_CALENDAR_SCHEDULE_API (default off).
// Reads (calendars, open times) are MCP tools; the schedules list is owner or admin only (owners' emails, calendars hidden from a caller), so REST with a session only. Writes (save a schedule, attach or detach one) need an owner or admin signed
// in, like the Calendars page; an API key never holds admin (src/security.js can()), so they are REST with a session only, not MCP.
import { config } from '../config.js';

const S = { type: 'string' };
const I = { type: 'integer' };
const PROJECT = { project: { type: 'integer', description: 'RankHub project id (list_projects).' } };
const DAY = { type: 'string', description: 'YYYY-MM-DD, in the calendar\'s time zone.' };
const HOURS = { type: 'array', description: 'Weekly opening hours: [{day: 0 (Sunday) to 6, start: minutes from midnight, end: minutes from midnight}].', items: { type: 'object', properties: { day: I, start: I, end: I }, required: ['day', 'start', 'end'], additionalProperties: false } };

// key, method, path, needs admin, MCP name, description, props, required props
export const CALENDAR_SPEC = [
  ['calendars', 'GET', '/api/v1/calendars', false, 'calendar_list', 'Calendars of one project that you may see: id, name, type, time zone, active, schedule_id (the availability schedule it follows, or null) and your access (view, manage, own appointments only).', { ...PROJECT }, ['project']],
  ['schedules', 'GET', '/api/v1/calendars/schedules', true, 'calendar_schedules', 'Availability schedules of one project: name, weekly hours, owner, and the calendars and team members that follow each one. Owner or admin signed in only (REST); not an MCP tool.', { ...PROJECT }, ['project']],
  ['slots', 'GET', '/api/v1/calendars/:id/slots', false, 'calendar_open_times', 'Open times of one calendar from date (default today) for days days (1 to 14, default 7), after its hours, date-specific hours, buffers, blocks and existing appointments. A service calendar needs service_id. Read only: nothing is held or booked.', { ...PROJECT, calendar_id: I, date: DAY, days: I, service_id: I, duration: { type: 'integer', description: 'Minutes; one of the calendar\'s offered lengths.' } }, ['project', 'calendar_id']],
  ['save_schedule', 'POST', '/api/v1/calendars/schedules', true, 'calendar_schedule_save', 'Create a schedule, or change one with schedule_id. Every calendar and person on it follows new hours. Owner or admin signed in only.', { ...PROJECT, schedule_id: I, name: S, availability: HOURS, user_id: I }, ['project']],
  ['attach', 'POST', '/api/v1/calendars/:id/schedule', true, 'calendar_schedule_attach', 'Make a calendar follow a schedule (schedule_id), or stop following one (schedule_id null; the calendar keeps its hours). Owner or admin signed in only.', { ...PROJECT, calendar_id: I, schedule_id: { type: ['integer', 'null'] } }, ['project', 'calendar_id']],
];

const qs = (o) => { const u = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString(); return u ? `?${u}` : ''; };
export const CALENDAR_MCP_TOOLS = CALENDAR_SPEC.filter(([, method, , admin]) => method === 'GET' && !admin).map(([, method, url, , name, description, props, required]) => ({
  name, description: `${description} (read)`, inputSchema: { type: 'object', properties: props, required, additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false }, _method: method, _url: url,
}));
export function calendarRestCall(name, args = {}) {
  const t = CALENDAR_MCP_TOOLS.find((x) => x.name === name);
  if (!t) return null;
  const { calendar_id: id, ...rest } = args;
  return { method: t._method, path: `${t._url.replace(':id', encodeURIComponent(String(Number(id) || 0)))}${qs(rest)}` };
}
export const calendarToolsEnabled = () => config.crm?.calendarScheduleApi === true;
