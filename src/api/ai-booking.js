// G-01 Bookable from AI answers (Dec 27, 2026): the machine-readable availability /
// book / quote-discovery surface that AI answer engines (Google AI Mode, ChatGPT-class
// surfaces) consume, so a RankHub business is not just recommendable but bookable from
// an AI answer. Mounted from src/app.js as a plain plugin (like src/routes/booking.js),
// NOT under /api/v1: the /api/v1 preHandler demands a bearer key, and this surface's
// credential is the workspace's existing public booking key in the path — the same
// trust model as the public booking page /book/<key>/<slug>.
//
//   GET  /api/ai-booking/:key/feed          discovery (JSON-LD + JSON mirror)
//   GET  /api/ai-booking/:key/availability  real-time open times for one calendar
//   POST /api/ai-booking/:key/book          book through cal.bookPublic (idempotent)
//   GET  /api/ai-booking/:key/quote         instant-estimator discovery
//
// Every route answers 404 while AI_BOOKING is off, and src/security.js only treats
// these paths as public while the flag is on — flag off, the surface does not exist.
// No new tables: availability reads the calendar engine (crm_calendars +
// crm_appointments), booking writes through the public booking path, and the quote
// surface reads field_estimators. Partner listings (Google AI Mode / ChatGPT
// directories) are owner-only ops; this module is everything buildable on our side.
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as cal from '../crm/calendar.js';
import { dayCapacity } from '../field/dispatch-capacity.js'; // G-10: crew capacity behind the offered days
import { aiBookingEnabled, buildFeed, cleanBookingInput, bookingInputError, KEY_RE, MAX_DAYS } from './ai-booking-spec.js';

const off = (reply) => reply.code(404).send({ error: 'not_found', message: 'Not available on this server.' });
const bad = (reply, message) => reply.code(400).send({ error: 'bad_request', message });
const addDay = (d, n) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// The workspace a booking key names, or null. The key is the credential.
export async function workspaceForKey(key) {
  if (!KEY_RE.test(String(key || ''))) return null;
  return one('SELECT k.workspace_id, w.name AS workspace_name FROM crm_booking_keys k JOIN workspaces w ON w.id = k.workspace_id WHERE k.public_key = ?', [key]);
}

export async function feedForKey(key, origin) {
  const ws = await workspaceForKey(key);
  if (!ws) return null;
  const calendars = await q(`SELECT c.slug, c.name, c.description, c.timezone, c.duration_minutes, c.project_id, p.name AS project_name
    FROM crm_calendars c JOIN projects p ON p.id = c.project_id AND p.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND c.active = 1 AND c.deleted_at IS NULL AND c.slug IS NOT NULL AND c.slug <> '' ORDER BY c.id`, [ws.workspace_id]);
  const estimators = await q(`SELECT e.name, e.token_hint, e.project_id, p.name AS project_name
    FROM field_estimators e JOIN projects p ON p.id = e.project_id AND p.workspace_id = e.workspace_id
    WHERE e.workspace_id = ? AND e.active = 1 ORDER BY e.id`, [ws.workspace_id]);
  return buildFeed({ origin, key, workspaceName: ws.workspace_name, calendars, estimators });
}

export async function availabilityForKey(key, { calendar: slug, date, days } = {}) {
  const c = await cal.publicCalendarBySlug(key, slug);
  if (!c) return null;
  const first = date ? cal.validDate(String(date)) : cal.localDate(Date.now(), c.timezone);
  const n = Math.min(Math.max(Number(days) || 7, 1), MAX_DAYS);
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = addDay(first, i);
    const a = await cal.availability(c, d, 0, {});
    // G-10: annotate the day with real crew capacity (dispatch profiles minus scheduled work
    // orders) so an AI answer can tell bookable from merely open. Best-effort: a capacity read
    // failure never takes availability down, it just omits the annotation.
    let dispatchCapacity = null;
    try { dispatchCapacity = await dayCapacity({ workspaceId: c.workspace_id, projectId: c.project_id }, d); } catch { dispatchCapacity = null; }
    out.push({ date: d, times: a.items.map(({ start_at, end_at, label, seats_left }) => ({ start_at, end_at, label, ...(seats_left != null ? { seats_left } : {}) })), ...(a.full ? { full: true } : {}), ...(a.needs_service ? { needs_service: true } : {}), ...(dispatchCapacity && dispatchCapacity.configured ? { dispatch_capacity: { crews_with_capacity: dispatchCapacity.crews_with_capacity, remaining_minutes: dispatchCapacity.remaining_minutes } } : {}) });
  }
  return { calendar: c.slug, name: c.name, timezone: c.timezone, days: out };
}

export async function bookForKey(key, input) {
  const c = await cal.publicCalendarBySlug(key, input.calendar);
  if (!c) return null;
  const receipt = await cal.bookPublic(c, {
    name: input.name, email: input.email || undefined, phone: input.phone || undefined,
    start_at: input.start_at, request_key: input.request_key,
    ...(input.seats ? { seats: input.seats } : {}),
    ...(input.service_id ? { service_id: input.service_id } : {}),
    ...(input.address ? { address: input.address } : {}),
  });
  return { calendar: c.slug, timezone: c.timezone, appointment: receipt };
}

export async function quoteForKey(key, origin) {
  const feed = await feedForKey(key, origin);
  return feed ? feed.booking.quote : null;
}

export default async function aiBookingRoutes(app) {
  const origin = () => config.appUrl;
  app.get('/api/ai-booking/:key/feed', async (req, reply) => {
    if (!aiBookingEnabled()) return off(reply);
    const feed = await feedForKey(req.params.key, origin());
    return feed || reply.code(404).send({ error: 'unknown_key', message: 'No business publishes booking under that key.' });
  });
  app.get('/api/ai-booking/:key/availability', async (req, reply) => {
    if (!aiBookingEnabled()) return off(reply);
    try {
      const r = await availabilityForKey(req.params.key, { calendar: req.query.calendar, date: req.query.date, days: req.query.days });
      return r || reply.code(404).send({ error: 'unknown_calendar', message: 'No active calendar under that key and slug. GET the feed for the bookable calendars.' });
    } catch (e) {
      if (e.crm) return reply.code(e.statusCode || 400).send({ error: 'bad_request', message: e.message });
      throw e;
    }
  });
  app.get('/api/ai-booking/:key/quote', async (req, reply) => {
    if (!aiBookingEnabled()) return off(reply);
    const quote = await quoteForKey(req.params.key, origin());
    return quote || reply.code(404).send({ error: 'unknown_key', message: 'No business publishes booking under that key.' });
  });
  app.post('/api/ai-booking/:key/book', async (req, reply) => {
    if (!aiBookingEnabled()) return off(reply);
    const input = cleanBookingInput(req.body);
    const err = bookingInputError(input);
    if (err) return bad(reply, err);
    try {
      const r = await bookForKey(req.params.key, input);
      if (!r) return reply.code(404).send({ error: 'unknown_calendar', message: 'No active calendar under that key and slug. GET the feed for the bookable calendars.' });
      return reply.code(201).send(r);
    } catch (e) {
      if (e.crm) return reply.code(e.statusCode || 400).send({ error: 'booking_refused', message: e.message });
      req.log.error({ err: e }, 'ai-booking book failed');
      return reply.code(500).send({ error: 'server_error', message: 'The booking could not be saved. Please try again.' });
    }
  });
}
