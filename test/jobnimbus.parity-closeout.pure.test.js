// test/jobnimbus.parity-closeout.pure.test.js
// Pure unit tests for JobNimbus parity closeout modules (no DB required).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rebalanceLinesToTargetTotal } from '../src/field/jn-override-total.js';
import { normalizeImageQualityPrefs } from '../src/field/jn-image-quality.js';
import { parseFieldVoiceCommand, routeAnalyticsQuestion } from '../src/field/jn-scout-voice.js';
import { buildEnterpriseRollup } from '../src/field/jn-enterprise-rollup.js';
import { normalizeMeasureInsurance } from '../src/field/jn-measure-insurance.js';

test('JN-072 override total price: rebalances unlocked lines in exact cents and preserves locked lines', () => {
  const res = rebalanceLinesToTargetTotal(
    [
      { id: 1, quantity: 10, unit_price_cents: 10000, locked: false }, // 100000
      { id: 2, quantity: 1, unit_price_cents: 50000, locked: false },  // 50000
      { id: 3, quantity: 1, unit_price_cents: 10000, locked: true },   // 10000 (locked)
    ],
    190000,
  );
  assert.equal(res.previous_total_cents, 160000);
  assert.equal(res.target_total_cents, 190000);
  assert.equal(res.lines[2].total_cents, 10000, 'locked line stays untouched');
  const sum = res.lines.reduce((s, l) => s + l.total_cents, 0);
  assert.equal(sum, 190000, 'rebalanced sum matches target total to the exact cent');
  assert.equal(res.rebalanced_count, 2);

  assert.throws(() => rebalanceLinesToTargetTotal([{ id: 1, quantity: 1, unit_price_cents: 5000, locked: true }], 4000), /No unlocked/i);
});

test('JN-140 image quality: normalizes presets and rejects unknown presets', () => {
  const high = normalizeImageQualityPrefs({ preset: 'high' });
  assert.equal(high.max_dimension_px, 2560);
  assert.equal(high.jpeg_quality, 85);
  assert.equal(high.strip_gps_on_share, true);

  const compact = normalizeImageQualityPrefs({ preset: 'compact', strip_gps_on_share: false });
  assert.equal(compact.max_dimension_px, 1280);
  assert.equal(compact.strip_gps_on_share, false);

  assert.throws(() => normalizeImageQualityPrefs({ preset: 'ultra_hd' }), /preset/i);
});

test('JN-170 Scout voice & Analytics AI: parses field commands safely and routes analytics questions', () => {
  const move = parseFieldVoiceCommand('Move job #1042 to Scheduled.');
  assert.equal(move.recognized, true);
  assert.equal(move.action, 'move_job_status');
  assert.equal(move.job_id, 1042);
  assert.equal(move.target_status, 'Scheduled');
  assert.equal(move.requires_confirmation, true);

  const note = parseFieldVoiceCommand('Add note to job 88: Homeowner approved ridge vent upgrade');
  assert.equal(note.recognized, true);
  assert.equal(note.action, 'add_job_note');
  assert.equal(note.job_id, 88);

  const task = parseFieldVoiceCommand('Create task for job 55: Order 3 bundles of starter strip');
  assert.equal(task.recognized, true);
  assert.equal(task.action, 'create_job_task');
  assert.equal(task.job_id, 55);

  assert.equal(routeAnalyticsQuestion('Show me unpaid invoices and A/R aging').dashboard.key, 'ar');
  assert.equal(routeAnalyticsQuestion('What is our gross profit margin?').dashboard.key, 'profit');
  assert.equal(routeAnalyticsQuestion('Which jobs are stuck in a stage?').dashboard.key, 'workflow');
});

test('JN-271 Enterprise roll-up: enforces money.view and aggregates multi-location totals', () => {
  assert.throws(() => buildEnterpriseRollup([], { canViewMoney: false }), /money\.view/i);

  const out = buildEnterpriseRollup(
    [
      { id: 1, name: 'Lexington', jobs_count: 10, sold_revenue_cents: 1000000, open_ar_cents: 200000, actual_cost_cents: 650000 },
      { id: 2, name: 'Richmond', jobs_count: 5, sold_revenue_cents: 500000, open_ar_cents: 50000, actual_cost_cents: 350000 },
    ],
    { canViewMoney: true },
  );
  assert.equal(out.totals.jobs_count, 15);
  assert.equal(out.totals.sold_revenue_cents, 1500000);
  assert.equal(out.totals.gross_profit_cents, 500000);
  assert.equal(out.totals.gross_margin_pct, 33.3);
});

test('JN-287 measure insurance: normalizes carrier, claim #, date of loss, and adjuster fields', () => {
  const clean = normalizeMeasureInsurance({
    carrier_name: 'State Farm',
    claim_number: 'CLM-9912',
    date_of_loss: '2026-06-14',
    adjuster_name: 'Jordan Lee',
  });
  assert.equal(clean.has_any, true);
  assert.equal(clean.date_of_loss, '2026-06-14');

  const empty = normalizeMeasureInsurance({ date_of_loss: 'not-a-date' });
  assert.equal(empty.has_any, false);
  assert.equal(empty.date_of_loss, null);
});
