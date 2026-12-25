// App Shelf pages (2026-12-14): iPhone-style swipeable screens for the App Library.
// Pure model tests: default pages mirror today's Quick Actions grouping but are built
// only from app-registry apps whose route is the same real page the mini-app opened;
// cleaning drops anything that is not a real, discoverable registry app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanShelfPages, shelfLayout, SHELF_MAX_PAGES, SHELF_MAX_APPS_PER_PAGE } from '../src/ui/library.js';
import { appById, isDiscoverable } from '../src/ui/app-registry.js';
import { MINI_APP_CATALOG, defaultShelfPages } from '../src/ros/app-shelf.js';

test('default roofing pages: business-center screens of real registry apps', () => {
  const pages = defaultShelfPages('roofing');
  assert.equal(pages.length, 3);
  assert.equal(pages[0].name, 'Quick Actions');
  assert.deepEqual(pages.map((p) => p.apps.length), [12, 11, 12]);
  // Every default tile is a registry app that resolves to a real page -
  // no placeholder tiles, no invented routes.
  for (const page of pages) {
    assert.ok(page.name, 'page has a name');
    for (const id of page.apps) {
      const app = appById(id);
      assert.ok(app, );
      assert.ok(isDiscoverable(app), );
      assert.ok(app.route, );
    }
  }
  const flat = pages.flatMap((p) => p.apps);
  assert.equal(new Set(flat).size, flat.length, 'no repeats across the default pages');
});

test('default non-roofing pages: the same three business-center screens', () => {
  const pages = defaultShelfPages('default');
  assert.equal(pages.length, 3);
  assert.equal(pages[0].name, 'Quick Actions');
  for (const page of pages) for (const id of page.apps) assert.ok(appById(id), id);
});

test('cleanShelfPages drops unknown, gated, alias and duplicate ids and empty pages', () => {
  const cleaned = cleanShelfPages([
    { name: 'Mine', apps: ['jobs', 'jobs', 'no-such-app', 'notes', 'scan', 'calls'] },
    { name: 'Empty', apps: ['no-such-app'] },
    { name: '  ', apps: ['photos'] },
  ]);
  assert.equal(cleaned.length, 2);
  assert.deepEqual(cleaned[0], { name: 'Mine', apps: ['jobs', 'calls'] });
  assert.equal(cleaned[1].name, 'Screen 3', 'blank names get a plain fallback');
  assert.deepEqual(cleaned[1].apps, ['photos']);
});

test('cleanShelfPages caps pages and apps per page, and trims long names', () => {
  const many = Array.from({ length: SHELF_MAX_PAGES + 3 }, (_, i) => ({
    name: `P${i} ${'x'.repeat(60)}`,
    apps: ['jobs', 'schedule', 'calls', 'photos', 'camera', 'customers', 'pipeline', 'estimates', 'proposals', 'contracts', 'invoices', 'payments', 'expenses', 'messages'],
  }));
  const cleaned = cleanShelfPages(many);
  assert.equal(cleaned.length, SHELF_MAX_PAGES);
  assert.ok(cleaned.every((p) => p.apps.length <= SHELF_MAX_APPS_PER_PAGE));
  assert.ok(cleaned.every((p) => p.name.length <= 40));
});

test('cleanShelfPages drops apps the workspace is not entitled to', () => {
  const cleaned = cleanShelfPages(
    [{ name: 'Mix', apps: ['jobs', 'seo-optimizer'] }],
    { entitledApps: new Set(['seo']) },
  );
  assert.deepEqual(cleaned, [{ name: 'Mix', apps: ['seo-optimizer'] }]);
});

test('shelfLayout: no saved layout returns the defaults, flagged not customized', () => {
  const layout = shelfLayout({ prefs: { shelfPages: null }, tradeKey: 'roofing' });
  assert.equal(layout.customized, false);
  assert.equal(layout.pages.length, 3);
  assert.equal(layout.pages[0].apps[0].route, appById(layout.pages[0].apps[0].id).route);
});

test('shelfLayout: a saved layout wins and resolves app objects in order', () => {
  const layout = shelfLayout({
    prefs: { shelfPages: [{ name: 'Morning', apps: ['calls', 'jobs'] }] },
    tradeKey: 'roofing',
  });
  assert.equal(layout.customized, true);
  assert.deepEqual(layout.pages.map((p) => p.name), ['Morning']);
  assert.deepEqual(layout.pages[0].apps.map((a) => a.id), ['calls', 'jobs']);
});
