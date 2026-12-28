// G-07 Review velocity engine (pure): window math, the 4.5-star threshold rule and the job-personalized
// ask label. No database. The ask label follows the house rule: it names the job done, and a job with no
// description falls back to "a repair" — never "roof repair".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeVelocity, ratingAlertState, jobAskLabel, RATING_ALERT_THRESHOLD, MIN_REVIEWS_FOR_ALERT } from '../src/crm/review-velocity.js';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const d = (days) => NOW - days * 86400000;

test('computeVelocity counts the last 30 days against the 30 before, and asks against reviews', () => {
  const v = computeVelocity({
    now: NOW,
    reviews: [
      { rating: 5, at: d(1) }, { rating: 4, at: d(10) }, { rating: 5, at: d(29) },
      { rating: 3, at: d(31) }, { rating: 5, at: d(59) },
      { rating: 5, at: d(90) }, // outside both windows
    ],
    requests: [
      { at: d(2), status: 'drafted' }, { at: d(3), status: 'planned' }, { at: d(40), status: 'drafted' },
    ],
  });
  assert.equal(v.reviews30, 3);
  assert.equal(v.reviewsPrev30, 2);
  assert.equal(v.average30, 4.67);
  assert.equal(v.perWeek, 0.7); // 3 reviews / (30/7) weeks, one decimal
  assert.equal(v.asks30, 2);
  assert.equal(v.conversion30, 1.5); // 3 reviews from 2 asks in-window (reviews also arrive unasked)
});

test('computeVelocity with nothing in window is zeros and a null conversion, never NaN', () => {
  const v = computeVelocity({ now: NOW, reviews: [], requests: [] });
  assert.equal(v.reviews30, 0);
  assert.equal(v.average30, null);
  assert.equal(v.conversion30, null);
  assert.equal(v.perWeek, 0);
});

test('ratingAlertState fires only under the threshold with enough reviews to mean it', () => {
  assert.equal(RATING_ALERT_THRESHOLD, 4.5);
  assert.equal(ratingAlertState({ average: 4.49, total: MIN_REVIEWS_FOR_ALERT }).alert, true);
  assert.equal(ratingAlertState({ average: 4.5, total: 40 }).alert, false, 'at the threshold is not under it');
  assert.equal(ratingAlertState({ average: 3.0, total: MIN_REVIEWS_FOR_ALERT - 1 }).alert, false, 'too few reviews to judge');
  assert.equal(ratingAlertState({ average: null, total: 0 }).alert, false);
  const custom = ratingAlertState({ average: 4.2, total: 9, threshold: 4.0, minReviews: 5 });
  assert.equal(custom.alert, false, 'a workspace threshold of 4.0 is respected');
});

test('jobAskLabel names the job done and falls back to "a repair"', () => {
  assert.equal(jobAskLabel({ description: '  roof leak repair ' }), 'roof leak repair');
  assert.equal(jobAskLabel({ description: '' }), 'a repair');
  assert.equal(jobAskLabel({}), 'a repair');
  assert.equal(jobAskLabel(null), 'a repair');
  assert.doesNotMatch(jobAskLabel({ description: 'Roof Repair' }), /^roof repair$/i, 'a bare trade label is not a job description');
});
