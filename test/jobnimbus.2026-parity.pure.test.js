// test/jobnimbus.2026-parity.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rebalanceLinesToTarget } from '../src/field/jn-price-override.js';
import { normalizeUploadQuality } from '../src/field/jn-upload-quality.js';
import { validateLoanProgressDraw, summarizeJobLoan } from '../src/field/jn-loan-tracker.js';
import { buildBranchAnalyticsRollup } from '../src/field/jn-analytics-rollup.js';

test('JN-072 price override: rebalances unlocked lines with exact integer-cent sum and respects locked lines', () => {
  const lines = [
    { id: 1, name: 'Shingles', qty: 1, total_cents: 100000, locked: false },
    { id: 2, name: 'Labor', qty: 1, total_cents: 100000, locked: false },
    { id: 3, name: 'Permit', qty: 1, total_cents: 25000, locked: true },
  ];
  // Target $2,000.01 (200001 cents): Permit stays 25000, unlocked split 175001 -> 87501 + 87500
  const res = rebalanceLinesToTarget(lines, 200001);
  const sum = res.lines.reduce((s, l) => s + l.new_total_cents, 0);
  assert.equal(sum, 200001);
  assert.equal(res.lines[2].new_total_cents, 25000);
  assert.throws(() => rebalanceLinesToTarget(lines, 10000), /lower than the sum of locked/i);
});

test('JN-140 upload quality: resolves compact/balanced/high/original presets cleanly', () => {
  assert.equal(normalizeUploadQuality({ preset: 'compact' }).max_dimension_px, 1280);
  assert.equal(normalizeUploadQuality({ preset: 'original' }).jpeg_quality, 100);
  assert.equal(normalizeUploadQuality({ preset: 'unknown' }).preset, 'high');
});

test('JobNimbus Fall 2026 loan tracker: enforces 50% max progress draw and computes remaining balance', () => {
  const ok = validateLoanProgressDraw(1000000, 500000);
  assert.equal(ok.remaining_cents, 500000);
  assert.throws(() => validateLoanProgressDraw(1000000, 500001), /50%/);

  const summary = summarizeJobLoan({
    id: 1,
    field_job_id: 9,
    lender_name: 'GoodLeap',
    status: 'funded_progress',
    approved_cents: 1000000,
    progress_draw_cents: 400000,
    final_draw_cents: 0,
  });
  assert.equal(summary.total_funded_cents, 400000);
  assert.equal(summary.remaining_to_fund_cents, 600000);
});

test('JobNimbus Fall 2026 analytics roll-up: computes close rate, margin, stalled jobs, and branch totals', () => {
  const now = new Date('2026-12-05T12:00:00Z');
  const rollup = buildBranchAnalyticsRollup([
    {
      branch_id: 1,
      branch_name: 'Lexington',
      jobs: [
        { kind: 'won', price_cents: 1000000, cost_cents: 650000, outstanding_cents: 200000 },
        { kind: 'lost', price_cents: 800000, cost_cents: 0, outstanding_cents: 0 },
        { kind: 'open', price_cents: 500000, cost_cents: 0, outstanding_cents: 0, status_changed_at: '2026-11-10T12:00:00Z' },
      ],
    },
    {
      branch_id: 2,
      branch_name: 'Richmond',
      jobs: [
        { kind: 'won', price_cents: 2000000, cost_cents: 1200000, outstanding_cents: 0 },
      ],
    },
  ], { stallThresholdDays: 14, now });

  assert.equal(rollup.branches[0].close_rate_pct, 50);
  assert.equal(rollup.branches[0].stalled_jobs, 1);
  assert.equal(rollup.branches[0].gross_margin_pct, 35);
  assert.equal(rollup.totals.won_jobs, 2);
  assert.equal(rollup.totals.revenue_cents, 3000000);
  assert.equal(rollup.totals.gross_profit_cents, 1150000);
  assert.equal(rollup.totals.ar_outstanding_cents, 200000);
});
