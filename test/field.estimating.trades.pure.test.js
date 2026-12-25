// Labor from hours: a pure function. A missing rate or hours is null, never 0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laborFromHours, laborOffer } from '../src/field/estimating-math.js';

test('laborFromHours is null when the rate or the hours are missing, and whole cents when both are present', () => {
  assert.equal(laborFromHours(null, 4500), null);
  assert.equal(laborFromHours(undefined, 4500), null);
  assert.equal(laborFromHours('', 4500), null);
  assert.equal(laborFromHours(1.5, null), null);
  assert.equal(laborFromHours(1.5, undefined), null);
  assert.equal(laborFromHours(1.5, ''), null);
  assert.equal(laborFromHours('nope', 4500), null);
  assert.equal(laborFromHours(-1, 4500), null);
  assert.equal(laborFromHours(1.5, -1), null);
  assert.equal(laborFromHours(1.5, 4500), 6750);
  assert.equal(laborFromHours(0, 4500), 0); // a typed zero hours is a real zero; the offer layer hides it
  assert.equal(laborFromHours(2, 0), 0);
  assert.equal(laborFromHours(1.25, 3333), 4166); // 4166.25 rounds half up to 4166
});

test('laborOffer offers nothing when the rate is empty or zero, and nothing for the empty hours default', () => {
  assert.equal(laborOffer(0, { hourly_rate_cents: 4500 }), null);
  assert.equal(laborOffer(null, { hourly_rate_cents: 4500 }), null);
  assert.equal(laborOffer(1.5, null), null);
  assert.equal(laborOffer(1.5, { hourly_rate_cents: null }), null);
  assert.equal(laborOffer(1.5, {}), null);
  assert.equal(laborOffer(1.5, { hourly_rate_cents: '' }), null);
  assert.equal(laborOffer(2, { hourly_rate_cents: 0 }), null, 'a zero rate is not offered as $0');
  assert.deepEqual(laborOffer(1.5, { hourly_rate_cents: 4500 }), { state: 'ready', hours: 1.5, hourly_rate_cents: 4500, labor_cents: 6750 });
});

test('round 2: hours above 10,000, a rate above $10,000 an hour, negative and non-finite inputs give no labor price', () => {
  assert.equal(laborFromHours(10001, 4500), null);
  assert.equal(laborFromHours(1, 1000001), null);
  assert.equal(laborFromHours(-1, 4500), null);
  assert.equal(laborFromHours(Infinity, 4500), null);
  assert.equal(laborFromHours(1, NaN), null);
  assert.equal(laborFromHours(10000, 1000000), 10000000000, 'in-bounds inputs multiply; the server refuses the product over 2,000,000,000');
  assert.equal(laborOffer(10001, { hourly_rate_cents: 4500 }), null);
  assert.equal(laborOffer(1, { hourly_rate_cents: 1000001 }), null);
  assert.deepEqual(laborOffer(10000, { hourly_rate_cents: 1000000 }), { state: 'ready', hours: 10000, hourly_rate_cents: 1000000, labor_cents: 10000000000 });
});
