// ROS link keeper + 55yo component styles (pure, no DB).
process.env.ROS_FULL_SUITE = '1';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { rosNativeHref, keepLinksInRos, rosLinkKeeperHook } = await import('../src/ros/ros-native-links.js');
const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

test('Classic hrefs with a ROS twin map to the native screen and keep the business', () => {
  assert.equal(rosNativeHref('/field/board?project=3&amp;new=1#new-job'), '/ros/leads/new?project=3');
  assert.equal(rosNativeHref('/field/board?stage=needs_bid', '7'), '/ros/jobs?project=7');
  assert.equal(rosNativeHref('/field/job?id=12&project=2'), '/ros/jobs/12?project=2');
  assert.equal(rosNativeHref('/field/change-orders?job=12&project=2'), '/ros/jobs/12/change-orders?project=2');
  assert.equal(rosNativeHref('/field/profit?job=12'), '/ros/jobs/12/costing');
  assert.equal(rosNativeHref('/crm/contacts?project=2&contact=9'), '/ros/customers/9?project=2');
  assert.equal(rosNativeHref('/crm/conversations?project=2&c=5'), '/ros/messages?c=5&project=2');
  assert.equal(rosNativeHref('/field/calendar?new=1&project=4'), '/ros/schedule/assign?project=4');
  assert.equal(rosNativeHref('/books/home'), '/ros/money/books');
  assert.equal(rosNativeHref('/field/payments?tab=invoices&project=1'), '/ros/money?tab=payments&project=1');
});

test('links without a twin, external links, and ROS links are left alone', () => {
  for (const href of ['/seo/optimizer', '/field/proposal/4/preview?project=1', 'https://example.com', '//cdn.x', '/ros/jobs', '#top', '/settings/projects?new=1']) {
    assert.equal(rosNativeHref(href), null, href);
  }
});

test('keepLinksInRos rewrites anchors but honours data-allow-classic', () => {
  const html = '<a class="x" href="/field/board?project=1">Jobs</a><a data-allow-classic="true" href="/field/board">Classic</a><link href="/field/board">';
  const out = keepLinksInRos(html, { project: '1' });
  assert.ok(out.includes('<a class="x" href="/ros/jobs?project=1">Jobs</a>'));
  assert.ok(out.includes('<a data-allow-classic="true" href="/field/board">Classic</a>'));
  assert.ok(out.includes('<link href="/field/board">'), 'only <a> tags are touched');
});

test('every ros-* class the native pages use is styled', () => {
  const css = fs.readdirSync(path.join(root, 'public')).filter((f) => f.endsWith('.css')).map((f) => read('public/' + f)).join('\n');
  for (const c of ['ros-page-head', 'ros-sub', 'ros-meta', 'ros-section', 'ros-form-actions', 'ros-filter-bar', 'ros-empty', 'ros-banner',
    'ros-banner-ok', 'ros-banner-warn', 'ros-kpi-strip', 'ros-kpi', 'ros-card-head', 'ros-card-right', 'ros-pill', 'ros-tabs', 'ros-pre',
    'ros-search-bar', 'ros-card-compact', 'ros-amount']) {
    assert.ok(new RegExp('\\.' + c + '\\b').test(css), c + ' must be defined');
  }
  const polish = read('public/ros-wave5-polish.css');
  assert.match(polish, /body\[data-shell="ros"\] \{[^}]*font-family/, 'ROS topbar sits outside the shell: body needs the system font');
  assert.match(polish, /\.rh-mobile-shell > \.ros-page \{ padding: 0/, 'no double padding inside the shell');
});

test('ROS templates only link to Classic on purpose', () => {
  const dir = path.join(root, 'views/ros');
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ejs'))) {
    for (const [tag] of read('views/ros/' + f).matchAll(/<a\b[^>]*>/g)) {
      if (/data-allow-classic/.test(tag)) continue;
      const href = (tag.match(/href="([^"<]*)/) || [])[1];
      if (href && rosNativeHref(href)) offenders.push(f + ': ' + href);
    }
  }
  assert.deepEqual(offenders, []);
});

test('rosLinkKeeperHook rewrites /library/workflow/* and ROS App Shell tools but never touches Classic', async () => {
  const hook = rosLinkKeeperHook(() => true);
  const reply = { getHeader: () => 'text/html; charset=utf-8' };
  const link = '<a href="/field/board?project=2">Jobs</a>';
  const wf = await hook({ url: '/library/workflow/win-the-job?project=2', query: { project: '2' } }, reply, `<html><body>${link}</body></html>`);
  assert.ok(wf.includes('href="/ros/jobs?project=2"'), 'workflow links stay in ROS');
  const shell = await hook({ url: '/seo/optimizer?project=2', query: { project: '2' } }, reply, `<html><body class="app lib-shell">${link}</body></html>`);
  assert.ok(shell.includes('href="/ros/jobs?project=2"'), 'ROS App Shell links stay in ROS');
  const classic = await hook({ url: '/seo/optimizer?project=2', query: { project: '2' } }, reply, `<html><body class="app classic-unified">${link}</body></html>`);
  assert.equal(classic, `<html><body class="app classic-unified">${link}</body></html>`, 'Classic is untouched');
});
