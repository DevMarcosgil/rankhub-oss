import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeSourceReport } from '../src/seo/aiseo-source-report.js';

const input = { place:'Example County', start:'2026-09-01', end:'2026-09-30',
  source:'Approved aggregate report, September', reviewed:'1', limitations:'Published sample only' };
const run = (type, rows, extra = {}) => summarizeSourceReport({ ...input, type, rows, ...extra }, '2026-11-30');

test('aggregates occupancy with actual denominators and calculates rate over occupied nights', () => {
  const result = run('rental', 'Small cabins\t2\t4\t20000\nOther cabins\t8\t10\t120000');
  assert.equal(result.status, 'source-report-ready');
  assert.deepEqual(result.totals, [10, 14, 140000]);
  assert.match(result.copy, /71\.4% occupancy/);
  assert.match(result.copy, /\$140\.00 per booked night/);
  assert.doesNotMatch(result.copy, /65\.0% occupancy/);
  assert.match(run('rental','No bookings\t0\t10\t0').copy, /nightly rate unavailable/);
});

test('requires non-overlapping groups and valid denominators for materials and outcomes', () => {
  assert.match(run('materials', 'Shingle\t5\t20\nMetal\t0\t10').copy, /16\.7% callback rate/);
  for (const rows of [
    'Shingle\t2\t1', 'Shingle\t0\t0', 'Shingle\t1\t2\nshingle\t1\t2', 'Shingle\t1.0\t2',
  ]) {
    assert.equal(run('materials', rows).status, 'source-report-gaps');
  }
  assert.equal(run('outcomes', 'Math\t5\t10', { limitations:'' }).status, 'source-report-gaps');
  assert.equal(run('outcomes', 'Math\t5\t10', { end:'2026-12-01' }).status, 'source-report-gaps');
});

test('keeps separate count and median outputs scoped to the source report', () => {
  assert.match(run('permits','Reshingle\t5\nMetal\t0').copy, /5 permits/);
  assert.match(run('housing','Townhouses\t4\t21000000\nDetached\t11\t28900000').copy, /\$289,000\.00 median/);
  assert.doesNotMatch(run('housing','Townhouses\t4\t21000000\nDetached\t11\t28900000').copy, /^Combined:/im);
  assert.match(run('claims','Files with photo evidence\t2\t8').copy, /25\.0% recorded approvals/);
});
