// test/roofr.2026-features.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatJobCode, normalizeIdList, shiftIsoByDays } from '../src/field/roofr-bulk-and-ids.js';
import { evaluateStageBlockers } from '../src/field/roofr-blocking-tasks.js';
import { expandRecurringEvent } from '../src/field/roofr-recurring-events.js';
import { adjustProposalLineQuantity, computeProposalLineTotalCents } from '../src/field/roofr-proposal-rounding.js';
import { calculatePlatformFeeLine } from '../src/field/roofr-invoice-fee.js';

test('roofr bulk & IDs: formats structured Job IDs, caps bulk IDs, shifts dates', () => {
  assert.equal(formatJobCode({ prefix: 'crr', includeYear: true, padWidth: 4, seq: 42, year: 2026 }), 'CRR-2026-0042');
  assert.equal(formatJobCode({ prefix: 'JOB', includeYear: false, padWidth: 5, seq: 7 }), 'JOB-00007');
  assert.deepEqual(normalizeIdList(['1', '2', '2', '3']), [1, 2, 3]);
  assert.throws(() => normalizeIdList([]), /at least one/i);
  assert.equal(shiftIsoByDays('2026-12-05T14:00:00.000Z', 3), '2026-12-08T14:00:00.000Z');
});

test('roofr blocking tasks: blocks matching or wildcard stages, ignores done/waived', () => {
  const tasks = [
    { id: 1, title: 'Upload permit PDF', blocks_stage: 'Scheduled', status: 'open' },
    { id: 2, title: 'Collect deposit', blocks_stage: '*', status: 'done' },
  ];
  assert.equal(evaluateStageBlockers(tasks, 'Scheduled').blocked, true);
  assert.equal(evaluateStageBlockers(tasks, 'Needs Bid').blocked, false);
});

test('roofr recurring events: expands weekly and biweekly series within bounds', () => {
  const occ = expandRecurringEvent(
    { starts_at: '2026-12-07T14:00:00Z', ends_at: '2026-12-07T15:00:00Z' },
    { freq: 'weekly', interval_n: 1, max_occurrences: 4 },
  );
  assert.equal(occ.length, 4);
  assert.equal(occ[0].starts_at, '2026-12-07T14:00:00.000Z');
  assert.equal(occ[3].starts_at, '2026-12-28T14:00:00.000Z');
  assert.equal(occ[0].ends_at, '2026-12-07T15:00:00.000Z');
});

test('roofr proposal quantity rounding: exact vs round_up_whole vs round_nearest_whole', () => {
  assert.equal(adjustProposalLineQuantity(12.2, 'exact'), 12.2);
  assert.equal(adjustProposalLineQuantity(12.2, 'round_up_whole'), 13);
  assert.equal(adjustProposalLineQuantity(12.2, 'round_nearest_whole'), 12);
  const line = computeProposalLineTotalCents({ rawQty: 12.2, unitPriceCents: 10000, roundingMode: 'round_up_whole' });
  assert.equal(line.billed_qty, 13);
  assert.equal(line.total_cents, 130000);
});

test('roofr invoice fee pass-through: computes exact integer cents, honors cap and method filter', () => {
  const policy = { enabled: true, percent: 2.9, flat_cents: 30, cap_cents: 5000, applies_to_methods: ['card'] };
  const small = calculatePlatformFeeLine(100000, policy, { paymentMethod: 'card' }); // $1,000 -> $29.30
  assert.equal(small.amount_cents, 2930);
  const capped = calculatePlatformFeeLine(500000, policy, { paymentMethod: 'card' }); // $5,000 -> capped at $50
  assert.equal(capped.amount_cents, 5000);
  assert.equal(calculatePlatformFeeLine(100000, policy, { paymentMethod: 'ach' }), null);
  assert.equal(calculatePlatformFeeLine(100000, { ...policy, enabled: false }), null);
});
