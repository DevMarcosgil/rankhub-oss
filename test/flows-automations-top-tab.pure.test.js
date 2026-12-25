// Top "Automations" tab (2026-12-14, Claude): a top-level tab in BOTH shells,
// in addition to the Flows tile/nav entries. Classic: the app-switcher pill row
// in the topbar. ROS: the sticky ros-topbar (ROS has no pill row, so the tab
// sits in its top-level nav bar). Pure tests: helper + direct EJS renders.
import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { fileURLToPath } from 'node:url';

import { automationsTab } from '../src/ui/classic-nav.js';

const SWITCHER = fileURLToPath(new URL('../views/partials/app-switcher.ejs', import.meta.url));
const ROS_TOPBAR = fileURLToPath(new URL('../views/partials/ros-page-head-snippet.ejs', import.meta.url));

test('helper: label is exactly "Automations", hrefs carry the project', () => {
  const classic = automationsTab('/overview', 2);
  assert.equal(classic.label, 'Automations');
  assert.equal(classic.href, '/flows?project=2');
  assert.equal(classic.current, false);
  const ros = automationsTab('/overview', 2, true);
  assert.equal(ros.href, '/ros/flows?project=2');
  assert.equal(automationsTab('/overview').href, '/flows', 'no project -> plain route');
  assert.equal(automationsTab('/overview', null, true).href, '/ros/flows');
});

test('helper: current on both flows routes, nowhere else', () => {
  assert.equal(automationsTab('/flows', 2).current, true);
  assert.equal(automationsTab('/ros/flows', 2).current, true);
  assert.equal(automationsTab('/flows', 2, true).current, true, 'ROS tab also lights on the classic editor');
  assert.equal(automationsTab('/field/board', 2).current, false);
  assert.equal(automationsTab('/flowsx', 2).current, false, 'prefix alone is not current');
});

function renderSwitcher(currentPath) {
  return ejs.renderFile(SWITCHER, {
    APPS: ['seo'],
    appLabels: { seo: 'SEO' },
    appHome: () => '/seo/dashboard',
    appAvailable: () => true,
    apps: new Set(['seo']),
    app: 'seo',
    currentPath,
    tr: (s) => s,
    icon: () => '',
    canUseNotes: () => false,
    auth: { user: { role: 'owner', name: 'Owner' } },
    classicProject: { id: 2 },
    automationsTab,
  });
}

test('classic topbar: Automations pill links to the editor with project context', async () => {
  const html = await renderSwitcher('/overview');
  assert.match(html, /<a class="app-link" href="\/flows\?project=2">Automations<\/a>/, 'desktop pill present');
  assert.match(html, /<a class="app-menu-item" href="\/flows\?project=2">Automations<\/a>/, 'phone menu item present');
  assert.ok(!/app-link active" href="\/flows/.test(html), 'not active away from flows');
});

test('classic topbar: Automations pill is active on flows routes', async () => {
  const html = await renderSwitcher('/flows');
  assert.match(html, /class="app-link active" href="\/flows\?project=2" aria-current="page">Automations</, 'pill active + aria-current');
  const rosHtml = await renderSwitcher('/ros/flows');
  assert.match(rosHtml, /class="app-link active" href="\/flows\?project=2"/, 'also active from the ROS flows route');
});

function renderRosTopbar(currentPath, extra = {}) {
  return ejs.renderFile(ROS_TOPBAR, {
    asset: (p) => p,
    uiShell: 'ros',
    crewTr: (s) => s,
    lang: 'en',
    rosBack: null,
    nativeNav: { projects: [{ id: 2, name: 'Acme Roofing' }], switchPath: '/ros/today', persistView: false },
    rosSchema: { zones: { topbar: { project_name: 'Acme Roofing', classic_toggle_href: '/flows?project=2' } } },
    projectId: 2,
    currentPath,
    ...extra,
  });
}

test('ros topbar: Automations link points at /ros/flows with project context', async () => {
  const html = await renderRosTopbar('/ros/today');
  assert.match(html, /href="\/ros\/flows\?project=2"[^>]*>Automations</, 'topbar link present');
  assert.ok(!/ros-nav-btn active" href="\/ros\/flows/.test(html), 'not active away from flows');
});

test('ros topbar: Automations link is active on flows routes', async () => {
  const html = await renderRosTopbar('/ros/flows');
  assert.match(html, /class="ros-nav-btn active" href="\/ros\/flows\?project=2" aria-current="page">Automations</, 'active + aria-current');
});

test('ros topbar: Automations link survives the no-nativeNav fallback branch', async () => {
  const html = await renderRosTopbar('/ros/today', { nativeNav: undefined });
  assert.match(html, /href="\/ros\/flows\?project=2"[^>]*>Automations</, 'fallback branch still carries the tab');
});
