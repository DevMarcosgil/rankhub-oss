// test/lead-builder.pure.test.js — Lead Builder engine (pure: adapters are
// injected stubs; no network, no database). Written failing-first against
// the Dec 22, 2026 brief before src/lead-builder/engine.js existed.
//
// The hostile cases are the point of this suite:
//   - the cost cap is a HARD stop — the run dies at the cap, mid-list if
//     needed, and never charges past it;
//   - the people layer with no provider configured returns the literal
//     string 'missing' for every person field — a fabricated email or
//     phone anywhere in the output fails the suite;
//   - dedupe drops repeats inside the run AND records that already exist
//     in the CRM;
//   - the quote is computed from the adapter catalog BEFORE any fetch.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MICRO_PER_DOLLAR, dollarsToMicro, ADAPTERS, adapterById,
  parseBrief, buildSpec, quoteRun, ratingBand, reviewBand,
  segmentRecord, dedupeKey, createLedger, runPipeline, peopleFor,
  canonicalLocationName, parseCityState,
} from '../src/lead-builder/engine.js';
import { taskFor } from '../src/lead-builder/dataforseo.js';

// Fixture shaped like the dry-run market (accountants, Lexington KY,
// Dec 22 2026): 100 real listings came back for one $0.002 Maps call.
// Fields mirror the normalizer's input (DataForSEO Maps item shape).
const ACCT = (i, over = {}) => ({
  title: `Accountant ${i} PLLC`,
  phone: `+1 859-555-${String(1000 + i)}`,
  website: 'https://example${i}.com'.replace('${i}', i),
  address: `${100 + i} Main St, Lexington, KY`,
  rating: { value: 4.7, votes_count: 12 },
  place_id: `place-${i}`,
  ...over,
});

const SPEC = buildSpec({
  category: 'accountants',
  geoLabel: 'Lexington, KY',
  locationName: 'Lexington,Kentucky,United States',
  capUsd: 10,
  roles: ['owner', 'office manager'],
}).spec;

test('adapter catalog: entries declare capability, billing unit and price; people adapter is present but unconfigured', () => {
  const maps = adapterById('dataforseo-maps-serp');
  assert.equal(maps.capabilities.includes('business_search'), true);
  assert.equal(['per_success', 'per_call', 'per_result'].includes(maps.billingUnit), true);
  assert.equal(maps.unitPriceMicro > 0, true);
  const listings = adapterById('dataforseo-business-listings');
  assert.equal(listings.capabilities.includes('business_search'), true);
  const people = adapterById('people-treg-shaped');
  assert.deepEqual(people.capabilities.sort(), ['email_find', 'people_search', 'phone_find']);
  assert.equal(people.configured, false, 'no people provider is configured in this pass — the stub must say so');
  assert.equal(ADAPTERS.every((a) => Number.isInteger(a.unitPriceMicro)), true, 'prices are integer micro-dollars');
});

test('brief parsing: fills what it confidently can, names the rest as missing — never guesses', () => {
  const { spec, missing } = buildSpec({ brief: 'Every accountant in Lexington, KY with no website, $10 cap' });
  assert.equal(spec.category, 'accountants');
  assert.equal(spec.geo.label, 'Lexington, KY');
  assert.equal(spec.capMicro, 10 * MICRO_PER_DOLLAR);
  assert.equal(missing.includes('location_name'), true, 'a DataForSEO location_name cannot be derived from a brief — it stays missing, not invented');
  const bare = buildSpec({ brief: 'some leads please' });
  assert.equal(bare.spec.category, null);
  assert.equal(bare.missing.includes('category'), true);
  assert.equal(bare.missing.includes('cap'), true, 'no cap in the brief and none passed = missing, never a default spend');
});

test('explicit params win over the brief, and the cap is required', () => {
  const { spec, missing } = buildSpec({ brief: 'plumbers in Austin, $5', category: 'accountants', capUsd: 10 });
  assert.equal(spec.category, 'accountants');
  assert.equal(spec.capMicro, dollarsToMicro(10));
  assert.equal(missing.includes('cap'), false);
});

test('quote: computed from the catalog before any fetch, and priced against the cap', () => {
  const q = quoteRun(SPEC, { expectedResults: 100 });
  assert.equal(q.lines.length >= 1, true);
  const mapsLine = q.lines.find((l) => l.adapterId === 'dataforseo-maps-serp');
  assert.equal(mapsLine.estMicro, adapterById('dataforseo-maps-serp').unitPriceMicro * mapsLine.calls);
  assert.equal(q.withinCap, q.estMicro <= SPEC.capMicro);
  const tiny = buildSpec({ category: 'accountants', locationName: 'Lexington,Kentucky,United States', capUsd: 0.001 }).spec;
  assert.equal(quoteRun(tiny, { expectedResults: 100 }).withinCap, false, 'a cap below one call must quote as over-cap, not silently proceed');
});

test('segmentation: website × rating × review bands tag every record', () => {
  assert.equal(ratingBand(null), 'unrated');
  assert.equal(ratingBand(3.9), 'low');
  assert.equal(ratingBand(4.2), 'mid');
  assert.equal(ratingBand(4.5), 'high');
  assert.equal(reviewBand(0), 'none');
  assert.equal(reviewBand(25), 'few');
  assert.equal(reviewBand(26), 'some');
  assert.equal(reviewBand(101), 'many');
  const noSite = segmentRecord({ name: 'A', website: '', rating: 4.7, reviews: 0 }, SPEC);
  assert.equal(noSite.segmentKey, 'no-website|high|none');
  assert.equal(noSite.tags.includes('no-website'), true);
  assert.equal(noSite.tags.includes('pitch:no-website'), true, 'the no-website segment is the pitch segment and is tagged as such');
  const withSite = segmentRecord({ name: 'B', website: 'https://b.com', rating: null, reviews: 130 }, SPEC);
  assert.equal(withSite.segmentKey, 'has-website|unrated|many');
});

test('ledger: charges accumulate and the cap is a hard stop, not a warning', () => {
  const ledger = createLedger(5000);
  assert.equal(ledger.charge(3000, 'call 1'), true);
  assert.equal(ledger.spentMicro, 3000);
  assert.equal(ledger.charge(2001, 'call 2'), false, 'a charge that would cross the cap is refused whole');
  assert.equal(ledger.spentMicro, 3000, 'a refused charge spends nothing');
  assert.equal(ledger.charge(2000, 'call 2'), true, 'a charge landing exactly on the cap is allowed');
  assert.equal(ledger.spentMicro, 5000);
  assert.equal(ledger.remainingMicro, 0);
});

test('people layer: with no provider configured every person field is the literal string missing', () => {
  const people = peopleFor({ name: 'Acme PLLC' }, SPEC);
  assert.deepEqual(people.map((p) => p.role), ['owner', 'office manager']);
  for (const p of people) {
    assert.equal(p.status, 'missing');
    assert.equal(p.name, 'missing');
    assert.equal(p.email, 'missing');
    assert.equal(p.mobile, 'missing');
  }
  const serialized = JSON.stringify(people);
  assert.equal(/[\w.+-]+@[\w-]+\.[\w.]+/.test(serialized), false, 'no email-shaped string may appear in unconfigured people output');
  assert.equal(/\+?1?[\s-]?\(?\d{3}\)?[\s-]\d{3}-\d{4}/.test(serialized.replace(/owner|office manager/g, '')), false, 'no phone-shaped string either');
});

test('pipeline: fetch → segment → dedupe → ledger, with the quote attached before the run', async () => {
  const pages = [
    { businesses: [ACCT(1), ACCT(2, { website: '' }), ACCT(2, { website: '' })], costMicro: 2000, hasMore: true },
    { businesses: [ACCT(3, { rating: { value: null, votes_count: 0 } })], costMicro: 2000, hasMore: false },
  ];
  let fetched = 0;
  const out = await runPipeline({
    spec: SPEC,
    fetchBusinesses: async () => pages[fetched++],
    lookupCrm: async () => false,
  });
  assert.equal(out.quote.estMicro > 0, true, 'the run carries its pre-run quote');
  assert.equal(out.fetched, 4);
  assert.equal(out.dupesInRun, 1, 'the repeated listing is dropped inside the run');
  assert.equal(out.records.length, 3);
  assert.equal(out.ledger.spentMicro, 4000);
  assert.equal(out.stoppedReason, 'exhausted');
  const noSite = out.records.find((r) => r.name === 'Accountant 2 PLLC');
  assert.equal(noSite.segmentKey.startsWith('no-website|'), true);
  assert.equal(noSite.outreachReady, false, 'every record ships NOT outreach-ready');
  assert.equal(out.records.every((r) => r.people.every((p) => p.email === 'missing')), true);
});

test('pipeline: CRM dedupe marks existing contacts and keeps them out of the push set', async () => {
  const out = await runPipeline({
    spec: SPEC,
    fetchBusinesses: async () => ({ businesses: [ACCT(1), ACCT(2)], costMicro: 2000, hasMore: false }),
    lookupCrm: async (rec) => rec.name === 'Accountant 1 PLLC',
  });
  assert.equal(out.dupesCrm, 1);
  assert.equal(out.records.find((r) => r.name === 'Accountant 1 PLLC').dedupeStatus, 'crm-existing');
  assert.equal(out.pushable.length, 1, 'only the genuinely new record is pushable');
  assert.equal(out.pushable[0].name, 'Accountant 2 PLLC');
});

test('pipeline: the cap stops the run mid-list — no further fetches, no charge past the cap', async () => {
  const tight = buildSpec({
    category: 'accountants', locationName: 'Lexington,Kentucky,United States', capUsd: 0.003, roles: [],
  }).spec; // cap 3000 micro; each page costs 2000 → exactly one page may run
  let fetches = 0;
  const out = await runPipeline({
    spec: tight,
    fetchBusinesses: async () => { fetches++; return { businesses: [ACCT(fetches)], costMicro: 2000, hasMore: true }; },
    lookupCrm: async () => false,
  });
  assert.equal(fetches, 1, 'the second page is never fetched once the next charge would cross the cap');
  assert.equal(out.stoppedReason, 'cap');
  assert.equal(out.ledger.spentMicro <= tight.capMicro, true);
});

test('dedupe key: phone wins, then place id, then name+address — formatting-insensitive', () => {
  const a = dedupeKey({ name: 'Acme', phone: '+1 (859) 555-0100', address: '1 Main St' });
  const b = dedupeKey({ name: 'Different Name', phone: '8595550100', address: 'Elsewhere' });
  assert.equal(a, b, 'the same phone in different formatting is the same business');
  const c = dedupeKey({ name: 'Acme', phone: '', placeId: 'place-9', address: '' });
  assert.equal(c, 'place:place-9');
});

test('location canonicalization: a short "City, ST" location_name becomes the DataForSEO canonical name (launch-day defect)', () => {
  // Campaigns 1 and 2 were stored with locationName "Lexington, KY" (passed
  // explicitly at create time, so the label-derived fill never ran) and every
  // run died at the provider: DataForSEO task 40501 Invalid Field
  // 'location_name' — the Maps SERP endpoint wants the canonical full name.
  assert.equal(canonicalLocationName('Lexington, KY'), 'Lexington,Kentucky,United States');
  assert.equal(canonicalLocationName('Lexington,Kentucky,United States'), 'Lexington,Kentucky,United States', 'already-canonical passes through');
  assert.equal(canonicalLocationName('Somewhere Unmapped'), 'Somewhere Unmapped', 'an unparseable name is passed through for the provider to judge, never invented');
  const { spec } = buildSpec({ category: 'property management company', geoLabel: 'Lexington, KY', locationName: 'Lexington, KY', capUsd: 25 });
  assert.equal(spec.geo.locationName, 'Lexington,Kentucky,United States', 'buildSpec stores the canonical name');
});

test('taskFor sends the canonical location_name even for a spec stored in short form', () => {
  // The stored-spec case: campaigns created before the fix keep their short
  // locationName in the database, so the task builder canonicalizes too.
  const stored = buildSpec({ category: 'accountants', geoLabel: 'Lexington, KY', locationName: 'Lexington,Kentucky,United States', capUsd: 10 }).spec;
  stored.geo.locationName = 'Lexington, KY';
  assert.equal(taskFor('dataforseo-maps-serp', stored).location_name, 'Lexington,Kentucky,United States');
  assert.equal(taskFor('dataforseo-business-listings', stored).location_name, 'Lexington,Kentucky,United States');
});

test('parseCityState: only unambiguous trailing "…, City, ST" / "…, City, ST ZIP" patterns parse', () => {
  assert.deepEqual(parseCityState('1200 Versailles Rd, Lexington, KY 40504'), { city: 'Lexington', state: 'KY' });
  assert.deepEqual(parseCityState('456 Oak Ave, Richmond, KY'), { city: 'Richmond', state: 'KY' });
  assert.deepEqual(parseCityState('789 Elm St, Mount Sterling, KY 40353'), { city: 'Mount Sterling', state: 'KY' });
  assert.deepEqual(parseCityState('1 Main St, Lexington, ky 40504'), { city: 'Lexington', state: 'KY' }, 'state code is upper-cased');
  assert.deepEqual(parseCityState('1 Main St, Lexington, KY 40504-1234'), { city: 'Lexington', state: 'KY' }, 'ZIP+4 parses');
  // Anything else is a guess and must come back null — never a partial fill.
  assert.equal(parseCityState('Lexington, Kentucky'), null, 'spelled-out state is not the trailing-code pattern');
  assert.equal(parseCityState('123 Main St, Lexington'), null, 'no state segment');
  assert.equal(parseCityState('Somewhere, XX 12345'), null, 'XX is not a US state code');
  assert.equal(parseCityState('123 Main St, Lexington, KY 4050'), null, 'a 4-digit ZIP breaks the pattern');
  assert.equal(parseCityState('1600 Amphitheatre Pkwy, Mountain View, CA 94043, USA'), null, 'a trailing country breaks the pattern');
  assert.equal(parseCityState('P.O. Box 12, KY'), null, 'no city segment');
  assert.equal(parseCityState(''), null);
  assert.equal(parseCityState(null), null);
  assert.equal(parseCityState(undefined), null);
});
