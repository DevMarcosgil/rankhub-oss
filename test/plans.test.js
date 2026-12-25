import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers.js';
import { PLANS, canSpend, withinCap, planFor } from '../src/plans.js';

test('free and internal plans both have finite spending limits', () => {
  assert.equal(canSpend(PLANS.free, 0.5, 0.4).ok, true);
  const blocked = canSpend(PLANS.free, 0.99, 0.02);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /Monthly data cap/);
  assert.equal(canSpend(PLANS.internal, 1e6, 1e6).ok, false);
});

test('keyword and project caps', () => {
  assert.equal(withinCap(PLANS.free, 'keywords', 9).ok, true);
  assert.equal(withinCap(PLANS.free, 'keywords', 10).ok, false);
  assert.equal(withinCap(PLANS.pro, 'projects', 5).ok, false);
  assert.equal(withinCap(PLANS.agency, 'pages', 9999).ok, true);
});

test('unknown plan falls back to free', () => {
  assert.equal(planFor({ plan: 'nope' }).label, 'Free');
  assert.equal(planFor(null).label, 'Free');
});

// This fixture MUST fail if someone loosens the free cap by mistake.
test('guard: free cap is exactly $1 / 10 keywords / 1 project', () => {
  assert.equal(PLANS.free.dataUsdPerMonth, 1);
  assert.equal(PLANS.free.keywords, 10);
  assert.equal(PLANS.free.projects, 1);
});
