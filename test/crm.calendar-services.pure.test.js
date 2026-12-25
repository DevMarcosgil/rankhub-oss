// Pure rules and adapters for the Calendars services menu, rooms, events, guests, video links, rentals and external
// calendars (GHL parity wave 2, lane 18). No database and no network: every adapter is driven with a fake http.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  centsFrom, normalizeService, normalizeAddon, normalizeResource, totalMinutes, totalPrice, idList, resourceFits, normalizeEvent, parseGuests, normalizeMeeting,
  nightsBetween, stayOverlaps, normalizeListing, rentalQuote, maxGuestsIn,
} from '../src/crm/service-rules.js';
import { makeZoom, zoomConfigured, ZoomError } from '../src/integrations/zoom.js';
import * as outlook from '../src/integrations/outlook-calendar.js';
import * as icloud from '../src/integrations/icloud-caldav.js';

const bad = (fn, re, status = 400) => assert.throws(fn, (e) => e.crm === true && e.statusCode === status && (!re || re.test(e.message)));
const json = (status, body) => ({ ok: status < 300, status, json: async () => body, text: async () => JSON.stringify(body) });
const text = (status, body) => ({ ok: status < 300 || status === 207, status, text: async () => body, json: async () => ({}) });

test('prices: dollar strings become integer cents, anything else is refused, blank means no price', () => {
  assert.equal(centsFrom('125'), 12500); assert.equal(centsFrom('$1,250.50'), 125050); assert.equal(centsFrom('0.1'), 10); assert.equal(centsFrom(''), null); assert.equal(centsFrom(null), null);
  for (const v of ['12.345', 'abc', '-5', '1e3', '$', '1,25', '99999999999']) bad(() => centsFrom(v), /dollar amount|too large/);
  assert.equal(centsFrom('19.99'), 1999, 'no float drift');
});

test('services: length and buffer in five-minute steps, optional price, partial updates keep the rest', () => {
  const v = normalizeService({ name: ' Roof  inspection ', duration_minutes: '60', price: '125' });
  assert.deepEqual(v, { name: 'Roof inspection', description: '', category: '', duration_minutes: 60, buffer_minutes: 0, price_cents: 12500, ask_location: false, active: true }); // W3.2 D-A2-038: ask_location
  assert.equal(normalizeService({}, { name: 'X', duration_minutes: 45, buffer_minutes: 10, price_cents: 500, active: 1 }).price_cents, 500, 'update without a price keeps it');
  assert.equal(normalizeService({ price: '' }, { name: 'X', duration_minutes: 45, price_cents: 500 }).price_cents, null, 'a blank price clears it');
  bad(() => normalizeService({ name: '', duration_minutes: 30 }), /required/);
  bad(() => normalizeService({ name: 'X', duration_minutes: 33 }), /five-minute/);
  bad(() => normalizeService({ name: 'X', duration_minutes: 481 }), /from 5 to 480/);
  bad(() => normalizeService({ name: 'X', duration_minutes: 30, buffer_minutes: 7 }), /five-minute/);
  bad(() => normalizeService({ name: 'x'.repeat(121) }), /too long/);
  assert.equal(normalizeService({ name: 'X', active: '0' }).active, false);
});

test('add-ons and resources validate their numbers and kinds', () => {
  assert.deepEqual(normalizeAddon({ name: 'Gutter check', minutes: '15', price: '30' }), { name: 'Gutter check', minutes: 15, price_cents: 3000, active: true });
  bad(() => normalizeAddon({ name: 'x', minutes: 7 }), /five-minute/);
  assert.deepEqual(normalizeResource({ kind: 'room', name: 'Bay 1', quantity: '2' }), { kind: 'room', name: 'Bay 1', quantity: 2, active: true });
  bad(() => normalizeResource({ kind: 'vehicle', name: 'x' }), /room or equipment/);
  bad(() => normalizeResource({ kind: 'room', name: 'x', quantity: 0 }), /from 1 to 500/);
});

test('a booking holds the service plus its add-ons; the total is capped and a missing price stays missing', () => {
  assert.equal(totalMinutes(60, [15, 0, 10]), 85);
  bad(() => totalMinutes(700, [30]), /longer than 12 hours/);
  assert.equal(totalPrice(null, [null]), null, 'no prices set means no price shown');
  assert.equal(totalPrice(12500, [null, 3000]), 15500);
  assert.deepEqual(idList('3,1,2,2'), [1, 2, 3]); assert.deepEqual(idList(['5']), [5]); assert.deepEqual(idList(''), []);
  bad(() => idList('1,x'), /invalid/); bad(() => idList('0'), /invalid/); bad(() => idList('-1'), /invalid/);
  bad(() => idList(Array.from({ length: 11 }, (_, i) => i + 1)), /up to 10/);
});

test('rooms and equipment: peak overlapping use plus the request may not exceed what exists', () => {
  const H = 3600000;
  const holds = [{ s: 0, e: 2 * H, qty: 1 }, { s: 1 * H, e: 3 * H, qty: 1 }];
  assert.equal(resourceFits(2, 1, holds, 0, 1 * H), true, 'only one is in use in the first hour');
  assert.equal(resourceFits(2, 1, holds, 1 * H, 2 * H), false, 'both are in use in the second hour');
  assert.equal(resourceFits(2, 1, holds, 2 * H, 3 * H), true, 'one is back by the third hour');
  assert.equal(resourceFits(2, 1, holds, 0, 3 * H), false, 'a request spanning the busy hour is refused');
  assert.equal(resourceFits(1, 1, [], 0, H), true);
  assert.equal(resourceFits(1, 2, [], 0, H), false, 'more than exists');
  assert.equal(resourceFits(1, 1, [{ s: 2 * H, e: 3 * H, qty: 1 }], 0, 2 * H), true, 'a hold that starts exactly at the end does not clash');
  const two = [{ s: 0, e: H, qty: 1 }, { s: 30 * 60000, e: 2 * H, qty: 1 }]; // two in use at once between 30 and 60 minutes
  assert.equal(resourceFits(3, 2, two, 0, H), false, 'peak 2 plus 2 more is 4 of 3');
  assert.equal(resourceFits(4, 2, two, 0, H), true, 'peak 2 plus 2 more fits in 4');
});

test('events: end after start, whole minutes, a sensible length and seat count', () => {
  const base = { title: 'Roof care class', start_ms: 1792000000000 - (1792000000000 % 60000), end_ms: 1792000000000 - (1792000000000 % 60000) + 7200000, capacity: '25' };
  assert.equal(normalizeEvent(base).capacity, 25);
  bad(() => normalizeEvent({ ...base, end_ms: base.start_ms }), /end after/);
  bad(() => normalizeEvent({ ...base, end_ms: base.start_ms + 15 * 86400000 }), /14 days/);
  bad(() => normalizeEvent({ ...base, start_ms: base.start_ms + 1 }), /whole minutes/);
  bad(() => normalizeEvent({ ...base, title: '' }), /required/);
  bad(() => normalizeEvent({ ...base, capacity: 0 }), /from 1 to 5000/);
  assert.equal(normalizeEvent({ capacity: 40 }, { title: 'A', start_ms: base.start_ms, end_ms: base.end_ms, capacity: 20 }).capacity, 40);
});

test('guests: lines, objects or JSON; capped by the calendar; emails checked and unique', () => {
  assert.deepEqual(parseGuests('Ann Lee <ann@example.com>\nbob@example.com\nCy, cy@example.com', 5), [{ name: 'Ann Lee', email: 'ann@example.com' }, { name: '', email: 'bob@example.com' }, { name: 'Cy', email: 'cy@example.com' }]);
  assert.deepEqual(parseGuests([{ name: 'Di', email: 'DI@example.com' }], 2), [{ name: 'Di', email: 'di@example.com' }]);
  assert.deepEqual(parseGuests('', 0), []); assert.deepEqual(parseGuests(undefined, 3), []);
  bad(() => parseGuests('a@example.com', 0), /does not take guests/);
  bad(() => parseGuests('a@example.com\nb@example.com', 1), /up to 1 guest/);
  bad(() => parseGuests('not an email', 3), /valid email/);
  bad(() => parseGuests('a@example.com\nA@example.com', 3), /twice/);
  bad(() => parseGuests('[{"name":', 3), /not valid/);
  assert.equal(maxGuestsIn({}, 4), 4); assert.equal(maxGuestsIn({ max_guests: '2' }, 4), 2); bad(() => maxGuestsIn({ max_guests: '99' }, 0), /from 0 to 20/);
});

test('video meetings: none, your own https link, or Zoom (no link stored for Zoom)', () => {
  assert.deepEqual(normalizeMeeting({}), { meeting_provider: 'none', meeting_url: '' });
  assert.deepEqual(normalizeMeeting({ meeting_provider: 'custom', meeting_url: 'https://meet.example.com/room' }), { meeting_provider: 'custom', meeting_url: 'https://meet.example.com/room' });
  assert.deepEqual(normalizeMeeting({ meeting_provider: 'zoom', meeting_url: 'https://x' }), { meeting_provider: 'zoom', meeting_url: '' });
  assert.deepEqual(normalizeMeeting({ meeting_provider: 'none', meeting_url: 'https://x' }, { meeting_provider: 'custom', meeting_url: 'https://old' }), { meeting_provider: 'none', meeting_url: '' });
  bad(() => normalizeMeeting({ meeting_provider: 'custom', meeting_url: 'http://insecure.example' }), /https/);
  bad(() => normalizeMeeting({ meeting_provider: 'custom', meeting_url: 'javascript:alert(1)' }), /https/);
  bad(() => normalizeMeeting({ meeting_provider: 'custom' }), /Enter the meeting link/);
  bad(() => normalizeMeeting({ meeting_provider: 'teams' }), /Choose/);
  assert.deepEqual(normalizeMeeting({ meeting_url: 'https://keep.example' }, { meeting_provider: 'custom', meeting_url: 'https://old.example' }), { meeting_provider: 'custom', meeting_url: 'https://keep.example' });
});

test('rentals: nights, overlap rule, listing rules, and a quote that adds up in cents', () => {
  assert.equal(nightsBetween('2026-11-01', '2026-11-04'), 3);
  bad(() => nightsBetween('2026-11-04', '2026-11-04'), /after check-in/); bad(() => nightsBetween('2026-11-31', '2026-12-02'), /valid date/);
  assert.equal(stayOverlaps('2026-11-01', '2026-11-04', '2026-11-04', '2026-11-06'), false, 'checking out the day another checks in is fine');
  assert.equal(stayOverlaps('2026-11-01', '2026-11-04', '2026-11-03', '2026-11-06'), true);
  const listing = normalizeListing({ name: 'Cabin', nightly: '150', min_nights: 2, max_nights: 7, max_guests: 4, fees: 'Cleaning | 60 | stay\nResort | 5 | night\nPet | 10 | guest', addons: 'Firewood | 15' });
  assert.deepEqual(listing.fees, [{ name: 'Cleaning', cents: 6000, per: 'stay' }, { name: 'Resort', cents: 500, per: 'night' }, { name: 'Pet', cents: 1000, per: 'guest' }]);
  assert.deepEqual(listing.addons, [{ id: 1, name: 'Firewood', cents: 1500 }]);
  const q = rentalQuote(listing, { start: '2026-11-01', end: '2026-11-04', guests: 2, addonIds: '1' });
  assert.deepEqual(q.lines.map((l) => l.cents), [45000, 6000, 1500, 2000, 1500]);
  assert.equal(q.total_cents, 56000); assert.equal(q.nights, 3); assert.deepEqual(q.addon_ids, [1]);
  bad(() => rentalQuote(listing, { start: '2026-11-01', end: '2026-11-02', guests: 1 }), /at least 2 nights/, 409);
  bad(() => rentalQuote(listing, { start: '2026-11-01', end: '2026-11-10', guests: 1 }), /at most 7 nights/, 409);
  bad(() => rentalQuote(listing, { start: '2026-11-01', end: '2026-11-04', guests: 5 }), /up to 4 guests/, 409);
  bad(() => rentalQuote(listing, { start: '2026-11-01', end: '2026-11-04', guests: 1, addonIds: '9' }), /not offered/);
  bad(() => normalizeListing({ name: 'X' }), /nightly rate/);
  bad(() => normalizeListing({ name: 'X', nightly: '10', min_nights: 5, max_nights: 3 }), /below the minimum/);
  bad(() => normalizeListing({ name: 'X', nightly: '10', fees: 'Bad | 5 | week' }), /per stay/);
  bad(() => normalizeListing({ name: 'X', nightly: '10', fees: Array.from({ length: 11 }, (_, i) => `F${i} | 1 | stay`).join('\n') }), /up to 10/);
  assert.equal(normalizeListing({ name: 'Cabin 2' }, { name: 'Cabin', nightly_cents: 15000, min_nights: 2, max_nights: 7, max_guests: 4, fees: JSON.stringify(listing.fees), addons: '[]', active: 1 }).fees.length, 3, 'an update keeps fees it did not touch');
});

test('zoom: refuses without keys, signs in once, creates a meeting, maps errors', async () => {
  assert.equal(zoomConfigured({ accountId: 'a', clientId: 'b', clientSecret: '' }), false);
  const none = makeZoom({ cfg: { accountId: '', clientId: '', clientSecret: '' }, http: async () => { throw new Error('network must not be touched'); } });
  await assert.rejects(() => none.createMeeting({ topic: 't', startIso: new Date().toISOString(), minutes: 30, timezone: 'UTC' }), (e) => e instanceof ZoomError && e.kind === 'needs_key');
  const calls = [];
  const http = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('https://zoom.us/oauth/token')) return json(200, { access_token: 'tok', expires_in: 3600 });
    return json(201, { id: 987654321, join_url: 'https://zoom.us/j/987654321?pwd=x' });
  };
  const z = makeZoom({ cfg: { accountId: 'acct', clientId: 'cid', clientSecret: 'sec' }, http });
  const m = await z.createMeeting({ topic: 'Roof visit', startIso: '2026-11-02T15:00:00.000Z', minutes: 45, timezone: 'America/New_York' });
  assert.deepEqual(m, { id: '987654321', join_url: 'https://zoom.us/j/987654321?pwd=x' });
  await z.createMeeting({ topic: 'Second', startIso: '2026-11-02T16:00:00.000Z', minutes: 30, timezone: 'UTC' });
  assert.equal(calls.filter((c) => c.url.includes('oauth/token')).length, 1, 'the token is reused');
  assert.match(calls[0].url, /account_id=acct/); assert.equal(calls[0].init.headers.Authorization, `Basic ${Buffer.from('cid:sec').toString('base64')}`);
  const body = JSON.parse(calls[1].init.body); assert.equal(body.start_time, '2026-11-02T15:00:00Z'); assert.equal(body.duration, 45); assert.equal(calls[1].init.headers.Authorization, 'Bearer tok');
  const denied = makeZoom({ cfg: { accountId: 'a', clientId: 'b', clientSecret: 'c' }, http: async (url) => (url.includes('oauth') ? json(401, { reason: 'Invalid client' }) : json(200, {})) });
  await assert.rejects(() => denied.createMeeting({ topic: 't', startIso: '2026-11-02T15:00:00.000Z', minutes: 5, timezone: 'UTC' }), (e) => e.kind === 'revoked');
  const limited = makeZoom({ cfg: { accountId: 'a', clientId: 'b', clientSecret: 'c' }, http: async (url) => (url.includes('oauth') ? json(200, { access_token: 't', expires_in: 10 }) : json(429, { message: 'slow down' })) });
  await assert.rejects(() => limited.createMeeting({ topic: 't', startIso: '2026-11-02T15:00:00.000Z', minutes: 5, timezone: 'UTC' }), (e) => e.kind === 'rate');
});

test('outlook: needs the Microsoft keys; busy time pages through, skips free and cancelled; writes events', async () => {
  const off = { clientId: '', clientSecret: '', tenant: 'common' };
  assert.throws(() => outlook.authUrl({ state: 's', redirectUri: 'https://x/cb', cfg: off }), (e) => e.kind === 'needs_key');
  const on = { clientId: 'cid', clientSecret: 'sec', tenant: 'common' };
  const u = new URL(outlook.authUrl({ state: 'st', redirectUri: 'https://x/cb', cfg: on }));
  assert.equal(u.searchParams.get('client_id'), 'cid'); assert.equal(u.searchParams.get('state'), 'st'); assert.match(u.searchParams.get('scope'), /Calendars\.ReadWrite/);
  const urls = [];
  const http = async (url, init = {}) => {
    urls.push([init.method || 'GET', url]);
    if (url.includes('/token')) return json(200, { access_token: 'AT', refresh_token: 'RT2', expires_in: 3600 });
    if (url.includes('/calendarView') && !url.includes('page2')) return json(200, { value: [
      { id: 'a', start: { dateTime: '2026-11-02T14:00:00.0000000' }, end: { dateTime: '2026-11-02T15:00:00.0000000' }, showAs: 'busy' },
      { id: 'b', start: { dateTime: '2026-11-02T16:00:00.0000000' }, end: { dateTime: '2026-11-02T17:00:00.0000000' }, showAs: 'free' },
      { id: 'c', start: { dateTime: '2026-11-02T18:00:00.0000000' }, end: { dateTime: '2026-11-02T19:00:00.0000000' }, showAs: 'busy', isCancelled: true },
    ], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/calendarView?page2=1' });
    if (url.includes('page2')) return json(200, { value: [{ id: 'd', start: { dateTime: '2026-11-03T14:00:00.0000000' }, end: { dateTime: '2026-11-03T14:30:00.0000000' }, showAs: 'tentative' }] });
    if (url.endsWith('/me/events') && init.method === 'POST') return json(201, { id: 'EVT1' });
    if (init.method === 'DELETE') return { ok: false, status: 404, json: async () => ({}) };
    return json(200, {});
  };
  const stored = [];
  const c = outlook.makeClient({ tokens: { refresh_token: 'RT', access_token: '', expires_at: 0 }, cfg: on, http, onTokens: async (t) => stored.push(t) });
  const busy = await c.busy(Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-12-01T00:00:00Z'));
  assert.deepEqual(busy, [{ uid: 'a', start_ms: Date.parse('2026-11-02T14:00:00Z'), end_ms: Date.parse('2026-11-02T15:00:00Z') }, { uid: 'd', start_ms: Date.parse('2026-11-03T14:00:00Z'), end_ms: Date.parse('2026-11-03T14:30:00Z') }]);
  assert.equal(stored.length, 1); assert.equal(stored[0].refresh_token, 'RT2', 'a rotated refresh token is handed back to be stored');
  assert.equal(await c.createEvent({ title: 'Roof visit', startMs: Date.parse('2026-11-04T15:00:00Z'), endMs: Date.parse('2026-11-04T16:00:00Z') }), 'EVT1');
  await c.deleteEvent('GONE'); // a 404 on delete is fine
  const dead = outlook.makeClient({ tokens: { refresh_token: '' }, cfg: on, http });
  await assert.rejects(() => dead.busy(0, 1), (e) => e.kind === 'revoked');
  const nokey = outlook.makeClient({ tokens: { refresh_token: 'x' }, cfg: off, http });
  await assert.rejects(() => nokey.busy(0, 1), (e) => e.kind === 'needs_key');
});

test('icloud: events that block time are read from ICS (UTC, TZID, expanded repeats); free, cancelled and all-day ones are not', () => {
  const ics = [
    'BEGIN:VCALENDAR', 'BEGIN:VEVENT', 'UID:one', 'DTSTART:20261102T140000Z', 'DTEND:20261102T150000Z', 'SUMMARY:Busy', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:tz', 'DTSTART;TZID=America/New_York:20261102T090000', 'DTEND;TZID=America/New_York:20261102T100000', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:free', 'DTSTART:20261102T160000Z', 'DTEND:20261102T170000Z', 'TRANSP:TRANSPARENT', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:gone', 'DTSTART:20261102T180000Z', 'DTEND:20261102T190000Z', 'STATUS:CANCELLED', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:allday', 'DTSTART;VALUE=DATE:20261103', 'DTEND;VALUE=DATE:20261104', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:dur', 'DTSTART:20261104T120000Z', 'DURATION:PT1H30M', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:rep', 'RECURRENCE-ID:20261105T130000Z', 'DTSTART:20261105T130000Z', 'DTEND:20261105T133000Z', 'END:VEVENT',
    'END:VCALENDAR'].join('\r\n');
  const ev = icloud.parseIcsEvents(ics);
  assert.deepEqual(ev.map((e) => e.uid), ['one', 'tz', 'dur', 'rep#20261105T130000Z']);
  assert.equal(ev[0].start_ms, Date.parse('2026-11-02T14:00:00Z'));
  assert.equal(ev[1].start_ms, Date.parse('2026-11-02T14:00:00Z'), '9:00 in New York on 2 Nov 2026 is 14:00 UTC (standard time)');
  assert.equal(ev[2].end_ms - ev[2].start_ms, 90 * 60000);
  const out = icloud.buildIcs({ uid: 'u1', title: 'Roof; visit, "A"', startMs: Date.parse('2026-11-04T15:00:00Z'), endMs: Date.parse('2026-11-04T16:00:00Z'), description: 'Line\nTwo' });
  assert.match(out, /^BEGIN:VCALENDAR\r\n/); assert.match(out, /DTSTART:20261104T150000Z/); assert.match(out, /SUMMARY:Roof\\; visit\\, "A"/); assert.match(out, /DESCRIPTION:Line\\nTwo/);
  assert.deepEqual(icloud.parseIcsEvents(out).map((e) => e.uid), ['u1'], 'what we write reads back');
});

test('icloud: discovery finds the event calendar, busy time comes from a time-range report, writes use the event address', async () => {
  const seen = [];
  const http = async (url, init = {}) => {
    seen.push([init.method, url, init.headers?.Depth, init.headers?.['If-None-Match']]);
    if (init.method === 'PROPFIND' && url === 'https://caldav.icloud.com/') return text(207, '<d:multistatus xmlns:d="DAV:"><d:response><d:propstat><d:prop><d:current-user-principal><d:href>/123/principal/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>');
    if (init.method === 'PROPFIND' && url.endsWith('/123/principal/')) return text(207, '<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-home-set><d:href>https://p01-caldav.icloud.com/123/calendars/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>');
    if (init.method === 'PROPFIND') return text(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
      <d:response><d:href>/123/calendars/inbox/</d:href><d:propstat><d:prop><d:displayname>Inbox</d:displayname><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
      <d:response><d:href>/123/calendars/home/</d:href><d:propstat><d:prop><d:displayname>Home</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></d:prop></d:propstat></d:response>
      <d:response><d:href>/123/calendars/tasks/</d:href><d:propstat><d:prop><d:displayname>Reminders</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop></d:propstat></d:response></d:multistatus>`);
    if (init.method === 'REPORT') return text(207, `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:propstat><d:prop><c:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:abc
DTSTART:20261102T140000Z
DTEND:20261102T150000Z
END:VEVENT
END:VCALENDAR</c:calendar-data></d:prop></d:propstat></d:response></d:multistatus>`);
    return text(201, '');
  };
  const c = icloud.makeClient({ credentials: { apple_id: 'me@icloud.com', app_password: 'abcd-efgh-ijkl-mnop' }, http });
  const found = await c.discover();
  assert.deepEqual(found, { calendar_url: 'https://p01-caldav.icloud.com/123/calendars/home/', name: 'Home' }, 'picks the first calendar that holds events, not the reminders list');
  assert.deepEqual(await c.busy(Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-12-01T00:00:00Z')), [{ uid: 'abc', start_ms: Date.parse('2026-11-02T14:00:00Z'), end_ms: Date.parse('2026-11-02T15:00:00Z') }]);
  const uid = await c.createEvent({ title: 'Visit', startMs: Date.parse('2026-11-04T15:00:00Z'), endMs: Date.parse('2026-11-04T16:00:00Z'), uid: 'rankhub-1' });
  assert.equal(uid, 'rankhub-1');
  const put = seen.find((s) => s[0] === 'PUT'); assert.equal(put[1], 'https://p01-caldav.icloud.com/123/calendars/home/rankhub-1.ics'); assert.equal(put[3], '*');
  const wrong = icloud.makeClient({ credentials: { apple_id: 'a@b.co', app_password: 'abcd-efgh-ijkl-mnop' }, http: async () => text(401, '') });
  await assert.rejects(() => wrong.discover(), (e) => e instanceof icloud.ICloudError && e.kind === 'revoked');
  const named = icloud.makeClient({ credentials: { apple_id: 'a@b.co', app_password: 'abcd-efgh-ijkl-mnop' }, http });
  await assert.rejects(() => named.discover('Nope').then((f) => { if (f.name !== 'Nope') throw new Error('fell back to the first calendar'); }), /fell back/);
});
