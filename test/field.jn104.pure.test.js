// test/field.jn104.pure.test.js — no database. JobNimbus batch 1 (migration 104) helpers: statuses, days in status,
// column totals, billing columns, card fields, filters, journey steps and the jobs-org geocoder (Google / Nominatim, fetch mocked).
import { test } from 'node:test';
import assert from 'node:assert/strict';
const boards = await import('../src/field/boards.js');
const org = await import('../src/field/jobs-org.js');
const { STATUSES, JOURNEY_STEPS } = await import('../src/field/store.js');

test('the nine builtin statuses are the sheet statuses, in order, with their journey steps', () => {
  assert.deepEqual(boards.DEFAULT_STATUSES.map(s => s[0]), STATUSES);
  assert.deepEqual(Object.fromEntries(boards.DEFAULT_STATUSES.map(s => [s[0], s[3]])), {
    'Needs Bid': 'visit_scheduled', 'Bid Submitted': 'bid_sent', 'Sold': 'won', 'Scheduled': 'scheduled', 'In Progress': 'in_progress',
    'Completed': 'done', 'Invoiced': 'invoiced', 'Paid': 'paid', 'Canceled': 'lost',
  });
  assert.deepEqual(JOURNEY_STEPS, ['new_lead', 'visit_scheduled', 'bid_sent', 'won', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'lost']);
  for (const s of boards.DEFAULT_STATUSES) assert.ok(JOURNEY_STEPS.includes(s[3]) && boards.STATUS_KINDS.includes(s[1]));
});

test('journey step is required and must be a known key; kind and color are checked', () => {
  assert.throws(() => boards.journeyOf(''), /required/);
  assert.throws(() => boards.journeyOf('somewhere'), /must be one of/);
  assert.equal(boards.journeyOf('BID_SENT'), 'bid_sent');
  assert.equal(boards.journeyOf('', { required: false }), null);
  assert.throws(() => boards.kindOf('maybe'), /Kind/);
  assert.equal(boards.colorOf('#ABCDEF'), '#abcdef');
  assert.equal(boards.colorOf(''), '');
  assert.throws(() => boards.colorOf('red'), /hex/);
  assert.equal(boards.slugOf('Permit Pending!'), 'permit_pending');
});

test('days in status floors whole days, never negative, null when unknown', () => {
  const now = new Date('2026-10-04T12:00:00Z');
  assert.equal(boards.daysInStatus(new Date('2026-10-01T13:00:00Z'), now), 2);
  assert.equal(boards.daysInStatus('2026-10-04T11:00:00Z', now), 0);
  assert.equal(boards.daysInStatus(new Date('2026-10-05T00:00:00Z'), now), 0);
  assert.equal(boards.daysInStatus(null, now), null);
  assert.equal(boards.daysInStatus('not a date', now), null);
});

test('column totals: count, price sum (unpriced count only) and outstanding A/R per column', () => {
  const cols = [{ status: 'Sold' }, { status: 'Paid' }, { status: 'Canceled' }];
  const jobs = [{ id: 1, status: 'Sold', price_cents: 100000 }, { id: 2, status: 'Sold', price_cents: null }, { id: 3, status: 'Paid', price_cents: 50000 }];
  const t = boards.columnTotals(cols, jobs, { 1: 25000, 3: 0 });
  assert.deepEqual(t.map(c => [c.status, c.count, c.price_cents, c.outstanding_cents]), [['Sold', 2, 100000, 25000], ['Paid', 1, 50000, 0], ['Canceled', 0, 0, 0]]);
  assert.deepEqual(boards.outstandingOf({ 1: { billed_cents: 1000, paid_cents: 400 }, 2: { billed_cents: 100, paid_cents: 300 } }), { 1: 600, 2: 0 });
});

test('billing column from A/R', () => {
  assert.equal(boards.billingColumnOf(undefined), 'not_invoiced');
  assert.equal(boards.billingColumnOf({ billed_cents: 1000, paid_cents: 0 }), 'invoiced');
  assert.equal(boards.billingColumnOf({ billed_cents: 1000, paid_cents: 400 }), 'partial');
  assert.equal(boards.billingColumnOf({ billed_cents: 1000, paid_cents: 1000 }), 'paid');
});

test('card fields keep known names in order and fall back to the default; filters keep known keys', () => {
  assert.deepEqual(boards.cardFieldsOf(['hours', 'nope', 'customer']), ['customer', 'hours']);
  assert.deepEqual(boards.cardFieldsOf('days,price'), ['price', 'days']);
  assert.deepEqual(boards.cardFieldsOf([]), boards.DEFAULT_CARD_FIELDS);
  assert.deepEqual(boards.filterOf({ type: 'Reroof', crew: ' ', evil: 'x', preset: 'billing' }), { type: 'Reroof', preset: 'billing' });
  assert.deepEqual(boards.filterOf({ preset: 'nope' }), {});
});

// Geocoder (jobs-org.js, 104 port): Google when GOOGLE_MAPS_API_KEY is set, Nominatim otherwise. fetch is mocked;
// the Nominatim path gets a fake clock so the 1 req/s queue does not slow the test.
const withKey = async (key, fn) => {
  const saved = process.env.GOOGLE_MAPS_API_KEY;
  if (key == null) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = key;
  try { return await fn(); } finally { if (saved === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = saved; }
};
const reply = (body, status = 200) => { const f = async (url, init) => { f.url = url; f.init = init; return { ok: status < 400, status, json: async () => body }; }; return f; };
const fast = { now: () => 0, sleep: async () => {} };

test('geocodeAddress with a Google key: hit, zero results, refusal, http error', async () => {
  await withKey('test-key', async () => {
    assert.equal(org.geocodeProvider(), 'google');
    const hit = reply({ status: 'OK', results: [{ formatted_address: 'Testville', geometry: { location: { lat: 37.1234567, lng: -84.7654321 }, location_type: 'ROOFTOP' } }] }); // r11 BUG-056: precision rides along
    assert.deepEqual(await org.geocodeAddress('1 Test Way', { fetcher: hit }), { lat: 37.123457, lng: -84.765432, precision: 'rooftop' });
    assert.match(hit.url, /^https:\/\/maps\.googleapis\.com\/maps\/api\/geocode\/json\?/);
    assert.match(hit.url, /address=1\+Test\+Way/); assert.match(hit.url, /key=test-key/);
    assert.equal(await org.geocodeAddress('x', { fetcher: reply({ status: 'ZERO_RESULTS', results: [] }) }), null);
    await assert.rejects(org.geocodeAddress('x', { fetcher: reply({ status: 'REQUEST_DENIED', results: [] }) }), /REQUEST_DENIED/);
    await assert.rejects(org.geocodeAddress('x', { fetcher: reply({}, 500) }), /answered 500/);
    assert.equal(await org.geocodeAddress('x', { fetcher: reply({ status: 'OK', results: [{ geometry: { location: { lat: 'a', lng: 2 } } }] }) }), null);
  });
});

test('geocodeAddress without a key falls back to Nominatim with its user agent; errors throw', async () => {
  await withKey(null, async () => {
    assert.equal(org.geocodeProvider(), 'nominatim');
    const hit = reply([{ lat: '37.5', lon: '-84.25' }]);
    assert.deepEqual(await org.geocodeAddress('1 Test Way', { fetcher: hit, ...fast }), { lat: 37.5, lng: -84.25, precision: 'approximate' });
    assert.match(hit.url, /^https:\/\/nominatim\.openstreetmap\.org\/search\?/);
    assert.ok(hit.init.headers['User-Agent']);
    assert.equal(await org.geocodeAddress('x', { fetcher: reply([]), ...fast }), null);
    await assert.rejects(org.geocodeAddress('y', { fetcher: reply([], 503), ...fast }), /Nominatim answered 503/);
    await assert.rejects(org.geocodeAddress('z', { fetcher: async () => { throw new Error('down'); }, ...fast }), /down/);
  });
});

test('Nominatim answers are cached per normalized address; errors are not cached', async () => {
  await withKey(null, async () => {
    org.clearGeocodeCache();
    let calls = 0;
    const counting = async () => { calls++; return { ok: true, status: 200, json: async () => [{ lat: '38', lon: '-84.5' }] }; };
    assert.deepEqual(await org.geocodeAddress('5 Cache  Rd', { fetcher: counting, ...fast }), { lat: 38, lng: -84.5, precision: 'approximate' });
    assert.deepEqual(await org.geocodeAddress(' 5 cache rd ', { fetcher: counting, ...fast }), { lat: 38, lng: -84.5, precision: 'approximate' });
    assert.equal(calls, 1, 'the second lookup of the same address comes from the cache');
    await assert.rejects(org.geocodeAddress('6 Err Rd', { fetcher: reply([], 500), ...fast }), /500/);
    assert.deepEqual(await org.geocodeAddress('6 Err Rd', { fetcher: counting, ...fast }), { lat: 38, lng: -84.5, precision: 'approximate' });
    assert.equal(calls, 2, 'a failed lookup is retried, not cached');
    org.clearGeocodeCache();
  });
});

test('a Google key switches geocoding on by default; GEOCODE_ENABLED=0 still turns it off', async () => {
  const saved = process.env.GEOCODE_ENABLED;
  delete process.env.GEOCODE_ENABLED;
  await withKey('test-key', async () => {
    assert.equal(org.geocodeProvider(), 'google');
    assert.equal(org.geocodeEnabled(), true);
    process.env.GEOCODE_ENABLED = '0'; assert.equal(org.geocodeEnabled(), false);
    delete process.env.GEOCODE_ENABLED;
  });
  await withKey(null, async () => { assert.equal(org.geocodeEnabled(), false, 'without a key Nominatim stays opt-in'); });
  if (saved === undefined) delete process.env.GEOCODE_ENABLED; else process.env.GEOCODE_ENABLED = saved;
});

test('geocodeJob is exported and the store only geocodes when the feature is on', () => {
  assert.equal(typeof org.geocodeJob, 'function');
  const saved = process.env.GEOCODE_ENABLED;
  delete process.env.GEOCODE_ENABLED; assert.equal(org.geocodeEnabled(), false);
  process.env.GEOCODE_ENABLED = '1'; assert.equal(org.geocodeEnabled(), true);
  if (saved === undefined) delete process.env.GEOCODE_ENABLED; else process.env.GEOCODE_ENABLED = saved;
});
