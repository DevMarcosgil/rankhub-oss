// G-01 Bookable from AI answers — pure spec tests (no database): the feed builder,
// the booking-input cleaner, and the flag default. The DB half lives in
// test/ai-booking.db.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const spec = await import('../src/api/ai-booking-spec.js');
const { config } = await import('../src/config.js');

test('flag defaults off: with AI_BOOKING unset the surface does not exist', () => {
  assert.equal(config.aiBooking, false);
  assert.equal(spec.aiBookingEnabled(), false);
});

test('feed carries JSON-LD ReserveAction per calendar plus availability/book URLs', () => {
  const feed = spec.buildFeed({
    origin: 'https://example.test', key: '0123456789abcdef', workspaceName: 'Fixture Roofing',
    calendars: [{ slug: 'roof-check', name: 'Roof check', description: 'On-site look', timezone: 'America/New_York', duration_minutes: 30, project_id: 7, project_name: 'Fixture Project' }],
    estimators: [{ name: 'Roof estimator', token_hint: '…ab12', project_id: 7, project_name: 'Fixture Project' }],
  });
  assert.equal(feed['@type'], 'LocalBusiness');
  assert.equal(feed.name, 'Fixture Roofing');
  assert.equal(feed.potentialAction.length, 1);
  assert.equal(feed.potentialAction[0]['@type'], 'ReserveAction');
  assert.match(feed.potentialAction[0].target.urlTemplate, /\/api\/ai-booking\/0123456789abcdef\/availability\?calendar=roof-check$/);
  const svc = feed.booking.services[0];
  assert.equal(svc.booking_page, 'https://example.test/book/0123456789abcdef/roof-check');
  assert.equal(svc.book_url, 'https://example.test/api/ai-booking/0123456789abcdef/book');
  assert.equal(feed.booking.quote.url_template, 'https://example.test/estimate/{estimator_token}/embed');
  assert.equal(feed.booking.quote.estimators[0].token_hint, '…ab12');
  assert.equal(feed.booking.spec.length, 4);
});

test('feed with no calendars or estimators is still a valid empty discovery document', () => {
  const feed = spec.buildFeed({ origin: 'https://example.test', key: '0123456789abcdef', workspaceName: 'Empty Co' });
  assert.deepEqual(feed.potentialAction, []);
  assert.deepEqual(feed.booking.services, []);
  assert.deepEqual(feed.booking.quote.estimators, []);
});

test('cleanBookingInput keeps only booking fields and drops everything else', () => {
  const out = spec.cleanBookingInput({
    calendar: 'roof-check', name: ' Dana ', email: 'dana@example.com', phone: '555-0100',
    start_at: '2027-01-05T14:00:00.000Z', request_key: 'req-1', seats: '2', service_id: '9',
    workspace_id: 999, project_id: 999, admin: true, token: 'nope',
  });
  assert.equal(out.name, 'Dana');
  assert.equal(out.seats, 2);
  assert.equal(out.service_id, 9);
  assert.equal('workspace_id' in out, false);
  assert.equal('project_id' in out, false);
  assert.equal('admin' in out, false);
  assert.equal('token' in out, false);
});

test('bookingInputError names each missing piece and accepts a complete booking', () => {
  const good = { calendar: 'roof-check', name: 'Dana', email: 'dana@example.com', phone: '', start_at: '2027-01-05T14:00:00.000Z', request_key: 'req-1' };
  assert.equal(spec.bookingInputError(good), null);
  assert.match(spec.bookingInputError({ ...good, calendar: 'Bad Slug!' }), /calendar/);
  assert.match(spec.bookingInputError({ ...good, name: '' }), /name/);
  assert.match(spec.bookingInputError({ ...good, email: '', phone: '' }), /email/);
  assert.match(spec.bookingInputError({ ...good, start_at: 'not a date' }), /start_at/);
  assert.match(spec.bookingInputError({ ...good, request_key: '' }), /request_key/);
  // phone alone is enough contact
  assert.equal(spec.bookingInputError({ ...good, email: '', phone: '555-0100' }), null);
});
