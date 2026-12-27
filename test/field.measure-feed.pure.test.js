// test/field.measure-feed.pure.test.js — G-11 measurement feed (pure half): provider registry + credential seam,
// vendor payload normalisation, vendor-measure → gate benchmark conversion, and the accuracy source label.
// No database, no network: the feed never calls a provider in this build; with no key configured it reports
// needs_config, and a configured key is never echoed back in any returned object.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const Feed = await import('../src/field/measurement-feed.js');
const Gate = await import('../src/field/measure-gate.js');

test('feedConfig: nothing configured by default; the missing env names are listed, never a key value', () => {
  const c = Feed.feedConfig({});
  assert.deepEqual(Object.keys(c.providers).sort(), ['eagleview', 'gaf', 'hover']);
  for (const p of Object.values(c.providers)) {
    assert.equal(p.configured, false);
    assert.equal(p.status, 'needs_config');
    assert.match(p.missing, /^MEASURE_FEED_[A-Z]+_API_KEY$/);
  }
  assert.equal(c.configured_count, 0);
});

test('feedConfig: a set key marks only that provider configured and the secret never appears in the output', () => {
  const secret = 'sk-test-SECRET-do-not-print';
  const c = Feed.feedConfig({ MEASURE_FEED_EAGLEVIEW_API_KEY: secret });
  assert.equal(c.providers.eagleview.configured, true);
  assert.equal(c.providers.eagleview.status, 'configured');
  assert.equal(c.providers.hover.configured, false);
  assert.equal(c.configured_count, 1);
  assert.ok(!JSON.stringify(c).includes(secret), 'the key value must never be returned');
  assert.throws(() => Feed.providerOf('roofr'), /Unknown measurement provider/);
});

test('normalizeVendorPayload: canonical JSON totals become gate-shaped totals', () => {
  const out = Feed.normalizeVendorPayload('eagleview', {
    order_id: 'EV-123',
    totals: { area_sqft: 2000, by_pitch: [{ pitch: 6, area_sqft: 2000 }], eave_ft: 120, ridge_ft: 40, facets: 2 },
  });
  assert.equal(out.provider, 'eagleview');
  assert.equal(out.external_order_id, 'EV-123');
  assert.equal(out.totals.area_sqft, 2000);
  assert.deepEqual(out.totals.by_pitch, [{ pitch: 6, area_sqft: 2000 }]);
  assert.equal(out.totals.eave_ft, 120);
  assert.throws(() => Feed.normalizeVendorPayload('eagleview', { totals: { area_sqft: 0 } }), /area_sqft/);
  assert.throws(() => Feed.normalizeVendorPayload('eagleview', 'not json at all {{{'), /not valid JSON|no totals/);
});

test('normalizeVendorPayload: a Hover summarized JSON payload reuses the existing Hover reader', () => {
  const hover = { roof: { roof_facets: { area: 1800, total: 4 }, pitch: [{ roof_pitch: '6/12', area: 1800 }], gutters_eaves: { length: 100 }, rakes: { length: 50 }, valleys: { length: 10 }, step_flashing: { length: 5 }, ridges_hips: { length: 60 }, flashing: { length: 8 } } };
  const out = Feed.normalizeVendorPayload('hover', hover);
  assert.equal(out.provider, 'hover');
  assert.equal(out.totals.area_sqft, 1800);
  assert.deepEqual(out.totals.by_pitch.map(b => [b.pitch, b.area_sqft]), [[6, 1800]]);
});

test('benchmarkFromVendorMeasure: totals + job pin become a benchmark parseBenchmarks accepts, lines mapped back', () => {
  const totals = { area_sqft: 2000, by_pitch: [{ pitch: 6, area_sqft: 2000 }], eave_ft: 120, rake_ft: 60, ridge_ft: 40, hip_ft: 0, valley_ft: 10, step_ft: 5, wall_ft: 8, transition_ft: 0, facets: 2 };
  const b = Feed.benchmarkFromVendorMeasure({ measureId: 77, source: 'import_hover', totals, job: { lat: 37.75, lng: -84.29 } });
  assert.equal(b.id, 'vendor-measure-77');
  const [parsed] = Gate.parseBenchmarks([b]);
  assert.equal(parsed.area_sqft, 2000);
  assert.deepEqual(parsed.by_pitch, { 6: 2000 });
  assert.equal(parsed.lines_ft.EAVE, 120);
  assert.equal(parsed.lines_ft.STEPFLASH, 5);
  assert.equal(parsed.faces, 2);
  assert.throws(() => Feed.benchmarkFromVendorMeasure({ measureId: 1, source: 'import_hover', totals, job: { lat: null, lng: null } }), /no job location/);
  assert.throws(() => Feed.benchmarkFromVendorMeasure({ measureId: 1, source: 'draw', totals, job: { lat: 1, lng: 2 } }), /not a vendor import/);
});

test('accuracySourceLabel: vendor imports are labeled vendor figures; verified says how it was verified', () => {
  assert.match(Feed.accuracySourceLabel({ source: 'import_eagleview', accuracy: 'unverified' }), /EagleView/);
  assert.match(Feed.accuracySourceLabel({ source: 'import_eagleview', accuracy: 'unverified' }), /not counted by the accuracy gate/);
  assert.match(Feed.accuracySourceLabel({ source: 'import_hover', accuracy: 'unverified' }), /Hover/);
  assert.match(Feed.accuracySourceLabel({ source: 'draw', accuracy: 'verified' }), /Verified/);
  assert.match(Feed.accuracySourceLabel({ source: 'draw', accuracy: 'unverified' }), /not yet verified/);
});
