// Merch Wave 1: pure pricing/inventory math (plan §25 markup/margin, §14 weighted-average
// valuation, §39 GMROI). No database — these functions are the formulas every screen shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dollarsToCents, markupPct, marginPct, weightedAvgCostCents, gmroi, qtyInt } from '../src/merch/core.js';

test('dollarsToCents parses form dollars without float drift and rejects junk', () => {
  assert.equal(dollarsToCents('49.50'), 4950);
  assert.equal(dollarsToCents('49'), 4900);
  assert.equal(dollarsToCents('$0.99'), 99);
  assert.equal(dollarsToCents(' 7.5 '), 750);
  assert.throws(() => dollarsToCents(''), { statusCode: 400 });
  assert.throws(() => dollarsToCents('abc'), { statusCode: 400 });
  assert.throws(() => dollarsToCents('1.005'), { statusCode: 400 });
  assert.throws(() => dollarsToCents('-3'), { statusCode: 400 });
});

test('markup and margin are different numbers and both are shown (§25)', () => {
  // cost $5.00, price $10.00: markup 100%, margin 50% — the classic confusion the plan forbids.
  assert.equal(markupPct(500, 1000), 100);
  assert.equal(marginPct(500, 1000), 50);
  assert.equal(markupPct(600, 900), 50);
  assert.equal(marginPct(600, 900), 33.33);
  assert.equal(markupPct(0, 1000), null); // cost unknown: markup is n/a, never invented
  assert.equal(marginPct(500, 0), null); // no price yet: margin is n/a
  assert.equal(marginPct(0, 1000), 100);
});

test('weightedAvgCostCents blends receipts into one average cost (§14 default valuation)', () => {
  assert.equal(weightedAvgCostCents(0, 0, 5, 601), 601); // first receipt sets the cost
  assert.equal(weightedAvgCostCents(10, 500, 10, 700), 600); // (10*500 + 10*700) / 20
  assert.equal(weightedAvgCostCents(20, 600, 5, 601), 600); // 15005/25 = 600.2 -> 600
  assert.equal(weightedAvgCostCents(3, 333, 1, 334), 333); // 1333/4 = 333.25 -> 333
  assert.throws(() => weightedAvgCostCents(10, 500, 0, 700), { statusCode: 400 });
  assert.throws(() => weightedAvgCostCents(-1, 500, 5, 700), { statusCode: 400 });
});

test('gmroi is margin dollars over average inventory at cost (§39)', () => {
  assert.equal(gmroi(2000, 3000), 0.67); // $20 margin on $30 of stock
  assert.equal(gmroi(27000, 12000), 2.25); // the plan's worked example
  assert.equal(gmroi(0, 3000), 0);
  assert.equal(gmroi(1500, 0), null); // no stock carried: GMROI is n/a, not infinity
});

test('qtyInt accepts whole units only', () => {
  assert.equal(qtyInt('3'), 3);
  assert.equal(qtyInt(12), 12);
  assert.equal(qtyInt('0', { min: 0 }), 0);
  assert.throws(() => qtyInt('3.5'), { statusCode: 400 });
  assert.throws(() => qtyInt('-1'), { statusCode: 400 });
  assert.throws(() => qtyInt('0'), { statusCode: 400 }); // default min is 1
  assert.throws(() => qtyInt(''), { statusCode: 400 });
});
