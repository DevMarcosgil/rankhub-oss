import { test } from 'node:test';
import assert from 'node:assert/strict';
const { parseHoverSummarized, buildHoverMeasure } = await import('../src/field/hover-import.js');

const SAMPLE = {
  roof: {
    roof_facets: { area: 3520, total: 23, length: null },
    ridges_hips: { area: null, total: 21, length: 250.25 },
    valleys: { area: null, total: 10, length: 140.33 },
    rakes: { area: null, total: 16, length: 96.67 },
    gutters_eaves: { area: null, total: 24, length: 220.5 },
    flashing: { area: null, total: 8, length: 16.92 },
    step_flashing: { area: null, total: 3, length: 9.25 },
    pitch: [
      { roof_pitch: '8/12', area: 3185, percentage: 90.48 },
      { roof_pitch: '6/12', area: 320, percentage: 9.09 },
      { roof_pitch: '4/12', area: 15, percentage: 0.43 },
    ],
  },
  area: { total: { siding: 2892, other: 562 } },
};

test('published summarized sample', () => {
  const built = buildHoverMeasure(parseHoverSummarized(JSON.stringify(SAMPLE)), { filename: 'sample.json' });
  const t = built.totals;
  assert.equal(t.area_sqft, 3520);
  assert.equal(t.squares, 35.2);
  assert.equal(t.eave_ft, 220.5);
  assert.equal(t.rake_ft, 96.67);
  assert.equal(t.valley_ft, 140.33);
  assert.equal(t.step_ft, 9.25);
  assert.equal(t.ridge_ft, 0);
  assert.equal(t.hip_ft, 0);
  assert.equal(t.wall_ft, 0);
  assert.equal(t.ridges_hips_ft, 250.25);
  assert.equal(t.flashing_ft, 16.92);
  assert.equal(t.predominant_pitch, '8/12');
  assert.deepEqual(t.by_pitch.map(r => r.pitch), [4, 6, 8]);
  assert.equal(built.facets.length, 0);
  assert.equal(built.edges.length, 0);
  assert.equal(built.waste_pct_recommended, null);
  assert.equal(built.meta.vendor, 'hover');
  assert.equal(built.meta.geometry, 'none');
  assert.equal(built.meta.walls.total.siding, 2892);
  assert.equal(built.meta.pitch_area_gap, 0);
});

test('refuses xml, empty, bad pitch, negative length', () => {
  const refuses = (raw, re) => assert.throws(() => parseHoverSummarized(raw), (e) => e.statusCode === 400 && re.test(e.message));
  refuses('<xml/>', /not an XML/);
  refuses('', /empty/);
  refuses('{}', /no roof/);
  refuses(JSON.stringify({ roof: { roof_facets: { area: 10 }, pitch: [{ roof_pitch: '30/12', area: 10 }] } }), /outside/);
  refuses(JSON.stringify({ roof: { roof_facets: { area: 10 }, rakes: { length: -1 } } }), /below 0/);
});

test('a missing length stays absent and is not stored as zero', () => {
  const built = buildHoverMeasure(parseHoverSummarized(JSON.stringify({ roof: { roof_facets: { area: 100 }, rakes: { length: null } } })));
  assert.equal(built.totals.rake_ft, null);
  assert.ok(built.meta.absent.includes('rake_ft'));
  assert.equal(built.totals.eave_ft, null);
  assert.equal(built.totals.area_pitched_sqft, 100);
});
