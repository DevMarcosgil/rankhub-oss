// ROS destination layer pure suite (App View consolidation, 2026-12-03): the ten
// first-class ROS apps replace the six browsable categories behind the owner
// preview. Every registry app gets exactly one home, nothing is dropped, groups
// stay within the research-backed limits, and every app stays at most two taps
// from the library home. No database:
//   node --test test/ui.workspaces.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPS_REGISTRY, CATEGORIES, appById, isDiscoverable, isVisible } from '../src/ui/app-registry.js';
import {
  DESTINATIONS, GROUPS, CATEGORY_DESTINATION, MOVED_NOTES,
  destinationOf, toolForPath, groupApps, destinationSummary, destinationPage, indexEntries, searchEntries, catalogLaunchApps,
} from '../src/ui/workspaces.js';

const GROUP_LIMIT = 10;

test('ROS opens the appropriate record list from Jobs, search and All Tools', () => {
  const visible = APPS_REGISTRY.filter(isDiscoverable);
  const catalog = catalogLaunchApps(visible);
  const jobs = destinationPage('jobs', catalog).groups.flatMap((group) => group.apps);
  const surfaces = [jobs, searchEntries(catalog).entries.map((entry) => entry.app),
    indexEntries(catalog).map((entry) => entry.app)];
  for (const [detail, list] of [['/field/estimate', '/field/estimates'], ['/field/order', '/field/orders']]) {
    const original = visible.find((app) => app.route === detail);
    // Owner recheck (Dec 8): the Jobs home never shows the singular tile beside its
    // list — when a curated list app holds the same route on the page, the
    // launch-rewritten duplicate is dropped. When no list app exists (Orders), the
    // rewritten tile stays: it is the only door to the list. Search and All Tools
    // still resolve the detail app to its list route.
    const listOnPage = jobs.find((app) => app.route === list && app.id !== original.id);
    if (listOnPage) assert.equal(jobs.find((app) => app.id === original.id), undefined, 'detail tile dropped from the Jobs home as a same-route duplicate');
    else assert.equal(jobs.find((app) => app.id === original.id).route, list, 'sole door to the list stays, rewritten to the list route');
    for (const surface of surfaces.slice(1)) {
      assert.equal(surface.find((app) => app.id === original.id).route, list);
    }
    assert.equal(toolForPath(detail).id, original.id, 'existing detail links still resolve');
    assert.equal(original.route, detail, 'the registry retains the detail route');
  }
  assert.equal(catalog.find((app) => app.id === 'jobs').route, '/field/board');
});

test('ROS: exactly ten first-class apps, in the owner order', () => {
  assert.deepEqual(DESTINATIONS.map((d) => d.id),
    ['today', 'jobs', 'schedule', 'customers', 'calls', 'capture', 'money', 'grow', 'ask', 'all-tools']);
  assert.deepEqual(DESTINATIONS.map((d) => d.name),
    ['Today', 'Jobs', 'Schedule', 'Customers', 'Calls', 'Capture', 'Money', 'Grow', 'Ask', 'All Tools']);
  for (const d of DESTINATIONS) {
    assert.ok(d.tagline && d.icon, `${d.id} needs a tagline and icon`);
    if (d.lead) assert.ok(isVisible(appById(d.lead)), `lead ${d.lead} for ${d.id} must be a visible app`);
  }
});

test('ROS: every registry app has exactly one home and a real group', () => {
  const groupIds = new Set(GROUPS.map((g) => `${g.destination}/${g.id}`));
  for (const a of APPS_REGISTRY) {
    const home = destinationOf(a);
    assert.ok(home, `${a.id} has no ROS home`);
    assert.ok(DESTINATIONS.some((d) => d.id === home.destination), `${a.id} home ${home.destination} is not a destination`);
    assert.ok(groupIds.has(`${home.destination}/${home.group}`), `${a.id} group ${home.group} is not defined for ${home.destination}`);
  }
});

test('ROS: counts reconcile - nothing dropped, nothing double-homed', () => {
  const grouped = groupApps(APPS_REGISTRY);
  let total = 0;
  for (const d of DESTINATIONS) {
    const apps = [...(grouped.get(d.id)?.values() || [])].flat();
    total += apps.length;
    assert.equal(new Set(apps.map((a) => a.id)).size, apps.length, `${d.id} holds an app twice`);
  }
  assert.equal(total, APPS_REGISTRY.length);
  const summary = destinationSummary(APPS_REGISTRY.filter(isDiscoverable));
  assert.equal(summary.reduce((n, s) => n + s.count, 0), APPS_REGISTRY.filter(isDiscoverable).length);
});

test('ROS: group limits - at most ten apps per group, at most ten primary groups per app', () => {
  const grouped = groupApps(APPS_REGISTRY.filter(isDiscoverable));
  for (const d of DESTINATIONS) {
    const groups = GROUPS.filter((g) => g.destination === d.id);
    assert.ok(groups.filter((g) => g.primary).length <= 10, `${d.id} has more than ten primary groups`);
    for (const g of groups) {
      const apps = grouped.get(d.id)?.get(g.id) || [];
      // All Tools renders A-Z, not groups; its groups are classification only and
      // are exempt from the per-group size limit (documented in the mapping doc).
      if (d.id === 'all-tools') continue;
      assert.ok(apps.length <= GROUP_LIMIT, `${d.id}/${g.id} has ${apps.length} apps (limit ${GROUP_LIMIT})`);
      assert.ok(apps.length > 0, `${d.id}/${g.id} is an empty group`);
    }
  }
});

test('ROS: two-tap rule - every visible app is on its home page or in All Tools', () => {
  // Owner order (Dec 8 recheck): singular detail tiles (Job, Estimate, Material Order,
  // Move) are hidden on an app home when their list tile is also there — the detail
  // screen opens from a record on that list. Those apps are exempt from the on-page
  // requirement here; they must still be in All Tools (asserted below).
  // Same for the Books copies of Accounts Receivable / Accounts Payable: they serve
  // the identical open-items list as the Field tiles, so only the Field tile shows.
  const SINGULAR_DETAILS = new Set(['/field/job', '/field/estimate', '/field/order', '/concierge/move', '/concierge/request', '/books/receivables', '/books/payables']);
  const LIST_ROUTES = new Set(['/field/board', '/field/jobs', '/field/estimates', '/field/orders', '/concierge/moves', '/concierge/requests']);
  const discoverable = APPS_REGISTRY.filter(isDiscoverable);
  const hasList = discoverable.some((a) => LIST_ROUTES.has(a.route));
  for (const a of discoverable) {
    if (hasList && SINGULAR_DETAILS.has(a.route)) continue;
    const { destination } = destinationOf(a);
    const page = destinationPage(destination, APPS_REGISTRY.filter(isDiscoverable));
    const onPage = page.groups.some((g) => g.apps.some((x) => x.id === a.id)) || page.lead?.id === a.id;
    assert.ok(onPage, `${a.id} is not reachable from the ${destination} page`);
  }
  const index = indexEntries(APPS_REGISTRY.filter(isDiscoverable));
  assert.equal(index.length, APPS_REGISTRY.filter(isDiscoverable).length);
});

test('ROS: the split apps hold what the owner named', () => {
  const home = (id) => destinationOf(appById(id)).destination;
  // Schedule is its own app: calendars and dispatch across all jobs.
  assert.equal(home('schedule'), 'schedule');
  assert.equal(home('calendar'), 'schedule');
  // Calls is its own app: calls, texts, the receptionist and follow-ups.
  assert.equal(home('calls'), 'calls');
  assert.equal(home('messages'), 'calls');
  assert.equal(home('ai-receptionist'), 'calls');
  assert.equal(home('tasks'), 'calls');
  // Capture is a first-class app, not just a dock strip.
  assert.equal(home('camera'), 'capture');
  assert.equal(home('scan'), 'capture');
  assert.equal(home('measure'), 'capture');
  assert.equal(home('photos'), 'capture');
  // The five core workspaces keep their leads.
  assert.equal(home('field'), 'today');
  assert.equal(home('jobs'), 'jobs');
  assert.equal(home('customers'), 'customers');
  assert.equal(home('invoices'), 'money');
  assert.equal(home('seo-optimizer'), 'grow');
});

test('ROS: signposts - the index says where each app lives now and where it was', () => {
  const entries = indexEntries(APPS_REGISTRY.filter(isDiscoverable));
  const byId = new Map(entries.map((e) => [e.app.id, e]));
  // Photos used to sit in Field Ops; its home is Capture now, and the index says so.
  assert.equal(byId.get('photos').destinationName, 'Capture');
  assert.equal(byId.get('photos').categoryName, 'Field Ops');
  assert.equal(byId.get('photos').moved, true);
  // Invoices were Money and stay Money: no false "moved" signpost.
  assert.equal(byId.get('invoices').moved, false);
  for (const e of entries) {
    assert.ok(e.destinationName && e.categoryName, `${e.app.id} index entry lacks a signpost`);
    assert.equal(e.moved, CATEGORY_DESTINATION[e.app.category] !== destinationOf(e.app).destination);
  }
  // Every old category has a landing destination and a written moved note.
  for (const c of CATEGORIES) {
    assert.ok(CATEGORY_DESTINATION[c.id], `no ROS landing for old category ${c.id}`);
    assert.ok(MOVED_NOTES[c.id]?.length > 10, `no moved note for old category ${c.id}`);
  }
});

test('ROS: Ask searches everything and suggests real apps', () => {
  const { entries, suggestions } = searchEntries(APPS_REGISTRY.filter(isDiscoverable));
  assert.equal(entries.length, APPS_REGISTRY.filter(isDiscoverable).length);
  assert.ok(suggestions.length >= 4 && suggestions.every((a) => isVisible(a) && a.curated));
  for (const e of entries) assert.ok(e.destinationName, `${e.app.id} search entry lacks its home label`);
});

test('Browse has one Measure entry, while legacy room-scan pins and detail pages resolve to Capture', () => {
  const all = indexEntries(APPS_REGISTRY);
  assert.equal(all.filter(({ app }) => ['measure', 'scan'].includes(app.id)).length, 1);
  assert.equal(appById('scan').browseAlias, true);
  assert.equal(destinationOf(appById('scan')).destination, 'capture');
  assert.equal(toolForPath('/field/measure/detail').id, 'measure');
  assert.equal(toolForPath('/field/measures-other'), null);
  const featured = destinationPage('capture', APPS_REGISTRY).featured.map((app) => app.id);
  assert.deepEqual(featured, ['camera', 'photos', 'measure']);
});

test('ROS: Jobs app home hides singular detail tiles when the list tile is present (Dec 8 owner order)', () => {
  const page = destinationPage('jobs', APPS_REGISTRY.filter(isDiscoverable));
  const routes = page.groups.flatMap((g) => g.apps.map((a) => a.route));
  for (const detail of ['/field/job', '/field/estimate', '/concierge/move']) {
    assert.ok(!routes.includes(detail), `${detail} tile must be hidden on the Jobs app home`);
  }
  for (const list of ['/field/board', '/field/estimates', '/concierge/moves']) {
    assert.ok(routes.includes(list), `${list} tile must stay on the Jobs app home`);
  }
});

test('ROS: Money app home dedupes A/R and A/P and keeps Expenses out of Get paid (Dec 8 owner order)', () => {
  const page = destinationPage('money', APPS_REGISTRY.filter(isDiscoverable));
  const all = page.groups.flatMap((g) => g.apps.map((a) => ({ ...a, group: g.id })));
  assert.equal(all.filter((a) => a.name === 'Accounts Receivable').length, 1);
  assert.equal(all.find((a) => a.name === 'Accounts Receivable').route, '/field/receivables');
  assert.equal(all.filter((a) => a.name === 'Accounts Payable').length, 1);
  assert.equal(all.find((a) => a.name === 'Accounts Payable').route, '/field/payables');
  const expenses = all.find((a) => a.route === '/field/expenses');
  assert.ok(expenses, 'Expenses tile still on the Money page');
  assert.equal(expenses.group, 'bills');
});
