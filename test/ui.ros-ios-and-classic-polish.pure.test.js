import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APPS_REGISTRY } from '../src/ui/app-registry.js';
import { DESTINATIONS } from '../src/ui/workspaces.js';
import { widgetIdeas } from '../src/ros/widget-ideas.js';
import { MINI_APP_CATALOG } from '../src/ros/app-shelf.js';
import { TOOLKITS } from '../src/ia.js';
import { registerRosHubPagesRoutes } from '../src/ros/ros-hub-pages-plugin.js';
import { config } from '../src/config.js';
import { buildRosDestinationTiles, buildNativeWorkflowDirectory } from '../src/ros/ros-destination-tiles.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('Zero-loss guard: core registries, 10 ROS destinations, 40 widgets, 13 quick actions, and all IA tools stay intact', () => {
  assert.equal(DESTINATIONS.length, 10);
  assert.equal(widgetIdeas.length, 40);
  assert.equal(Object.keys(MINI_APP_CATALOG).length, 13);
  assert.ok(APPS_REGISTRY.length >= 360, `Expected >= 360 apps in registry, got ${APPS_REGISTRY.length}`);
  const iaCount = TOOLKITS.reduce((n, tk) => n + tk.sections.reduce((m, s) => m + s.tools.length, 0), 0);
  assert.ok(iaCount >= 340, `Expected >= 340 IA tools, got ${iaCount}`);
});

test('All 4 layout shells load unified tokens, primitives, and polish layers in proper order', () => {
  const layout = read('views/layout.ejs');
  assert.match(layout, /\/static\/rh-tokens\.css/);
  assert.match(layout, /\/static\/classic-polish\.css/);
  assert.match(layout, /\/static\/rh-primitives\.js/);
  assert.match(layout, /data-rh-theme-toggle/);

  for (const shell of ['views/layout-library.ejs', 'views/layout-app.ejs', 'views/partials/ros-native-head.ejs']) {
    const src = read(shell);
    const libIdx = src.indexOf('/static/library.css');
    const appleIdx = src.indexOf('/static/ros-apple.css');
    const iosIdx = src.indexOf('/static/ros-ios-polish.css');
    assert.ok(libIdx >= 0 && appleIdx > libIdx && iosIdx > appleIdx, `${shell} must load library.css -> ros-apple.css -> ros-ios-polish.css`);
    assert.match(src, /\/static\/rh-tokens\.css/, `${shell} loads rh-tokens.css`);
    assert.match(src, /\/static\/rh-primitives\.js/, `${shell} loads rh-primitives.js`);
  }
  assert.match(read('views/partials/ros-native-head.ejs'), /favicon\.svg/, 'ros-native-head loads favicon.svg');
});

test('All 12 previously unclosed ROS views and both new hub views include ros-native-head and ros-native-foot cleanly', () => {
  const views = [
    'views/ros/page-agents.ejs',
    'views/ros/page-email-wizard.ejs',
    'views/ros/page-harness-brain.ejs',
    'views/ros/page-harness-constitution.ejs',
    'views/ros/page-harness-custom-tools.ejs',
    'views/ros/page-harness-policy.ejs',
    'views/ros/page-harness-seat.ejs',
    'views/ros/page-harness-sops.ejs',
    'views/ros/page-harness-tab.ejs',
    'views/ros/page-net-life.ejs',
    'views/ros/page-settings-plan.ejs',
    'views/ros/page-settings-profile.ejs',
    'views/ros/page-operations.ejs',
    'views/ros/page-office-ai.ejs',
  ];
  for (const rel of views) {
    const src = read(rel);
    assert.match(src, /ros-native-head\.ejs/, `${rel} includes ros-native-head.ejs`);
    assert.match(src, /ros-native-foot\.ejs/, `${rel} includes ros-native-foot.ejs`);
    assert.doesNotMatch(src, /\son(?:click|change|submit)\s*=/i, `${rel} obeys strict CSP`);
  }
});

test('P0 template hygiene: zero corrupted tr() attrs, zero project 22 fallback in /cam, and scrubbed Ship Dark jargon', () => {
  assert.doesNotMatch(read('views/ros/today.ejs'), /tr\('class="rh-mobile-shell/);
  assert.doesNotMatch(read('views/cam/index.ejs'), /project\.id : 22/);
  for (const rel of [
    'views/flows/index.ejs',
    'views/flows/build.ejs',
    'views/agents/index.ejs',
    'views/partials/launch-owner-gates.ejs',
    'views/partials/saas-onboarding-wizard.ejs',
    'views/partials/seo-fix-engine-wave2-sheet.ejs',
    'views/partials/integrations-dark-hub.ejs',
    'views/partials/pack-a-parity-console.ejs',
    'views/partials/pack-b-future-lanes.ejs',
    'views/partials/pm-owner-statement-and-screening.ejs',
  ]) {
    const visible = read(rel).replace(/<%#[\s\S]*?%>/g, '').replace(/<!--[\s\S]*?-->/g, '');
    assert.doesNotMatch(visible, /Ship Dark|Harness Wave 7|Wave 3 — Owner/, `${rel} must not show internal jargon`);
  }
});

test('Operations and Office & AI hubs mount behind ROS_FULL_SUITE, respect scope policies, and enforce canOpenRelated', async () => {
  const scopeSrc = read('src/ros/ros-request-scope.js');
  assert.match(scopeSrc, /\/ros\/operations/, 'scope policy registered for /ros/operations');
  assert.match(scopeSrc, /\/ros\/office-ai/, 'scope policy registered for /ros/office-ai');

  const routes = new Map();
  const app = { get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) };
  registerRosHubPagesRoutes(app, { enabled: true, store: null });

  assert.ok(routes.has('GET /ros/operations'), 'GET /ros/operations mounted');
  assert.ok(routes.has('GET /ros/office-ai'), 'GET /ros/office-ai mounted');

  const reply = { view: (tpl, locals) => ({ tpl, locals }) };
  const allowedReq = { query: { project: '10', format: 'json' }, canOpenRelated: () => true };
  const opsRes = await routes.get('GET /ros/operations')(allowedReq, reply);
  assert.ok(opsRes.totalItems >= 6, 'Operations hub exposes fleet, equipment, stock, resources, hiring, licenses');
  const officeRes = await routes.get('GET /ros/office-ai')(allowedReq, reply);
  assert.ok(officeRes.totalItems >= 5, 'Office & AI hub exposes Office Docs, Flows, Notes, Setup/Email/API');

  const deniedReq = { query: { project: '10', format: 'json' }, canOpenRelated: () => false };
  const opsDenied = await routes.get('GET /ros/operations')(deniedReq, reply);
  assert.equal(opsDenied.totalItems, 0, 'Operations hub hides all items when canOpenRelated denies access');
  const officeDenied = await routes.get('GET /ros/office-ai')(deniedReq, reply);
  assert.equal(officeDenied.totalItems, 0, 'Office & AI hub hides all items when canOpenRelated denies access');
});

test('Rescued built features are wired into ROS destination tiles, directory, launcher, and Classic sidebar', () => {
  const prevCam = config.companycamPro?.enabled;
  const prevEmailWizard = config.emailWizardEnabled;
  try {
    if (config.companycamPro) config.companycamPro.enabled = true;
    config.emailWizardEnabled = true;

    const allApps = new Set(['field', 'crm', 'books', 'pm', 'seo', 'concierge']);
    const captureTiles = buildRosDestinationTiles('capture', 10, { apps: allApps, isOwner: true });
    assert.ok(captureTiles.some((t) => t.href.startsWith('/cam')), 'FieldCam Pro wired into Capture tiles');

    const jobsTiles = buildRosDestinationTiles('jobs', 10, { apps: allApps, isOwner: true });
    assert.ok(jobsTiles.some((t) => t.href.startsWith('/ros/grow/fence')), 'Fence Estimator wired into Jobs tiles');

    const growTiles = buildRosDestinationTiles('grow', 10, { apps: allApps, isOwner: true });
    assert.ok(growTiles.some((t) => t.href.startsWith('/ros/grow/website-health')), 'Website Health wired into Grow tiles');

    const dir = buildNativeWorkflowDirectory('?project=10');
    const dirRoutes = dir.flatMap((g) => g.items.map((i) => i.routePath));
    for (const r of ['/cam', '/ros/operations', '/ros/office-ai', '/ros/office', '/ros/settings/email-wizard', '/ros/settings/api-mcp']) {
      assert.ok(dirRoutes.includes(r), `${r} listed in /ros/apps directory`);
    }
  } finally {
    if (config.companycamPro) config.companycamPro.enabled = prevCam;
    config.emailWizardEnabled = prevEmailWizard;
  }

  const launcher = read('views/library/launcher.ejs');
  assert.match(launcher, /data-app-operations/, 'Operations squircle tile on ROS launcher');
  assert.match(launcher, /data-app-properties/, 'Properties squircle tile on ROS launcher');
  assert.match(launcher, /data-app-office-ai/, 'Office & AI squircle tile on ROS launcher');

  const sidebar = read('views/partials/classic-sidebar.ejs');
  assert.match(sidebar, /\/cam\?project=/, 'FieldCam Pro linked in Classic sidebar');
  assert.match(sidebar, /\/pm\/owner-review/, 'PM Owner Review linked in Classic sidebar');
  assert.match(sidebar, /\/pm\/rent-comparison/, 'PM Rent Comparison linked in Classic sidebar');
});
