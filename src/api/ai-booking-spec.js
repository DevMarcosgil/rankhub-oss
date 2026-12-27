// G-01 Bookable from AI answers — pure spec for the machine-readable booking surface
// (src/api/ai-booking.js). No database, no I/O: the feed builder, the input cleaner and
// the route table live here so they are unit-testable without MariaDB, mirroring
// src/api/calendar-spec.js. The credential is the workspace's existing public booking
// key (crm_booking_keys.public_key, 16 hex — the same key /book/<key>/<slug> uses);
// the key alone names the workspace, never a project or a contact.
import { config } from '../config.js';
import { KEY_RE, SLUG_RE } from '../crm/calendar-w31-rules.js';

export { KEY_RE, SLUG_RE };
export const aiBookingEnabled = () => config.aiBooking === true;
export const MAX_DAYS = 14;

// The route table, in the calendar-spec shape: [name, method, url, description].
export const AI_BOOKING_SPEC = [
  ['feed', 'GET', '/api/ai-booking/:key/feed', 'Discovery feed for AI answer engines: the business, its bookable calendars, and the availability / book / quote endpoints for each. JSON-LD (schema.org LocalBusiness + ReserveAction) plus a plain JSON mirror.'],
  ['availability', 'GET', '/api/ai-booking/:key/availability', 'Real-time open times for one calendar (?calendar=<slug>&date=YYYY-MM-DD&days=1..14), read from the same availability engine the public booking page uses. Read only: nothing is held.'],
  ['book', 'POST', '/api/ai-booking/:key/book', 'Book one open time through the existing public booking path (bookPublic): creates the contact + appointment, idempotent on request_key. Refusals carry the calendar engine\'s own words.'],
  ['quote', 'GET', '/api/ai-booking/:key/quote', 'Instant-estimator discovery: the active estimators on the workspace\'s projects and the embed URL template. Estimator tokens are stored hashed only, so the feed can name an estimator and its token hint but never mint its URL — the owner copies the real embed link from the estimator settings.'],
];

const cleanStr = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// What a book call may carry. Anything else is dropped, never passed through to
// bookPublic. start_at must be an ISO instant; request_key is the caller's
// idempotency key (the booking engine already dedupes on it).
export function cleanBookingInput(body = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {
    calendar: cleanStr(b.calendar, 60),
    name: cleanStr(b.name, 120),
    email: cleanStr(b.email, 200),
    phone: cleanStr(b.phone, 40),
    start_at: cleanStr(b.start_at, 40),
    request_key: cleanStr(b.request_key, 64),
  };
  if (b.seats !== undefined && b.seats !== null && b.seats !== '') out.seats = Number(b.seats);
  if (b.service_id !== undefined && b.service_id !== null && b.service_id !== '') out.service_id = Number(b.service_id);
  if (cleanStr(b.address, 300)) out.address = cleanStr(b.address, 300);
  return out;
}

export function bookingInputError(input) {
  if (!SLUG_RE.test(input.calendar || '')) return 'Send "calendar": the slug of a bookable calendar from the feed.';
  if (!input.name) return 'Send "name": the name of the person booking.';
  if (!input.email && !input.phone) return 'Send "email" or "phone": the booking needs one way to reach the person.';
  if (!input.start_at || Number.isNaN(Date.parse(input.start_at))) return 'Send "start_at": an ISO 8601 instant from the availability list.';
  if (!input.request_key) return 'Send "request_key": a unique id for this booking attempt, so a retry never books twice.';
  return null;
}

// The discovery feed. `calendars` rows: { slug, name, description, timezone,
// duration_minutes, project_id, project_name }. `estimators` rows:
// { name, token_hint, project_id, project_name } (active only, token hashed at rest).
export function buildFeed({ origin, key, workspaceName, calendars = [], estimators = [] }) {
  const base = `${origin}/api/ai-booking/${key}`;
  const services = calendars.map((c) => ({
    slug: c.slug,
    name: c.name,
    ...(c.description ? { description: c.description } : {}),
    timezone: c.timezone,
    duration_minutes: Number(c.duration_minutes) || null,
    project_id: Number(c.project_id),
    ...(c.project_name ? { project_name: c.project_name } : {}),
    booking_page: `${origin}/book/${key}/${c.slug}`,
    availability_url: `${base}/availability?calendar=${encodeURIComponent(c.slug)}`,
    book_url: `${base}/book`,
  }));
  const feed = {
    '@context': 'https://schema.org',
    '@type': 'LocalBusiness',
    name: workspaceName || 'RankHub business',
    '@id': `${base}/feed`,
    potentialAction: services.map((s) => ({
      '@type': 'ReserveAction',
      name: `Book ${s.name}`,
      target: {
        '@type': 'EntryPoint',
        urlTemplate: s.availability_url,
        actionPlatform: ['https://schema.org/DesktopWebPlatform', 'https://schema.org/MobileWebPlatform'],
      },
      result: { '@type': 'Reservation', name: s.name },
    })),
    makesOffer: estimators.map((e) => ({
      '@type': 'Offer',
      name: `Instant estimate — ${e.name}`,
      url: `${origin}/estimate/{estimator_token}/embed`,
      description: 'Replace {estimator_token} with the estimator embed token from the business\'s estimator settings; tokens are stored hashed and are never published by this feed.',
    })),
    booking: {
      key_hint: 'The key in these URLs is the workspace public booking key; it names the workspace only.',
      services,
      quote: {
        type: 'estimator_embed',
        url_template: `${origin}/estimate/{estimator_token}/embed`,
        discovery_url: `${base}/quote`,
        estimators: estimators.map((e) => ({ name: e.name, token_hint: e.token_hint || null, project_id: Number(e.project_id), ...(e.project_name ? { project_name: e.project_name } : {}) })),
      },
      spec: AI_BOOKING_SPEC.map(([name, method, url, description]) => ({ name, method, url, description })),
    },
  };
  return feed;
}
