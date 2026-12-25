import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultOwnerSettings,
  validateOwnerSettingsUpdate,
  scanCopyForPlaceholders,
  evaluateOwnerReadiness,
  createInitialFlagMatrix,
  transitionDarkFlag,
} from '../src/launch/owner-gates.js';

test('W3-01: Default owner settings keep all 4 Proposal Cover fields strictly NULL (zero invented defaults)', () => {
  const defaults = createDefaultOwnerSettings({ workspace_id: 1, project_id: 22 });
  assert.equal(defaults.target_margin_bps, null);
  assert.equal(defaults.payment_terms_text, null);
  assert.equal(defaults.default_labor_rate_cents, null);
  assert.equal(defaults.show_line_item_prices, null);
  assert.equal(defaults.placeholder_wording_resolved, false);
  assert.equal(evaluateOwnerReadiness(defaults).ready, false);
});

test('W3-02: Rejects [NEEDS YOUR WORDING] placeholders in payment terms and copy scan', () => {
  assert.throws(
    () => validateOwnerSettingsUpdate({ payment_terms_text: '50% due on signing [NEEDS YOUR WORDING]' }),
    /unresolved_placeholder_wording/
  );
  const scan = scanCopyForPlaceholders({
    coverIntro: 'Insured · (555) 010-0100',
    terms: 'Net 15 [NEEDS YOUR WORDING]',
  });
  assert.equal(scan.ok, false);
  assert.deepEqual(scan.unresolvedKeys, ['terms']);
});

test('W3-03: Owner readiness turns true only when all 4 settings + placeholder resolution are explicitly set', () => {
  const valid = validateOwnerSettingsUpdate({
    target_margin_bps: 3500,
    payment_terms_text: '50% deposit, balance on completion',
    default_labor_rate_cents: 8500,
    show_line_item_prices: true,
    placeholder_wording_resolved: true,
  });
  assert.equal(evaluateOwnerReadiness(valid).ready, true);
});

test('W3-04: All 6 dark flags default OFF and refuse to enable without staging verification', () => {
  const flags = createInitialFlagMatrix({ workspace_id: 1, project_id: 22 });
  assert.equal(flags.length, 6);
  assert.ok(flags.every((f) => f.is_enabled === false && f.staging_verified === false));

  const jobber = flags.find((f) => f.flag_key === 'jobber_booking_hub');
  assert.throws(
    () => transitionDarkFlag(jobber, { enable: true, userId: 7 }),
    /staging_verification_required_for_jobber_booking_hub/
  );

  const verified = transitionDarkFlag(jobber, { stagingVerified: true, userId: 7, nowIso: '2026-12-10T12:00:00Z' });
  assert.equal(verified.staging_verified, true);
  assert.equal(verified.is_enabled, false);

  const enabled = transitionDarkFlag(verified, { enable: true, userId: 7, nowIso: '2026-12-10T12:05:00Z' });
  assert.equal(enabled.is_enabled, true);
  assert.equal(enabled.flipped_by_user_id, 7);
});
