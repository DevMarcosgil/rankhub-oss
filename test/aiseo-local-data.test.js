import test from 'node:test';
import assert from 'node:assert/strict';
import { estimatePriceEvidence, PRICE_MINIMUM } from '../src/seo/aiseo-local-data.js';

const rows = [100_00, 150_00, 200_00, 250_00, 300_00]
  .map((cents, i) => ['ref-' + i, '2026-08-01', cents, 2].join('\t'));
const fields = {
  service: 'Synthetic sample', city: 'Test City', unit: 'square', start: '2026-07-01',
  end: '2026-09-30', source: 'Approved deidentified Q3 estimate export', reviewed: '1',
};
const run = (overrides = {}) => estimatePriceEvidence(
  { ...fields, observations: rows.join('\n'), quantity: '3', ...overrides }, '2026-11-30',
);

test('reports the dated median, middle half and scaled range from unique observations', () => {
  const result = run();
  assert.equal(result.status, 'price-ready');
  assert.deepEqual(result.summary, { count: 5, low: 7500, typical: 10000, high: 12500 });
  assert.deepEqual(result.scaled, { low: 22500, typical: 30000, high: 37500 });
  assert.match(result.copy, /5 estimates/);
  assert.match(result.copy, /nearest-rank/);
  assert.doesNotMatch(result.copy, /ref-0/);
});

test('deduplicates no identifiers silently, requires sample floor and checks the declared period', () => {
  assert.equal(PRICE_MINIMUM, 5);
  for (const override of [
    { observations: rows.slice(0, 4).join('\n') },
    { observations: [...rows, rows[0]].join('\n') },
    { observations: rows.join('\n').replace('2026-08-01', '2026-06-01') },
    { observations: rows.join('\n').replace('2026-08-01', '2026-08-41') },
    { observations: rows.join('\n').replace('10000', '1e4') },
    { observations: rows.join('\n').replace('\t2', '\t0') },
    { observations: rows.join('\n').replace('\t2', '\t0.0001') },
    { end: '2026-12-31' }, { reviewed: '' },
  ]) {
    const result = run(override);
    assert.equal(result.status, 'price-gaps');
    assert.equal(result.copy, '');
    assert.ok(result.issues.length);
  }
});

test('retains source ranges without a quantity and rejects invalid calculator input', () => {
  assert.equal(run({ quantity: '' }).scaled, null);
  assert.equal(run({ quantity: '2.5' }).scaled.typical, 25000);
  assert.equal(run({ quantity: '2e2' }).status, 'price-gaps');
  assert.equal(run({ quantity: '100001' }).status, 'price-gaps');
});
