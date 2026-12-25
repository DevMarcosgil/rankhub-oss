// test/roofr.parity-closeout.pure.test.js
// Pure unit tests pinning the 3 Roofr parity bug fixes & calculations (no DB required).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WO_STATUSES,
  WO_STATUS_LABELS,
  shouldTransitionToViewed,
  canCrewRespond,
  canRescheduleWorkOrder,
  canCancelWorkOrder,
  isOpenWorkOrder,
} from '../src/field/roofr-work-order-lifecycle.js';
import {
  computeLegacyEstimateHash,
  computeCurrentEstimateHash,
  matchesPriorEstimateHash,
  formatEstimatorView,
  calculateMonthlyPaymentCents,
} from '../src/field/roofr-estimator-compat.js';
import {
  parseExplicitWallThickness,
  buildGlaHeadline,
} from '../src/field/roofr-exterior-gla.js';

test('work-order lifecycle: viewed is in all allowlists and legacy dispatched+viewed_at transitions cleanly', () => {
  assert.ok(WO_STATUSES.includes('viewed'));
  assert.equal(WO_STATUS_LABELS.dispatched, 'Sent');
  assert.equal(WO_STATUS_LABELS.viewed, 'Viewed');
  assert.equal(WO_STATUS_LABELS.declined, 'Rejected');
  assert.equal(WO_STATUS_LABELS.done, 'Completed');

  // Legacy dispatched row with pre-existing viewed_at MUST still transition to viewed
  assert.equal(shouldTransitionToViewed({ status: 'dispatched', viewed_at: '2026-11-01T12:00:00Z' }), true);
  assert.equal(shouldTransitionToViewed({ status: 'dispatched', viewed_at: null }), true);
  assert.equal(shouldTransitionToViewed({ status: 'viewed', viewed_at: '2026-11-01T12:00:00Z' }), false);

  // Crew approval, rescheduling, cancellation, and Concierge open-filter all include `viewed`
  assert.equal(canCrewRespond('dispatched'), true);
  assert.equal(canCrewRespond('viewed'), true);
  assert.equal(canCrewRespond('done'), false);

  assert.equal(canRescheduleWorkOrder('viewed'), true);
  assert.equal(canCancelWorkOrder('viewed'), true);
  assert.equal(isOpenWorkOrder('viewed'), true);
  assert.equal(isOpenWorkOrder('canceled'), false);
});

test('estimator compat: replay against pre-change legacy hash succeeds and legacy JSON omits extra keys', () => {
  const basePayload = {
    name: 'Alex Homeowner',
    email: 'alex@example.com',
    phone: '555-0100',
    address: '123 Main St, Beattyville KY',
    material: 'shingle',
    bandIn: 'medium',
    stories: '1',
    answers: [],
    typedAnswers: [],
    footprint: null,
    terms: true,
    sms: false,
  };

  const legacyHash = computeLegacyEstimateHash(basePayload);
  const currentHash = computeCurrentEstimateHash({
    ...basePayload,
    structures: [{ name: 'Building 1', pitch: 'medium', footprint: null }],
  });
  assert.notEqual(legacyHash, currentHash);

  // Replaying with mirrored single structure matches legacy receipt without 409
  assert.equal(
    matchesPriorEstimateHash(legacyHash, {
      ...basePayload,
      structures: [{ name: 'Building 1', pitch: 'medium', footprint: null }],
    }),
    true,
  );
  // Tampered payload still rejected
  assert.equal(
    matchesPriorEstimateHash(legacyHash, { ...basePayload, address: '999 Other St', structures: [] }),
    false,
  );

  // Legacy JSON response does not gain extra keys when unpriced
  const money = (c) => `$${(c / 100).toFixed(0)}`;
  const legacyJson = formatEstimatorView({ price: null, request_key: 'rk-1', chosen_material: null }, money, {
    includeRequestKeyWhenUnpriced: false,
  });
  assert.deepEqual(Object.keys(legacyJson).sort(), ['price', 'received']);

  // Financing calculation returns null when rate or term missing, exact amortized payment when provided
  assert.equal(calculateMonthlyPaymentCents(1200000, 120, null), null);
  assert.equal(calculateMonthlyPaymentCents(1200000, 0, 650), null);
  assert.equal(calculateMonthlyPaymentCents(1200000, 120, 0), 10000);
  const monthly = calculateMonthlyPaymentCents(1200000, 120, 650);
  assert.ok(monthly > 13500 && monthly < 13700, `expected ~$136.26/mo, got ${monthly}`);
});

test('exterior GLA: never invents an unsourced 6-inch wall default', () => {
  assert.equal(parseExplicitWallThickness(null), null);
  assert.equal(parseExplicitWallThickness(''), null);
  assert.equal(parseExplicitWallThickness(0), null);
  assert.equal(parseExplicitWallThickness('6'), 6);
  assert.throws(() => parseExplicitWallThickness(30), /between/i);

  const insideOnly = buildGlaHeadline(1800, { exteriorWallIn: null, computeExteriorSqFt: () => 1950 });
  assert.equal(insideOnly.headline_sqft, 1800);
  assert.equal(insideOnly.headline_basis, 'inside_walls');
  assert.equal(insideOnly.outside_sqft, null);
  assert.equal(insideOnly.exterior_wall_in, null);

  const explicit = buildGlaHeadline(1800, { exteriorWallIn: 6, computeExteriorSqFt: (w) => 1800 + w * 25 });
  assert.equal(explicit.headline_sqft, 1950);
  assert.equal(explicit.headline_basis, 'outside_walls');
  assert.equal(explicit.outside_sqft, 1950);
  assert.equal(explicit.exterior_wall_in, 6);
});
