import { identity as tr } from '../src/i18n.js';
// App Library registry pure suite (Phase 1, 2026-11-30): the coverage contract from
// build spec §1 - every tool route in the IA catalog and every settings page must be
// reachable from the registry (no orphans), the Capture set and ship-gates are as
// declared, and every app sits at most two taps from the library home. No database:
//   node --test test/ui.app-registry.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { fileURLToPath } from 'node:url';
import {
  APPS_REGISTRY, CATEGORIES, CAPTURE_SET, WORKFLOWS, HANDLER_ONLY_DISPOSITIONS,
  appById, appsForCategory, captureApps, coverageReport, isVisible, isDiscoverable,
} from '../src/ui/app-registry.js';
import { allTools, SETTINGS_PAGES, TOOLKITS } from '../src/ia.js';
import { DEFAULT_DOCK, DOCK_MAX, cleanDock, libraryMode, libraryModel, resolveView } from '../src/ui/library.js';

test('private Library preview requires the exact signed-in owner account', () => {
  const ui = { appLibrary: false, appLibraryPreview: '17:29' };
  const owner = { kind: 'session', workspace: { id: 17 }, user: { id: 29, role: 'owner' } };
  assert.equal(libraryMode(owner, ui), 'preview');
  for (const excluded of [
    null,
    { ...owner, workspace: { id: 18 } },
    { ...owner, user: { id: 30, role: 'owner' } },
    { ...owner, user: { id: 29, role: 'admin' } },
    { ...owner, kind: 'api-key' },
    { ...owner, kind: 'device' },
    { ...owner, internal: true },
    { ...owner, support: { level: 'member' } },
    { ...owner, impersonator: { sid: 1 } },
  ]) assert.equal(libraryMode(excluded, ui), null);
  for (const bad of ['', '17', '17:29,18:30', '017:29', ' 17:29', '17:29 ']) {
    assert.equal(libraryMode(owner, { ...ui, appLibraryPreview: bad }), null);
  }
  assert.equal(libraryMode({ ...owner, workspace: { id: 0 } }, { ...ui, appLibraryPreview: '0:29' }), null);
  assert.equal(libraryMode(owner, { ...ui, appLibrary: true }), 'global');
});

test('Library view uses Classic by default for the private preview and App View for global enablement', () => {
  assert.equal(resolveView(null, 'preview'), 'classic');
  assert.equal(resolveView(null, 'global'), 'app');
  assert.equal(resolveView({ view: 'app' }, 'preview'), 'app');
  assert.equal(resolveView({ view: 'classic' }, 'global'), 'classic');
  assert.equal(resolveView({ view: 'app' }, null), null);
});

test('coverage: every IA catalog tool route is in the registry', () => {
  const report = coverageReport();
  assert.deepEqual(report.missingTools, []);
  assert.equal(report.catalogTools, allTools().length);
});

test('coverage: every settings page route is in the registry', () => {
  const report = coverageReport();
  assert.deepEqual(report.missingSettings, []);
  assert.equal(report.settingsPages, SETTINGS_PAGES.length);
});

test('coverage: the counts reconcile against the live catalog', () => {
  // The registry is built FROM the catalog, so the arithmetic must close exactly.
  // Non-settings apps cover: every catalog tool route (Scan shares Measure's route on
  // the web - the one intentional share), plus exactly four curated extras whose
  // routes are not catalog tools: /notes (the Notes app page), /settings (the settings
  // index), /settings/connectors (Financing fronts that settings page) and /flows
  // (the Flows automation page, mounted by the flows plugin).
  const report = coverageReport();
  const toolApps = APPS_REGISTRY.filter((a) => !a.settingsPage);
  const settingApps = APPS_REGISTRY.filter((a) => a.settingsPage);
  const toolRoutes = new Set(allTools().map((t) => t.path));
  const extras = [...new Set(toolApps.map((a) => a.route.split('?')[0]))].filter((r) => !toolRoutes.has(r)).sort();
  assert.deepEqual(extras, ['/flows', '/notes', '/settings', '/settings/connectors']);
  assert.equal(new Set(toolApps.map((a) => a.route.split('?')[0])).size, report.catalogTools + extras.length);
  assert.equal(settingApps.length + 1, report.settingsPages); // +1: Financing fronts Settings > Connectors
  assert.equal(report.registryApps, APPS_REGISTRY.length);
});

test('registry: ids are unique and every app has the spec fields', () => {
  const ids = APPS_REGISTRY.map((a) => a.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const a of APPS_REGISTRY) {
    assert.ok(a.id && a.name && a.category && a.route?.startsWith('/'), `bad app ${a.id}`);
    assert.ok(Array.isArray(a.tiers) && a.tiers.length, `tiers missing on ${a.id}`);
    assert.ok('badge' in a && 'keywords' in a && 'gated' in a, `fields missing on ${a.id}`);
    assert.ok(CATEGORIES.some((c) => c.id === a.category), `unknown category on ${a.id}`);
  }
});

test('registry: every registered route resolves in the IA catalog or is a known shell route', () => {
  const toolRoutes = new Set(allTools().map((t) => t.path));
  const settingRoutes = new Set(SETTINGS_PAGES.map((p) => p.href || `/settings/${p.slug}`));
  const shellRoutes = new Set(['/settings', '/notes', '/flows']); // settings index + the Notes app page + the Flows automation page (mounted by the flows plugin)
  for (const a of APPS_REGISTRY) {
    const path = a.route.split('?')[0];
    assert.ok(toolRoutes.has(path) || settingRoutes.has(path) || shellRoutes.has(path), `route not a real page: ${a.id} -> ${a.route}`);
  }
});

test('handler-only keys: each has a written disposition and none is an app', () => {
  assert.deepEqual(Object.keys(HANDLER_ONLY_DISPOSITIONS).sort(), ['crm/bulk-jobs', 'crm/workflow-map', 'seo/indexnow', 'seo/url-inspection']);
  for (const key of Object.keys(HANDLER_ONLY_DISPOSITIONS)) {
    assert.ok(HANDLER_ONLY_DISPOSITIONS[key].length > 10);
    assert.ok(!APPS_REGISTRY.some((a) => a.route === `/${key}`), `${key} must not be an app`);
  }
});

test('capture set: Camera, Photos, Measure, Forms and Notes visible (F2: the stale notes-save ship gate is gone)', () => {
  assert.deepEqual(CAPTURE_SET, ['camera', 'photos', 'measure', 'forms', 'notes']);
  assert.deepEqual(captureApps().map((a) => a.id), ['camera', 'photos', 'measure', 'forms', 'notes']);
  const notes = appById('notes');
  assert.ok(notes, 'Notes must be registered');
  assert.equal(notes.gated, null);
  assert.equal(isVisible(notes), true);
});

test('two-tap rule: every visible app is on the home or exactly one category page away', () => {
  const model = libraryModel({});
  const oneTap = new Set([
    ...model.dock.map((a) => a.id),
    ...model.capture.map((a) => a.id),
    ...model.categories.flatMap((c) => [c.lead?.id, ...c.minis.map((a) => a.id)]),
  ]);
  for (const a of APPS_REGISTRY.filter(isDiscoverable)) {
    if (oneTap.has(a.id)) continue;
    // Second tap: it must appear on its category page (primary or cross-listed).
    const onCategoryPage = CATEGORIES.some((c) => appsForCategory(c.id).some((x) => x.id === a.id));
    assert.ok(onCategoryPage, `${a.id} is deeper than two taps`);
  }
  // And every category lead named in CATEGORIES is a real visible app.
  for (const c of CATEGORIES) assert.ok(isVisible(appById(c.lead)), `lead ${c.lead} not visible`);
});

test('workflows: the six tiles exist with phases, and none pretends to run', () => {
  assert.deepEqual(WORKFLOWS.map((w) => w.id), ['start-a-job', 'win-the-job', 'do-the-work', 'get-paid', 'get-found', 'win-the-week']);
  for (const w of WORKFLOWS) {
    assert.ok(w.phase === 3 || w.phase === 4);
    assert.ok(w.steps.length >= 3 && w.blurb);
    for (const id of w.steps) assert.ok(appById(id)?.description, id);
  }
});

test('dock: defaults are the spec four, cleaning drops junk and caps at four', () => {
  assert.deepEqual(DEFAULT_DOCK, ['field', 'jobs', 'schedule', 'calls']);
  assert.deepEqual(cleanDock(['jobs', 'nope', 'jobs', 'notes']), ['jobs', 'notes']); // unknown dropped, dupes dropped (Notes is a visible app since F2)
  assert.equal(cleanDock(['field', 'jobs', 'camera', 'calls', 'photos']).length, DOCK_MAX);
  for (const id of DEFAULT_DOCK) assert.ok(isVisible(appById(id)), `dock default ${id} must be a visible app`);
});

test('entitlements: the model hides apps whose product app the workspace has not got', () => {
  const all = libraryModel({});
  const noBooks = libraryModel({ entitledApps: new Set(['seo', 'crm', 'field', 'concierge', 'pm']) });
  assert.ok(all.allApps.some((a) => a.toolkit === 'books'));
  assert.ok(!noBooks.allApps.some((a) => a.toolkit === 'books'));
  const limited = libraryModel({ entitledApps: new Set(['crm']) });
  for (const workflow of limited.workflows) {
    assert.ok(workflow.actions.length);
    for (const action of workflow.actions) assert.ok(limited.allApps.includes(action), action.id);
  }
  assert.ok(!limited.workflows.some((w) => w.id === 'do-the-work'));
  // Settings and Notes-shell apps carry no toolkit and always show.
  assert.ok(noBooks.allApps.some((a) => a.id === 'settings'));
});

test('toolkits: the registry spans every IA toolkit', () => {
  const covered = new Set(APPS_REGISTRY.map((a) => a.route.split('/')[1]));
  for (const tk of TOOLKITS) assert.ok(covered.has(tk.key), `toolkit ${tk.key} has no app`);
});

test('ROS field-work shortcuts keep one web measurement destination and preserve old pins', () => {
  const model = libraryModel({ prefs: { dock: ['scan'] } });
  assert.deepEqual(model.capture.map((a) => a.id), ['camera', 'photos', 'measure', 'forms', 'notes']); // Notes joined Capture when its ship gate was lifted (F2)
  const fieldRoutes = appsForCategory('field-ops').map((a) => a.route);
  assert.equal(fieldRoutes.filter((route) => route === '/field/measure').length, 1);
  assert.deepEqual(model.allApps.filter((a) => a.route === '/field/measure').map((a) => a.id), ['measure']);
  assert.match(appById('measure').keywords, /room scan/);
  assert.equal(model.dock[0]?.route, '/field/measure?step=jobs&next=floor');
  assert.equal(model.dock[0]?.id, 'scan');
  const steps = model.workflows.find((w) => w.id === 'do-the-work').actions.map((a) => a.id);
  for (const id of ['jobs', 'camera', 'photos', 'measure', 'forms']) assert.ok(steps.includes(id), id);
  const noField = libraryModel({ entitledApps: new Set() });
  // Notes is entitled by design for every workspace (toolkit 'notes'), so it alone
  // survives an empty entitlement set in Capture; every field app is hidden.
  assert.deepEqual(noField.capture.map((a) => a.id), ['notes']);
  assert.ok(!noField.allApps.some((a) => a.route === '/field/measure'));
});

test('ROS job work shows confirmed checklist progress and keeps actions on the same job', async () => {
  const template = fileURLToPath(new URL('../views/partials/ros-job-work.ejs', import.meta.url));
  const render = (progress, canEdit = true, readOnly = false) => ejs.renderFile(template, {
    tr,
    projectId: 7, jobId: 83, progress, canEdit, readOnly,
  });
  const open = await render({ done: 2, total: 4 });
  assert.match(open, /2 of 4 checklist items complete/);
  assert.match(open, /Continue checklist/);
  assert.ok(open.includes('/field/photos?project=7&amp;job=83'));
  assert.ok(open.includes('/field/measure?project=7&amp;job=83'));
  assert.ok(open.includes('/field/job-forms?project=7&amp;job=83'));
  assert.match(await render({ done: 4, total: 4 }), /Checklist complete/);
  for (const progress of [{ done: 0, total: 0 }, { done: 6, total: 4 }]) {
    assert.doesNotMatch(await render(progress), /Checklist complete|<progress/);
  }
  assert.match(await render({ done: 2, total: 4 }, false), /Review checklist/);
  assert.doesNotMatch(await render({ done: 2, total: 4 }, true, true), /Continue checklist/);
});

test('ROS form completion requires a record already saved on the selected job', async () => {
  const template = fileURLToPath(new URL('../views/partials/job-forms-workspace.ejs', import.meta.url));
  const render = (fills, error) => ejs.renderFile(template, {
    tr,
    vm: { error, extra: { panel: 'records', job: { id: 83 }, job_id: 83, starters: [], templates: [], fills } },
    project: { id: 7, name: 'Test project' }, query: { saved: 'form-fill', record: '12' },
    auth: { workspace: { timezone: 'UTC' } }, icon: () => '', asset: (path) => path, fmtLocal: () => 'Today',
  });
  const record = { id: 12, name: 'Closeout' };
  const saved = await render([record]);
  assert.match(saved, /Form saved to this job/);
  assert.match(saved, /Back to this job/);
  assert.ok(saved.includes('/field/job?project=7&amp;job=83'));
  assert.doesNotMatch(await render([{ id: 13, name: 'Other' }]), /Form saved to this job/);
  const failed = await render([record], 'Try again');
  assert.match(failed, /role="alert">Try again/);
  assert.doesNotMatch(failed, /Form saved to this job/);
});
