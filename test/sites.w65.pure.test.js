// test/sites.w65.pure.test.js — GHL parity W6.5 (native stores): the pure rules for bulk product edits, pickup and reviews.
// No database. The flags default off (config.crm.storeBulkEdit, storePickup, storeReviews).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import * as RW from '../src/sites/store-w65-rules.js';

test('the three W6.5 flags default off', () => {
  assert.equal(config.crm.storeBulkEdit, false);
  assert.equal(config.crm.storePickup, false);
  assert.equal(config.crm.storeReviews, false);
});

test('bulk grid fields: one row per product, by id, dollars to cents, stock only when typed', () => {
  const rows = RW.parseBulkRows({ p_12_price: '24.5', p_12_status: 'active', p_3_price: '$1,250.00', p_3_stock: '4', p_3_status: 'draft', site_id: '9', action: 'x' });
  assert.deepEqual(rows, [
    { id: 3, price_cents: 125000, stock: 4, status: 'draft' },
    { id: 12, price_cents: 2450, stock: null, status: 'active' },
  ]);
});

test('bulk grid refuses an empty grid, too many rows, a bad price, a bad stock and a status outside draft or active', () => {
  assert.throws(() => RW.parseBulkRows({ site_id: '1' }), /Nothing to save/);
  const many = {};
  for (let i = 1; i <= RW.BULK_MAX + 1; i += 1) many[`p_${i}_price`] = '1.00';
  assert.throws(() => RW.parseBulkRows(many), /Save up to 200 products/);
  assert.throws(() => RW.parseBulkRows({ p_1_price: 'twelve' }), /Price for product 1/);
  assert.throws(() => RW.parseBulkRows({ p_1_price: '1', p_1_stock: '-2' }), /Stock for product 1/);
  assert.throws(() => RW.parseBulkRows({ p_1_price: '1', p_1_status: 'archived' }), /Status for product 1/);
});

test('pickup: turned on needs an address; the charge is cents; a missing block reads as off', () => {
  assert.throws(() => RW.cleanPickup({ enabled: '1', address: '' }), /pickup address/);
  assert.deepEqual(RW.cleanPickup({ enabled: '1', address: '1 Main St', charge: '5.5' }), { enabled: 1, address: '1 Main St', instructions: '', charge_cents: 550 });
  assert.deepEqual(RW.cleanPickup({ address: '1 Main St' }), { enabled: 0, address: '1 Main St', instructions: '', charge_cents: 0 });
  assert.throws(() => RW.cleanPickup({ enabled: '1', address: '1 Main', charge: '-1' }), /Pickup charge/);
  assert.deepEqual(RW.pickupOf(undefined), RW.PICKUP_OFF);
  assert.deepEqual(RW.pickupOf({ pickup: { enabled: 1, address: 'A', charge_cents: 300 } }), { enabled: 1, address: 'A', instructions: '', charge_cents: 300 });
});

test('a review needs an order, a product, the order email, and 1 to 5 stars; the text is cleaned', () => {
  const ok = RW.cleanReview({ order_number: '42', product_id: '7', email: ' Dana@Example.com ', rating: '5', title: 'Nice', body: 'Good\nmug' });
  assert.equal(ok.order_id, 42); assert.equal(ok.product_id, 7); assert.equal(ok.email, 'dana@example.com'); assert.equal(ok.rating, 5);
  assert.throws(() => RW.cleanReview({ order_number: 'x', product_id: '7', email: 'a@b.co', rating: '5' }), (e) => e.message === RW.REVIEW_MISMATCH);
  assert.throws(() => RW.cleanReview({ order_number: '1', product_id: '7', email: 'a@b.co', rating: '6' }), /1 to 5 stars/);
  assert.throws(() => RW.cleanReview({ order_number: '1', product_id: '7', email: 'a@b.co', rating: '3.5' }), /1 to 5 stars/);
  assert.throws(() => RW.cleanReview({ order_number: '1', product_id: '7', email: 'not-an-email', rating: '3' }), (e) => e.message === RW.REVIEW_MISMATCH);
});

test('rating text reads plainly and never shows a float tail', () => {
  assert.equal(RW.ratingText(4.5, 2), '4.5 out of 5 from 2 reviews');
  assert.equal(RW.ratingText(4, 1), '4.0 out of 5 from 1 review');
  assert.equal(RW.ratingText(3.3333, 3), '3.3 out of 5 from 3 reviews');
});
