import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MINI_APP_CATALOG,
  TRADE_DEFAULT_PAGES,
  buildShelfPages,
  addMiniAppToPage,
  removeMiniAppFromPage,
  moveMiniAppBetweenPages,
} from '../src/ros/app-shelf.js';

test('Roofer starter set builds 2 swipeable pages with verified D1 routes and honest draft flags', () => {
  const pages = buildShelfPages('roofing');
  assert.equal(pages.length, 2);
  assert.equal(pages[0].apps.length, 8);
  assert.equal(pages[1].apps.length, 4);

  const measure = pages[0].apps.find((a) => a.id === 'measure_roof');
  assert.equal(measure.href, '/field/plan?draft=1');
  assert.equal(measure.supports_loose_draft, true);

  const claim = pages[0].apps.find((a) => a.id === 'log_claim');
  assert.equal(claim.href, '/field/claim');
  assert.equal(claim.supports_loose_draft, false);
  assert.equal(claim.draft_gap, 'NO_SHIPPED_DRAFT_STATE_GAP');
});

test('App Shelf supports add, remove, and cross-page customization', () => {
  const start = TRADE_DEFAULT_PAGES.roofing;
  const moved = moveMiniAppBetweenPages(start, 1, 0, 'review_link');
  assert.ok(moved[0].includes('review_link'));
  assert.ok(!moved[1].includes('review_link'));

  const removed = removeMiniAppFromPage(moved, 0, 'review_link');
  assert.ok(!removed[0].includes('review_link'));

  const added = addMiniAppToPage(removed, 2, 'review_link');
  assert.deepEqual(added[2], ['review_link']);
  assert.throws(() => addMiniAppToPage(removed, 0, 'nonexistent_app'), /unknown_mini_app/);
  assert.ok(Object.keys(MINI_APP_CATALOG).length >= 12);
});
