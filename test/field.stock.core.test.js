// test/field.stock.core.test.js — Trucks & Stock pure math (migration 519). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TRANSFER_KINDS, qtyMilli, fmtQty, booksReasonFor, countAdjustment, restockLines, readParSeed, seedSku } from '../src/field/stock-core.js';

test('qtyMilli parses 3 decimals and refuses negatives and junk', () => {
  assert.equal(qtyMilli('1,250.5'), 1250500n); assert.equal(qtyMilli('0'), 0n);
  for (const bad of ['-1', 'abc', '1.2345', '']) assert.throws(() => qtyMilli(bad), /Quantity/);
});
test('fmtQty', () => { assert.equal(fmtQty(1500n), '1.5'); assert.equal(fmtQty(2000n), '2'); assert.equal(fmtQty(-250n), '-0.25'); });
test('booksReasonFor follows spec R2', () => {
  assert.equal(booksReasonFor('restock', { fromLocationId: null }), 'in');
  assert.equal(booksReasonFor('restock', { fromLocationId: 7 }), null);
  assert.equal(booksReasonFor('return', { fromLocationId: null }), null);
  assert.equal(booksReasonFor('to_job', {}), 'job'); assert.equal(booksReasonFor('shrink', {}), 'lost'); assert.equal(booksReasonFor('count', {}), null);
  assert.deepEqual(TRANSFER_KINDS, ['restock', 'to_job', 'return', 'count', 'shrink']);
});
test('countAdjustment: first count at a truck whose total already matches posts nothing', () => {
  // Books total 10, other locations hold 6, truck never counted, counted 4 → level delta 4, Books untouched.
  assert.deepEqual(countAdjustment(4000n, null, 10000n, 6000n), { delta: 4000n, booksReason: null, booksQty: 0n });
});
test('countAdjustment: a loss and a gain', () => {
  assert.deepEqual(countAdjustment(3000n, 4000n, 10000n, 6000n), { delta: -1000n, booksReason: 'lost', booksQty: 1000n });
  assert.deepEqual(countAdjustment(5000n, 4000n, 10000n, 6000n), { delta: 1000n, booksReason: 'in', booksQty: 1000n });
});
test('restockLines flags items with no count and never goes negative', () => {
  const out = restockLines([{ item_id: 1, target_milli: 2000n }, { item_id: 2, target_milli: 1000n }, { item_id: 3, target_milli: 1000n }], new Map([[1, 500n], [3, 5000n]]));
  assert.deepEqual(out[0], { item_id: 1, target_milli: 2000n, on_hand_milli: 500n, short_milli: 1500n, no_count: false });
  assert.deepEqual(out[1], { item_id: 2, target_milli: 1000n, on_hand_milli: null, short_milli: 0n, no_count: true });
  assert.equal(out[2].short_milli, 0n);
});
test('par seed has six groups, every item a unit and target 1, and skus are stable', () => {
  const s = readParSeed(); assert.equal(s.name, 'Standard repair truck'); assert.equal(s.groups.length, 6);
  assert.deepEqual(s.groups.map((g) => g.group), ['Sealants & Adhesives', 'Membranes & Patches', 'Fasteners', 'Shingles & Metal', 'Flashings & Accessories', 'Miscellaneous']);
  for (const g of s.groups) for (const i of g.items) { assert.ok(i.name && i.unit, JSON.stringify(i)); assert.equal(i.target, 1); assert.equal(i.price, undefined); }
  assert.equal(seedSku('Sealants & Adhesives', 3), 'TRK-S03'); assert.equal(seedSku('Miscellaneous', 12), 'TRK-M12');
});
