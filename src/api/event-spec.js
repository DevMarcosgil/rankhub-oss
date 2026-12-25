// GHL parity W8.6 D-A5-103: the events REST and MCP surface, as plain data (no database). src/api/event-api.js runs it; the MCP
// tools are listed from here by src/api/mcp-tools.js. Behind CRM_EVENTS (default off). Free tickets only: there is no price field.
import { config } from '../config.js';
import { EVENT_STATUSES } from '../crm/event-rules.js';

const S = { type: 'string' };
const I = { type: 'integer' };
const PROJECT = { project: { type: 'integer', description: 'RankHub project id. Default: the first project of the workspace.' } };
const EVENT_FIELDS = { title: S, slug: S, time_zone: S, starts_at: { type: 'string', description: 'Local date and time in the event zone, like 2026-12-05T18:30.' }, ends_at: S, location: S, capacity: S, description: S, speakers: S, notices: S, tickets: { type: 'string', description: 'One ticket per line: name, or name | seats.' }, status: { type: 'string', enum: EVENT_STATUSES } };

// key, method, path, needs admin, MCP name, description, MCP props, required props
export const EVENT_SPEC = [
  ['list', 'GET', '/api/v1/events', false, 'event_list', 'Events of one project: title, schedule in its zone, status, state (upcoming, live, ended) and the sign-up count.', { ...PROJECT }, []],
  ['get', 'GET', '/api/v1/events/:id', false, 'event_get', 'One event with its tickets, its sign-up count and token_hint (the last 6 characters of its public address). Sign-up names and emails show to an owner or admin in a session only; a key gets the counts.', { ...PROJECT, id: I }, ['id']],
  ['save', 'POST', '/api/v1/events', true, 'event_save', 'Create an event, or edit one with event_id. Free tickets only (no price). Starts and ends are local times in time_zone. A new event is a draft unless status is published. The public address and frame code are returned once, on create or when rotate_token is true (the old address then stops working).', { ...PROJECT, event_id: I, rotate_token: { type: 'boolean' }, ...EVENT_FIELDS }, ['title', 'time_zone', 'starts_at']],
  ['status', 'POST', '/api/v1/events/status', true, 'event_set_status', 'Publish (published) or take back to draft (draft) an event. A draft page answers 404 to the public.', { ...PROJECT, event_id: I, status: { type: 'string', enum: EVENT_STATUSES } }, ['event_id', 'status']],
  ['duplicate', 'POST', '/api/v1/events/duplicate', true, 'event_duplicate', 'Copy an event as a new draft with a new web address and token. Registrations are not copied.', { ...PROJECT, event_id: I }, ['event_id']],
  // GHL parity W8.7 D-A5-104 (CRM_EVENT_CHECKIN): REST only. Not an MCP tool: MCP lists the GET rows above, and event writes need a session.
  ...(config.crm.eventCheckin === true ? [['checkin', 'POST', '/api/v1/events/check-in', true, 'event_check_in', 'Check a sign-up in, or undo it with undo true. Owner or admin signed in only.', { ...PROJECT, event_id: I, registration_id: I, undo: { type: 'boolean' } }, ['event_id', 'registration_id']]] : []),
];

const qs = (o) => { const u = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => [k, String(v)])).toString(); return u ? `?${u}` : ''; };
// Reads only. Event writes are not MCP tools: they need an owner or admin signed in (the page, or the REST routes with a session),
// and an API key is never admin (security.can), so no key can write an event through MCP or REST.
export const EVENT_MCP_TOOLS = EVENT_SPEC.filter(([, method]) => method === 'GET').map(([, method, url, admin, name, description, props, required]) => ({
  name,
  description: `${description} (read)`,
  inputSchema: { type: 'object', properties: props, required, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _method: method, _url: url,
}));
// One MCP tool call -> one REST call. An event_id in the arguments of a GET or a POST goes in the path or the body as the route expects.
export function eventRestCall(name, args = {}) {
  const t = EVENT_MCP_TOOLS.find((x) => x.name === name);
  if (!t) return null;
  const { _method: method, _url: url } = t;
  if (name === 'event_get') { const { id, ...rest } = args; return { method, path: `${url.replace(':id', encodeURIComponent(String(Number(id) || 0)))}${qs(rest)}` }; }
  if (method === 'GET') return { method, path: `${url}${qs(args)}` };
  return { method, path: url, body: args };
}
export const eventToolsEnabled = () => config.crm.events === true;
