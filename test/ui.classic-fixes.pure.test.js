// Classic fix pass (2026-12-11, Marcos's user audit): three confirmed defects.
// 1. The Jobs app home showed BOTH concierge tiles — "Requests" (the list) and
//    "Request" (the record detail, which opens an empty "open a request" page
//    with no id). The parallel Move detail is already rewritten onto its list
//    on every launch surface; Request was missing from both dedupe tables.
// 2. The Jobs/Schedule/Customers/Calls app homes repeat the destination name
//    as the lead card's title (H1 "Jobs" directly above a card titled "Jobs").
//    The page model flags the echo so the view can lead with the description.
// 3. The Pipeline kanban had no phone treatment at all: fixed 256 px stage
//    columns in a plain horizontal scroller, while the Field board snaps one
//    82 vw column at a time. skin-crm.css gains the same phone rule.
// Pure: no database.   node --test test/ui.classic-fixes.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { APPS_REGISTRY, isDiscoverable } from '../src/ui/app-registry.js';
import { destinationPage, catalogLaunchApps, searchEntries, indexEntries } from '../src/ui/workspaces.js';

const visible = APPS_REGISTRY.filter(isDiscoverable);
const catalog = catalogLaunchApps(visible);

test('concierge Request detail resolves to the Requests list on launch surfaces, like Move does', () => {
  const detail = visible.find((app) => app.route === '/concierge/request');
  assert.ok(detail, 'registry keeps the concierge request detail app');
  const launched = catalog.find((app) => app.id === detail.id);
  assert.equal(launched.route, '/concierge/requests', 'launch surfaces open the list, not the empty detail');
  assert.equal(launched.name, 'Requests');
  assert.equal(detail.route, '/concierge/request', 'the registry itself keeps the detail route for record links');

  const jobsTiles = destinationPage('jobs', catalog).groups.flatMap((g) => g.apps);
  assert.equal(jobsTiles.filter((app) => app.route === '/concierge/request').length, 0, 'no dead Request tile on the Jobs home');
  assert.equal(jobsTiles.filter((app) => app.route === '/concierge/requests').length, 1, 'exactly one Requests tile on the Jobs home');

  for (const surface of [searchEntries(catalog).entries.map((e) => e.app), indexEntries(catalog).map((e) => e.app)]) {
    assert.equal(surface.find((app) => app.id === detail.id).route, '/concierge/requests', 'search and All Tools resolve to the list');
  }
});

test('concierge Request detail is also hidden beside its list when the page is built from the raw registry', () => {
  const jobsTiles = destinationPage('jobs', visible).groups.flatMap((g) => g.apps);
  assert.equal(jobsTiles.filter((app) => app.route === '/concierge/request').length, 0);
  assert.ok(jobsTiles.some((app) => app.route === '/concierge/requests'), 'the Requests list tile stays');
});

test('featured card echo: the page model flags featured cards whose name repeats the destination name', () => {
  for (const id of ['jobs', 'schedule', 'customers', 'calls']) {
    const page = destinationPage(id, catalog);
    const echo = page.featured.filter((a) => a.name === page.destination.name);
    assert.ok(echo.length, `${id}: fixture still has the echo`);
    assert.deepEqual(page.featuredEchoIds, echo.map((a) => a.id), `${id}: model flags the echo so the view does not print the name twice`);
  }
  for (const id of ['today', 'money', 'capture']) {
    const page = destinationPage(id, catalog);
    assert.deepEqual(page.featuredEchoIds, [], `${id}: no echo to flag`);
  }
  const view = fs.readFileSync(new URL('../views/library/app-home.ejs', import.meta.url), 'utf8');
  assert.match(view, /featuredEchoIds/, 'the app home view consumes the echo flag');
});

test('pipeline kanban: phone columns snap one at a time like the Field board', () => {
  const css = fs.readFileSync(new URL('../public/skin-crm.css', import.meta.url), 'utf8');
  const phoneBlocks = [...css.matchAll(/@media \(max-width: 768px\) \{([\s\S]*?)\n\}/g)].map((m) => m[1]).join('\n');
  assert.match(phoneBlocks, /\.kanban\s*\{[^}]*scroll-snap-type:\s*x mandatory/, 'kanban snaps on phones');
  assert.match(phoneBlocks, /\.kanban-col\s*\{[^}]*82vw/, 'stage columns take 82vw on phones');
  const deals = fs.readFileSync(new URL('../public/crm-deals.css', import.meta.url), 'utf8');
  assert.match(deals, /\.kanban-col\.folded\s*\{\s*flex: 0 0 44px/, 'folded stages stay thin strips');
});
