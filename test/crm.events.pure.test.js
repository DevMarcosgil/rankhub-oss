// test/crm.events.pure.test.js — GHL parity D-A5-103 / D-A5-107 with CRM_EVENTS off (the default): the event rules (times in the
// event's zone, slugs, free tickets, the frame code) and the flag. Pure (no database). Names and dates are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { cleanEvent, eventState, embedSnippet, localToMs, parseTickets, slugify, labelOf, localInput } from '../src/crm/event-rules.js';
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');
const { EVENT_MCP_TOOLS, eventRestCall } = await import('../src/api/event-spec.js');

const base = { title: 'Spring open house', starts_at: '2030-05-04T18:30', time_zone: 'America/New_York', tickets: 'Free' };

test('the flag defaults to off, and with it off the MCP tool list has no event tool', () => {
  assert.equal(config.crm.events, false, 'CRM_EVENTS must default to off');
  assert.equal(MCP_TOOLS.some((t) => t.name.startsWith('event_')), false);
});

test('a local time is stored in UTC, read in the event zone, and entered back the same way', () => {
  const ms = localToMs('2030-05-04T18:30', 'America/New_York', 'Start');
  assert.equal(new Date(ms).toISOString(), '2030-05-04T22:30:00.000Z', 'New York is UTC-4 in May');
  assert.equal(localInput(new Date(ms), 'America/New_York'), '2030-05-04T18:30');
  assert.equal(labelOf(new Date(ms), 'America/New_York').includes('6:30'), true);
  assert.throws(() => localToMs('2030-05-04 18:30', 'UTC', 'Start'), /written like/);
  assert.throws(() => localToMs('2030-13-04T18:30', 'UTC', 'Start'), /not a real date/);
});

test('cleanEvent: a slug from the title, a draft by default, an end after the start, a real zone', () => {
  const c = cleanEvent(base);
  assert.equal(c.slug, 'spring-open-house');
  assert.equal(c.status, 'draft');
  assert.equal(c.tickets[0].name, 'Free');
  assert.throws(() => cleanEvent({ ...base, ends_at: '2030-05-04T17:00' }), /after the start/);
  assert.throws(() => cleanEvent({ ...base, time_zone: 'Mars/Olympus' }), /time zone/);
  assert.throws(() => cleanEvent({ ...base, slug: 'Bad Slug!' }), /slug/);
  assert.throws(() => cleanEvent({ ...base, title: '' }), /Title is required/);
  assert.equal(cleanEvent({ ...base, status: 'published' }).status, 'published');
  assert.equal(cleanEvent({ ...base, status: 'bogus' }).status, 'draft');
});

test('tickets are free: a name, or a name with seats; no price is ever read; at most ten', () => {
  assert.deepEqual(parseTickets('General | 50\nVIP'), [{ name: 'General', capacity: 50 }, { name: 'VIP', capacity: null }]);
  assert.deepEqual(parseTickets(''), [{ name: 'Free', capacity: null }]);
  assert.throws(() => parseTickets('General | lots'), /whole number/);
  assert.throws(() => parseTickets(Array.from({ length: 11 }, (_, i) => `T${i}`)), /At most 10/);
  assert.equal(cleanEvent({ ...base, tickets: 'General', price_cents: 500 }).tickets[0].name, 'General', 'a price field is ignored');
});

test('state is upcoming before the start, live while running, ended after the end', () => {
  const ev = { starts_at: new Date('2030-05-04T22:30:00Z'), ends_at: new Date('2030-05-04T23:30:00Z') };
  assert.equal(eventState(ev, Date.parse('2030-05-04T20:00:00Z')), 'upcoming');
  assert.equal(eventState(ev, Date.parse('2030-05-04T22:45:00Z')), 'live');
  assert.equal(eventState(ev, Date.parse('2030-05-05T00:00:00Z')), 'ended');
});

test('the frame code shows the event page and escapes the title; it never carries a script', () => {
  const code = embedSnippet('https://app.example.com/', 'a'.repeat(32), 'A <b>"x"</b>');
  assert.match(code, /^<iframe src="https:\/\/app\.example\.com\/ev\/a{32}"/);
  assert.equal(code.includes('<b>'), false);
  assert.equal(/<script/i.test(code), false);
  assert.equal(slugify('  Café & Co.  '), 'cafe-co');
});

test('the MCP tool table has two event tools, both read-only: no event write is an MCP tool', () => {
  assert.deepEqual(EVENT_MCP_TOOLS.map((t) => t.name).sort(), ['event_get', 'event_list']);
  assert.ok(EVENT_MCP_TOOLS.every((t) => t.annotations.readOnlyHint === true));
  assert.deepEqual(eventRestCall('event_get', { id: 9, project: 2 }), { method: 'GET', path: '/api/v1/events/9?project=2' });
  for (const name of ['event_save', 'event_set_status', 'event_duplicate']) assert.equal(eventRestCall(name, { event_id: 9, status: 'published' }), null, `${name} is not an MCP tool`);
  assert.equal(eventRestCall('nope', {}), null);
});
