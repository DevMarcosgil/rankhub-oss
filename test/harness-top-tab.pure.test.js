// Top "Harness" tab (2026-12-27, Claude): a top-level tab in BOTH shells,
// SECOND in the bar — Classic: the app-switcher pill row, right after Home
// and ahead of the app pills; ROS: the sticky ros-topbar, right after the
// leading Today/back button. The destination is the existing unified
// Harness home (/harness, /ros/harness). Flag-gated (HARNESS_TAB): while
// off, the helper returns null and neither shell renders the tab — the
// home 404s while off, so a tab would be a dead link. Pure tests: helper +
// direct EJS renders, mirroring test/flows-automations-top-tab.pure.test.js.
process.env.HARNESS_TAB = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const { harnessTab } = await import('../src/ui/classic-nav.js');
const { config } = await import('../src/config.js');

const SWITCHER = fileURLToPath(new URL('../views/partials/app-switcher.ejs', import.meta.url));
const ROS_TOPBAR = fileURLToPath(new URL('../views/partials/ros-page-head-snippet.ejs', import.meta.url));

test('helper: flag is on in this suite, label is exactly "Harness", hrefs carry the project', () => {
  assert.equal(config.harness?.tab, true, 'suite runs with HARNESS_TAB=1');
  const classic = harnessTab('/overview', 2);
  assert.equal(classic.label, 'Harness');
  assert.equal(classic.href, '/harness?project=2');
  assert.equal(classic.current, false);
  const ros = harnessTab('/overview', 2, true);
  assert.equal(ros.href, '/ros/harness?project=2');
  assert.equal(harnessTab('/overview').href, '/harness', 'no project -> plain route');
  assert.equal(harnessTab('/overview', null, true).href, '/ros/harness');
});

test('helper: current on both harness routes (and sub-paths), nowhere else', () => {
  assert.equal(harnessTab('/harness', 2).current, true);
  assert.equal(harnessTab('/ros/harness', 2).current, true);
  assert.equal(harnessTab('/ros/harness', 2, true).current, true, 'ROS tab also lights on the classic home');
  assert.equal(harnessTab('/harness/keys', 2).current, true, 'sub-paths of the home light the tab');
  assert.equal(harnessTab('/field/board', 2).current, false);
  assert.equal(harnessTab('/harnessx', 2).current, false, 'prefix alone is not current');
});

test('helper: flag off returns null (child process without HARNESS_TAB)', () => {
  const url = new URL('../src/ui/classic-nav.js', import.meta.url).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(url)}); console.log(JSON.stringify(m.harnessTab('/overview', 2))); console.log(JSON.stringify(m.harnessTab('/overview', 2, true)));`],
  { env: { ...process.env, HARNESS_TAB: '' }, encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n'), ['null', 'null'], 'no tab in either shell while the flag is off');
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
    automationsTab: () => ({ label: 'Automations', href: '/flows?project=2', current: false }),
    harnessTab,
  });
}

test('classic topbar: Harness pill is SECOND — after Home, ahead of the app pills', async () => {
  const html = await renderSwitcher('/overview');
  assert.match(html, /<a class="app-link" href="\/harness\?project=2">Harness<\/a>/, 'desktop pill present');
  assert.match(html, /<a class="app-menu-item" href="\/harness\?project=2">Harness<\/a>/, 'phone menu item present');
  const home = html.indexOf('href="/overview"');
  const harness = html.indexOf('href="/harness?project=2"');
  const firstApp = html.indexOf('href="/seo/dashboard"');
  assert.ok(home > -1 && harness > home, 'Harness sits right after Home');
  assert.ok(firstApp > harness, 'Harness sits ahead of the app pills');
  assert.ok(!/app-link active" href="\/harness/.test(html), 'not active away from harness');
});

test('classic topbar: Harness pill is active on harness routes', async () => {
  const html = await renderSwitcher('/harness');
  assert.match(html, /class="app-link active" href="\/harness\?project=2" aria-current="page">Harness</, 'pill active + aria-current');
  const rosHtml = await renderSwitcher('/ros/harness');
  assert.match(rosHtml, /class="app-link active" href="\/harness\?project=2"/, 'also active from the ROS home route');
});

function renderRosTopbar(currentPath, extra = {}) {
  return ejs.renderFile(ROS_TOPBAR, {
    asset: (p) => p,
    uiShell: 'ros',
    crewTr: (s) => s,
    lang: 'en',
    rosBack: null,
    nativeNav: { projects: [{ id: 2, name: 'Central Roof Repair' }], switchPath: '/ros/today', persistView: false },
    rosSchema: { zones: { topbar: { project_name: 'Central Roof Repair', classic_toggle_href: '/harness?project=2' } } },
    projectId: 2,
    currentPath,
    harnessTab,
    ...extra,
  });
}

test('ros topbar: Harness link is SECOND — after the Today button, ahead of Automations', async () => {
  const html = await renderRosTopbar('/ros/today');
  assert.match(html, /href="\/ros\/harness\?project=2"[^>]*>Harness</, 'topbar link present');
  const today = html.indexOf('href="/library/app/today"');
  const harness = html.indexOf('href="/ros/harness?project=2"');
  const automations = html.indexOf('href="/ros/flows?project=2"');
  assert.ok(today > -1 && harness > today, 'Harness sits right after the leading Today button');
  assert.ok(automations > harness, 'Harness sits ahead of the Automations tab');
  assert.ok(!/ros-nav-btn active" href="\/ros\/harness/.test(html), 'not active away from harness');
});

test('ros topbar: Harness link is active on harness routes', async () => {
  const html = await renderRosTopbar('/ros/harness');
  assert.match(html, /class="ros-nav-btn active" href="\/ros\/harness\?project=2" aria-current="page">Harness</, 'active + aria-current');
});

test('ros topbar: Harness link survives the no-nativeNav fallback branch', async () => {
  const html = await renderRosTopbar('/ros/today', { nativeNav: undefined });
  assert.match(html, /href="\/ros\/harness\?project=2"[^>]*>Harness</, 'fallback branch still carries the tab');
});
