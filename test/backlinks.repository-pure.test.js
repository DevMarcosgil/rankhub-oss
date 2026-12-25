// Link repository pure helpers: history aggregation, category-path parsing, seed extraction. No DB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyFromRows, competitorSeeds, OWN_SEED_DOMAINS } from '../src/backlinks/repository.js';
import { topCategoryPath } from '../src/backlinks/categories.js';

test('historyFromRows: new by first_seen month, lost by confirmation month, refdomains counted once per month', () => {
  const rows = [
    { source_domain: 'a.org', status: 'live', first_seen: '2026-10-03 10:00:00', last_checked: '2026-11-02 10:00:00' },
    { source_domain: 'a.org', status: 'live', first_seen: '2026-10-20 10:00:00', last_checked: '2026-11-02 10:00:00' },
    { source_domain: 'b.org', status: 'lost', first_seen: '2026-10-05 10:00:00', last_checked: '2026-11-15 10:00:00' },
    { source_domain: 'c.org', status: 'unverified', first_seen: null, last_checked: null },
  ];
  const s = historyFromRows(rows);
  assert.deepEqual(s, [
    { month: '2026-10', newLinks: 3, lostLinks: 0, newRefdomains: 2 },
    { month: '2026-11', newLinks: 0, lostLinks: 1, newRefdomains: 0 },
  ]);
});

test('topCategoryPath: first item path or null', () => {
  assert.deepEqual(topCategoryPath({ result: [{ items: [{ categories: [123, 456] }] }] }), ['123', '456']);
  assert.equal(topCategoryPath({ result: [{ items: [] }] }), null);
  assert.equal(topCategoryPath({}), null);
});

test('competitorSeeds: flattens the research file; own seeds are the six company domains', () => {
  const data = { verticals: { roofing: { competitors: { 'RivalRoof.com': { name: 'Rival Roof', refdomains: ['gaf.com'] } } } } };
  assert.deepEqual(competitorSeeds(data), [{ domain: 'rivalroof.com', label: 'Rival Roof', vertical: 'roofing', refdomains: ['gaf.com'] }]);
  assert.deepEqual(competitorSeeds(null), []);
  for (const d of ['acmeroofing.example', 'acmerepair.example', 'acmefacilities.example', 'acmelistings.example', 'acmelistings.example']) {
    assert.ok(OWN_SEED_DOMAINS.includes(d), `${d} is a seed`);
  }
});
