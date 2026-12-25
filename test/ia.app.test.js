// test/ia.app.test.js — pure module test, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLKITS, APPS, appOf, toolkitsFor, appHome, findToolkit, findTool } from '../src/ia.js';

test('every toolkit declares an app from APPS', () => {
  assert.deepEqual(APPS, ['seo', 'crm', 'field', 'concierge', 'books', 'pm']);
  for (const tk of TOOLKITS) assert.ok(APPS.includes(tk.app), `${tk.key} has app ${tk.app}`);
  assert.equal(findToolkit('crm').app, 'crm');
  assert.equal(findToolkit('field').app, 'field');
  for (const k of ['seo', 'ai', 'traffic', 'local', 'content', 'ads', 'pr', 'social', 'reports', 'apps', 'assets']) assert.equal(findToolkit(k).app, 'seo', k);
});

test('appOf resolves toolkit paths, ignores case, slashes and query strings', () => {
  assert.equal(appOf('/seo/dashboard'), 'seo');
  assert.equal(appOf('/crm/contacts?project=2'), 'crm');
  assert.equal(appOf('/field/board/'), 'field');
  assert.equal(appOf('/SEO/dashboard'), 'seo');
  assert.equal(appOf('/Field'), 'field');
  assert.equal(appOf('/local/gbp-audit'), 'seo');
});

test('appOf falls back for non-toolkit paths and rejects garbage fallbacks', () => {
  assert.equal(appOf('/settings/plan'), 'seo');
  assert.equal(appOf('/settings/plan', 'crm'), 'crm');
  assert.equal(appOf('/d/abc123', 'field'), 'field');
  assert.equal(appOf('/overview', 'crm'), 'seo', 'overview, onboarding and actions always belong to seo');
  assert.equal(appOf('/onboarding', 'field'), 'seo');
  assert.equal(appOf('/actions', 'field'), 'seo');
  assert.equal(appOf('/billing', '../../etc'), 'seo');
  assert.equal(appOf('', undefined), 'seo');
  assert.equal(appOf(null, 'crm'), 'crm');
});

test('toolkitsFor and appHome', () => {
  assert.deepEqual(toolkitsFor('crm').map((t) => t.key), ['crm']);
  assert.deepEqual(toolkitsFor('field').map((t) => t.key), ['field', 'office']);
  assert.equal(toolkitsFor('seo').length, TOOLKITS.length - 6); // crm, field, office (rides field since 2026-12-18), concierge, books and pm
  assert.deepEqual(toolkitsFor('concierge').map((t) => t.key), ['concierge']);
  assert.deepEqual(toolkitsFor('books').map((t) => t.key), ['books']);
  assert.deepEqual(toolkitsFor('nope'), []);
  assert.equal(appHome('seo'), '/seo/dashboard');
  assert.equal(appHome('crm'), '/crm/dashboard');
  assert.equal(appHome('field'), '/field/board');
  assert.equal(appHome('concierge'), '/concierge/home');
  assert.equal(appHome('books'), '/books/home');
  assert.equal(appHome('nope'), '/seo/dashboard');
});

test('every appHome(app) resolves to a registered tool', () => {
  // pm (Property Management, 2026-10-12) has its key and home before its toolkit: Task 3 of
  // docs/superpowers/plans/2026-10-12-pm-own-app.md builds the pm toolkit and drops this filter.
  for (const app of APPS.filter((a) => a !== 'pm')) {
    assert.ok(toolkitsFor(app).length, `${app} has a toolkit`);
    const path = appHome(app);
    const [, toolkitKey, slug] = path.split('/');
    const tool = findTool(toolkitKey, slug);
    assert.ok(tool, `appHome('${app}') = '${path}' must be a registered tool`);
  }
});
