// test/roofr.2026-features.pure.test.js
// Pure unit tests for the 5 remaining 2026 Roofr features (no DB required).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateStageBlockers } from '../src/field/roofr-blocking-tasks.js';
import { expandRecurrence } from '../src/field/roofr-recurring-events.js';
import { applyQuantityRounding, recalculateProposalLines } from '../src/field/roofr-proposal-rounding.js';
import { computePlatformFee } from '../src/field/roofr-platform-fee.js';
import { formatStructuredJobId, planBulkJobStageMove, planBulkCalendarShift } from '../src/field/roofr-bulk-actions.js';

test('blocking tasks: prevents stage advance while open blocking task exists', () => {
  const tasks = [
    { id: 1, title: 'Collect signed contract', status: 'open', is_blocking: true, blocks_stage_key: 'scheduled' },
    { id: 2, title: 'Order dumpster', status: 'done', completed_at: '2026-12-01T10:00:00Z', is_blocking: true, blocks_stage_key: '*' },
  ];
  const blocked = evaluateStageBlockers(tasks, 'scheduled');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.blockers.length, 1);
  assert.match(blocked.message, /Collect signed contract/);

  const otherStage = evaluateStageBlockers(tasks, 'bid_sent');
  assert.equal(otherStage.allowed, true);
});

test('recurring events: expands bounded weekly schedule and respects excluded dates', () => {
  const ev = { id: 7, title: 'Weekly safety huddle', starts_at: '2026-12-01T14:00:00.000Z', ends_at: '2026-12-01T15:00:00.000Z' };
  const rows = expandRecurrence(
    ev,
    { frequency: 'weekly', max_occurrences: 4, excluded_dates: ['2026-12-15'] },
    { rangeStart: '2026-12-01T00:00:00.000Z', rangeEnd: '2026-12-31T23:59:59.000Z' },
  );
  assert.deepEqual(rows.map((r) => r.occurrence_date), ['2026-12-01', '2026-12-08', '2026-12-22']);
});

test('proposal quantity rounding: rounds per line without mutating source_qty', () => {
  assert.equal(applyQuantityRounding(24.2, 'ceil_whole'), 25);
  assert.equal(applyQuantityRounding(24.2, 'nearest_whole'), 24);
  assert.equal(applyQuantityRounding(24.256, 'exact'), 24.26);

  const out = recalculateProposalLines([
    { id: 1, source_qty: 24.2, unit_price_cents: 10000, rounding_mode: 'ceil_whole' },
    { id: 2, source_qty: 2.5, unit_price_cents: 4000, rounding_mode: 'exact' },
  ]);
  assert.equal(out.lines[0].effective_qty, 25);
  assert.equal(out.lines[0].source_qty, 24.2);
  assert.equal(out.subtotal_cents, 260000);
});

test('platform fee: supports off, absorb, pass_through, cap, and build_in gross-up', () => {
  assert.equal(computePlatformFee(100000, { mode: 'off', rate_bp: 300 }).fee_cents, 0);
  assert.equal(computePlatformFee(100000, { mode: 'absorb', rate_bp: 300 }).fee_cents, 0);

  const pt = computePlatformFee(100000, { mode: 'pass_through', rate_bp: 290, flat_cents: 30 });
  assert.equal(pt.fee_cents, 2930);
  assert.equal(pt.total_cents, 102930);
  assert.equal(pt.line.is_platform_fee, true);

  const capped = computePlatformFee(1000000, { mode: 'pass_through', rate_bp: 300, cap_cents: 5000 });
  assert.equal(capped.fee_cents, 5000);

  const builtIn = computePlatformFee(100000, { mode: 'build_in', rate_bp: 300, flat_cents: 30 });
  assert.ok(builtIn.fee_cents > 3030, 'build_in gross-up covers fee on the fee');
});

test('bulk actions & structured job IDs: formats IDs, splits movable vs blocked jobs, shifts calendar events', () => {
  assert.equal(formatStructuredJobId({ prefix: 'crr', includeYear: true, year: 2026, sequenceNumber: 42 }), 'CRR-2026-0042');
  const blockers = new Map([[2, [{ id: 9, title: 'Permit', status: 'open', is_blocking: true, blocks_stage_key: '*' }]]]);
  const plan = planBulkJobStageMove([{ id: 1 }, { id: 2 }], 'scheduled', blockers);
  assert.deepEqual(plan.movable, [1]);
  assert.equal(plan.blocked.length, 1);
  assert.equal(plan.blocked[0].job_id, 2);

  const shifted = planBulkCalendarShift([{ id: 10, starts_at: '2026-12-05T14:00:00.000Z', ends_at: '2026-12-05T16:00:00.000Z' }], 2);
  assert.equal(shifted[0].starts_at, '2026-12-07T14:00:00.000Z');
});
